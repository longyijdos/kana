import { describe, expect, test } from "bun:test";
import type { ModelContext } from "../../src/core";
import { messageIdentityForTest } from "../helpers/messages";

type BuildResponsesRequest = (context: ModelContext) => Record<string, unknown>;

export function responsesRequestContract(
  label: string,
  buildRequest: BuildResponsesRequest,
  functionNamespace?: string,
  inputPrefix: readonly unknown[] = [],
): void {
  describe(label, () => {
    test("encodes enabled and disabled user image attachments", () => {
      const context: ModelContext = {
        messages: [
          {
            ...messageIdentityForTest("user"),
            role: "user",
            content: "Inspect this.",
            images: [
              {
                mimeType: "image/jpeg",
                data: "private-image-bytes",
                width: 32,
                height: 16,
              },
            ],
          },
        ],
      };

      const enabled = buildRequest({ ...context, imageInput: true });
      const disabled = buildRequest({ ...context, imageInput: false });

      expect(enabled.input).toEqual([
        ...inputPrefix,
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Inspect this." },
            {
              type: "input_image",
              image_url: "data:image/jpeg;base64,private-image-bytes",
            },
          ],
        },
      ]);
      expect(disabled.input).toEqual([
        ...inputPrefix,
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Inspect this." },
            {
              type: "input_text",
              text: "[1 image attachment(s) omitted because image input is disabled.]",
            },
          ],
        },
      ]);
      expect(JSON.stringify(disabled)).not.toContain("private-image-bytes");
    });

    test("encodes enabled and disabled tool image observations", () => {
      const context: ModelContext = {
        messages: [
          {
            ...messageIdentityForTest("assistant"),
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "call-view",
                name: "view_image",
                args: { path: "screen.png" },
              },
            ],
          },
          {
            ...messageIdentityForTest("tool"),
            role: "tool",
            toolCallId: "call-view",
            toolName: "view_image",
            content: "Viewed screen.png",
            images: [
              {
                mimeType: "image/png",
                data: "tool-image-bytes",
                width: 32,
                height: 16,
              },
            ],
            isError: false,
          },
        ],
      };

      const enabled = buildRequest({ ...context, imageInput: true });
      const disabled = buildRequest({ ...context, imageInput: false });

      expect(enabled.input).toEqual([
        ...inputPrefix,
        {
          type: "function_call",
          call_id: "call-view",
          name: "view_image",
          arguments: '{"path":"screen.png"}',
          ...(functionNamespace === undefined ? {} : { namespace: functionNamespace }),
        },
        {
          type: "function_call_output",
          call_id: "call-view",
          output: [
            { type: "input_text", text: "Viewed screen.png" },
            { type: "input_image", image_url: "data:image/png;base64,tool-image-bytes" },
          ],
        },
      ]);
      expect(disabled.input).toEqual([
        ...inputPrefix,
        {
          type: "function_call",
          call_id: "call-view",
          name: "view_image",
          arguments: '{"path":"screen.png"}',
          ...(functionNamespace === undefined ? {} : { namespace: functionNamespace }),
        },
        {
          type: "function_call_output",
          call_id: "call-view",
          output:
            "Viewed screen.png\n\n[1 tool image observation(s) omitted because image input is disabled.]",
        },
      ]);
      expect(JSON.stringify(disabled)).not.toContain("tool-image-bytes");
    });

    test("forwards toolChoice 'none' without altering serialized tools or hosted web search", () => {
      const baseContext: ModelContext = {
        system: "system",
        messages: [{ ...messageIdentityForTest("user"), role: "user", content: "question" }],
        tools: [
          {
            name: "read",
            description: "Read a file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
        webSearch: true,
      };

      const autoRequest = buildRequest(baseContext);
      const disabledRequest = buildRequest({ ...baseContext, toolChoice: "none" });

      expect(autoRequest.tool_choice).toBe("auto");
      expect(disabledRequest.tool_choice).toBe("none");
      expect(disabledRequest.tools).toEqual(autoRequest.tools);
    });
  });
}
