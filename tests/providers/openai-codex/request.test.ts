import { describe, expect, test } from "bun:test";
import { OPENAI_CODEX_MODELS } from "../../../src/providers/openai-codex/metadata";
import { buildOpenAICodexRequest } from "../../../src/providers/openai-codex/request";
import { messageIdentityForTest } from "../../helpers/messages";
import { responsesRequestContract } from "../responses-request-contract";

const DEFAULT_DEVELOPER_MESSAGE = {
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text: "You are a helpful assistant." }],
};

describe("buildOpenAICodexRequest", () => {
  test.each(Object.keys(OPENAI_CODEX_MODELS))(
    "sends reusable instructions first for %s",
    (model) => {
      const request = buildOpenAICodexRequest(
        {
          system: "system",
          messages: [
            { ...messageIdentityForTest("user"), role: "user", content: "question" },
            {
              ...messageIdentityForTest("assistant"),
              role: "assistant",
              content: [{ type: "text", text: "answer" }],
            },
          ],
        },
        { provider: "openai-codex", model, credentialProvider: credentials() },
      );

      expect(request).not.toHaveProperty("instructions");
      expect(request.input).toEqual([
        { type: "message", role: "developer", content: [{ type: "input_text", text: "system" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "question" }] },
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "answer", annotations: [] }],
        },
      ]);
    },
  );

  test("replays pre-migration function calls through the kana namespace", () => {
    const request = buildOpenAICodexRequest(
      {
        messages: [
          {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "call-read",
                name: "read",
                args: { path: "README.md" },
                providerState: {
                  provider: "openai-codex",
                  value: {
                    id: "server-id",
                    type: "function_call",
                    call_id: "call-read",
                    name: "read",
                    arguments: '{"path":"README.md"}',
                  },
                },
              },
            ],
          },
        ],
      },
      { provider: "openai-codex", model: "gpt-5.6-luna", credentialProvider: credentials() },
    );
    expect(request.input).toEqual([
      DEFAULT_DEVELOPER_MESSAGE,
      {
        type: "function_call",
        call_id: "call-read",
        namespace: "kana",
        name: "read",
        arguments: '{"path":"README.md"}',
      },
    ]);
    expect(request).not.toHaveProperty("prompt_cache_key");
  });
  test("groups local tools in a namespace and preserves provider replay state", () => {
    const request = buildOpenAICodexRequest(
      {
        system: "system",
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "question",
          },
          {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            content: [
              {
                type: "thinking",
                text: "summary",
                providerState: {
                  provider: "openai-codex",
                  value: {
                    id: "reasoning-id",
                    type: "reasoning",
                    encrypted_content: "opaque",
                    summary: [{ type: "summary_text", text: "summary" }],
                  },
                },
              },
              {
                type: "hosted_tool",
                id: "web-search-id",
                name: "web_search",
                status: "completed",
                action: {
                  type: "search",
                  query: "current release",
                  queries: ["current release"],
                },
                providerState: {
                  provider: "openai-codex",
                  value: {
                    id: "web-search-id",
                    type: "web_search_call",
                    status: "completed",
                    action: {
                      type: "search",
                      query: "current release",
                      queries: ["current release"],
                    },
                  },
                },
              },
              { type: "text", text: "answer" },
            ],
          },
        ],
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
        webSearch: true,
        parallelToolCalls: false,
        maxOutputTokens: 12_345,
      },
      {
        provider: "openai-codex",
        model: "gpt-5.6-luna",
        sessionId: "a45c7acb-90ce-4d49-9a9f-65b706e9f0f7",
        credentialProvider: credentials(),
        reasoningEffort: "medium",
        reasoningSummary: "auto",
        maxOutputTokens: 32_768,
      },
    );

    expect(request).toMatchObject({
      model: "gpt-5.6-luna",
      store: false,
      stream: true,
      prompt_cache_key: "a45c7acb-90ce-4d49-9a9f-65b706e9f0f7",
      include: ["reasoning.encrypted_content"],
      reasoning: {
        effort: "medium",
        summary: "auto",
      },
      tool_choice: "auto",
      parallel_tool_calls: false,
      tools: [
        {
          type: "namespace",
          name: "kana",
          tools: [
            {
              type: "function",
              name: "read",
              description: "Read a file",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
          ],
        },
        { type: "web_search" },
      ],
    });
    expect(request).not.toHaveProperty("text");
    expect(request).not.toHaveProperty("max_output_tokens");
    expect(request.reasoning).not.toHaveProperty("context");
    expect(request.input).toEqual([
      { type: "message", role: "developer", content: [{ type: "input_text", text: "system" }] },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "question" }],
      },
      {
        type: "reasoning",
        encrypted_content: "opaque",
        summary: [{ type: "summary_text", text: "summary" }],
      },
      {
        id: "web-search-id",
        type: "web_search_call",
        status: "completed",
        action: {
          type: "search",
          query: "current release",
          queries: ["current release"],
        },
      },
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "answer", annotations: [] }],
      },
    ]);
  });

  test("omits only the hosted web search tool when disabled", () => {
    const request = buildOpenAICodexRequest(
      {
        messages: [],
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
        webSearch: false,
      },
      {
        provider: "openai-codex",
        model: "gpt-5.6-luna",
        credentialProvider: credentials(),
      },
    );

    expect(request).toMatchObject({
      input: [DEFAULT_DEVELOPER_MESSAGE],
      tools: [
        {
          type: "namespace",
          name: "kana",
          tools: [
            {
              type: "function",
              name: "read",
              description: "Read a file",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
          ],
        },
      ],
    });
    expect(request.tools).not.toContainEqual({ type: "web_search" });
    expect(request.input).not.toContainEqual({
      type: "additional_tools",
      role: "developer",
      tools: expect.anything(),
    });
  });
});

responsesRequestContract(
  "OpenAI Codex Responses shared input contract",
  (context) =>
    buildOpenAICodexRequest(context, {
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      credentialProvider: credentials(),
    }),
  "kana",
  [DEFAULT_DEVELOPER_MESSAGE],
);

function credentials() {
  return {
    async getCredentials() {
      return { accessToken: "access-token", accountId: "account-id" };
    },
    async refreshCredentials() {
      return { accessToken: "access-token", accountId: "account-id" };
    },
  };
}
