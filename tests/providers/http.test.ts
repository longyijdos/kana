import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  boundProviderHttpErrorBody,
  createProviderRequestSignal,
  fetchWithRetries,
  isProviderInactivityTimeout,
  MAX_PROVIDER_HTTP_ERROR_BODY_LENGTH,
  ProviderHttpError,
} from "../../src/providers/http";
import type { ProviderRetryDetails } from "../../src/providers/lifecycle";
import { formatProviderRetryReason } from "../../src/providers/run";

describe("shared provider HTTP primitives", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test("marks inactivity timeout without treating an upstream abort as timeout", () => {
    jest.useFakeTimers();
    const timed = createProviderRequestSignal({
      timeoutMs: 100,
      timeoutMessage: "provider timed out",
    });

    jest.advanceTimersByTime(100);

    expect(timed.signal?.aborted).toBe(true);
    expect(timed.signal?.reason).toEqual(new Error("provider timed out"));
    expect(isProviderInactivityTimeout(timed.signal?.reason)).toBe(true);
    timed.dispose();

    const upstream = new AbortController();
    const combined = createProviderRequestSignal({
      timeoutMs: 100,
      signal: upstream.signal,
      timeoutMessage: "must not replace cancellation",
    });
    const reason = new Error("cancelled by caller");
    upstream.abort(reason);
    jest.advanceTimersByTime(100);

    expect(combined.signal?.reason).toBe(reason);
    expect(isProviderInactivityTimeout(combined.signal?.reason)).toBe(false);
    combined.dispose();
  });

  test("bounds retained HTTP error bodies", () => {
    const bounded = boundProviderHttpErrorBody(
      `${"x".repeat(MAX_PROVIDER_HTTP_ERROR_BODY_LENGTH)}secret-tail`,
    );

    expect(bounded).toHaveLength(MAX_PROVIDER_HTTP_ERROR_BODY_LENGTH + 1);
    expect(bounded.endsWith("…")).toBe(true);
    expect(bounded).not.toContain("secret-tail");
  });

  test("measures timeout as inactivity instead of total duration", () => {
    jest.useFakeTimers();
    const requestSignal = createProviderRequestSignal({
      timeoutMs: 100,
      timeoutMessage: "provider timed out",
    });

    jest.advanceTimersByTime(90);
    requestSignal.refresh();
    jest.advanceTimersByTime(90);
    expect(requestSignal.signal?.aborted).toBe(false);

    jest.advanceTimersByTime(10);
    expect(requestSignal.signal?.aborted).toBe(true);
    requestSignal.dispose();
  });

  test("retries retryable HTTP responses and honors Retry-After", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requestCount += 1;
        return requestCount === 1
          ? new Response("busy\ninternal proxy details", {
              status: 429,
              headers: { "retry-after": "0" },
            })
          : new Response("ok");
      },
    });

    try {
      const retries: ProviderRetryDetails[] = [];
      const retryEnds: number[] = [];
      const response = await fetchWithRetries(
        `http://127.0.0.1:${server.port}`,
        {},
        {
          label: "Test",
          maxRetries: 1,
          onRetry: (details) => retries.push(details),
          onRetryEnd: (attempt) => retryEnds.push(attempt),
        },
      );

      expect(await response.text()).toBe("ok");
      expect(requestCount).toBe(2);
      expect(retryEnds).toEqual([1]);
      expect(retries).toMatchObject([
        {
          attempt: 1,
          delayMs: 0,
          errorCode: "PROVIDER_HTTP_ERROR",
          error: expect.objectContaining({
            message: expect.stringMatching(/: busy internal proxy details$/),
          }),
          httpStatus: 429,
        },
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("does not retry after the caller aborts with a non-DOM reason", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled by caller");
    controller.abort(reason);
    const retries: unknown[] = [];

    const error = await fetchWithRetries(
      "http://127.0.0.1:1",
      { signal: controller.signal },
      { label: "Test", maxRetries: 2, onRetry: (details) => retries.push(details) },
    ).catch((caught) => caught);

    expect(error).toBe(reason);
    expect(retries).toMatchObject([]);
  });

  test("retries a 401 once with refreshed credentials before failing", async () => {
    const authorizations: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const authorization = request.headers.get("authorization") ?? "";
        authorizations.push(authorization);
        return authorization === "Bearer fresh"
          ? new Response("ok")
          : new Response("expired", { status: 401 });
      },
    });

    try {
      const response = await fetchWithRetries(
        `http://127.0.0.1:${server.port}`,
        { headers: { authorization: "Bearer stale" } },
        {
          label: "Test",
          maxRetries: 0,
          refreshOn401: async () => ({ headers: { authorization: "Bearer fresh" } }),
        },
      );

      expect(await response.text()).toBe("ok");
      expect(authorizations).toEqual(["Bearer stale", "Bearer fresh"]);
    } finally {
      server.stop(true);
    }
  });

  test.each([
    ["text/html", "upstream connection refused"],
    [
      "text/html",
      "<html><head><title>502</title></head><body>upstream connection refused<script>details()</script></body></html>",
    ],
    [undefined, "upstream connection refused"],
  ] satisfies [string | undefined, string][])(
    "keeps the proxy error detail with content type %s",
    (contentType, body) => {
      const error = new ProviderHttpError(
        "Custom API",
        502,
        "Bad Gateway",
        body,
        undefined,
        undefined,
        contentType,
      );
      expect(error.message).toBe(
        "Custom API request failed with 502 Bad Gateway: upstream connection refused",
      );
    },
  );

  test("falls back to a body preview for JSON without a message and malformed JSON", () => {
    for (const body of [
      '{\n  "error": {\n    "details": "Connection refused by upstream"\n  }\n}',
      '{\n  "error": { "details": "Connection refused by upstream"',
    ]) {
      const error = new ProviderHttpError(
        "Custom API",
        502,
        "Bad Gateway",
        body,
        undefined,
        undefined,
        "application/json",
      );
      expect(error.message).toContain("Connection refused by upstream");
      expect(error.message).not.toContain("\n");
    }
  });

  test("reads provider error codes and bounds the retained body", () => {
    const error = new ProviderHttpError(
      "Test API",
      400,
      "Bad Request",
      JSON.stringify({
        error: { code: "bad_param", param: "model", message: "Unknown model" },
        context: "do not log this field",
      }),
      "req_1",
      (code) => (code ? ` Hint for ${code}.` : ""),
    );

    expect(error.providerCode).toBe("bad_param");
    expect(error.providerParam).toBe("model");
    expect(error.message).toContain("Unknown model");
    expect(error.message).not.toContain("do not log this field");
    expect(error.message).toEndWith(" Hint for bad_param. Request ID: req_1.");

    const long = new ProviderHttpError(
      "Test API",
      500,
      "Internal Server Error",
      `${"x".repeat(MAX_PROVIDER_HTTP_ERROR_BODY_LENGTH)}secret-tail`,
    );
    expect(long.body).not.toContain("secret-tail");
    expect(long.message).toEndWith(`: ${"x".repeat(512)}…`);
  });

  test("formats short retry reasons without exposing raw error bodies", () => {
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_HTTP_ERROR", httpStatus: 429 })).toBe(
      "Rate limited (429)",
    );
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_HTTP_ERROR", httpStatus: 503 })).toBe(
      "Service unavailable (503)",
    );
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_HTTP_ERROR", httpStatus: 500 })).toBe(
      "Server error (500)",
    );
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_NETWORK_ERROR" })).toBe(
      "Connection error",
    );
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_NETWORK_ERROR", timedOut: true })).toBe(
      "Connection timed out",
    );
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_INACTIVITY_TIMEOUT" })).toBe(
      "Connection timed out",
    );
    expect(formatProviderRetryReason({ errorCode: "PROVIDER_STREAM_TRANSIENT_ERROR" })).toBe(
      "Stream interrupted",
    );
  });

  test("retries per-attempt inactivity timeouts with a fresh signal and stops on user abort", async () => {
    jest.useFakeTimers();
    const requestSignal = createProviderRequestSignal({
      timeoutMs: 50,
      timeoutMessage: "attempt timed out",
    });
    const retries: ProviderRetryDetails[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    let attempts = 0;
    let markRetryScheduled: (() => void) | undefined;
    const retryScheduled = new Promise<void>((resolve) => {
      markRetryScheduled = resolve;
    });

    const responsePromise = fetchWithRetries(
      "https://example.invalid/v1/chat/completions",
      { method: "POST" },
      {
        label: "Test",
        maxRetries: 2,
        requestSignal,
        onRetry: (details) => {
          retries.push(details);
          markRetryScheduled?.();
        },
        fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
          attempts += 1;
          signals.push(init?.signal ?? undefined);
          if (attempts === 1) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
                { once: true },
              );
            });
          }
          return Promise.resolve(new Response("ok"));
        }) as unknown as typeof globalThis.fetch,
      },
    );

    jest.advanceTimersByTime(50);
    await retryScheduled;
    jest.advanceTimersByTime(1_000);
    const response = await responsePromise;

    expect(await response.text()).toBe("ok");
    expect(attempts).toBe(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(signals[0]).not.toBe(signals[1]);
    expect(retries).toMatchObject([
      {
        attempt: 1,
        delayMs: 1_000,
        errorCode: "PROVIDER_INACTIVITY_TIMEOUT",
      },
    ]);
    expect(isProviderInactivityTimeout(retries[0]?.error)).toBe(true);
    requestSignal.dispose();

    const exhaustedSignal = createProviderRequestSignal({
      timeoutMs: 50,
      timeoutMessage: "still timed out",
    });
    let exhaustedAttempts = 0;
    let markExhaustedRetry: (() => void) | undefined;
    const exhaustedRetry = new Promise<void>((resolve) => {
      markExhaustedRetry = resolve;
    });
    const exhaustedPromise = fetchWithRetries(
      "https://example.invalid/v1/chat/completions",
      { method: "POST" },
      {
        label: "Test",
        maxRetries: 1,
        requestSignal: exhaustedSignal,
        onRetry: () => markExhaustedRetry?.(),
        fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
          exhaustedAttempts += 1;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }) as unknown as typeof globalThis.fetch,
      },
    ).catch((caught) => caught);

    jest.advanceTimersByTime(50);
    await exhaustedRetry;
    jest.advanceTimersByTime(1_000);
    await Promise.resolve();
    jest.advanceTimersByTime(50);
    const exhaustedError = await exhaustedPromise;
    expect(exhaustedAttempts).toBe(2);
    expect(isProviderInactivityTimeout(exhaustedError)).toBe(true);
    exhaustedSignal.dispose();

    const upstream = new AbortController();
    const cancelledSignal = createProviderRequestSignal({
      timeoutMs: 50,
      signal: upstream.signal,
      timeoutMessage: "should not retry user abort",
    });
    let cancelledAttempts = 0;
    const cancelReason = new Error("user cancelled");
    const cancelledPromise = fetchWithRetries(
      "https://example.invalid/v1/chat/completions",
      { method: "POST" },
      {
        label: "Test",
        maxRetries: 2,
        requestSignal: cancelledSignal,
        fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
          cancelledAttempts += 1;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }) as unknown as typeof globalThis.fetch,
      },
    ).catch((caught) => caught);

    upstream.abort(cancelReason);
    expect(await cancelledPromise).toBe(cancelReason);
    expect(cancelledAttempts).toBe(1);
    cancelledSignal.dispose();
  });

  test("pauses inactivity timer during retry backoff waits", async () => {
    jest.useFakeTimers();
    const requestSignal = createProviderRequestSignal({
      timeoutMs: 50,
      timeoutMessage: "must not fire while waiting to retry",
    });
    let attempts = 0;
    let markRetryScheduled: (() => void) | undefined;
    const retryScheduled = new Promise<void>((resolve) => {
      markRetryScheduled = resolve;
    });

    const responsePromise = fetchWithRetries(
      "https://example.invalid/v1/chat/completions",
      { method: "POST" },
      {
        label: "Test",
        maxRetries: 1,
        requestSignal,
        onRetry: () => markRetryScheduled?.(),
        fetch: (async () => {
          attempts += 1;
          return attempts === 1
            ? new Response("busy", { status: 429, headers: { "retry-after": "2" } })
            : new Response("ok");
        }) as unknown as typeof globalThis.fetch,
      },
    );

    await retryScheduled;
    jest.advanceTimersByTime(2_000);
    const response = await responsePromise;
    expect(await response.text()).toBe("ok");
    expect(attempts).toBe(2);
    requestSignal.dispose();
  });

  test("aborts scheduled retry waits promptly without emitting onRetryEnd", async () => {
    const controller = new AbortController();
    const retryEnds: number[] = [];
    let attempts = 0;

    const error = await fetchWithRetries(
      "http://127.0.0.1:1",
      { signal: controller.signal },
      {
        label: "Test",
        maxRetries: 3,
        fetch: (async () => {
          attempts += 1;
          return new Response("busy", { status: 429, headers: { "retry-after": "30" } });
        }) as unknown as typeof globalThis.fetch,
        onRetry: () => {
          queueMicrotask(() => controller.abort(new Error("user cancelled")));
        },
        onRetryEnd: (attempt) => retryEnds.push(attempt),
      },
    ).catch((caught) => caught);

    expect(attempts).toBe(1);
    expect(retryEnds).toEqual([]);
    expect(error).toEqual(new Error("user cancelled"));
  });
});
