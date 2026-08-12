import { describe, expect, test } from "vitest";
import { RunCompletionTracker } from "../../src/agent/run-completion.ts";

function messageChunk(message: unknown, namespace: string[] = []): unknown {
  return [
    namespace,
    "messages",
    [message, { langgraph_node: "agent", run_id: "run-1" }],
  ];
}

describe("RunCompletionTracker", () => {
  test("rejects a clean drain with middleware-only filesystem changes", () => {
    const tracker = new RunCompletionTracker();
    tracker.observe(
      messageChunk({
        content: "",
        role: "assistant",
        response_metadata: { finish_reason: "stop" },
      }),
      null,
    );

    expect(tracker.result()).toEqual({
      complete: false,
      reason: "no durable model work or terminal main-agent text",
    });
  });

  test("accepts a successful model-authored mutation without terminal text", () => {
    const tracker = new RunCompletionTracker();
    tracker.markModelMutation("/openwiki/architecture.md");
    tracker.observe(
      messageChunk({
        content: "",
        role: "assistant",
        response_metadata: { finish_reason: "stop" },
      }),
      null,
    );

    expect(tracker.result()).toEqual({ complete: true });
  });

  test("rejects a stream that ends after a write tool even when the write mutated the wiki", () => {
    const tracker = new RunCompletionTracker();
    tracker.markModelMutation("/architecture.md");
    tracker.observe([[], "tools", { event: "tool_end" }], {
      id: "call-1",
      name: "write_file",
      status: "finished",
      type: "tool_end",
    });

    expect(tracker.result()).toEqual({
      complete: false,
      reason:
        "stream ended after a tool event without terminal main-agent text",
    });
  });

  test("does not mistake text emitted before the last tool for a terminal response", () => {
    const tracker = new RunCompletionTracker();
    tracker.observe(
      messageChunk({ content: "I will inspect the wiki", role: "assistant" }),
      { source: "main", text: "I will inspect the wiki", type: "text" },
    );
    tracker.observe([[], "tools", { event: "tool_end" }], {
      id: "call-1",
      name: "ls",
      status: "finished",
      type: "tool_end",
    });

    expect(tracker.result().complete).toBe(false);
  });

  test("does not treat the temporary plan as durable model work", () => {
    const tracker = new RunCompletionTracker();
    tracker.markModelMutation("/_plan.md");

    expect(tracker.result().complete).toBe(false);
  });

  test("rejects partial main text when the stream drains without a terminal finish reason", () => {
    const tracker = new RunCompletionTracker();
    tracker.observe(
      messageChunk({ content: "partial answer", role: "assistant" }),
      { source: "main", text: "partial answer", type: "text" },
    );

    expect(tracker.result()).toEqual({
      complete: false,
      reason: "stream ended without an affirmative terminal finish reason",
    });
  });

  test.each(["length", "max_tokens", "content_filter"])(
    "rejects %s termination even when text was emitted",
    (finishReason) => {
      const tracker = new RunCompletionTracker();
      tracker.observe(
        messageChunk({
          content: "partial answer",
          role: "assistant",
          response_metadata: { finish_reason: finishReason },
        }),
        { source: "main", text: "partial answer", type: "text" },
      );

      expect(tracker.result()).toEqual({
        complete: false,
        reason: `terminal model finish reason: ${finishReason}`,
      });
    },
  );

  test("rejects invalid tool calls", () => {
    const tracker = new RunCompletionTracker();
    tracker.observe(
      messageChunk({
        content: "done",
        invalid_tool_calls: [{ error: "truncated JSON", name: "write_file" }],
        role: "assistant",
      }),
      { source: "main", text: "done", type: "text" },
    );

    expect(tracker.result()).toEqual({
      complete: false,
      reason: "model emitted an invalid tool call",
    });
  });

  test("ignores subagent text as proof that the main run completed", () => {
    const tracker = new RunCompletionTracker();
    tracker.observe(
      messageChunk({ content: "subagent output", role: "assistant" }, [
        "task",
        "agent",
      ]),
      { source: "subgraph", text: "subagent output", type: "text" },
    );

    expect(tracker.result().complete).toBe(false);
  });
});
