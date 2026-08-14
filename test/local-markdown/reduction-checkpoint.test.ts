import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import {
  compileLocalMarkdown,
  type LocalMarkdownModelAdapter,
} from "../../src/local-markdown/compiler.ts";

function recordingModel(input: {
  calls: string[];
  onReduce?: (call: number) => void;
  reduce?: LocalMarkdownModelAdapter["reduce"];
}): LocalMarkdownModelAdapter {
  let reduceCall = 0;
  return {
    identity: {
      model: "checkpoint-test-model",
      promptVersion: "checkpoint-test-v1",
      provider: "test",
    },
    compileShard(shard) {
      input.calls.push(`map:${shard.shardId}`);
      return Promise.resolve({
        receipts: shard.chunks.map((chunk) => ({
          artifacts: [
            {
              content: `# ${chunk.relativePath}\n\n${chunk.content}`,
              path: `${chunk.documentId}-${chunk.index}.md`,
            },
          ],
          chunkId: chunk.id,
          status: "contributed" as const,
        })),
      });
    },
    reduce(batch) {
      reduceCall += 1;
      input.calls.push(`reduce:${batch.level}:${batch.batchId}`);
      expect(batch.signal).toBeUndefined();
      input.onReduce?.(reduceCall);
      if (input.reduce !== undefined) return input.reduce(batch);
      return Promise.resolve({
        artifacts: [
          {
            content: `# Reduced ${batch.batchId}\n`,
            path: `reduced/${batch.level}-${batch.batchId}.md`,
          },
        ],
      });
    },
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "openwiki-reduce-checkpoint-"));
  const sourceRoot = join(root, "source");
  const stateRoot = join(root, "state");
  const wikiRoot = join(root, "wiki");
  await mkdir(sourceRoot, { recursive: true });
  for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md"]) {
    await writeFile(join(sourceRoot, name), `# ${name}\n\nEvidence.\n`, "utf8");
  }
  return { root, sourceRoot, stateRoot, wikiRoot };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("checkpointed Local Markdown reduction", () => {
  test("commits a successful batch before cancellation and resumes only pending reduction", async () => {
    const roots = await fixture();
    const controller = new AbortController();
    const firstCalls: string[] = [];
    const first = await compileLocalMarkdown({
      ...roots,
      limits: {
        maxReduceArtifacts: 2,
        maxReduceBytes: 10_000,
        maxReduceTokens: 10_000,
        maxShardDocuments: 1,
      },
      model: recordingModel({
        calls: firstCalls,
        onReduce: (call) => {
          if (call === 1) controller.abort();
        },
      }),
      signal: controller.signal,
      sourceId: "reduce-resume",
    });

    expect(first.status).toBe("incomplete");
    expect(first.errors).toContainEqual(
      expect.objectContaining({ errorClass: "cancelled", phase: "reduction" }),
    );
    expect(firstCalls.filter((call) => call.startsWith("reduce:"))).toEqual([
      "reduce:0:0-0",
    ]);

    const ledgerPath = join(
      roots.stateRoot,
      "local-markdown",
      "reduce-resume",
      "ledger.sqlite",
    );
    const ledger = new Database(ledgerPath, { readonly: true });
    expect(
      ledger.prepare("SELECT COUNT(*) AS count FROM reduction_nodes").get(),
    ).toEqual({ count: 1 });
    ledger.close();

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      ...roots,
      limits: {
        maxReduceArtifacts: 2,
        maxReduceBytes: 10_000,
        maxReduceTokens: 10_000,
        maxShardDocuments: 1,
      },
      model: recordingModel({ calls: resumedCalls }),
      sourceId: "reduce-resume",
    });

    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    expect(resumedCalls).not.toContain("reduce:0:0-0");
    expect(
      resumedCalls.filter((call) => call.startsWith("reduce:")),
    ).not.toHaveLength(0);
    const evidencePath = resumed.publishedPaths.find(
      (path) => !path.endsWith("index.md"),
    );
    expect(evidencePath).toBeDefined();
    expect(
      await readFile(join(roots.wikiRoot, ...evidencePath!.split("/")), "utf8"),
    ).toContain("openwiki-source://");

    const finishedLedger = new Database(ledgerPath, { readonly: true });
    expect(
      finishedLedger
        .prepare("SELECT COUNT(*) AS count FROM reduction_jobs")
        .get(),
    ).toEqual({ count: 0 });
    expect(
      finishedLedger
        .prepare("SELECT COUNT(*) AS count FROM reduction_nodes")
        .get(),
    ).toEqual({ count: 0 });
    finishedLedger.close();

    const unchangedCalls: string[] = [];
    const unchanged = await compileLocalMarkdown({
      ...roots,
      limits: {
        maxReduceArtifacts: 2,
        maxReduceBytes: 10_000,
        maxReduceTokens: 10_000,
        maxShardDocuments: 1,
      },
      model: recordingModel({ calls: unchangedCalls }),
      sourceId: "reduce-resume",
    });
    expect(unchanged.status).toBe("complete");
    expect(unchanged.counts.mapCalls).toBe(0);
    expect(unchanged.counts.reduceCalls).toBe(0);
    expect(unchangedCalls).toEqual([]);
  });

  test("keeps successful parallel batches durable when a sibling fails", async () => {
    const roots = await fixture();
    for (const name of ["f.md", "g.md", "h.md"]) {
      await writeFile(
        join(roots.sourceRoot, name),
        `# ${name}\n\nEvidence.\n`,
        "utf8",
      );
    }
    const limits = {
      maxReduceArtifacts: 2,
      maxReduceBytes: 10_000,
      maxReduceTokens: 10_000,
      maxShardDocuments: 1,
      retryAttempts: 1,
    };
    const firstCalls: string[] = [];
    const failed = await compileLocalMarkdown({
      ...roots,
      limits,
      model: recordingModel({
        calls: firstCalls,
        reduce(batch) {
          if (batch.level === 0 && batch.batchId === "0-1") {
            return Promise.reject(
              Object.assign(new Error("credentials rejected"), { status: 401 }),
            );
          }
          return Promise.resolve({
            artifacts: [
              {
                content: `# Reduced ${batch.batchId}\n`,
                path: `reduced/${batch.level}-${batch.batchId}.md`,
              },
            ],
          });
        },
      }),
      reduceMaxConcurrency: 4,
      sourceId: "parallel-reduce-failure",
    });

    expect(failed.status).toBe("failed");
    expect(failed.errors).toContainEqual(
      expect.objectContaining({
        errorClass: "authentication",
        phase: "reduction",
      }),
    );
    expect(firstCalls.filter((call) => call.startsWith("reduce:0:"))).toEqual([
      "reduce:0:0-0",
      "reduce:0:0-1",
      "reduce:0:0-2",
      "reduce:0:0-3",
    ]);

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      ...roots,
      limits,
      model: recordingModel({ calls: resumedCalls }),
      reduceMaxConcurrency: 4,
      sourceId: "parallel-reduce-failure",
    });

    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    expect(resumedCalls.filter((call) => call.startsWith("reduce:0:"))).toEqual(
      ["reduce:0:0-1"],
    );
  });

  test("commits every in-flight parallel batch before honoring boundary cancellation", async () => {
    const roots = await fixture();
    for (const name of ["f.md", "g.md", "h.md"]) {
      await writeFile(
        join(roots.sourceRoot, name),
        `# ${name}\n\nEvidence.\n`,
        "utf8",
      );
    }
    const limits = {
      maxReduceArtifacts: 2,
      maxReduceBytes: 10_000,
      maxReduceTokens: 10_000,
      maxShardDocuments: 1,
    };
    const controller = new AbortController();
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    const firstCalls: string[] = [];
    const first = await compileLocalMarkdown({
      ...roots,
      limits,
      model: recordingModel({
        calls: firstCalls,
        async reduce(batch) {
          if (batch.level === 0) {
            entered += 1;
            if (entered === 4) {
              controller.abort();
              release();
            }
            await inFlight;
          }
          return {
            artifacts: [
              {
                content: `# Reduced ${batch.batchId}\n`,
                path: `reduced/${batch.level}-${batch.batchId}.md`,
              },
            ],
          };
        },
      }),
      reduceMaxConcurrency: 4,
      signal: controller.signal,
      sourceId: "parallel-reduce-cancel",
    });

    expect(first.status).toBe("incomplete");
    expect(first.errors).toContainEqual(
      expect.objectContaining({ errorClass: "cancelled", phase: "reduction" }),
    );
    expect(firstCalls.filter((call) => call.startsWith("reduce:0:"))).toEqual([
      "reduce:0:0-0",
      "reduce:0:0-1",
      "reduce:0:0-2",
      "reduce:0:0-3",
    ]);
    expect(firstCalls.some((call) => call.startsWith("reduce:1:"))).toBe(false);

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      ...roots,
      limits,
      model: recordingModel({ calls: resumedCalls }),
      reduceMaxConcurrency: 4,
      sourceId: "parallel-reduce-cancel",
    });

    expect(resumed.status).toBe("complete");
    expect(resumedCalls.some((call) => call.startsWith("reduce:0:"))).toBe(
      false,
    );
    expect(resumedCalls.some((call) => call.startsWith("reduce:1:"))).toBe(
      true,
    );
  });

  test("finishes publication when cancellation arrives during the final successful call", async () => {
    const roots = await fixture();
    const controller = new AbortController();
    const calls: string[] = [];

    const report = await compileLocalMarkdown({
      ...roots,
      model: recordingModel({
        calls,
        onReduce: () => controller.abort(),
      }),
      signal: controller.signal,
      sourceId: "final-boundary",
    });

    expect(report.status).toBe("complete");
    expect(report.errors).toEqual([]);
    expect(calls.filter((call) => call.startsWith("reduce:"))).toHaveLength(1);
  });

  test("persists a split before calling its children and finishes without replaying its parent", async () => {
    const roots = await fixture();
    const calls: string[] = [];
    let parentAttempts = 0;

    const report = await compileLocalMarkdown({
      ...roots,
      limits: {
        maxReduceArtifacts: 5,
        maxReduceBytes: 10_000,
        maxReduceTokens: 10_000,
        maxShardDocuments: 1,
        retryBaseDelayMs: 0,
        retryAttempts: 3,
      },
      model: recordingModel({
        calls,
        reduce(batch) {
          if (batch.batchId === "0-0") {
            parentAttempts += 1;
            return Promise.reject(
              Object.assign(new Error("provider overloaded"), {
                type: "overloaded_error",
              }),
            );
          }
          return Promise.resolve({
            artifacts: [
              {
                content: `# Reduced ${batch.batchId}\n`,
                path: `reduced/${batch.batchId}.md`,
              },
            ],
          });
        },
      }),
      sourceId: "adaptive-reduce",
    });

    expect(report.status).toBe("complete");
    expect(parentAttempts).toBe(2);
    expect(calls).toContain("reduce:0:0-0.0");
    expect(calls).toContain("reduce:0:0-0.1");
  });

  test("invalidates only the terminal frontier after publication failure", async () => {
    const roots = await fixture();
    const failedCalls: string[] = [];
    let blockedPublication = false;
    const failed = await compileLocalMarkdown({
      ...roots,
      model: recordingModel({ calls: failedCalls }),
      onProgress(event) {
        if (event.phase === "publication" && !blockedPublication) {
          writeFileSync(roots.wikiRoot, "block publication\n", "utf8");
          blockedPublication = true;
        }
      },
      sourceId: "publication-retry",
    });

    expect(failed.status).toBe("failed");
    expect(failed.errors).toContainEqual(
      expect.objectContaining({ phase: "publication" }),
    );

    await rm(roots.wikiRoot, { force: true });
    await mkdir(roots.wikiRoot, { recursive: true });

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      ...roots,
      model: recordingModel({ calls: resumedCalls }),
      sourceId: "publication-retry",
    });
    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    expect(
      resumedCalls.filter((call) => call.startsWith("reduce:")),
    ).toHaveLength(1);
  });

  test("fails closed when frozen level-zero artifacts no longer match receipts", async () => {
    const roots = await fixture();
    const controller = new AbortController();
    await compileLocalMarkdown({
      ...roots,
      limits: { maxReduceArtifacts: 2, maxShardDocuments: 1 },
      model: recordingModel({
        calls: [],
        onReduce: () => controller.abort(),
      }),
      signal: controller.signal,
      sourceId: "scope-corruption",
    });

    const ledgerPath = join(
      roots.stateRoot,
      "local-markdown",
      "scope-corruption",
      "ledger.sqlite",
    );
    const ledger = new Database(ledgerPath);
    const row = ledger
      .prepare(
        "SELECT chunk_id, compatibility_key, artifacts_json FROM receipts LIMIT 1",
      )
      .get() as {
      artifacts_json: string;
      chunk_id: string;
      compatibility_key: string;
    };
    const artifacts = JSON.parse(row.artifacts_json) as Array<{
      content: string;
    }>;
    artifacts[0].content = "tampered receipt";
    ledger
      .prepare(
        "UPDATE receipts SET artifacts_json = ? WHERE chunk_id = ? AND compatibility_key = ?",
      )
      .run(JSON.stringify(artifacts), row.chunk_id, row.compatibility_key);
    ledger.close();

    const report = await compileLocalMarkdown({
      ...roots,
      limits: { maxReduceArtifacts: 2, maxShardDocuments: 1 },
      model: recordingModel({ calls: [] }),
      sourceId: "scope-corruption",
    });
    expect(report.status).toBe("failed");
    expect(report.errors).toContainEqual(
      expect.objectContaining({
        errorClass: "reduction_checkpoint_corrupt",
        phase: "reduction",
      }),
    );
  });

  test("preserves provider error classification through reduction retry exhaustion", async () => {
    const roots = await fixture();
    const calls: string[] = [];
    const report = await compileLocalMarkdown({
      ...roots,
      model: recordingModel({
        calls,
        reduce: () =>
          Promise.reject(
            Object.assign(new Error("credentials rejected"), { status: 401 }),
          ),
      }),
      sourceId: "reduce-auth-failure",
    });

    expect(report.status).toBe("failed");
    expect(report.errors).toContainEqual(
      expect.objectContaining({
        errorClass: "authentication",
        phase: "reduction",
      }),
    );
  });

  test.each([
    ["empty", () => Promise.resolve({ artifacts: [] })],
    [
      "unsafe path",
      () =>
        Promise.resolve({
          artifacts: [{ content: "bad", path: "../escape.md" }],
        }),
    ],
    [
      "structured parse failure",
      () =>
        Promise.reject(
          Object.assign(new Error("could not parse"), {
            lc_error_code: "OUTPUT_PARSING_FAILURE",
          }),
        ),
    ],
  ])(
    "classifies %s reduction output as invalid_response",
    async (_name, reduce) => {
      const roots = await fixture();
      const report = await compileLocalMarkdown({
        ...roots,
        limits: { retryAttempts: 1 },
        model: recordingModel({ calls: [], reduce }),
        sourceId: `invalid-${_name.replaceAll(" ", "-")}`,
      });

      expect(report.status).toBe("failed");
      expect(report.errors).toContainEqual(
        expect.objectContaining({
          errorClass: "invalid_response",
          phase: "reduction",
        }),
      );
    },
  );

  test("resumes final-checkpoint and pointer-finalization gaps with zero model calls", async () => {
    const roots = await fixture();
    let crashBeforePublication = true;
    const firstCalls: string[] = [];
    await expect(
      compileLocalMarkdown({
        ...roots,
        model: recordingModel({ calls: firstCalls }),
        onProgress(event) {
          if (event.phase === "integrity" && crashBeforePublication) {
            crashBeforePublication = false;
            throw new Error("injected crash before publication");
          }
        },
        sourceId: "publication-gaps",
      }),
    ).rejects.toThrow("injected crash before publication");

    const ledgerPath = join(
      roots.stateRoot,
      "local-markdown",
      "publication-gaps",
      "ledger.sqlite",
    );
    const ledger = new Database(ledgerPath);
    ledger.exec(`
      CREATE TRIGGER fail_publication_finalize
      BEFORE INSERT ON publication_attempts
      BEGIN
        SELECT RAISE(ABORT, 'injected finalization failure');
      END;
    `);
    ledger.close();

    const gapCalls: string[] = [];
    await expect(
      compileLocalMarkdown({
        ...roots,
        model: recordingModel({ calls: gapCalls }),
        sourceId: "publication-gaps",
      }),
    ).rejects.toMatchObject({ errorClass: "reduction_finalization" });
    expect(gapCalls).toEqual([]);

    const repair = new Database(ledgerPath);
    repair.exec("DROP TRIGGER fail_publication_finalize");
    repair.close();
    const finalCalls: string[] = [];
    const final = await compileLocalMarkdown({
      ...roots,
      model: recordingModel({ calls: finalCalls }),
      sourceId: "publication-gaps",
    });
    expect(final.status).toBe("complete");
    expect(final.counts.mapCalls).toBe(0);
    expect(final.counts.reduceCalls).toBe(0);
    expect(finalCalls).toEqual([]);
  });

  test("bypasses reduction checkpoints for an all-no-content corpus", async () => {
    const roots = await fixture();
    let reduceCalls = 0;
    const model = recordingModel({ calls: [] });
    model.compileShard = (input) =>
      Promise.resolve({
        receipts: input.chunks.map((chunk) => ({
          chunkId: chunk.id,
          reason: "no durable content",
          status: "no-content" as const,
        })),
      });
    model.reduce = () => {
      reduceCalls += 1;
      return Promise.resolve({ artifacts: [] });
    };

    const report = await compileLocalMarkdown({
      ...roots,
      model,
      sourceId: "empty-reduction",
    });
    expect(report.status).toBe("complete");
    expect(reduceCalls).toBe(0);
    const ledger = new Database(
      join(
        roots.stateRoot,
        "local-markdown",
        "empty-reduction",
        "ledger.sqlite",
      ),
      { readonly: true },
    );
    expect(
      ledger.prepare("SELECT COUNT(*) FROM reduction_jobs").pluck().get(),
    ).toBe(0);
    ledger.close();
  });

  test("replays only a provider result whose node commit did not happen", async () => {
    const roots = await fixture();
    let injected = false;
    const firstCalls: string[] = [];
    const first = await compileLocalMarkdown({
      ...roots,
      limits: { retryAttempts: 1 },
      model: recordingModel({ calls: firstCalls }),
      onProgress(event) {
        if (event.phase !== "reduction" || injected) return;
        injected = true;
        const ledger = new Database(
          join(
            roots.stateRoot,
            "local-markdown",
            "node-commit-gap",
            "ledger.sqlite",
          ),
        );
        ledger.exec(`
          CREATE TRIGGER fail_first_node_commit
          BEFORE INSERT ON reduction_nodes
          BEGIN
            SELECT RAISE(ABORT, 'injected node commit gap');
          END;
        `);
        ledger.close();
      },
      sourceId: "node-commit-gap",
    });
    expect(first.status).toBe("failed");
    expect(firstCalls.filter((call) => call.startsWith("reduce:"))).toEqual([
      "reduce:0:0-0",
    ]);

    const ledgerPath = join(
      roots.stateRoot,
      "local-markdown",
      "node-commit-gap",
      "ledger.sqlite",
    );
    const ledger = new Database(ledgerPath);
    expect(
      ledger.prepare("SELECT COUNT(*) FROM reduction_nodes").pluck().get(),
    ).toBe(0);
    ledger.exec("DROP TRIGGER fail_first_node_commit");
    ledger.close();

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      ...roots,
      limits: { retryAttempts: 1 },
      model: recordingModel({ calls: resumedCalls }),
      sourceId: "node-commit-gap",
    });
    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    expect(resumedCalls.filter((call) => call.startsWith("reduce:"))).toEqual([
      "reduce:0:0-0",
    ]);
  });

  test("reuses every terminal split leaf when only the final barrier failed", async () => {
    const roots = await fixture();
    let injected = false;
    const splitModel = (calls: string[]) =>
      recordingModel({
        calls,
        reduce(batch) {
          if (batch.batchId === "0-0") {
            return Promise.reject(
              Object.assign(new Error("provider overloaded"), {
                type: "overloaded_error",
              }),
            );
          }
          return Promise.resolve({
            artifacts: [
              {
                content: `# ${batch.batchId}\n`,
                path: `reduced/${batch.batchId}.md`,
              },
            ],
          });
        },
      });
    const limits = {
      maxReduceArtifacts: 5,
      maxReduceBytes: 10_000,
      maxReduceTokens: 10_000,
      retryBaseDelayMs: 0,
    };
    const firstCalls: string[] = [];
    const first = await compileLocalMarkdown({
      ...roots,
      limits,
      model: splitModel(firstCalls),
      onProgress(event) {
        if (event.phase !== "reduction" || injected) return;
        injected = true;
        const ledger = new Database(
          join(
            roots.stateRoot,
            "local-markdown",
            "barrier-gap",
            "ledger.sqlite",
          ),
        );
        ledger.exec(`
          CREATE TRIGGER fail_final_barrier
          BEFORE UPDATE OF status ON reduction_jobs
          WHEN NEW.status = 'complete'
          BEGIN
            SELECT RAISE(ABORT, 'injected barrier gap');
          END;
        `);
        ledger.close();
      },
      sourceId: "barrier-gap",
    });
    expect(first.status).toBe("failed");
    expect(firstCalls).toContain("reduce:0:0-0.0");
    expect(firstCalls).toContain("reduce:0:0-0.1");

    const ledgerPath = join(
      roots.stateRoot,
      "local-markdown",
      "barrier-gap",
      "ledger.sqlite",
    );
    const ledger = new Database(ledgerPath);
    expect(
      ledger
        .prepare("SELECT COUNT(*) FROM reduction_nodes WHERE kind = 'complete'")
        .pluck()
        .get(),
    ).toBe(2);
    ledger.exec("DROP TRIGGER fail_final_barrier");
    ledger.close();

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      ...roots,
      limits,
      model: splitModel(resumedCalls),
      sourceId: "barrier-gap",
    });
    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    expect(resumed.counts.reduceCalls).toBe(0);
    expect(resumedCalls).toEqual([]);
  });

  test.each([
    [
      "input JSON and digest",
      (ledger: Database.Database) => {
        const row = ledger
          .prepare(
            "SELECT node_id, input_json FROM reduction_nodes WHERE kind = 'complete'",
          )
          .get() as { input_json: string; node_id: string };
        const artifacts = JSON.parse(row.input_json) as Array<{
          content: string;
        }>;
        artifacts[0].content = "tampered input";
        const json = JSON.stringify(artifacts);
        ledger
          .prepare(
            "UPDATE reduction_nodes SET input_json = ?, input_digest = ? WHERE node_id = ?",
          )
          .run(json, digest(json), row.node_id);
      },
    ],
    [
      "output JSON, digest, and source references",
      (ledger: Database.Database) => {
        const row = ledger
          .prepare(
            "SELECT node_id, output_json FROM reduction_nodes WHERE kind = 'complete'",
          )
          .get() as { node_id: string; output_json: string };
        const artifacts = JSON.parse(row.output_json) as Array<{
          sourceRefs: unknown[];
        }>;
        artifacts[0].sourceRefs = [];
        const json = JSON.stringify(artifacts);
        ledger
          .prepare(
            "UPDATE reduction_nodes SET output_json = ?, output_digest = ? WHERE node_id = ?",
          )
          .run(json, digest(json), row.node_id);
      },
    ],
    [
      "split child membership",
      (ledger: Database.Database) => {
        const row = ledger
          .prepare(
            "SELECT node_id, children_json FROM reduction_nodes WHERE kind = 'split'",
          )
          .get() as { children_json: string; node_id: string };
        const children = JSON.parse(row.children_json) as unknown[];
        children.reverse();
        ledger
          .prepare(
            "UPDATE reduction_nodes SET children_json = ? WHERE node_id = ?",
          )
          .run(JSON.stringify(children), row.node_id);
      },
    ],
    [
      "provider-visible label",
      (ledger: Database.Database) => {
        ledger
          .prepare(
            "UPDATE reduction_nodes SET batch_id = batch_id || '.tampered' WHERE kind = 'complete'",
          )
          .run();
      },
    ],
    [
      "durable node ID",
      (ledger: Database.Database) => {
        ledger
          .prepare(
            "UPDATE reduction_nodes SET node_id = ? WHERE kind = 'complete'",
          )
          .run("0".repeat(64));
      },
    ],
  ])(
    "fails closed for coordinated persisted %s tampering",
    async (_name, tamper) => {
      const roots = await fixture();
      const controller = new AbortController();
      let parentAttempts = 0;
      const model = recordingModel({
        calls: [],
        onReduce() {
          if (parentAttempts >= 2) controller.abort();
        },
        reduce(batch) {
          if (batch.batchId === "0-0") {
            parentAttempts += 1;
            return Promise.reject(
              Object.assign(new Error("provider overloaded"), {
                type: "overloaded_error",
              }),
            );
          }
          return Promise.resolve({
            artifacts: [
              {
                content: `# ${batch.batchId}\n`,
                path: `reduced/${batch.batchId}.md`,
              },
            ],
          });
        },
      });
      const first = await compileLocalMarkdown({
        ...roots,
        limits: {
          maxReduceArtifacts: 5,
          maxReduceBytes: 10_000,
          maxReduceTokens: 10_000,
          retryBaseDelayMs: 0,
        },
        model,
        signal: controller.signal,
        sourceId: "node-tampering",
      });
      expect(first.status).toBe("incomplete");

      const ledgerPath = join(
        roots.stateRoot,
        "local-markdown",
        "node-tampering",
        "ledger.sqlite",
      );
      const ledger = new Database(ledgerPath);
      tamper(ledger);
      ledger.close();

      const resumed = await compileLocalMarkdown({
        ...roots,
        limits: {
          maxReduceArtifacts: 5,
          maxReduceBytes: 10_000,
          maxReduceTokens: 10_000,
          retryBaseDelayMs: 0,
        },
        model: recordingModel({ calls: [] }),
        sourceId: "node-tampering",
      });
      expect(resumed.status).toBe("failed");
      expect(resumed.errors).toContainEqual(
        expect.objectContaining({
          errorClass: "reduction_checkpoint_corrupt",
          phase: "reduction",
        }),
      );
    },
  );
});
