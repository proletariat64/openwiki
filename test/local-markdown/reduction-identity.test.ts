import { describe, expect, test } from "vitest";
import type { LocalMarkdownArtifact } from "../../src/local-markdown/types.js";
import { createReductionCheckpointNodeId } from "../../src/local-markdown/internal/reduction.js";

const left: LocalMarkdownArtifact = {
  content: "left",
  path: "left.md",
  sourceRefs: [
    {
      chunkId: "chunk-left",
      documentId: "document-left",
      endByte: 4,
      relativePath: "left.md",
      sourceHash: "hash-left",
      startByte: 0,
    },
  ],
};
const right: LocalMarkdownArtifact = {
  content: "right",
  path: "right.md",
  sourceRefs: [
    {
      chunkId: "chunk-right",
      documentId: "document-right",
      endByte: 5,
      relativePath: "right.md",
      sourceHash: "hash-right",
      startByte: 0,
    },
  ],
};

const base = {
  artifacts: [left, right],
  batchId: "0-0",
  checkpointVersion: "reduce-checkpoint-v1",
  compatibilityKey: "compatibility-a",
  level: 0,
  planId: "plan-a",
  snapshotId: "snapshot-a",
};

describe("reduction checkpoint identity", () => {
  test("is stable after recomputation and changes for every durable identity input", () => {
    const expected = createReductionCheckpointNodeId(base);
    expect(createReductionCheckpointNodeId({ ...base })).toBe(expected);

    const variants = [
      { ...base, snapshotId: "snapshot-b" },
      { ...base, compatibilityKey: "compatibility-b" },
      { ...base, planId: "plan-b" },
      { ...base, checkpointVersion: "reduce-checkpoint-v2" },
      { ...base, level: 1 },
      { ...base, batchId: "0-1" },
      { ...base, artifacts: [right, left] },
    ];
    for (const variant of variants) {
      expect(createReductionCheckpointNodeId(variant)).not.toBe(expected);
    }
  });

  test("separates identical ordered inputs by provider-visible lineage label", () => {
    expect(
      createReductionCheckpointNodeId({ ...base, batchId: "0-0.0" }),
    ).not.toBe(createReductionCheckpointNodeId({ ...base, batchId: "0-0.1" }));
  });
});
