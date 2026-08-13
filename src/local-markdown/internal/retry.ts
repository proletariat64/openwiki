import type { ResolvedPlannerLimits } from "./planner.js";

export class InvalidModelResponseError extends Error {
  override readonly name = "InvalidModelResponseError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export type KnownStructuredOutputError =
  | {
      issues: readonly unknown[];
      name: "ZodError";
    }
  | {
      lc_error_code: "OUTPUT_PARSING_FAILURE";
    };

export function isKnownStructuredOutputError(error: unknown): boolean {
  return collectErrorRecords(error).some(
    ({ issues, lcErrorCode, name }) =>
      lcErrorCode === "OUTPUT_PARSING_FAILURE" ||
      (name === "ZodError" && Array.isArray(issues)),
  );
}

export function asInvalidModelResponseError(error: unknown): unknown {
  if (
    collectErrorRecords(error).some(
      ({ name }) => name === "InvalidModelResponseError",
    ) ||
    !isKnownStructuredOutputError(error)
  ) {
    return error;
  }
  return new InvalidModelResponseError(
    "Model returned invalid structured output",
    { cause: error },
  );
}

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

type RetryDecision<R> = { resolution: R } | { retryPastLimit?: boolean };

async function withRetryPolicy<T, R>(input: {
  decideError?: (input: {
    attempt: number;
    error: unknown;
    errorClass: string;
  }) => RetryDecision<R>;
  limits: Pick<ResolvedPlannerLimits, "retryAttempts" | "retryBaseDelayMs">;
  onAttempt: (attempt: number) => void;
  onRetry?: (input: {
    attempt: number;
    delayMs: number;
    errorClass: string;
  }) => void;
  operation: () => Promise<T>;
  signal?: AbortSignal;
}): Promise<RetryResult<T> | { attempts: number; resolution: R }> {
  let lastError: unknown;
  let completedAttempts = 0;
  while (true) {
    if (input.signal?.aborted) {
      throw new DOMException(
        "Local Markdown compilation was cancelled",
        "AbortError",
      );
    }
    const attempt = completedAttempts + 1;
    input.onAttempt(attempt);
    completedAttempts = attempt;
    try {
      return { attempts: attempt, value: await input.operation() };
    } catch (error) {
      lastError = error;
      const errorClass = classifyModelError(error);
      const decision = input.decideError?.({ attempt, error, errorClass });
      if (decision !== undefined && "resolution" in decision) {
        return { attempts: attempt, resolution: decision.resolution };
      }
      if (
        isNonRetryable(error) ||
        (attempt >= input.limits.retryAttempts &&
          decision?.retryPastLimit !== true &&
          !input.signal?.aborted)
      ) {
        break;
      }
      if (input.signal?.aborted) continue;
      const delayMs = retryDelay(input.limits.retryBaseDelayMs, attempt);
      input.onRetry?.({ attempt, delayMs, errorClass });
      await waitForRetry(delayMs, input.signal);
    }
  }
  throw new RetryExhaustedError(lastError, completedAttempts);
}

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
  const result = await withRetryPolicy<T, never>(input);
  if ("resolution" in result) {
    throw new Error("Ordinary retry policy returned an unexpected resolution");
  }
  return result;
}

export type AdaptiveRetryTrigger =
  "context_length" | "invalid_response" | "overload" | "timeout";

type AdaptiveRetryInput<T> = {
  itemCount: number;
  limits: Pick<ResolvedPlannerLimits, "retryAttempts" | "retryBaseDelayMs">;
  onAttempt: (attempt: number) => void;
  onRetry?: (input: {
    attempt: number;
    delayMs: number;
    errorClass: string;
  }) => void;
  operation: () => Promise<T>;
  signal?: AbortSignal;
};

export async function withAdaptiveBatchRetries<T>(
  input: AdaptiveRetryInput<T>,
): Promise<
  | RetryResult<T>
  | {
      attempts: number;
      trigger: AdaptiveRetryTrigger;
    }
> {
  let adjacentOverloads = 0;
  let adjacentTimeouts = 0;
  const result = await withRetryPolicy<T, AdaptiveRetryTrigger>({
    ...input,
    decideError: ({ attempt, errorClass }) => {
      if (input.itemCount > 1 && errorClass === "context_length") {
        return { resolution: "context_length" };
      }
      if (
        input.itemCount > 1 &&
        errorClass === "invalid_response" &&
        attempt >= input.limits.retryAttempts
      ) {
        return { resolution: "invalid_response" };
      }
      if (errorClass === "overload") {
        adjacentOverloads += 1;
        adjacentTimeouts = 0;
        if (input.itemCount > 1 && adjacentOverloads === 2) {
          return { resolution: "overload" };
        }
      } else {
        adjacentOverloads = 0;
      }
      if (errorClass === "timeout") {
        adjacentTimeouts += 1;
        if (input.itemCount > 1 && adjacentTimeouts === 2) {
          return { resolution: "timeout" };
        }
      } else {
        adjacentTimeouts = 0;
      }
      return {
        retryPastLimit:
          input.itemCount > 1 &&
          (adjacentOverloads === 1 || adjacentTimeouts === 1),
      };
    },
  });
  return "resolution" in result
    ? { attempts: result.attempts, trigger: result.resolution }
    : result;
}

export function withAdaptiveShardRetries<T>(input: {
  chunkCount: number;
  limits: Pick<ResolvedPlannerLimits, "retryAttempts" | "retryBaseDelayMs">;
  onAttempt: (attempt: number) => void;
  onRetry?: (input: {
    attempt: number;
    delayMs: number;
    errorClass: string;
  }) => void;
  operation: () => Promise<T>;
  signal?: AbortSignal;
}): ReturnType<typeof withAdaptiveBatchRetries<T>> {
  const { chunkCount, ...rest } = input;
  return withAdaptiveBatchRetries({
    ...rest,
    itemCount: chunkCount,
  });
}

export function classifyModelError(error: unknown): string {
  const records = collectErrorRecords(error);
  const explicitClass = records.find(({ errorClass }) =>
    NORMALIZED_MODEL_ERROR_CLASSES.has(errorClass ?? ""),
  )?.errorClass;
  if (explicitClass !== undefined) return explicitClass;
  if (
    records.some(
      ({ code, message, type }) =>
        [
          "context_length_exceeded",
          "context_window_exceeded",
          "string_above_max_length",
        ].includes(code ?? "") ||
        ["context_length_exceeded", "context_window_exceeded"].includes(
          type ?? "",
        ) ||
        /maximum context length|context length exceeded|too many tokens|context window.{0,40}(?:exceed|limit|maximum)/iu.test(
          message ?? "",
        ),
    )
  ) {
    return "context_length";
  }
  if (
    records.some(
      ({ code, message, status, type }) =>
        status === 529 ||
        ["overload", "overloaded", "overloaded_error"].includes(code ?? "") ||
        ["overload", "overloaded", "overloaded_error"].includes(type ?? "") ||
        /\b(?:overload|overloaded)\b/iu.test(message ?? "") ||
        /\badmission capacity\b.{0,80}\b(?:exhausted|full|unavailable)\b/iu.test(
          message ?? "",
        ),
    )
  ) {
    return "overload";
  }
  if (records.some(({ name }) => name === "InvalidModelResponseError")) {
    return "invalid_response";
  }
  if (records.some(({ status }) => status === 401 || status === 403)) {
    return "authentication";
  }
  if (records.some(({ status }) => status === 429)) return "rate_limit";
  if (
    records.some(({ status }) => typeof status === "number" && status >= 500)
  ) {
    return "provider_server";
  }
  if (
    records.some(
      ({ code, name }) =>
        name === "AbortError" ||
        name === "TimeoutError" ||
        code === "etimedout",
    )
  ) {
    return "timeout";
  }
  if (
    records.some(({ code }) =>
      ["econnreset", "econnrefused", "epipe", "enetunreach"].includes(
        code ?? "",
      ),
    )
  ) {
    return "transport";
  }
  if (records.some(({ code }) => ["eacces", "enospc"].includes(code ?? ""))) {
    return "filesystem";
  }
  return "model_error";
}

const NORMALIZED_MODEL_ERROR_CLASSES = new Set([
  "authentication",
  "context_length",
  "filesystem",
  "invalid_response",
  "ledger_schema_incompatible",
  "model_error",
  "overload",
  "provider_server",
  "rate_limit",
  "reduction_checkpoint_corrupt",
  "reduction_finalization",
  "timeout",
  "transport",
]);

function collectErrorRecords(error: unknown): Array<{
  code?: string;
  errorClass?: string;
  issues?: unknown;
  lcErrorCode?: string;
  message?: string;
  name?: string;
  status?: number;
  type?: string;
}> {
  const records: Array<{
    code?: string;
    errorClass?: string;
    issues?: unknown;
    lcErrorCode?: string;
    message?: string;
    name?: string;
    status?: number;
    type?: string;
  }> = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    const item = value as Record<string, unknown>;
    records.push({
      code: typeof item.code === "string" ? item.code.toLowerCase() : undefined,
      errorClass:
        typeof item.errorClass === "string"
          ? item.errorClass.toLowerCase()
          : undefined,
      issues: item.issues,
      lcErrorCode:
        typeof item.lc_error_code === "string" ? item.lc_error_code : undefined,
      message: typeof item.message === "string" ? item.message : undefined,
      name: typeof item.name === "string" ? item.name : undefined,
      status:
        typeof item.status === "number"
          ? item.status
          : typeof item.statusCode === "number"
            ? item.statusCode
            : undefined,
      type: typeof item.type === "string" ? item.type.toLowerCase() : undefined,
    });
    visit(item.cause);
    visit(item.error);
    if (Array.isArray(item.errors)) item.errors.forEach(visit);
  };
  visit(error);
  if (records.length === 0) {
    records.push({ message: String(error) });
  }
  return records;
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

function retryDelay(baseDelayMs: number, attempt: number): number {
  return Math.min(baseDelayMs * 2 ** (attempt - 1), 4_000);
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
