import { AIMessageChunk, SystemMessageChunk } from "@langchain/core/messages";
import { describe, expect, test } from "vitest";
import { convertOpenWikiCompletionsDelta } from "../../src/agent/openai-role-fallback.ts";

const rawResponse = {
  choices: [],
  created: 0,
  id: "chunk",
  model: "compatible-model",
  object: "chat.completion.chunk" as const,
};

describe("convertOpenWikiCompletionsDelta", () => {
  test("uses assistant only as the fallback for a roleless delta", () => {
    const roleless = convertOpenWikiCompletionsDelta({
      delta: { content: "working" },
      rawResponse,
    });
    const explicit = convertOpenWikiCompletionsDelta({
      delta: { content: "rules", role: "system" },
      rawResponse,
    });

    expect(roleless).toBeInstanceOf(AIMessageChunk);
    expect(explicit).toBeInstanceOf(SystemMessageChunk);
  });
});
