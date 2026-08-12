import type { ResolvedPlannerLimits } from "./planner.js";

export class RetryExhaustedError extends Error {
  readonly attempts: number;
  readonly errorClass: string;

  constructor(error: unknown, attempts: number) {
    super(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
    this.name = "RetryExhaustedError";
    this.attempts = attempts;
    this.errorClass = classifyModelError(error);
  }
}

export type RetryResult<T> = { attempts: number; value: T };

export async function withRetries<T>(input: {
  limits: Pick<ResolvedPlannerLimits, "retryAttempts" | "retryBaseDelayMs">;
  onAttempt: (attempt: number) => void;
  onRetry?: (input: {
    attempt: number;
    delayMs: number;
    errorClass: string;
  }) => void;
  operation: () => Promise<T>;
  signal?: AbortSignal;
}): Promise<RetryResult<T>> {
  let lastError: unknown;
  let completedAttempts = 0;
  for (let attempt = 1; attempt <= input.limits.retryAttempts; attempt += 1) {
    if (input.signal?.aborted) {
      throw new DOMException(
        "Local Markdown compilation was cancelled",
        "AbortError",
      );
    }
    input.onAttempt(attempt);
    completedAttempts = attempt;
    try {
      return { attempts: attempt, value: await input.operation() };
    } catch (error) {
      lastError = error;
      if (
        isNonRetryable(error) ||
        attempt === input.limits.retryAttempts ||
        input.signal?.aborted
      ) {
        break;
      }
      const delayMs = Math.min(
        input.limits.retryBaseDelayMs * 2 ** (attempt - 1),
        4_000,
      );
      input.onRetry?.({
        attempt,
        delayMs,
        errorClass: classifyModelError(error),
      });
      await waitForRetry(delayMs, input.signal);
    }
  }
  throw new RetryExhaustedError(lastError, completedAttempts);
}

export function classifyModelError(error: unknown): string {
  const record = error as {
    code?: string;
    name?: string;
    status?: number;
  };
  if (record.status === 401 || record.status === 403) return "authentication";
  if (record.status === 429) return "rate_limit";
  if (typeof record.status === "number" && record.status >= 500) {
    return "provider_server";
  }
  if (
    record.name === "AbortError" ||
    record.name === "TimeoutError" ||
    record.code === "ETIMEDOUT"
  ) {
    return "timeout";
  }
  if (
    ["ECONNRESET", "ECONNREFUSED", "EPIPE", "ENETUNREACH"].includes(
      record.code ?? "",
    )
  ) {
    return "transport";
  }
  if (["EACCES", "ENOSPC"].includes(record.code ?? "")) {
    return "filesystem";
  }
  return "model_error";
}

function isNonRetryable(error: unknown): boolean {
  const record = error as {
    code?: string;
    retryable?: boolean;
    status?: number;
  };
  if (record.retryable === false) return true;
  if (record.status === 401 || record.status === 403) return true;
  return ["ERR_INVALID_ARG_VALUE", "EACCES", "ENOSPC"].includes(
    record.code ?? "",
  );
}

async function waitForRetry(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timeout = setTimeout(finish, delayMs);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
