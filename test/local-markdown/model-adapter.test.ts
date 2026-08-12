import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { describe, expect, test, vi } from "vitest";
import { createLocalMarkdownModelAdapter } from "../../src/local-markdown/model-adapter.ts";

describe("createLocalMarkdownModelAdapter", () => {
  test("converts strict structured map and reduction results into compiler artifacts", async () => {
    const mapInvoke = vi.fn().mockResolvedValue({
      receipts: [
        {
          chunkId: "chunk-a",
          content: "# Compiled\n",
          reason: null,
          status: "contributed",
        },
        {
          chunkId: "chunk-b",
          content: null,
          reason: "boilerplate",
          status: "no-content",
        },
      ],
    });
    const reduceInvoke = vi.fn().mockResolvedValue({
      pages: [{ content: "# Reduced\n" }],
    });
    const withStructuredOutput = vi
      .fn()
      .mockReturnValueOnce({ invoke: mapInvoke })
      .mockReturnValueOnce({ invoke: reduceInvoke });
    const adapter = createLocalMarkdownModelAdapter({
      identity: { model: "test-model", provider: "test-provider" },
      model: { withStructuredOutput } as unknown as BaseChatModel,
    });
    const baseChunk = {
      documentId: "document",
      endByte: 1,
      index: 0,
      relativePath: "a.md",
      sourceHash: "hash",
      startByte: 0,
    };

    const mapped = await adapter.compileShard({
      chunks: [
        { ...baseChunk, content: "a", id: "chunk-a" },
        { ...baseChunk, content: "b", id: "chunk-b", index: 1 },
      ],
      shardId: "shard",
      snapshotId: "snapshot",
    });
    const reduced = await adapter.reduce({
      artifacts: mapped.receipts.flatMap((receipt) => receipt.artifacts ?? []),
      batchId: "batch",
      level: 2,
      snapshotId: "snapshot",
    });

    expect(adapter.identity.promptVersion).toBe("local-markdown-pipeline-v3");
    expect(mapped.receipts).toEqual([
      {
        artifacts: [{ content: "# Compiled\n", path: "map/chunk-a.md" }],
        chunkId: "chunk-a",
        reason: undefined,
        status: "contributed",
      },
      {
        artifacts: undefined,
        chunkId: "chunk-b",
        reason: "boilerplate",
        status: "no-content",
      },
    ]);
    expect(reduced.artifacts).toEqual([
      {
        content: "# Reduced\n",
        path: "compiled/level-2-batch-0.md",
      },
    ]);
    expect(mapInvoke).toHaveBeenCalledOnce();
    expect(reduceInvoke).toHaveBeenCalledOnce();
  });
});
