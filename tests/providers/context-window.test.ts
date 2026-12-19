import { describe, expect, test } from "bun:test";
import { ContextWindowExceededError } from "@/core";
import {
  isContextWindowFailure,
  normalizeOpenAIContextWindowError,
} from "../../src/providers/context-window";
import { ProviderHttpError } from "../../src/providers/http";

describe("provider context-window classification", () => {
  test("recognizes shared structured and plain-text signals only for eligible statuses", () => {
    const structuredError = new ProviderHttpError(
      "OpenAI",
      400,
      "Bad Request",
      JSON.stringify({
        error: {
          code: "context_length_exceeded",
          message: "Request cannot be processed.",
        },
      }),
    );

    expect(normalizeOpenAIContextWindowError(structuredError, "OpenAI")).toBeInstanceOf(
      ContextWindowExceededError,
    );
    expect(
      isContextWindowFailure({
        status: 413,
        message: "The prompt token length is too large.",
      }),
    ).toBe(true);
    expect(
      isContextWindowFailure({
        status: 500,
        code: structuredError.providerCode,
        message: structuredError.providerMessage ?? structuredError.body,
      }),
    ).toBe(false);
    expect(
      isContextWindowFailure({ status: 400, code: "invalid_request", message: "Bad temperature" }),
    ).toBe(false);
  });

  test("allows a provider signal without enabling common message matches", () => {
    expect(
      isContextWindowFailure({
        status: 422,
        message: "Maximum context length",
        includeCommonMessageSignals: false,
        providerSignal: true,
      }),
    ).toBe(true);
    expect(
      isContextWindowFailure({
        status: 422,
        message: "Maximum context length",
        includeCommonMessageSignals: false,
      }),
    ).toBe(false);
  });
});
