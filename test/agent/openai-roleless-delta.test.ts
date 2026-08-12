import { AIMessageChunk } from "@langchain/core/messages";
import { convertCompletionsDeltaToBaseMessageChunk } from "@langchain/openai";
import { describe, expect, test } from "vitest";

describe("OpenAI-compatible roleless stream deltas", () => {
  test("treats the first roleless response delta as an assistant chunk", () => {
    const chunk = convertCompletionsDeltaToBaseMessageChunk({
      delta: {
        tool_calls: [
          {
            function: {
              arguments: '{"path":"/openwiki/a.md"}',
              name: "read_file",
            },
            id: "call-1",
            index: 0,
          },
        ],
      },
      rawResponse: {
        choices: [{ index: 0 }],
        id: "response-1",
      } as never,
    });

    expect(AIMessageChunk.isInstance(chunk)).toBe(true);
    expect((chunk as AIMessageChunk).tool_call_chunks).toEqual([
      expect.objectContaining({ id: "call-1", name: "read_file" }),
    ]);
  });
});
