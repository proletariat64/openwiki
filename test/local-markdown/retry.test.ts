import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  asInvalidModelResponseError,
  classifyModelError,
  InvalidModelResponseError,
  isKnownStructuredOutputError,
  RetryExhaustedError,
  withAdaptiveBatchRetries,
} from "../../src/local-markdown/internal/retry.js";

describe("Local Markdown retry policy", () => {
  test("a singleton timeout never exceeds the ordinary attempt ceiling", async () => {
    let calls = 0;

    const promise = withAdaptiveBatchRetries({
      itemCount: 1,
      limits: { retryAttempts: 3, retryBaseDelayMs: 0 },
      onAttempt: () => {},
      operation: () => {
        calls += 1;
        return Promise.reject(
          Object.assign(new Error("request timed out"), {
            name: "TimeoutError",
          }),
        );
      },
    });

    await expect(promise).rejects.toMatchObject({
      attempts: 3,
      errorClass: "timeout",
      name: "RetryExhaustedError",
    } satisfies Partial<RetryExhaustedError>);
    expect(calls).toBe(3);
  });

  test("a mixed singleton failure sequence never receives a fourth attempt", async () => {
    const failures = [
      Object.assign(new Error("request timed out"), { name: "TimeoutError" }),
      Object.assign(new Error("provider failed"), { status: 503 }),
      Object.assign(new Error("provider overloaded"), {
        type: "overloaded_error",
      }),
    ];
    let calls = 0;

    await expect(
      withAdaptiveBatchRetries({
        itemCount: 1,
        limits: { retryAttempts: 3, retryBaseDelayMs: 0 },
        onAttempt: () => {},
        operation: () => {
          const failure = failures[calls];
          calls += 1;
          return Promise.reject(failure);
        },
      }),
    ).rejects.toMatchObject({ attempts: 3, errorClass: "overload" });
    expect(calls).toBe(3);
  });

  test("reports boundary cancellation after a retryable in-flight failure", async () => {
    const controller = new AbortController();
    let calls = 0;

    const promise = withAdaptiveBatchRetries({
      itemCount: 1,
      limits: { retryAttempts: 3, retryBaseDelayMs: 0 },
      onAttempt: () => {},
      operation: () => {
        calls += 1;
        controller.abort();
        return Promise.reject(
          Object.assign(new Error("provider failed"), { status: 503 }),
        );
      },
      signal: controller.signal,
    });

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  test.each(["overload", "timeout"] as const)(
    "splits a multi-item batch on the second adjacent %s",
    async (errorClass) => {
      let calls = 0;
      const result = await withAdaptiveBatchRetries({
        itemCount: 2,
        limits: { retryAttempts: 3, retryBaseDelayMs: 0 },
        onAttempt: () => {},
        operation: () => {
          calls += 1;
          return Promise.reject(
            errorClass === "overload"
              ? Object.assign(new Error("provider overloaded"), {
                  type: "overloaded_error",
                })
              : Object.assign(new Error("request timed out"), {
                  name: "TimeoutError",
                }),
          );
        },
      });

      expect(result).toEqual({ attempts: 2, trigger: errorClass });
      expect(calls).toBe(2);
    },
  );

  test("allows one beyond-ceiling observation for a multi-item adjacent overload split", async () => {
    const failures = [
      Object.assign(new Error("provider failed"), { status: 503 }),
      Object.assign(new Error("provider failed"), { status: 503 }),
      Object.assign(new Error("provider overloaded"), {
        type: "overloaded_error",
      }),
      Object.assign(new Error("provider overloaded"), {
        type: "overloaded_error",
      }),
    ];
    let calls = 0;

    const result = await withAdaptiveBatchRetries({
      itemCount: 2,
      limits: { retryAttempts: 3, retryBaseDelayMs: 0 },
      onAttempt: () => {},
      operation: () => {
        const failure = failures[calls];
        calls += 1;
        return Promise.reject(failure);
      },
    });

    expect(result).toEqual({ attempts: 4, trigger: "overload" });
    expect(calls).toBe(4);
  });

  test("an intervening error resets overload adjacency", async () => {
    const failures = [
      Object.assign(new Error("provider overloaded"), {
        type: "overloaded_error",
      }),
      Object.assign(new Error("request timed out"), { name: "TimeoutError" }),
      Object.assign(new Error("provider overloaded"), {
        type: "overloaded_error",
      }),
    ];
    let calls = 0;

    const result = await withAdaptiveBatchRetries({
      itemCount: 2,
      limits: { retryAttempts: 3, retryBaseDelayMs: 0 },
      onAttempt: () => {},
      operation: () => {
        const failure = failures[calls];
        calls += 1;
        return failure === undefined
          ? Promise.resolve("complete")
          : Promise.reject(failure);
      },
    });

    expect(result).toEqual({ attempts: 4, value: "complete" });
    expect(calls).toBe(4);
  });

  test.each([
    ["authentication", { status: 401 }],
    ["rate_limit", { status: 429 }],
    ["provider_server", { status: 503 }],
    ["timeout", { name: "TimeoutError" }],
    ["transport", { code: "ECONNRESET" }],
    ["filesystem", { code: "ENOSPC" }],
    ["context_length", { code: "context_length_exceeded" }],
    ["overload", { type: "overloaded_error" }],
    ["invalid_response", { name: "InvalidModelResponseError" }],
  ])(
    "preserves %s classification through a RetryExhaustedError cause chain",
    (expectedClass, details) => {
      const providerError = Object.assign(
        new Error(`underlying ${expectedClass}`),
        details,
      );
      const nested = new Error("adapter wrapper", { cause: providerError });
      const exhausted = new RetryExhaustedError(nested, 3);

      expect(exhausted.errorClass).toBe(expectedClass);
      expect(classifyModelError(exhausted)).toBe(expectedClass);
      expect(exhausted.cause).toBe(nested);
      expect(nested.cause).toBe(providerError);
    },
  );

  test("wraps only known structured-output parse failures as invalid responses", () => {
    let zodFailure: unknown;
    try {
      z.object({ artifacts: z.array(z.string()) }).parse({ artifacts: 1 });
    } catch (error) {
      zodFailure = error;
    }
    const parserFailure = Object.assign(new Error("parser rejected output"), {
      lc_error_code: "OUTPUT_PARSING_FAILURE",
    });
    const providerFailure = Object.assign(new Error("provider unavailable"), {
      status: 503,
    });

    expect(isKnownStructuredOutputError(zodFailure)).toBe(true);
    expect(isKnownStructuredOutputError(parserFailure)).toBe(true);
    for (const failure of [zodFailure, parserFailure]) {
      const converted = asInvalidModelResponseError(failure);
      expect(converted).toBeInstanceOf(InvalidModelResponseError);
      expect(converted).toMatchObject({
        cause: failure,
        name: "InvalidModelResponseError",
      });
      expect(classifyModelError(converted)).toBe("invalid_response");
    }

    expect(isKnownStructuredOutputError(providerFailure)).toBe(false);
    expect(asInvalidModelResponseError(providerFailure)).toBe(providerFailure);
    expect(classifyModelError(providerFailure)).toBe("provider_server");
  });
});
