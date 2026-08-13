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
        { ...baseChunk, content: 'a"\\\n', id: "chunk-a" },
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
    const messages = mapInvoke.mock.calls[0]?.[0] as Array<{
      content: string;
      role: string;
    }>;
    expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
    expect(messages[1]?.content).toContain(
      `"content":${JSON.stringify('a"\\\n')}`,
    );
    expect(reduceInvoke).toHaveBeenCalledOnce();
  });

  test("bounds map and reduction model calls with an internal timeout signal", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const mapInvoke = vi.fn().mockResolvedValue({ receipts: [] });
    const reduceInvoke = vi.fn().mockResolvedValue({ pages: [] });
    const withStructuredOutput = vi
      .fn()
      .mockReturnValueOnce({ invoke: mapInvoke })
      .mockReturnValueOnce({ invoke: reduceInvoke });
    const adapter = createLocalMarkdownModelAdapter({
      identity: { model: "test-model", provider: "test-provider" },
      model: { withStructuredOutput } as unknown as BaseChatModel,
    });
    const mapController = new AbortController();
    const reduceController = new AbortController();

    await adapter.compileShard({
      chunks: [],
      shardId: "shard",
      signal: mapController.signal,
      snapshotId: "snapshot",
    });
    await adapter.reduce({
      artifacts: [],
      batchId: "batch",
      level: 1,
      signal: reduceController.signal,
      snapshotId: "snapshot",
    });

    const mapOptions = mapInvoke.mock.calls[0]?.[1] as
      | { signal?: AbortSignal }
      | undefined;
    const reduceOptions = reduceInvoke.mock.calls[0]?.[1] as
      | { signal?: AbortSignal }
      | undefined;
    const mapSignal = mapOptions?.signal;
    const reduceSignal = reduceOptions?.signal;
    expect(mapSignal).toBeInstanceOf(AbortSignal);
    expect(reduceSignal).toBeInstanceOf(AbortSignal);
    expect(mapSignal?.aborted).toBe(false);
    expect(reduceSignal?.aborted).toBe(false);
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 20 * 60 * 1_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 20 * 60 * 1_000);
    mapController.abort();
    reduceController.abort();
    expect(mapSignal?.aborted).toBe(true);
    expect(reduceSignal?.aborted).toBe(true);
    timeoutSpy.mockRestore();
  });
});
