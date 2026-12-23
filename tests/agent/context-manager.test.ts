import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import {
  type CompactPolicyInput,
  type ContextCheckpoint,
  ContextManager,
  createModelCompactPolicy,
} from "@/agent";
import {
  type AssistantMessage,
  ContextWindowExceededError,
  type Message,
  type Model,
  type ModelContext,
  type ModelMetadata,
} from "@/core";
import { createRuntimeContextMessage } from "../../src/agent/prompt-assembly";
import { estimateContextTokens, estimateTextTokens } from "../../src/agent/token-estimate";
import type { Tool } from "../../src/tools/tool";
import { runTestLoop } from "../helpers/agent-loop";
import { messageIdentityForTest } from "../helpers/messages";
import { emitStreamError, emitTextMessage, TestModel } from "../helpers/test-model";

const MODEL_METADATA: ModelMetadata = {
  provider: "test",
  model: "context",
  contextWindow: 4_000,
  maxOutputTokens: 500,
  supportsParallelToolCalls: true,
  protocol: null,
  supportsHostedWebSearch: false,
  supportsImageInput: false,
};

describe("ContextManager budgets and checkpoints", () => {
  test("computes prompt, trigger, and target budgets from the context limit", () => {
    const manager = new ContextManager({
      contextLimit: 128_000,
      maxOutputTokens: 384_000,
    });

    expect(manager.safetyReserve).toBe(6_400);
    expect(manager.promptBudget).toBe(121_600);
    expect(manager.triggerTokens).toBe(97_280);
    expect(manager.targetTokens).toBe(12_160);
    expect(manager.maxSummaryTokens).toBe(6_080);
  });

  test("does not impose a minimum summary budget", () => {
    const manager = new ContextManager({
      contextLimit: 1_000,
      maxOutputTokens: 500,
    });

    expect(manager.maxSummaryTokens).toBe(37);
  });

  test("preserves exact token budgets across repeated forks", () => {
    const manager = new ContextManager({
      contextLimit: 807,
      maxOutputTokens: 500,
    });
    const firstFork = manager.fork();
    const secondFork = firstFork.fork();

    expect(secondFork.promptBudget).toBe(manager.promptBudget);
    expect(secondFork.triggerTokens).toBe(manager.triggerTokens);
    expect(secondFork.targetTokens).toBe(manager.targetTokens);
    expect(secondFork.maxSummaryTokens).toBe(manager.maxSummaryTokens);
  });

  test("uses the Agent output ceiling for compaction generation", async () => {
    let policyInput: CompactPolicyInput | undefined;
    const manager = new ContextManager({
      contextLimit: 256_000,
      maxOutputTokens: 128_000,
      compactPolicy: (input) => {
        policyInput = structuredClone(input);
        return { summary: "Earlier work is complete." };
      },
    });
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "x".repeat(700_000) },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "done" }],
      },
    ];

    await manager.prepareForModel({ messages });

    expect(manager.maxSummaryTokens).toBe(12_390);
    expect(policyInput?.maxSummaryTokens).toBe(12_390);
    expect(policyInput?.maxOutputTokens).toBe(128_000);
  });

  test("treats configured output tokens as a per-request ceiling", async () => {
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 5_000,
    });

    const prepared = await manager.prepareForModel({ messages: [] });

    expect(prepared.estimatedTokens).toBe(8);
    expect(prepared.context.maxOutputTokens).toBe(3_736);
  });

  test("selects the earliest complete boundary that retains the target-sized tail", async () => {
    let policyInput: CompactPolicyInput | undefined;
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      targetRatio: 0.55,
      compactPolicy: (input) => {
        policyInput = structuredClone(input);
        return {
          summary: "The older work is complete.",
          usage: {
            promptTokens: 1_000,
            completionTokens: 100,
            totalTokens: 1_100,
          },
        };
      },
    });
    const messages: Message[] = [
      {
        ...messageIdentityForTest("user"),
        role: "user",
        content: "Old question",
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
        },
        content: [
          { type: "thinking", text: "private chain of thought" },
          { type: "text", text: "Old answer" },
        ],
      },
      {
        ...messageIdentityForTest("user"),
        role: "user",
        content: "x".repeat(9_000),
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "toolUse",
        content: [
          {
            type: "tool_call",
            id: "call-1",
            name: "read",
            args: { path: "large.txt" },
          },
        ],
      },
      {
        ...messageIdentityForTest("tool"),
        role: "tool",
        toolCallId: "call-1",
        toolName: "read",
        content: "model-visible result",
        result: {
          content: "structured host result",
        },
        isError: false,
      },
      {
        ...messageIdentityForTest("user"),
        role: "user",
        content: "Recent question",
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Recent answer" }],
      },
    ];

    const prepared = await manager.prepareForModel({ messages });

    expect(prepared.compaction).toMatchObject({
      reason: "threshold",
      coveredMessageCount: 5,
      compactedMessageCount: 5,
    });
    expect(prepared.context.messages).toHaveLength(3);
    expect(prepared.context.messages[0]).toMatchObject({
      role: "user",
      content: expect.stringContaining("The older work is complete."),
    });
    expect(prepared.context.messages.slice(1)).toEqual(messages.slice(5));

    expect(policyInput?.messages).toHaveLength(5);
    expect(policyInput?.messages[1]).toEqual({
      id: messages[1]!.id,
      provenance: { kind: "model_output" },
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Old answer" }],
    });
    expect(policyInput?.messages[4]).toEqual({
      id: messages[4]!.id,
      provenance: { kind: "tool_result" },
      role: "tool",
      toolCallId: "call-1",
      toolName: "read",
      content: "model-visible result",
      isError: false,
    });
    expect(JSON.stringify(policyInput?.messages)).not.toContain("private chain of thought");
    expect(JSON.stringify(policyInput?.messages)).not.toContain("structured host result");
    expect(policyInput?.prefix?.messages).toEqual(messages.slice(0, 5));
  });

  test("retains recent raw messages independently of fixed prompt overhead", async () => {
    let policyInput: CompactPolicyInput | undefined;
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: (input) => {
        policyInput = structuredClone(input);
        return { summary: "Earlier conversation." };
      },
    });
    const coveredRuntimeContext = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "e".repeat(1_500),
    });
    const recentRuntimeContext = createRuntimeContextMessage({
      source: "background-jobs",
      status: "active",
      content: "j".repeat(1_500),
    });
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "x".repeat(9_000) },
      coveredRuntimeContext,
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Old answer" }],
      },
      recentRuntimeContext,
      { ...messageIdentityForTest("user"), role: "user", content: "Recent question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Recent answer" }],
      },
    ];
    const context: ModelContext = {
      system: "s".repeat(1_500),
      tools: [
        {
          name: "read",
          description: "Read a file",
          parameters: Type.Object({
            path: Type.String({ description: "p".repeat(1_500) }),
          }),
        },
      ],
      messages,
    };

    const prepared = await manager.prepareForModel(context);

    expect(prepared.compaction).toMatchObject({
      reason: "threshold",
      coveredMessageCount: 3,
      compactedMessageCount: 3,
      estimatedAfterTokens: prepared.estimatedTokens,
    });
    expect(policyInput?.messages).toEqual([messages[0]!, messages[2]!]);
    expect(prepared.context.messages).toEqual([
      expect.objectContaining({ provenance: { kind: "context_summary" } }),
      coveredRuntimeContext,
      ...messages.slice(3),
    ]);
    expect(prepared.context.system).toBe(context.system);
    expect(prepared.context.tools).toEqual(context.tools);
    expect(prepared.estimatedTokens).toBe(estimateContextTokens(prepared.context));
    expect(prepared.estimatedTokens).toBeGreaterThan(manager.targetTokens);
    expect(prepared.estimatedTokens).toBeLessThan(manager.promptBudget);
    expect(prepared.context.maxOutputTokens).toBe(manager.maxOutputTokens);
  });

  test("uses the last safe boundary when an unfinished tail exceeds the target", async () => {
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: () => ({ summary: "Earlier conversation." }),
    });
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "x".repeat(9_000) },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Old answer" }],
      },
      { ...messageIdentityForTest("user"), role: "user", content: "y".repeat(1_500) },
    ];

    const prepared = await manager.prepareForModel({ messages });

    expect(prepared.compaction?.coveredMessageCount).toBe(2);
    expect(prepared.context.messages.slice(1)).toEqual(messages.slice(2));
    expect(prepared.estimatedTokens).toBeGreaterThan(manager.targetTokens);
    expect(prepared.estimatedTokens).toBeLessThan(manager.promptBudget);
  });

  test("keeps runtime context out of summaries and reprojects covered snapshots", async () => {
    let policyInput: CompactPolicyInput | undefined;
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      targetRatio: 0.55,
      compactPolicy: (input) => {
        policyInput = structuredClone(input);
        return { summary: "Earlier conversation." };
      },
    });
    const previousRuntimeContext = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "current date: 2026-08-21",
    });
    const runtimeContext = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "current date: 2026-08-22",
    });
    const messages: Message[] = [
      {
        ...messageIdentityForTest("user"),
        role: "user",
        content: "x".repeat(9_000),
      },
      previousRuntimeContext,
      runtimeContext,
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Old answer" }],
      },
      {
        ...messageIdentityForTest("user"),
        role: "user",
        content: "Recent question",
      },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Recent answer" }],
      },
    ];

    const prepared = await manager.prepareForModel({ messages });

    expect(prepared.compaction).toMatchObject({
      coveredMessageCount: 4,
      compactedMessageCount: 4,
    });
    expect(policyInput?.messages).toEqual([messages[0]!, messages[3]!]);
    expect(JSON.stringify(policyInput?.messages)).not.toContain("runtime_context");
    expect(policyInput?.prefix?.messages).toEqual(messages.slice(0, 4));
    expect(prepared.context.messages).toEqual([
      expect.objectContaining({
        role: "user",
        provenance: { kind: "context_summary" },
        content: expect.stringContaining("Earlier conversation."),
      }),
      runtimeContext,
      ...messages.slice(4),
    ]);

    const inactiveRuntimeContext = createRuntimeContextMessage({
      source: "environment",
      status: "inactive",
      content: "No environment context is active.",
    });
    const inactive = await manager.prepareForModel({
      messages: [...messages, inactiveRuntimeContext],
    });
    expect(inactive.context.messages).toEqual([
      expect.objectContaining({
        role: "user",
        provenance: { kind: "context_summary" },
        content: expect.stringContaining("Earlier conversation."),
      }),
      runtimeContext,
      ...messages.slice(4),
      inactiveRuntimeContext,
    ]);
  });

  test("retains every runtime context transition before compaction", async () => {
    const manager = new ContextManager({
      contextLimit: 128_000,
      maxOutputTokens: 16_000,
    });
    const dayOne = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "day one",
    });
    const dayTwo = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "day two",
    });
    const inactive = createRuntimeContextMessage({
      source: "environment",
      status: "inactive",
      content: "No environment context is active.",
    });
    const context = { messages: [dayOne, dayTwo, inactive] };

    const prepared = await manager.prepareForModel(context);
    expect(prepared.context.messages).toEqual([dayOne, dayTwo, inactive]);
  });

  test("defers threshold compaction when no complete turn is available", async () => {
    let policyCalls = 0;
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: () => {
        policyCalls += 1;
        return { summary: "unused" };
      },
    });
    const context = {
      messages: [
        {
          ...messageIdentityForTest("user"),
          role: "user" as const,
          content: "x".repeat(8_000),
        },
      ],
    };

    const prepared = await manager.prepareForModel(context);

    expect(prepared.compaction).toBeUndefined();
    expect(prepared.context.messages).toEqual(context.messages);
    expect(policyCalls).toBe(0);
    await expect(
      manager.prepareForModel(context, {
        forceCompaction: true,
      }),
    ).rejects.toThrow("Context cannot be compacted without splitting an incomplete turn.");
  });

  test("never cuts between a multi-tool call and its remaining results", async () => {
    let policyCalls = 0;
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: () => {
        policyCalls += 1;
        return { summary: "unused" };
      },
    });
    const context = {
      messages: [
        {
          ...messageIdentityForTest("user"),
          role: "user" as const,
          content: "x".repeat(8_000),
        },
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant" as const,
          stopReason: "toolUse" as const,
          content: [
            { type: "tool_call" as const, id: "call-1", name: "read", args: {} },
            { type: "tool_call" as const, id: "call-2", name: "read", args: {} },
          ],
        },
        {
          ...messageIdentityForTest("tool"),
          role: "tool" as const,
          toolCallId: "call-1",
          toolName: "read",
          content: "first result",
          isError: false,
        },
      ],
    };

    const prepared = await manager.prepareForModel(context);

    expect(prepared.compaction).toBeUndefined();
    expect(policyCalls).toBe(0);
  });
});

describe("ContextManager model projection", () => {
  test("estimates tool declarations without executable or output-schema metadata", () => {
    const parameters = Type.Object({ outputSchema: Type.String() });
    const tool = {
      name: "read",
      description: "Read a file.",
      parameters,
      outputSchema: Type.Object({ payload: Type.String({ description: "x".repeat(10_000) }) }),
      execution: { concurrency: "parallel" },
      execute: () => "data",
    } satisfies Tool<typeof parameters, string>;
    const declaration = { name: tool.name, description: tool.description, parameters };
    expect(estimateContextTokens({ messages: [], tools: [tool] })).toBe(
      estimateContextTokens({ messages: [], tools: [declaration] }),
    );
    expect(estimateContextTokens({ messages: [], tools: [tool] })).toBeGreaterThan(
      estimateContextTokens({
        messages: [],
        tools: [{ ...declaration, parameters: Type.Object({}) }],
      }),
    );
  });

  test.each([
    [undefined, 8_000],
    [16_000, 16_000],
    [40_000, 30_400],
    [1_000, 1_000],
  ])("bounds tool content with configured cap %s and effective budget %s", (cap, expected) => {
    const manager = new ContextManager({
      contextLimit: 128_000,
      maxOutputTokens: 8_192,
      maxToolContentTokens: cap,
    });
    const content = `${"A".repeat(120_000)}${"Z".repeat(30_000)}`;
    const limited = manager.limitToolContent(content);

    expect(manager.maxToolContentTokens).toBe(expected);
    expect(estimateTextTokens(limited)).toBeLessThanOrEqual(manager.maxToolContentTokens);
    expect(manager.maxToolContentBytes).toBe(expected * 3);
    expect(limited.startsWith("A")).toBe(true);
    expect(limited.endsWith("Z")).toBe(true);
    expect(limited).toContain("[Tool output truncated for model context]");

    const fork = manager.fork();
    expect(fork.maxToolContentTokens).toBe(expected);
    expect(fork.maxToolContentBytes).toBe(expected * 3);
    expect(fork.limitToolContent(content)).toBe(limited);
  });

  test("estimates user and tool image patches without counting persisted base64 bytes", () => {
    const createContext = (data: string): ModelContext => ({
      messages: [
        {
          ...messageIdentityForTest("user"),
          role: "user",
          content: "",
          images: [
            {
              mimeType: "image/png",
              data,
              width: 33,
              height: 65,
            },
          ],
        },
        {
          ...messageIdentityForTest("tool"),
          role: "tool",
          toolCallId: "call-view",
          toolName: "view_image",
          content: "Viewed image",
          images: [
            {
              mimeType: "image/png",
              data,
              width: 33,
              height: 65,
            },
          ],
          result: {},
          isError: false,
        },
      ],
    });

    expect(estimateContextTokens(createContext("small"))).toBe(47);
    expect(estimateContextTokens(createContext("x".repeat(100_000)))).toBe(47);
  });
});

describe("ContextManager usage anchors", () => {
  test("keeps a clean usage anchor when hosted tools inflate response input", async () => {
    let policyCalls = 0;
    const manager = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
      compactPolicy: () => {
        policyCalls += 1;
        return { summary: "unused" };
      },
    });
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Hello" },
    ];
    const cleanResponse: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      stopReason: "stop",
      usage: {
        promptTokens: 10_000,
        completionTokens: 10,
        totalTokens: 10_010,
      },
      content: [{ type: "text", text: "Hello back" }],
    };

    manager.recordAssistantUsage(cleanResponse, messages.length);
    messages.push(cleanResponse, {
      ...messageIdentityForTest("user"),
      role: "user",
      content: "Search for Kana",
    });

    const hostedResponse: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      stopReason: "stop",
      usage: {
        promptTokens: 90_000,
        completionTokens: 100,
        totalTokens: 90_100,
      },
      content: [
        {
          type: "hosted_tool",
          id: "search-1",
          name: "web_search",
          status: "completed",
          action: { type: "search", query: "Kana" },
        },
        { type: "text", text: "Search result" },
      ],
    };

    manager.recordAssistantUsage(hostedResponse, messages.length);
    messages.push(hostedResponse);

    const expectedAfterSearch =
      cleanResponse.usage!.promptTokens +
      estimateContextTokens({ messages: messages.slice(1) }) -
      8;
    expect(manager.estimateContextTokens({ messages })).toBe(expectedAfterSearch);
    expect(expectedAfterSearch).toBeLessThan(20_000);

    const prepared = await manager.prepareForModel({ messages });
    expect(prepared.compaction).toBeUndefined();
    expect(policyCalls).toBe(0);

    messages.push({ ...messageIdentityForTest("user"), role: "user", content: "Thanks" });
    const recalibratedResponse: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      stopReason: "stop",
      usage: {
        promptTokens: 12_000,
        completionTokens: 5,
        totalTokens: 12_005,
      },
      content: [{ type: "text", text: "You're welcome" }],
    };
    manager.recordAssistantUsage(recalibratedResponse, messages.length);
    messages.push(recalibratedResponse);

    expect(manager.estimateContextTokens({ messages })).toBe(
      recalibratedResponse.usage!.promptTokens +
        estimateContextTokens({ messages: [recalibratedResponse] }) -
        8,
    );
  });

  test("reuses the provider usage anchor when runtime context appends new state", async () => {
    const manager = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
    });
    const dayOne = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "current date: 2026-08-21",
    });
    const dayTwo = createRuntimeContextMessage({
      source: "environment",
      status: "active",
      content: "current date: 2026-08-22",
    });
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Hello" },
      dayOne,
    ];

    const firstResponse: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      stopReason: "stop",
      usage: {
        promptTokens: 10_000,
        completionTokens: 10,
        totalTokens: 10_010,
      },
      content: [{ type: "text", text: "Hi" }],
    };
    manager.recordAssistantUsage(firstResponse, messages.length);
    messages.push(firstResponse);

    const anchored = manager.estimateContextTokens({ messages });

    // Appending a runtime context transition is additive, so the provider
    // prompt-token anchor stays valid and only the newly appended message is
    // estimated instead of recomputing the whole prompt.
    messages.push(dayTwo);

    const next = manager.estimateContextTokens({ messages });
    expect(next).toBe(
      firstResponse.usage!.promptTokens +
        estimateContextTokens({ messages: messages.slice(2) }) -
        8,
    );
    expect(next).toBeGreaterThan(anchored);
  });

  test("reproduces the live estimate after rehydrating from persisted messages", () => {
    const live = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
    });
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Hello" },
    ];
    const response: AssistantMessage = {
      ...messageIdentityForTest("assistant"),
      role: "assistant",
      stopReason: "stop",
      usage: {
        promptTokens: 10_000,
        completionTokens: 10,
        totalTokens: 10_010,
      },
      content: [{ type: "text", text: "Hello back" }],
    };
    live.recordAssistantUsage(response, messages.length);
    messages.push(response);
    const liveEstimate = live.estimateContextTokens({ messages });

    // A resumed session restores the same messages but a fresh manager, so the
    // rehydrated anchor must yield the identical next-request estimate.
    const resumed = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
    });
    resumed.rehydrateUsageAnchor(messages);

    expect(resumed.estimateContextTokens({ messages })).toBe(liveEstimate);
    expect(resumed.estimateContextTokens({ messages })).toBe(
      response.usage!.promptTokens + estimateContextTokens({ messages: messages.slice(1) }) - 8,
    );
  });

  test("rehydrates an anchor only from assistant responses after the checkpoint", () => {
    const checkpoint: ContextCheckpoint = {
      id: "checkpoint-1",
      summary: "Earlier conversation.",
      coveredMessageCount: 2,
      createdAfterMessageCount: 2,
      compactedMessageCount: 2,
      reason: "threshold",
      beforeTokens: 20_000,
      estimatedAfterTokens: 1_000,
      createdAt: "2026-08-25T00:00:00.000Z",
    };
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 30_000,
          completionTokens: 10,
          totalTokens: 30_010,
        },
        content: [{ type: "text", text: "Old answer" }],
      },
      { ...messageIdentityForTest("user"), role: "user", content: "Resumed question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 12_000,
          completionTokens: 20,
          totalTokens: 12_020,
        },
        content: [{ type: "text", text: "Resumed answer" }],
      },
    ];
    const manager = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
      checkpoint,
    });

    manager.rehydrateUsageAnchor(messages);

    expect(manager.estimateContextTokens({ messages })).toBe(
      12_000 + estimateContextTokens({ messages: messages.slice(3) }) - 8,
    );
  });

  test("falls back to the local estimate when every anchor predates the checkpoint", () => {
    const checkpoint: ContextCheckpoint = {
      id: "checkpoint-1",
      summary: "Earlier conversation.",
      coveredMessageCount: 2,
      createdAfterMessageCount: 2,
      compactedMessageCount: 2,
      reason: "threshold",
      beforeTokens: 20_000,
      estimatedAfterTokens: 1_000,
      createdAt: "2026-08-25T00:00:00.000Z",
    };
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 30_000,
          completionTokens: 10,
          totalTokens: 30_010,
        },
        content: [{ type: "text", text: "Old answer" }],
      },
      { ...messageIdentityForTest("user"), role: "user", content: "Resumed question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Answer without provider usage" }],
      },
    ];
    const createManager = () =>
      new ContextManager({
        contextLimit: 100_000,
        maxOutputTokens: 10_000,
        checkpoint,
      });

    const plain = createManager();
    const hydrated = createManager();
    hydrated.rehydrateUsageAnchor(messages);

    const fallbackEstimate = plain.estimateContextTokens({ messages });
    expect(hydrated.estimateContextTokens({ messages })).toBe(fallbackEstimate);
    // The stale 30k-token pre-checkpoint anchor must not leak into the
    // post-checkpoint projection estimate.
    expect(fallbackEstimate).toBeLessThan(30_000);
  });

  test("never rehydrates an anchor from a hosted-tool response", () => {
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Search for Kana" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 90_000,
          completionTokens: 100,
          totalTokens: 90_100,
        },
        content: [
          {
            type: "hosted_tool",
            id: "search-1",
            name: "web_search",
            status: "completed",
            action: { type: "search", query: "Kana" },
          },
          { type: "text", text: "Search result" },
        ],
      },
    ];
    const manager = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
    });

    manager.rehydrateUsageAnchor(messages);

    expect(manager.estimateContextTokens({ messages })).toBe(estimateContextTokens({ messages }));
  });

  test("keeps a clean persisted anchor when a later hosted-tool response exists", () => {
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Hello" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 10_000,
          completionTokens: 10,
          totalTokens: 10_010,
        },
        content: [{ type: "text", text: "Hello back" }],
      },
      { ...messageIdentityForTest("user"), role: "user", content: "Search" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        usage: {
          promptTokens: 90_000,
          completionTokens: 100,
          totalTokens: 90_100,
        },
        content: [
          {
            type: "hosted_tool",
            id: "search-1",
            name: "web_search",
            status: "completed",
            action: { type: "search", query: "Kana" },
          },
          { type: "text", text: "Search result" },
        ],
      },
    ];
    const manager = new ContextManager({
      contextLimit: 100_000,
      maxOutputTokens: 10_000,
    });

    manager.rehydrateUsageAnchor(messages);

    expect(manager.estimateContextTokens({ messages })).toBe(
      10_000 + estimateContextTokens({ messages: messages.slice(1) }) - 8,
    );
  });
});

describe("ContextManager compaction rollback", () => {
  test("rejects compaction when the full projection leaves no output capacity", async () => {
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: () => ({ summary: "Earlier conversation." }),
    });

    await expect(
      manager.prepareForModel({
        system: "s".repeat(12_000),
        messages: [
          { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
          {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Old answer" }],
          },
          { ...messageIdentityForTest("user"), role: "user", content: "Recent question" },
        ],
      }),
    ).rejects.toMatchObject({
      name: "ContextCompactionError",
      cause: expect.objectContaining({
        message: expect.stringContaining("leaving no output capacity"),
      }),
    });
    expect(manager.checkpoint).toBeUndefined();
  });

  test("restores the previous checkpoint when summary generation fails", async () => {
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: () => {
        throw new TypeError("secret provider response");
      },
    });

    await expect(
      manager.prepareForModel({
        messages: [
          { ...messageIdentityForTest("user"), role: "user", content: "x".repeat(10_000) },
          {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "done" }],
          },
        ],
      }),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "ContextCompactionError",
        message: "Context compaction failed (TypeError).",
      }),
    );
    expect(manager.checkpoint).toBeUndefined();
  });
});

describe("model compaction policy", () => {
  test("omits image bytes when the model cannot read images", async () => {
    let capturedContext: ModelContext | undefined;
    const model: Model = {
      metadata: {
        ...MODEL_METADATA,
        supportsImageInput: false,
      },
      stream() {
        throw new Error("stream should not be called directly");
      },
      async generate(context) {
        capturedContext = structuredClone(context);
        return {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          stopReason: "stop",
          usage: {
            promptTokens: 200,
            completionTokens: 20,
            totalTokens: 220,
          },
          content: [
            { type: "thinking", text: "summary reasoning" },
            { type: "text", text: "Concise summary." },
          ],
        };
      },
    };
    const policy = createModelCompactPolicy(model);

    const result = await policy({
      previousSummary: "Previous state.",
      messages: [
        {
          ...messageIdentityForTest("user"),
          role: "user",
          content: "Inspect the attached image.",
          images: [
            {
              mimeType: "image/png",
              data: "private-image-bytes",
              width: 64,
              height: 32,
            },
          ],
        },
        {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [
            { type: "thinking", text: "hidden history" },
            { type: "text", text: "Visible history" },
          ],
        },
        {
          ...messageIdentityForTest("tool"),
          role: "tool",
          toolCallId: "call-1",
          toolName: "read",
          content: "visible tool content",
          images: [
            {
              mimeType: "image/jpeg",
              data: "private-tool-image-bytes",
              width: 16,
              height: 48,
            },
          ],
          result: { secret: "structured result" },
          isError: false,
        },
      ],
      maxSummaryTokens: 256,
      maxOutputTokens: 500,
    });

    expect(capturedContext?.tools).toBeUndefined();
    expect(capturedContext?.maxOutputTokens).toBe(500);
    expect(capturedContext?.imageInput).toBe(false);
    expect(capturedContext?.messages).toHaveLength(1);
    expect(JSON.stringify(capturedContext)).toContain("Previous state.");
    expect(JSON.stringify(capturedContext)).toContain("Visible history");
    expect(JSON.stringify(capturedContext)).toContain("visible tool content");
    const compactionRequest = capturedContext?.messages[0];
    expect(compactionRequest?.role).toBe("user");
    expect(compactionRequest?.role === "user" ? compactionRequest.content : "").toContain(
      '"contentOmitted":true',
    );
    expect(compactionRequest?.role === "user" ? compactionRequest.content : "").toContain(
      '"width":64',
    );
    expect(compactionRequest?.role === "user" ? compactionRequest.content : "").toContain(
      '"width":16',
    );
    expect(JSON.stringify(capturedContext)).not.toContain("private-image-bytes");
    expect(JSON.stringify(capturedContext)).not.toContain("private-tool-image-bytes");
    expect(JSON.stringify(capturedContext)).not.toContain("hidden history");
    expect(JSON.stringify(capturedContext)).not.toContain("structured result");
    expect(result).toEqual({
      summary: "Concise summary.",
      usage: {
        promptTokens: 200,
        completionTokens: 20,
        totalTokens: 220,
      },
    });
  });

  test("attaches images when the model and configuration support them", async () => {
    let capturedContext: ModelContext | undefined;
    const model: Model = {
      metadata: {
        ...MODEL_METADATA,
        supportsImageInput: true,
      },
      stream() {
        throw new Error("stream should not be called directly");
      },
      async generate(context) {
        capturedContext = structuredClone(context);
        return {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Visual summary." }],
        };
      },
    };
    const policy = createModelCompactPolicy(model, { imageInputEnabled: true });

    const result = await policy({
      messages: [
        {
          ...messageIdentityForTest("user"),
          role: "user",
          content: "Compare these images.",
          images: [
            {
              mimeType: "image/png",
              data: "first-image-bytes",
              width: 64,
              height: 32,
            },
          ],
        },
        {
          ...messageIdentityForTest("tool"),
          role: "tool",
          toolCallId: "call-view",
          toolName: "view_image",
          content: "Viewed another image.",
          images: [
            {
              mimeType: "image/jpeg",
              data: "second-image-bytes",
              width: 16,
              height: 48,
            },
          ],
          result: { path: "second.jpg" },
          isError: false,
        },
      ],
      maxSummaryTokens: 256,
      maxOutputTokens: 500,
    });

    expect(capturedContext?.imageInput).toBe(true);
    const compactionRequest = capturedContext?.messages[0];
    expect(compactionRequest?.role).toBe("user");
    if (compactionRequest?.role !== "user") {
      throw new Error("Expected a user compaction request.");
    }
    expect(compactionRequest.images).toEqual([
      {
        mimeType: "image/png",
        data: "first-image-bytes",
        width: 64,
        height: 32,
      },
      {
        mimeType: "image/jpeg",
        data: "second-image-bytes",
        width: 16,
        height: 48,
      },
    ]);
    expect(compactionRequest.content).toContain('"imageIndex":1');
    expect(compactionRequest.content).toContain('"imageIndex":2');
    expect(compactionRequest.content).not.toContain("contentOmitted");
    expect(compactionRequest.content).not.toContain("first-image-bytes");
    expect(compactionRequest.content).not.toContain("second-image-bytes");
    expect(result).toEqual({ summary: "Visual summary.", usage: undefined });
  });

  test("does not enable image input when the Agent compaction policy disables it", async () => {
    let capturedContext: ModelContext | undefined;
    const model: Model = {
      metadata: {
        ...MODEL_METADATA,
        supportsImageInput: true,
      },
      stream() {
        throw new Error("stream should not be called directly");
      },
      async generate(context) {
        capturedContext = structuredClone(context);
        return {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Text-only summary." }],
        };
      },
    };
    const policy = createModelCompactPolicy(model, { imageInputEnabled: false });

    await policy({
      messages: [
        {
          ...messageIdentityForTest("user"),
          role: "user",
          content: "Inspect this image.",
          images: [
            {
              mimeType: "image/png",
              data: "policy-image-bytes",
              width: 32,
              height: 16,
            },
          ],
        },
      ],
      maxSummaryTokens: 256,
      maxOutputTokens: 500,
    });

    expect(capturedContext?.imageInput).toBe(false);
    const compactionRequest = capturedContext?.messages[0];
    expect(compactionRequest?.role).toBe("user");
    if (compactionRequest?.role !== "user") {
      throw new Error("Expected a user compaction request.");
    }
    expect(compactionRequest.images).toBeUndefined();
    expect(compactionRequest.content).toContain('"contentOmitted":true');
    expect(compactionRequest.content).not.toContain("policy-image-bytes");
  });

  test("reuses the conversation prefix when available and retries tool calls in-prefix", async () => {
    const observedContexts: ModelContext[] = [];
    const tools = [
      {
        name: "read",
        description: "Read a file",
        parameters: Type.Object({ path: Type.String() }),
      },
    ];
    const model = new TestModel(
      (stream, context, attempt) => {
        observedContexts.push({ ...context, messages: [...context.messages] });
        if (attempt === 1) {
          const toolCallMessage: AssistantMessage = {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            stopReason: "toolUse",
            usage: { promptTokens: 500, completionTokens: 20, totalTokens: 520 },
            content: [{ type: "tool_call", id: "call-1", name: "read", args: { path: "a.ts" } }],
          };
          stream.push({ type: "start", snapshot: toolCallMessage });
          stream.end({
            type: "done",
            reason: "toolUse",
            message: toolCallMessage,
            usage: toolCallMessage.usage,
          });
          return;
        }
        emitTextMessage(stream, "Prefixed summary.", {
          usage: { promptTokens: 540, completionTokens: 30, totalTokens: 570 },
        });
      },
      { ...MODEL_METADATA, supportsHostedWebSearch: true, supportsImageInput: true },
    );
    const prefixMessages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Inspect a.ts" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Done inspecting." }],
      },
    ];
    const policy = createModelCompactPolicy(model, { imageInputEnabled: true });

    const result = await policy({
      messages: prefixMessages,
      prefix: {
        system: "Main system prompt",
        messages: prefixMessages,
        tools,
        webSearch: true,
        imageInput: true,
        parallelToolCalls: true,
        maxOutputTokens: 400,
      },
      maxSummaryTokens: 200,
      maxOutputTokens: 500,
    });

    expect(observedContexts).toHaveLength(2);
    expect(observedContexts[0]?.system).toBe("Main system prompt");
    expect(observedContexts[0]?.tools).toEqual(tools);
    expect(observedContexts[0]?.toolChoice).toBe("none");
    expect(observedContexts[0]?.webSearch).toBe(true);
    expect(observedContexts[0]?.parallelToolCalls).toBe(true);
    expect(observedContexts[0]?.imageInput).toBe(true);
    expect(observedContexts[0]?.maxOutputTokens).toBe(400);
    expect(observedContexts[0]?.messages.slice(0, 2)).toEqual(prefixMessages);
    expect(observedContexts[0]?.messages[2]).toMatchObject({
      role: "user",
      provenance: { kind: "compaction_request" },
    });
    expect(observedContexts[1]?.toolChoice).toBe("none");
    expect(observedContexts[1]?.messages.slice(0, 3)).toEqual([
      ...(observedContexts[0]?.messages ?? []),
    ]);
    expect(observedContexts[1]?.messages[4]).toMatchObject({
      role: "tool",
      toolCallId: "call-1",
      isError: true,
    });
    expect(result).toEqual({
      summary: "Prefixed summary.",
      usage: { promptTokens: 1_040, completionTokens: 50, totalTokens: 1_090 },
    });
  });

  test("falls back to standalone JSON compaction when prefixed compaction exceeds context window", async () => {
    const observedContexts: ModelContext[] = [];
    const model = new TestModel((stream, context, attempt) => {
      observedContexts.push({ ...context, messages: [...context.messages] });
      if (attempt === 1) {
        emitStreamError(stream, "error", new ContextWindowExceededError());
        return;
      }
      emitTextMessage(stream, "Fallback summary.");
    }, MODEL_METADATA);
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Old answer" }],
      },
    ];
    const policy = createModelCompactPolicy(model);

    const result = await policy({
      messages,
      prefix: {
        system: "Main system prompt",
        messages,
        tools: [{ name: "read", description: "Read", parameters: Type.Object({}) }],
        maxOutputTokens: 400,
      },
      maxSummaryTokens: 200,
      maxOutputTokens: 500,
    });

    expect(observedContexts).toHaveLength(2);
    expect(observedContexts[0]?.system).toBe("Main system prompt");
    expect(observedContexts[1]?.system).toContain("You compress earlier conversation history");
    expect(observedContexts[1]?.tools).toBeUndefined();
    expect(observedContexts[1]?.messages).toHaveLength(1);
    expect(result.summary).toBe("Fallback summary.");
  });

  test("skips prefixed compaction when remaining budget cannot fit the compaction prompt and summary", async () => {
    const observedContexts: ModelContext[] = [];
    const model = new TestModel((stream, context) => {
      observedContexts.push({ ...context, messages: [...context.messages] });
      emitTextMessage(stream, "Standalone summary.");
    }, MODEL_METADATA);
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Old answer" }],
      },
    ];
    const policy = createModelCompactPolicy(model);

    // Remaining budget exceeds maxSummaryTokens alone, but after subtracting
    // the appended compaction instruction prompt it leaves less than 200 tokens.
    const result = await policy({
      messages,
      prefix: {
        system: "Main system prompt",
        messages,
        maxOutputTokens: 250,
      },
      prefixRemainingBudget: 250,
      maxSummaryTokens: 200,
      maxOutputTokens: 500,
    });

    expect(observedContexts).toHaveLength(1);
    expect(observedContexts[0]?.system).toContain("You compress earlier conversation history");
    expect(observedContexts[0]?.tools).toBeUndefined();
    expect(observedContexts[0]?.maxOutputTokens).toBe(500);
    expect(result.summary).toBe("Standalone summary.");
  });

  test("falls back to standalone JSON compaction when prefixed compaction stops for length", async () => {
    const observedContexts: ModelContext[] = [];
    const model = new TestModel((stream, context, attempt) => {
      observedContexts.push({ ...context, messages: [...context.messages] });
      if (attempt === 1) {
        const truncated: AssistantMessage = {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          stopReason: "length",
          usage: { promptTokens: 400, completionTokens: 200, totalTokens: 600 },
          content: [{ type: "text", text: "Truncated summary" }],
        };
        stream.push({ type: "start", snapshot: truncated });
        stream.end({
          type: "done",
          reason: "length",
          message: truncated,
          usage: truncated.usage,
        });
        return;
      }
      emitTextMessage(stream, "Standalone fallback summary.", {
        usage: { promptTokens: 150, completionTokens: 40, totalTokens: 190 },
      });
    }, MODEL_METADATA);
    const messages: Message[] = [
      { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
      {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Old answer" }],
      },
    ];
    const policy = createModelCompactPolicy(model);

    const result = await policy({
      messages,
      prefix: {
        system: "Main system prompt",
        messages,
        maxOutputTokens: 400,
      },
      prefixRemainingBudget: 600,
      maxSummaryTokens: 200,
      maxOutputTokens: 500,
    });

    expect(observedContexts).toHaveLength(2);
    expect(observedContexts[0]?.system).toBe("Main system prompt");
    expect(observedContexts[0]?.toolChoice).toBe("none");
    expect(observedContexts[0]?.maxOutputTokens).toBeLessThan(500);
    expect(observedContexts[1]?.system).toContain("You compress earlier conversation history");
    expect(result).toEqual({
      summary: "Standalone fallback summary.",
      usage: { promptTokens: 550, completionTokens: 240, totalTokens: 790 },
    });
  });
});

describe("context-limit recovery", () => {
  test("forces one safe compaction and retries an empty failed request once", async () => {
    const model = new ContextLimitThenTextModel();
    const manager = new ContextManager({
      contextLimit: 4_000,
      maxOutputTokens: 500,
      compactPolicy: () => ({ summary: "Earlier exchange completed." }),
    });
    const events: string[] = [];

    const currentQuestion = {
      ...messageIdentityForTest("user"),
      role: "user" as const,
      content: "Current question",
    };
    const messages = await runTestLoop(
      {
        messages: [
          { ...messageIdentityForTest("user"), role: "user", content: "Old question" },
          {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Old answer" }],
          },
          currentQuestion,
        ],
      },
      {
        model,
        contextManager: manager,
      },
      (event) => {
        events.push(event.type);
      },
    );

    expect(model.contexts).toHaveLength(2);
    expect(model.contexts[0]?.messages).toHaveLength(3);
    expect(model.contexts[1]?.messages[0]).toMatchObject({
      role: "user",
      provenance: { kind: "context_summary" },
      content: expect.stringContaining("Earlier exchange completed."),
    });
    expect(model.contexts[1]?.messages[1]).toEqual(currentQuestion);
    expect(manager.compactions).toHaveLength(1);
    expect(manager.compactions[0]?.reason).toBe("provider_limit");
    expect(events.filter((event) => event === "context_compaction_start")).toHaveLength(1);
    expect(events.filter((event) => event === "context_compacted")).toHaveLength(1);
    expect(messages).toMatchObject([
      {
        role: "assistant",
        provenance: { kind: "model_output" },
        stopReason: "stop",
        content: [{ type: "text", text: "Recovered response" }],
      },
    ]);
    expect(messages[0]?.id).toBeDefined();
  });
});

class ContextLimitThenTextModel extends TestModel {
  constructor() {
    super((stream, _context, attempt) => {
      if (attempt === 1) {
        emitStreamError(stream, "error", new ContextWindowExceededError());
        return;
      }
      emitTextMessage(stream, "Recovered response");
    }, MODEL_METADATA);
  }
}
