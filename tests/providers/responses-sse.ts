export function responsesSse(
  events: Record<string, unknown>[],
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", ...extraHeaders },
  });
}

export function rateLimitEvent(): Record<string, unknown> {
  return {
    type: "error",
    error: {
      code: "rate_limit_exceeded",
      message: "Rate limit reached. Please try again in 50ms.",
    },
  };
}

export function overloadEvent(): Record<string, unknown> {
  return {
    type: "error",
    error: {
      type: "server_error",
      message: "Our servers are currently overloaded. Please try again later.",
    },
  };
}

export function assistantMessageItem(id = "msg-1"): Record<string, unknown> {
  return {
    type: "response.output_item.added",
    output_index: 0,
    item: { id, type: "message", role: "assistant", content: [] },
  };
}

export function hostedSearchItem(id = "search-1"): Record<string, unknown> {
  return {
    type: "response.output_item.added",
    output_index: 0,
    item: { id, type: "web_search_call", status: "in_progress" },
  };
}

export function completedTextEvents(text: string): Record<string, unknown>[] {
  return [
    assistantMessageItem(),
    { type: "response.output_text.delta", output_index: 0, delta: text },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "msg-1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    },
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [],
        usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
      },
    },
  ];
}
