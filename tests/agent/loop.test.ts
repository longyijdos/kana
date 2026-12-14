import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { AssistantMessageBuilder } from "@/core";
import { ContextManager } from "../../src/agent/context-manager";
import type { AgentEvent } from "../../src/agent/events";
import { createRepeatedToolCallPolicy } from "../../src/agent/repeated-tool-call-policy";
import { estimateContextTokens } from "../../src/agent/token-estimate";
import type { ModelContext } from "../../src/core/context";
import type { AssistantMessage, Message } from "../../src/core/messages";
import type { Model, ModelMetadata } from "../../src/core/model";
import { AssistantEventStream } from "../../src/core/stream";
import type { Tool } from "../../src/tools/tool";
import { runTestLoop } from "../helpers/agent-loop";
import { messageIdentityForTest } from "../helpers/messages";

class ScriptedToolModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "scripted-tool",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };
  readonly contexts: ModelContext[] = [];

  constructor(
    private readonly toolArgs: unknown = { a: "2", b: 3 },
    private readonly toolTurnCount = 1,
  ) {}

  stream(context: ModelContext): AssistantEventStream {
    this.contexts.push({
      system: context.system,
      messages: structuredClone(context.messages),
      tools: context.tools?.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      parallelToolCalls: context.parallelToolCalls,
    });

    const stream = new AssistantEventStream();
    const callIndex = this.contexts.length;

    queueMicrotask(() => {
      if (callIndex <= this.toolTurnCount) {
        streamToolCallMessage(stream, this.toolArgs);
        return;
      }

      streamTextMessage(stream, "The result is 5.");
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class MultiToolCallModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "multi-tool-call",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: false,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };
  readonly contexts: ModelContext[] = [];

  stream(context: ModelContext): AssistantEventStream {
    this.contexts.push({
      system: context.system,
      messages: structuredClone(context.messages),
      tools: context.tools?.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      parallelToolCalls: context.parallelToolCalls,
    });
    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      streamMultipleToolCallMessage(stream);
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class ParallelToolCallModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "parallel-tool-call",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };
  readonly contexts: ModelContext[] = [];

  stream(context: ModelContext): AssistantEventStream {
    this.contexts.push({
      system: context.system,
      messages: structuredClone(context.messages),
      tools: context.tools?.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      parallelToolCalls: context.parallelToolCalls,
    });
    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      if (this.contexts.length === 1) {
        streamMultipleToolCallMessage(stream);
      } else {
        streamTextMessage(stream, "done");
      }
    });
    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class AbortedModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "aborted",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };

  stream(_context: ModelContext): AssistantEventStream {
    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      stream.error({
        type: "error",
        reason: "aborted",
        error: new Error("aborted"),
        snapshot: {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [
            {
              type: "text",
              text: "partial",
            },
          ],
        },
      });
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class InterruptedToolCallModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "interrupted-tool-call",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };

  constructor(
    private readonly reason: "aborted" | "error",
    private readonly rawArgs: string,
    private readonly text: string,
  ) {}

  stream(_context: ModelContext): AssistantEventStream {
    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      const message = new AssistantMessageBuilder();

      stream.push({
        type: "start",
        snapshot: message.snapshot(),
      });

      if (this.text) {
        message.add({ type: "text", text: this.text });
        stream.push({
          type: "text_start",
          contentIndex: 0,
          snapshot: message.snapshot(),
        });
      }
      message.add({
        type: "tool_call",
        id: "call_1",
        name: "edit",
        args: {
          path: "foo.ts",
          edits: [{ oldText: "before", newText: "after" }],
        },
        rawArgs: this.rawArgs,
      });

      stream.push({
        type: "toolcall_start",
        contentIndex: message.content.length - 1,
        snapshot: message.snapshot(),
      });
      stream.error({
        type: "error",
        reason: this.reason,
        error: new Error(this.reason),
        snapshot: message.snapshot(),
      });
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class AbortedHostedToolModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "aborted-hosted-tool",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: true,
    supportsImageInput: false,
  };

  stream(_context: ModelContext): AssistantEventStream {
    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      const message: AssistantMessage = {
        ...messageIdentityForTest("assistant"),
        role: "assistant",
        content: [
          {
            type: "hosted_tool",
            id: "search-1",
            name: "web_search",
            status: "in_progress",
          },
        ],
      };
      stream.push({
        type: "start",
        snapshot: { ...messageIdentityForTest("assistant"), role: "assistant", content: [] },
      });
      stream.push({
        type: "hosted_tool_start",
        contentIndex: 0,
        snapshot: message,
      });
      stream.error({
        type: "error",
        reason: "aborted",
        error: new Error("aborted"),
        snapshot: message,
      });
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class EmptyErrorModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "empty-error",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };

  stream(_context: ModelContext): AssistantEventStream {
    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      stream.error({
        type: "error",
        reason: "error",
        error: new Error("provider rejected the request"),
        snapshot: {
          ...messageIdentityForTest("assistant"),
          role: "assistant",
          content: [],
        },
      });
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

class LengthTruncatedToolModel implements Model {
  readonly metadata: ModelMetadata = {
    provider: "test",
    model: "length-truncated-tool",
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    supportsParallelToolCalls: true,
    protocol: null,
    supportsHostedWebSearch: false,
    supportsImageInput: false,
  };
  readonly contexts: ModelContext[] = [];

  stream(context: ModelContext): AssistantEventStream {
    this.contexts.push({
      system: context.system,
      messages: structuredClone(context.messages),
      tools: context.tools?.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      parallelToolCalls: context.parallelToolCalls,
    });

    const stream = new AssistantEventStream();

    queueMicrotask(() => {
      streamLengthTruncatedToolCallMessage(stream);
    });

    return stream;
  }

  generate(context: ModelContext): Promise<AssistantMessage> {
    return this.stream(context).result();
  }
}

const addParameters = Type.Object({
  a: Type.Number(),
  b: Type.Number(),
});

const addTool = {
  name: "add",
  description: "Add two numbers.",
  parameters: addParameters,
  execute: ({ a, b }) => ({
    content: String(a + b),
    result: a + b,
  }),
} satisfies Tool<typeof addParameters, number>;

describe("runAgentLoop configuration", () => {
  test("disables parallel tool calls when model metadata does not support them", async () => {
    const model = new MultiToolCallModel();

    await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "add both pairs" }],
        tools: [addTool],
      },
      {
        model,
        maxTurns: 1,
        parallelToolCalls: true,
      },
      () => {},
    );

    expect(model.contexts[0]?.parallelToolCalls).toBe(false);
  });
});

describe("runAgentLoop tool turns", () => {
  test("streams assistant turns and executes requested tools", async () => {
    const model = new ScriptedToolModel();
    const events: AgentEvent[] = [];

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add the numbers",
          },
        ],
        tools: [addTool],
      },
      {
        model,
        maxTurns: 3,
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant"]);
    expect(messages[1]).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      toolName: "add",
      content: "5",
      result: 5,
      isError: false,
    });
    expect(model.contexts).toHaveLength(2);
    expect(model.contexts[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: "5",
    });
    expect(events.some((event) => event.type === "tool_execution_start")).toBe(true);
    expect(
      events
        .filter((event) => event.type === "message_start" || event.type === "message_end")
        .every((event) => event.message.role === "assistant"),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "agent_end",
      reason: "stop",
    });
  });

  test("persists policy context after its tool result and before the next model request", async () => {
    const model = new ScriptedToolModel({ a: "2", b: 3 }, 2);
    const committedRoles: string[] = [];

    const messages = await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "keep adding" }],
        tools: [addTool],
      },
      {
        model,
        maxTurns: 3,
        toolResultPolicy: createRepeatedToolCallPolicy({ reminderThresholds: [2] }),
        onMessageCommitted: (message) => {
          committedRoles.push(message.role);
        },
      },
      () => {},
    );

    expect(committedRoles).toEqual(["assistant", "tool", "assistant", "tool", "user", "assistant"]);
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
    expect(messages[4]).toMatchObject({
      provenance: { kind: "tool_result_policy", source: "repeated_tool_call" },
    });
    expect(model.contexts[2]?.messages.at(-1)).toEqual(messages[4]);
  });

  test("executes tools from the same per-step snapshot advertised to the model", async () => {
    const model = new ScriptedToolModel();
    const refreshedTool = {
      ...addTool,
      name: "refreshed",
      description: "A tool available on the next model step.",
    } satisfies Tool<typeof addParameters, number>;
    let assemblyCalls = 0;

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add the numbers",
          },
        ],
      },
      {
        model,
        maxTurns: 3,
        assemblePrompt: async () => {
          assemblyCalls += 1;
          return {
            system: "stable",
            context: [],
            tools: assemblyCalls === 1 ? [addTool] : [refreshedTool],
          };
        },
      },
      () => {},
    );

    expect(messages[1]).toMatchObject({ role: "tool", toolName: "add", content: "5" });
    expect(model.contexts.map((context) => context.tools?.map((tool) => tool.name))).toEqual([
      ["add"],
      ["refreshed"],
    ]);
    expect(assemblyCalls).toBe(2);
  });

  test("publishes the next prompt estimate after each complete model/tool turn", async () => {
    const initialMessages = [
      {
        ...messageIdentityForTest("user"),
        role: "user" as const,
        content: "add the numbers",
      },
    ];
    const events: AgentEvent[] = [];
    const contextManager = new ContextManager({
      contextLimit: 128_000,
      maxOutputTokens: 16_000,
    });
    const messages = await runTestLoop(
      {
        messages: initialMessages,
        tools: [addTool],
      },
      {
        model: new ScriptedToolModel(),
        maxTurns: 2,
        contextManager,
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );
    const turnEnds = events.filter(
      (event): event is Extract<AgentEvent, { type: "turn_end" }> => event.type === "turn_end",
    );

    expect(turnEnds).toHaveLength(2);
    expect(turnEnds[0]?.toolResults).toHaveLength(1);
    expect(turnEnds[0]?.estimatedContextTokens).toBe(
      estimateContextTokens({
        messages: [...initialMessages, ...messages.slice(0, 2)],
        tools: [addTool],
      }),
    );
    expect(turnEnds[1]?.estimatedContextTokens).toBe(
      estimateContextTokens({
        messages: [...initialMessages, ...messages],
        tools: [addTool],
      }),
    );
  });

  test("commits the assistant tool call before execution and each result afterward", async () => {
    const operations: string[] = [];
    const orderedTool = {
      ...addTool,
      execute: (args: { a: number; b: number }) => {
        operations.push("execute");
        return {
          content: String(args.a + args.b),
          result: args.a + args.b,
        };
      },
    } satisfies Tool<typeof addParameters, number>;

    await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "add the numbers" }],
        tools: [orderedTool],
      },
      {
        model: new ScriptedToolModel(),
        maxTurns: 2,
        onMessageCommitted: (message) => {
          operations.push(`commit:${message.role}`);
        },
      },
      () => {},
    );

    expect(operations).toEqual(["commit:assistant", "execute", "commit:tool", "commit:assistant"]);
  });

  test("adds queued turn input after turn_end and continues without a tool call", async () => {
    const model = new ScriptedToolModel(undefined, 0);
    const events: AgentEvent[] = [];
    const turnInputs = [
      {
        ...messageIdentityForTest("user"),
        role: "user" as const,
        content: "Use the new direction.",
      },
    ];
    let consumed = false;

    const messages = await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "Start." }],
      },
      {
        model,
        maxTurns: 3,
        consumeTurnInputs: async () => {
          if (consumed) {
            return [];
          }
          consumed = true;
          return structuredClone(turnInputs);
        },
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(model.contexts).toHaveLength(2);
    expect(model.contexts[1]?.messages.at(-1)).toEqual(turnInputs[0]);
    expect(messages.map((message) => message.role)).toEqual(["assistant", "user", "assistant"]);
    expect(
      events
        .filter((event) =>
          ["turn_start", "turn_end", "turn_input", "agent_end"].includes(event.type),
        )
        .map((event) => event.type),
    ).toEqual(["turn_start", "turn_end", "turn_input", "turn_start", "turn_end", "agent_end"]);
  });

  test("leaves turn input untouched when the turn limit cannot start another turn", async () => {
    let consumeCount = 0;

    await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "Start." }],
      },
      {
        model: new ScriptedToolModel(undefined, 0),
        maxTurns: 1,
        consumeTurnInputs: async () => {
          consumeCount += 1;
          return [
            { ...messageIdentityForTest("user"), role: "user", content: "Do not consume this." },
          ];
        },
      },
      () => {},
    );

    expect(consumeCount).toBe(0);
  });

  test("caps model-visible tool content without truncating the structured result", async () => {
    const model = new ScriptedToolModel({ a: 2, b: 3 });
    const content = `${"A".repeat(48_000)}${"Z".repeat(12_000)}`;
    const result = {
      complete: content,
    };
    const largeAddTool = {
      ...addTool,
      execute: () => ({
        content,
        result,
      }),
    } satisfies Tool<typeof addParameters, typeof result>;
    const contextManager = new ContextManager({
      contextLimit: 128_000,
      maxOutputTokens: 8_192,
    });

    const messages = await runTestLoop(
      {
        messages: [
          { ...messageIdentityForTest("user"), role: "user", content: "Run the large tool" },
        ],
        tools: [largeAddTool],
      },
      {
        model,
        maxTurns: 2,
        contextManager,
      },
      () => {},
    );

    expect(messages.map((message) => message.role)).toEqual(["assistant", "tool", "assistant"]);
    const toolMessage = messages.find((message) => message.role === "tool");
    const limitedContentLength = toolMessage?.content.length;

    expect(toolMessage).toMatchObject({
      role: "tool",
      content: expect.stringContaining("[Tool output truncated for model context]"),
      result,
    });
    expect(limitedContentLength).toBe(24_000);
    expect(model.contexts[1]?.messages.at(-1)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("[Tool output truncated for model context]"),
      result,
    });
  });

  test("emits assistant and tool execution events in turn order", async () => {
    const events: AgentEvent[] = [];

    await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add the numbers",
          },
        ],
        tools: [addTool],
      },
      {
        model: new ScriptedToolModel(),
        maxTurns: 3,
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(formatEventSequence(events)).toEqual([
      "agent_start",
      "turn_start",
      "message_start",
      "message_update:toolcall_start",
      "message_update:toolcall_end",
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
      "turn_end",
      "turn_start",
      "message_start",
      "message_update:text_start",
      "message_update:text_delta",
      "message_update:text_end",
      "message_end",
      "turn_end",
      "agent_end",
    ]);
    expect(events.find((event) => event.type === "tool_execution_start")).toMatchObject({
      type: "tool_execution_start",
      toolCallId: "call_1",
      toolName: "add",
      args: {
        a: 2,
        b: 3,
      },
    });
  });

  test("keeps parallel completion live while committing results in model order", async () => {
    const model = new ParallelToolCallModel();
    const committedToolCallIds: string[] = [];
    const completedToolCallIds: string[] = [];
    const tool = {
      ...addTool,
      execution: {
        concurrency: "parallel",
      },
      execute: async ({ a, b }) => {
        await new Promise((resolve) => setTimeout(resolve, a === 1 ? 10 : 0));
        return {
          content: String(a + b),
          result: a + b,
        };
      },
    } satisfies Tool<typeof addParameters, number>;

    const messages = await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "add both pairs" }],
        tools: [tool],
      },
      {
        model,
        maxTurns: 2,
        onMessageCommitted: (message) => {
          if (message.role === "tool") {
            committedToolCallIds.push(message.toolCallId);
          }
        },
      },
      (event) => {
        if (event.type === "tool_execution_end") {
          completedToolCallIds.push(event.toolCallId);
        }
      },
    );

    expect(completedToolCallIds).toEqual(["call_2", "call_1"]);
    expect(committedToolCallIds).toEqual(["call_1", "call_2"]);
    expect(
      messages.filter((message) => message.role === "tool").map((message) => message.toolCallId),
    ).toEqual(["call_1", "call_2"]);
    expect(
      model.contexts[1]?.messages
        .filter((message) => message.role === "tool")
        .map((message) => message.toolCallId),
    ).toEqual(["call_1", "call_2"]);
  });

  test("turns invalid tool arguments into error tool results", async () => {
    const model = new ScriptedToolModel({
      a: 1,
    });

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add the numbers",
          },
        ],
        tools: [addTool],
      },
      {
        model,
        maxTurns: 2,
      },
      () => {},
    );

    const toolResult = messages[1];

    expect(toolResult).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      toolName: "add",
      isError: true,
    });
    expect(toolResult?.role).toBe("tool");
    if (toolResult?.role !== "tool") {
      throw new Error("Expected third message to be a tool result.");
    }
    expect(toolResult.content).toContain("Validation failed");
    expect(toolResult.result).toMatchObject({
      error: expect.stringContaining('Validation failed for tool "add"'),
    });
  });

  test("runs the before-tool hook before executing a tool call", async () => {
    const beforeCalls: unknown[] = [];
    let executed = false;

    const tool = {
      ...addTool,
      execute: ({ a, b }) => {
        executed = true;

        return {
          content: String(a + b),
          result: a + b,
        };
      },
    } satisfies Tool<typeof addParameters, number>;

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add the numbers",
          },
        ],
        tools: [tool],
      },
      {
        model: new ScriptedToolModel(),
        maxTurns: 2,
        beforeToolExecution: ({ args }) => {
          beforeCalls.push(args);

          return {
            type: "continue",
          };
        },
      },
      () => {},
    );

    expect(beforeCalls).toEqual([{ a: 2, b: 3 }]);
    expect(executed).toBe(true);
    expect(messages[1]).toMatchObject({
      role: "tool",
      content: "5",
      isError: false,
    });
  });
});

describe("runAgentLoop cancellation", () => {
  test("cancels a tool call without executing it or continuing the loop", async () => {
    const model = new ScriptedToolModel();
    const events: AgentEvent[] = [];
    let executed = false;

    const tool = {
      ...addTool,
      execute: () => {
        executed = true;

        return {
          content: "unexpected",
          result: "unexpected",
        };
      },
    } satisfies Tool<typeof addParameters, string>;

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add the numbers",
          },
        ],
        tools: [tool],
      },
      {
        model,
        maxTurns: 3,
        beforeToolExecution: () => ({
          type: "cancel",
          abortRun: true,
          message: "Tool call rejected by user.",
        }),
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(executed).toBe(false);
    expect(model.contexts).toHaveLength(1);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      toolName: "add",
      content: "Tool call rejected by user.",
      isError: true,
      result: {
        cancelled: true,
      },
    });
    expect(events.some((event) => event.type === "tool_execution_start")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "agent_end",
      reason: "aborted",
    });
  });

  test("adds cancelled results for remaining tool calls when aborting a run", async () => {
    const beforeToolCallIds: string[] = [];
    const events: AgentEvent[] = [];
    let executeCount = 0;

    const tool = {
      ...addTool,
      execute: ({ a, b }) => {
        executeCount += 1;

        return {
          content: String(a + b),
          result: a + b,
        };
      },
    } satisfies Tool<typeof addParameters, number>;

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "add both numbers",
          },
        ],
        tools: [tool],
      },
      {
        model: new MultiToolCallModel(),
        maxTurns: 2,
        beforeToolExecution: ({ toolCall }) => {
          beforeToolCallIds.push(toolCall.id);

          return {
            type: "cancel",
            abortRun: true,
            message: "Tool call rejected by user.",
          };
        },
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(executeCount).toBe(0);
    expect(beforeToolCallIds).toEqual(["call_1"]);
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      toolName: "add",
      content: "Tool call rejected by user.",
      isError: true,
      result: {
        cancelled: true,
      },
    });
    expect(messages[2]).toMatchObject({
      role: "tool",
      toolCallId: "call_2",
      toolName: "add",
      content: "Tool call cancelled because the run was aborted.",
      isError: true,
      result: {
        cancelled: true,
      },
    });
    expect(
      events.find((event) => event.type === "tool_execution_end" && event.toolCallId === "call_2"),
    ).toMatchObject({
      type: "tool_execution_end",
      toolCallId: "call_2",
      isError: true,
      result: {
        cancelled: true,
      },
    });
  });
});

describe("runAgentLoop limits", () => {
  test("runs without a turn limit when maxTurns is -1", async () => {
    const model = new ScriptedToolModel({ a: 2, b: 3 }, 10);

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "keep using tools",
          },
        ],
        tools: [addTool],
      },
      {
        model,
        maxTurns: -1,
      },
      () => {},
    );

    expect(model.contexts).toHaveLength(11);
    expect(messages).toHaveLength(21);
    expect(messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "stop",
    });
  });

  test("reports turn_limit when the final allowed turn still requests tools", async () => {
    const model = new ScriptedToolModel({ a: 2, b: 3 }, 3);
    const events: AgentEvent[] = [];

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "keep using tools",
          },
        ],
        tools: [addTool],
      },
      {
        model,
        maxTurns: 2,
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(model.contexts).toHaveLength(2);
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(events.at(-1)).toEqual({
      type: "agent_end",
      reason: "turn_limit",
      messages,
    });
  });

  test("does not execute tool calls from length-truncated assistant turns", async () => {
    const model = new LengthTruncatedToolModel();
    const events: AgentEvent[] = [];

    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "write a long file",
          },
        ],
        tools: [addTool],
      },
      {
        model,
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      stopReason: "length",
    });
    expect(events.some((event) => event.type === "tool_execution_start")).toBe(false);
    expect(model.contexts).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "agent_end",
      reason: "length",
    });
  });
});

describe("runAgentLoop error recovery", () => {
  test("records aborted assistant turns on the final message", async () => {
    const events: AgentEvent[] = [];
    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "hi",
          },
        ],
      },
      {
        model: new AbortedModel(),
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      stopReason: "aborted",
      content: [
        {
          type: "text",
          text: "partial",
        },
      ],
    });
    expect(events.at(-1)).toMatchObject({
      type: "agent_end",
      reason: "aborted",
    });
  });

  test("reports provider errors without persisting empty assistant messages", async () => {
    const events: AgentEvent[] = [];
    const messages = await runTestLoop(
      {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "hi",
          },
        ],
      },
      {
        model: new EmptyErrorModel(),
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    expect(messages).toEqual([]);
    expect(events.at(-1)).toMatchObject({
      type: "agent_end",
      reason: "error",
      messages: [],
      errorMessage: "provider rejected the request",
    });
  });

  for (const reason of ["aborted", "error"] as const) {
    for (const rawArgs of ["", '{"path":"foo.ts"', '{"path":"foo.ts"}']) {
      for (const text of ["", "I will check the file."]) {
        test(`does not commit or replay unexecuted calls after ${reason}: ${JSON.stringify({ rawArgs, text })}`, async () => {
          const events: AgentEvent[] = [];
          const committed: Message[] = [];
          const messages = await runTestLoop(
            {
              messages: [
                {
                  ...messageIdentityForTest("user"),
                  role: "user",
                  content: "edit the file",
                },
              ],
              tools: [addTool],
            },
            {
              model: new InterruptedToolCallModel(reason, rawArgs, text),
              onMessageCommitted: (message) => {
                expect(message.role).toBe("assistant");
                committed.push(message);
              },
            },
            (event) => {
              events.push(structuredClone(event));
            },
          );

          if (text) {
            expect(messages).toMatchObject([
              { role: "assistant", stopReason: reason, content: [{ type: "text", text }] },
            ]);
            expect((messages[0] as AssistantMessage).content).toHaveLength(1);
          } else {
            expect(messages).toEqual([]);
          }
          expect(committed).toEqual(messages);
          expect(events.some((event) => event.type === "message_update")).toBe(true);
          expect(events.some((event) => event.type === "tool_execution_start")).toBe(false);
          expect(events.at(-1)).toMatchObject({ type: "agent_end", reason, messages });

          const nextModel = new ScriptedToolModel(undefined, 0);
          await runTestLoop({ messages }, { model: nextModel }, () => {});
          expect(nextModel.contexts[0]?.messages).toEqual(messages);
        });
      }
    }
  }

  test("publishes and persists aborted hosted tools with a cancelled semantic status", async () => {
    const events: AgentEvent[] = [];
    const messages = await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "search the web" }],
      },
      {
        model: new AbortedHostedToolModel(),
      },
      (event) => {
        events.push(structuredClone(event));
      },
    );

    const messageEnd = events.find(
      (event): event is Extract<AgentEvent, { type: "message_end" }> =>
        event.type === "message_end",
    );
    expect(messageEnd).toMatchObject({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "aborted",
        content: [
          {
            type: "hosted_tool",
            id: "search-1",
            name: "web_search",
            status: "cancelled",
          },
        ],
      },
    });
    expect(messages).toEqual(messageEnd ? [messageEnd.message] : []);
  });

  test("forwards provider retry_start and retry_end events to agent listeners", async () => {
    const model: Model = {
      metadata: {
        provider: "test",
        model: "retry-probe",
        contextWindow: 128_000,
        maxOutputTokens: 16_000,
        supportsParallelToolCalls: false,
        protocol: null,
        supportsHostedWebSearch: false,
        supportsImageInput: false,
      },
      stream(): AssistantEventStream {
        const stream = new AssistantEventStream();
        queueMicrotask(() => {
          stream.push({
            type: "retry_start",
            retry: {
              attempt: 1,
              maxRetries: 3,
              delayMs: 2_000,
              reason: "Rate limited (429)",
            },
          });
          stream.push({ type: "retry_end", attempt: 1 });
          streamTextMessage(stream, "Recovered.");
        });
        return stream;
      },
      generate(context: ModelContext): Promise<AssistantMessage> {
        return this.stream(context).result();
      },
    };

    const events: AgentEvent[] = [];
    await runTestLoop(
      {
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "hello" }],
      },
      { model },
      (event) => {
        events.push(structuredClone(event));
      },
    );
    expect(events).toContainEqual({
      type: "model_retry_start",
      attempt: 1,
      maxRetries: 3,
      delayMs: 2_000,
      reason: "Rate limited (429)",
    });
    expect(events).toContainEqual({
      type: "model_retry_end",
      attempt: 1,
    });
  });
});

function formatEventSequence(events: AgentEvent[]): string[] {
  return events.map((event) =>
    event.type === "message_update"
      ? `message_update:${event.assistantMessageEvent.type}`
      : event.type,
  );
}

function streamToolCallMessage(stream: AssistantEventStream, args: unknown): void {
  const message = new AssistantMessageBuilder();

  stream.push({
    type: "start",
    snapshot: message.snapshot(),
  });

  const toolCall = {
    type: "tool_call",
    id: "call_1",
    name: "add",
    args,
    rawArgs: JSON.stringify(args),
  } as const;

  message.add(toolCall);

  stream.push({
    type: "toolcall_start",
    contentIndex: 0,
    snapshot: message.snapshot(),
  });
  stream.push({
    type: "toolcall_end",
    contentIndex: 0,
    toolCall,
    snapshot: message.snapshot(),
  });
  stream.end({
    type: "done",
    reason: "toolUse",
    message: message.snapshot(),
  });
}

function streamMultipleToolCallMessage(stream: AssistantEventStream): void {
  const message = new AssistantMessageBuilder();

  stream.push({
    type: "start",
    snapshot: message.snapshot(),
  });

  const toolCalls = [
    {
      type: "tool_call",
      id: "call_1",
      name: "add",
      args: { a: 1, b: 2 },
      rawArgs: '{"a":1,"b":2}',
    },
    {
      type: "tool_call",
      id: "call_2",
      name: "add",
      args: { a: 3, b: 4 },
      rawArgs: '{"a":3,"b":4}',
    },
  ] as const;

  for (const [index, toolCall] of toolCalls.entries()) {
    message.add(toolCall);

    stream.push({
      type: "toolcall_start",
      contentIndex: index,
      snapshot: message.snapshot(),
    });
    stream.push({
      type: "toolcall_end",
      contentIndex: index,
      toolCall,
      snapshot: message.snapshot(),
    });
  }

  stream.end({
    type: "done",
    reason: "toolUse",
    message: message.snapshot(),
  });
}

function streamLengthTruncatedToolCallMessage(stream: AssistantEventStream): void {
  const message = new AssistantMessageBuilder();

  stream.push({
    type: "start",
    snapshot: message.snapshot(),
  });

  message.add({
    type: "tool_call",
    id: "call_1",
    name: "add",
    args: undefined,
    rawArgs: '{"a":',
  });

  stream.push({
    type: "toolcall_start",
    contentIndex: 0,
    snapshot: message.snapshot(),
  });
  stream.push({
    type: "toolcall_delta",
    contentIndex: 0,
    delta: '{"a":',
    snapshot: message.snapshot(),
  });
  stream.end({
    type: "done",
    reason: "length",
    message: message.snapshot(),
  });
}

function streamTextMessage(stream: AssistantEventStream, text: string): void {
  const message = new AssistantMessageBuilder();

  stream.push({
    type: "start",
    snapshot: message.snapshot(),
  });

  message.add({
    type: "text",
    text,
  });

  stream.push({
    type: "text_start",
    contentIndex: 0,
    snapshot: message.snapshot(),
  });
  stream.push({
    type: "text_delta",
    contentIndex: 0,
    delta: text,
    snapshot: message.snapshot(),
  });
  stream.push({
    type: "text_end",
    contentIndex: 0,
    content: text,
    snapshot: message.snapshot(),
  });
  stream.end({
    type: "done",
    reason: "stop",
    message: message.snapshot(),
  });
}
