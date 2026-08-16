import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  openLedger,
  type LocalMarkdownLedger,
  type ReductionCompleteNode,
} from "../../src/local-markdown/internal/ledger.js";
import {
  createReductionCheckpointNodeId,
  reduceArtifacts,
  reduceArtifactsPiB,
} from "../../src/local-markdown/internal/reduction.js";
import { resolvePlannerLimits } from "../../src/local-markdown/internal/planner.js";
import type { CompileCounters } from "../../src/local-markdown/internal/reporting.js";
import type {
  LocalMarkdownArtifact,
  LocalMarkdownCompileRequest,
  LocalMarkdownModelAdapter,
} from "../../src/local-markdown/types.js";

const tmpDirs: string[] = [];
const ledgers: LocalMarkdownLedger[] = [];

afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openwiki-pi-b-"));
  tmpDirs.push(dir);
  return dir;
}

function jobKeyOf(input: {
  compatibilityKey: string;
  planId: string;
  snapshotId: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        snapshotId: input.snapshotId,
        compatibilityKey: input.compatibilityKey,
        planId: input.planId,
        checkpointVersion: "reduce-checkpoint-v1",
      }),
    )
    .digest("hex");
}

const PAGES = ["# Page One\n\nEvidence one.", "# Page Two\n\nEvidence two."];

function modelReturningPages(pages: string[]): LocalMarkdownModelAdapter {
  return {
    identity: { model: "pi-b-test", promptVersion: "v1", provider: "test" },
    compileShard() {
      return Promise.resolve({ receipts: [] });
    },
    reduce({ batchId, level }) {
      return Promise.resolve({
        artifacts: pages.map((content, index) => ({
          content,
          path: `compiled/level-${String(level)}-${batchId}-${String(index)}.md`,
        })),
      });
    },
  };
}

const SOURCE_REF = {
  chunkId: "chunk-a",
  documentId: "doc-a",
  endByte: 4,
  relativePath: "a.md",
  sourceHash: "hash-a",
  startByte: 0,
};

const INPUT_ARTIFACTS: LocalMarkdownArtifact[] = [
  { content: "# A", path: "map/a.md", sourceRefs: [SOURCE_REF] },
  { content: "# B", path: "map/b.md", sourceRefs: [SOURCE_REF] },
];

function counters(): CompileCounters {
  return {
    mapCalls: 0,
    reduceCalls: 0,
    reusedChunkIds: new Set<string>(),
    reusedChunks: 0,
  };
}

function request(
  model: LocalMarkdownModelAdapter,
): LocalMarkdownCompileRequest {
  return {
    model,
    sourceId: "pi-b-source",
    sourceRoot: "/tmp/unused",
    stateRoot: "/tmp/unused",
    wikiRoot: "/tmp/unused",
  };
}

describe("reduceArtifactsPiB (B段 freeze/ingest vs A段 reduce)", () => {
  test("produces byte-identical ledger rows to A段 for the same input + pages", async () => {
    const dir = tmpDir();
    const aLedger = await openLedger(join(dir, "a.sqlite"));
    const bLedger = await openLedger(join(dir, "b.sqlite"));
    ledgers.push(aLedger, bLedger);

    const limits = resolvePlannerLimits(undefined);
    const compatibilityKey = "compat-key";
    const planId = "plan-id";
    const snapshotId = "snapshot-id";
    const runId = "run-id";
    const jk = jobKeyOf({ compatibilityKey, planId, snapshotId });
    const nodeId = createReductionCheckpointNodeId({
      artifacts: INPUT_ARTIFACTS,
      batchId: "0-0",
      checkpointVersion: "reduce-checkpoint-v1",
      compatibilityKey,
      level: 0,
      planId,
      snapshotId,
    });

    // A段: full reduceArtifacts with a model returning PAGES.
    await reduceArtifacts({
      artifacts: INPUT_ARTIFACTS,
      compatibilityKey,
      counters: counters(),
      ledger: aLedger,
      limits,
      planId,
      request: request(modelReturningPages(PAGES)),
      runId,
      snapshotId,
    });
    const aNode = aLedger.findReductionNode(jk, nodeId) as
      | ReductionCompleteNode
      | undefined;
    expect(aNode?.kind).toBe("complete");

    // B段: freeze first, then stage the same pages, then ingest.
    const stagingRoot = join(dir, "staging");
    const freeze = await reduceArtifactsPiB({
      artifacts: INPUT_ARTIFACTS,
      compatibilityKey,
      counters: counters(),
      ledger: bLedger,
      limits,
      planId,
      request: request(modelReturningPages(PAGES)),
      runId,
      snapshotId,
      stagingRoot,
    });
    if (freeze.kind !== "waiting") {
      throw new Error("expected freeze to pause as waiting");
    }
    expect(freeze.frozenBatchIds).toEqual(["0-0"]);

    // The frozen meta carries the same inputDigest as A段's canonical input
    // serialization (sha256 of the canonical input JSON).
    const frozenMeta = JSON.parse(
      readFileSync(join(stagingRoot, jk, "inputs", "0-0.meta.json"), "utf8"),
    ) as { inputDigest: string; runToken: string };
    expect(frozenMeta.inputDigest).toBe(aNode?.inputDigest);
    expect(frozenMeta.runToken).toBe(jk.slice(0, 8));

    // Stage a reshaped result.json with the SAME pages A段 produced.
    mkdirSync(join(stagingRoot, jk, "results"), { recursive: true });
    writeFileSync(
      join(stagingRoot, jk, "results", "0-0.result.json"),
      `${JSON.stringify({ pages: PAGES.map((content) => ({ content })) })}\n`,
      "utf8",
    );

    const ingest = await reduceArtifactsPiB({
      artifacts: INPUT_ARTIFACTS,
      compatibilityKey,
      counters: counters(),
      ledger: bLedger,
      limits,
      planId,
      request: request(modelReturningPages(PAGES)),
      runId,
      snapshotId,
      stagingRoot,
    });
    expect(ingest.kind).toBe("complete");

    const bNode = bLedger.findReductionNode(jk, nodeId) as
      | ReductionCompleteNode
      | undefined;
    expect(bNode?.kind).toBe("complete");

    // Byte-identical identity + content across A段 and B段.
    expect(bNode?.nodeId).toBe(aNode?.nodeId);
    expect(bNode?.inputDigest).toBe(aNode?.inputDigest);
    expect(bNode?.inputJson).toBe(aNode?.inputJson);
    expect(bNode?.outputDigest).toBe(aNode?.outputDigest);
    expect(bNode?.outputJson).toBe(aNode?.outputJson);
  });

  test("freeze writes a run-scoped request with the delimiter token injected", async () => {
    const dir = tmpDir();
    const ledger = await openLedger(join(dir, "l.sqlite"));
    ledgers.push(ledger);
    const limits = resolvePlannerLimits(undefined);
    const compatibilityKey = "ck";
    const planId = "pid";
    const snapshotId = "sid";
    const jk = jobKeyOf({ compatibilityKey, planId, snapshotId });
    const stagingRoot = join(dir, "staging");

    const freeze = await reduceArtifactsPiB({
      artifacts: INPUT_ARTIFACTS,
      compatibilityKey,
      counters: counters(),
      ledger,
      limits,
      planId,
      request: request(modelReturningPages(PAGES)),
      runId: "run",
      snapshotId,
      stagingRoot,
    });
    expect(freeze.kind).toBe("waiting");

    const requestJson = JSON.parse(
      readFileSync(join(stagingRoot, jk, "inputs", "0-0.request.json"), "utf8"),
    ) as { messages: Array<{ role: string; content: string }> };
    expect(requestJson.messages).toHaveLength(2);
    expect(requestJson.messages[0]?.role).toBe("system");
    expect(requestJson.messages[1]?.role).toBe("user");
    expect(requestJson.messages[1]?.content).toContain(
      `<!-- OPENWIKI-PAGE-BREAK-${jk.slice(0, 8)} -->`,
    );
  });

  test("discards a corrupt staged result and re-freezes instead of ingesting", async () => {
    const dir = tmpDir();
    const ledger = await openLedger(join(dir, "l.sqlite"));
    ledgers.push(ledger);
    const limits = resolvePlannerLimits(undefined);
    const compatibilityKey = "ck";
    const planId = "pid";
    const snapshotId = "sid";
    const jk = jobKeyOf({ compatibilityKey, planId, snapshotId });
    const stagingRoot = join(dir, "staging");

    await reduceArtifactsPiB({
      artifacts: INPUT_ARTIFACTS,
      compatibilityKey,
      counters: counters(),
      ledger,
      limits,
      planId,
      request: request(modelReturningPages(PAGES)),
      runId: "run",
      snapshotId,
      stagingRoot,
    });

    mkdirSync(join(stagingRoot, jk, "results"), { recursive: true });
    writeFileSync(
      join(stagingRoot, jk, "results", "0-0.result.json"),
      `{"pages": "not-an-array"}\n`,
      "utf8",
    );

    const again = await reduceArtifactsPiB({
      artifacts: INPUT_ARTIFACTS,
      compatibilityKey,
      counters: counters(),
      ledger,
      limits,
      planId,
      request: request(modelReturningPages(PAGES)),
      runId: "run",
      snapshotId,
      stagingRoot,
    });
    if (again.kind !== "waiting") {
      throw new Error("expected corrupt result to re-freeze as waiting");
    }
    expect(again.frozenBatchIds).toEqual(["0-0"]);
  });
});
