import type { OpenWikiRunEvent } from "./types.js";

export type RunCompletionResult =
  { complete: true } | { complete: false; reason: string };

const INCOMPLETE_FINISH_REASONS = new Set([
  "content_filter",
  "error",
  "length",
  "max_output_tokens",
  "max_tokens",
]);
const COMPLETE_FINISH_REASONS = new Set(["completed", "end_turn", "stop"]);

/**
 * Tracks evidence that belongs to the main model run. Deterministic middleware
 * filesystem changes never call this tracker and therefore cannot prove that
 * an init/update completed.
 */
export class RunCompletionTracker {
  private finishFailure: string | undefined;
  private hasInvalidToolCall = false;
  private hasMainText = false;
  private hasModelMutation = false;
  private hasSuccessfulFinish = false;
  private needsTerminalTextAfterTool = false;

  markModelMutation(path: string): void {
    const normalized = path.trim().replaceAll("\\", "/").toLowerCase();
    if (
      normalized.endsWith("/_plan.md") ||
      normalized === "_plan.md" ||
      normalized.endsWith("/index.md") ||
      normalized.endsWith("/log.md")
    ) {
      return;
    }
    this.hasModelMutation = true;
  }

  observe(chunk: unknown, event: OpenWikiRunEvent | null): void {
    if (isMainStreamChunk(chunk, "tools")) {
      this.needsTerminalTextAfterTool = true;
      this.hasSuccessfulFinish = false;
      return;
    }
    if (!isMainMessageChunk(chunk)) {
      return;
    }
    if (
      event?.type === "text" &&
      event.source === "main" &&
      event.text.trim().length > 0
    ) {
      this.hasMainText = true;
      this.needsTerminalTextAfterTool = false;
    }
    inspectMessagePayload(chunk[2], new Set<object>(), (finding) => {
      if (finding.type === "invalid-tool-call") {
        this.hasInvalidToolCall = true;
      } else if (INCOMPLETE_FINISH_REASONS.has(finding.reason)) {
        this.finishFailure ??= finding.reason;
      } else if (COMPLETE_FINISH_REASONS.has(finding.reason)) {
        this.hasSuccessfulFinish = true;
      }
    });
  }

  result(): RunCompletionResult {
    if (this.hasInvalidToolCall) {
      return {
        complete: false,
        reason: "model emitted an invalid tool call",
      };
    }
    if (this.finishFailure !== undefined) {
      return {
        complete: false,
        reason: `terminal model finish reason: ${this.finishFailure}`,
      };
    }
    if (this.needsTerminalTextAfterTool) {
      return {
        complete: false,
        reason:
          "stream ended after a tool event without terminal main-agent text",
      };
    }
    if (!this.hasSuccessfulFinish) {
      return {
        complete: false,
        reason: "stream ended without an affirmative terminal finish reason",
      };
    }
    if (!this.hasMainText && !this.hasModelMutation) {
      return {
        complete: false,
        reason: "no durable model work or terminal main-agent text",
      };
    }
    return { complete: true };
  }
}

type CompletionFinding =
  { reason: string; type: "finish" } | { type: "invalid-tool-call" };

function inspectMessagePayload(
  value: unknown,
  seen: Set<object>,
  onFinding: (finding: CompletionFinding) => void,
): void {
  if (Array.isArray(value)) {
    if (seen.has(value)) return;
    seen.add(value);
    for (const item of value) inspectMessagePayload(item, seen, onFinding);
    return;
  }
  if (!isRecord(value) || seen.has(value)) {
    return;
  }
  seen.add(value);

  if (
    Array.isArray(value.invalid_tool_calls) &&
    value.invalid_tool_calls.length > 0
  ) {
    onFinding({ type: "invalid-tool-call" });
  }
  for (const key of ["finish_reason", "stop_reason"]) {
    const reason = value[key];
    if (typeof reason === "string") {
      onFinding({ reason: reason.toLowerCase(), type: "finish" });
    }
  }
  for (const nested of Object.values(value)) {
    inspectMessagePayload(nested, seen, onFinding);
  }
}

function isMainMessageChunk(
  value: unknown,
): value is [string[], "messages", unknown] {
  return isMainStreamChunk(value, "messages");
}

function isMainStreamChunk<Mode extends "messages" | "tools">(
  value: unknown,
  mode: Mode,
): value is [string[], Mode, unknown] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    Array.isArray(value[0]) &&
    value[0].length <= 1 &&
    value[1] === mode
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
