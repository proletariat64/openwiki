import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import type { LocalMarkdownCompileReport } from "../../src/local-markdown/types.ts";
import {
  LedgerSchemaIncompatibleError,
  ReductionCheckpointCorruptionError,
  openLedger,
  type ReductionFrontierDescriptor,
} from "../../src/local-markdown/internal/ledger.ts";

const legacyTables = [
  "adaptive_split_chunks",
  "adaptive_splits",
  "artifacts",
  "chunks",
  "documents",
  "publication_attempts",
  "receipts",
  "runs",
  "schema_migrations",
  "shard_chunks",
  "shards",
] as const;

async function createLegacyLedger(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "openwiki-reduction-ledger-"));
  const path = join(root, "ledger.sqlite");
  const database = new Database(path);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      snapshot_id TEXT NOT NULL,
      planner_version TEXT NOT NULL,
      limits_json TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      report_json TEXT
    );
    CREATE TABLE documents (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      size INTEGER NOT NULL,
      PRIMARY KEY (run_id, document_id)
    );
    CREATE TABLE chunks (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      chunk_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      start_byte INTEGER NOT NULL,
      end_byte INTEGER NOT NULL,
      source_hash TEXT NOT NULL,
      PRIMARY KEY (run_id, chunk_id)
    );
    CREATE TABLE shards (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      shard_id TEXT NOT NULL,
      status TEXT NOT NULL,
      lease_until TEXT,
      error TEXT,
      PRIMARY KEY (run_id, shard_id)
    );
    CREATE TABLE shard_chunks (
      run_id TEXT NOT NULL,
      shard_id TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (run_id, shard_id, chunk_id),
      FOREIGN KEY (run_id, shard_id) REFERENCES shards(run_id, shard_id)
        ON DELETE CASCADE
    );
    CREATE TABLE receipts (
      chunk_id TEXT NOT NULL,
      compatibility_key TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      artifacts_json TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      error_class TEXT,
      error_detail TEXT,
      PRIMARY KEY (chunk_id, compatibility_key)
    );
    CREATE TABLE artifacts (
      chunk_id TEXT NOT NULL,
      compatibility_key TEXT NOT NULL,
      path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      PRIMARY KEY (chunk_id, compatibility_key, path),
      FOREIGN KEY (chunk_id, compatibility_key)
        REFERENCES receipts(chunk_id, compatibility_key) ON DELETE CASCADE
    );
    CREATE TABLE publication_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      snapshot_id TEXT NOT NULL,
      compatibility_key TEXT NOT NULL,
      target_path TEXT NOT NULL,
      status TEXT NOT NULL,
      paths_json TEXT NOT NULL,
      report_json TEXT NOT NULL,
      attempted_at TEXT NOT NULL
    );
    CREATE TABLE adaptive_splits (
      plan_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      compatibility_key TEXT NOT NULL,
      parent_shard_id TEXT NOT NULL,
      left_child_id TEXT NOT NULL,
      right_child_id TEXT NOT NULL,
      trigger TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (
        plan_id, snapshot_id, compatibility_key, parent_shard_id
      )
    );
    CREATE TABLE adaptive_split_chunks (
      plan_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      compatibility_key TEXT NOT NULL,
      child_shard_id TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (
        plan_id, snapshot_id, compatibility_key, child_shard_id, chunk_id
      )
    );
    CREATE INDEX publication_success
      ON publication_attempts(snapshot_id, compatibility_key)
      WHERE status = 'published';

    INSERT INTO schema_migrations VALUES (1, '2026-08-01T00:00:00Z');
    INSERT INTO schema_migrations VALUES (2, '2026-08-02T00:00:00Z');
    INSERT INTO runs VALUES (
      'run-legacy', 'snapshot-legacy', '3', '{"fixture":true}', 'complete',
      '2026-08-03T00:00:00Z', '2026-08-03T01:00:00Z', '{"legacy":true}'
    );
    INSERT INTO documents VALUES (
      'run-legacy', 'document-legacy', 'legacy.md', 'source-hash', 17
    );
    INSERT INTO chunks VALUES (
      'run-legacy', 'chunk-legacy', 'document-legacy', 0, 17, 'source-hash'
    );
    INSERT INTO shards VALUES (
      'run-legacy', 'shard-parent', 'replaced', NULL, 'overload'
    );
    INSERT INTO shards VALUES (
      'run-legacy', 'shard-left', 'complete', NULL, NULL
    );
    INSERT INTO shard_chunks VALUES (
      'run-legacy', 'shard-left', 'chunk-legacy', 0
    );
    INSERT INTO receipts VALUES (
      'chunk-legacy', 'compatibility-legacy', 'snapshot-legacy',
      'contributed', NULL,
      '[{"path":"legacy.md","content":"legacy","sourceRefs":[]}]',
      '{"legacy":true}', '2026-08-03T00:30:00Z', 2, NULL, NULL
    );
    INSERT INTO artifacts VALUES (
      'chunk-legacy', 'compatibility-legacy', 'legacy.md', 'artifact-hash'
    );
    INSERT INTO publication_attempts(
      run_id, snapshot_id, compatibility_key, target_path, status,
      paths_json, report_json, attempted_at
    ) VALUES (
      'run-legacy', 'snapshot-legacy', 'compatibility-legacy', '/wiki',
      'published', '["legacy.md"]', '{"legacy":true}',
      '2026-08-03T01:00:00Z'
    );
    INSERT INTO adaptive_splits VALUES (
      'plan-legacy', 'snapshot-legacy', 'compatibility-legacy',
      'shard-parent', 'shard-left', 'shard-right', 'overload',
      '2026-08-03T00:15:00Z'
    );
    INSERT INTO adaptive_split_chunks VALUES (
      'plan-legacy', 'snapshot-legacy', 'compatibility-legacy',
      'shard-left', 'chunk-legacy', 0
    );
  `);
  database.close();
  return path;
}

function dumpLegacyRows(path: string): Record<string, unknown[]> {
  const database = new Database(path, { readonly: true });
  const dump = Object.fromEntries(
    legacyTables.map((table) => [
      table,
      database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
  database.close();
  return dump;
}

function digest(json: string): string {
  return createHash("sha256").update(json).digest("hex");
}

const scope = {
  checkpointVersion: "reduce-checkpoint-v1",
  compatibilityKey: "compatibility-a",
  jobKey: "job-a",
  planId: "plan-a",
  snapshotId: "snapshot-a",
};

const initialInputJson = JSON.stringify([
  { content: "a", path: "a.md", sourceRefs: [] },
  { content: "b", path: "b.md", sourceRefs: [] },
]);

describe("Local Markdown reduction ledger", () => {
  test("migrates a populated legacy-v3 ledger exactly once without rewriting legacy rows", async () => {
    const path = await createLegacyLedger();
    const before = dumpLegacyRows(path);

    (await openLedger(path)).close();
    const afterFirstOpen = dumpLegacyRows(path);
    const database = new Database(path);
    const tables = database
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          ORDER BY name`,
      )
      .pluck()
      .all();
    const indexes = database
      .prepare(
        `SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'reduction_nodes_level'`,
      )
      .pluck()
      .all();
    const publicationIndexBeforeSecondOpen = database
      .prepare(
        `SELECT rootpage, sql FROM sqlite_master
          WHERE type = 'index' AND name = 'publication_success'`,
      )
      .get();
    const schemaVersionBeforeSecondOpen = database.pragma("schema_version", {
      simple: true,
    });
    database.close();

    (await openLedger(path)).close();

    const reopened = new Database(path);
    expect(reopened.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(
      reopened
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .pluck()
        .all(),
    ).toEqual([1, 2, 3]);
    expect(tables).toEqual(
      [...legacyTables, "reduction_jobs", "reduction_nodes"].sort(),
    );
    expect(indexes).toEqual(["reduction_nodes_level"]);
    expect(dumpLegacyRows(path)).toEqual(afterFirstOpen);
    expect(afterFirstOpen).toEqual({
      ...before,
      schema_migrations: [
        ...before.schema_migrations,
        expect.objectContaining({ version: 3 }),
      ],
    });
    expect(
      reopened
        .prepare(
          `SELECT rootpage, sql FROM sqlite_master
            WHERE type = 'index' AND name = 'publication_success'`,
        )
        .get(),
    ).toEqual(publicationIndexBeforeSecondOpen);
    expect(reopened.pragma("schema_version", { simple: true })).toBe(
      schemaVersionBeforeSecondOpen,
    );
    reopened.close();
  });

  test("fails closed without stamping or rewriting partial and incompatible reduction tables", async () => {
    const partialPath = await createLegacyLedger();
    const partial = new Database(partialPath);
    partial.exec(`
      CREATE TABLE reduction_jobs (
        job_key TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL
      );
      INSERT INTO reduction_jobs VALUES ('partial-job', 'partial-snapshot');
    `);
    const partialSql = partial
      .prepare(
        `SELECT sql FROM sqlite_master
          WHERE type = 'table' AND name = 'reduction_jobs'`,
      )
      .pluck()
      .get();
    partial.close();

    await expect(openLedger(partialPath)).rejects.toBeInstanceOf(
      LedgerSchemaIncompatibleError,
    );
    const partialAfter = new Database(partialPath);
    expect(
      partialAfter
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .pluck()
        .all(),
    ).toEqual([1, 2]);
    expect(
      partialAfter
        .prepare(
          `SELECT sql FROM sqlite_master
            WHERE type = 'table' AND name = 'reduction_jobs'`,
        )
        .pluck()
        .get(),
    ).toBe(partialSql);
    expect(
      partialAfter
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'table' AND name = 'reduction_nodes'`,
        )
        .get(),
    ).toBeUndefined();
    partialAfter.close();

    const incompatiblePath = await createLegacyLedger();
    const incompatible = new Database(incompatiblePath);
    incompatible.exec(`
      CREATE TABLE reduction_jobs (
        job_key TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL,
        compatibility_key TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        checkpoint_version TEXT NOT NULL,
        limits_json TEXT NOT NULL,
        initial_input_json TEXT NOT NULL,
        initial_input_digest TEXT NOT NULL,
        current_level INTEGER NOT NULL,
        current_input_json TEXT NOT NULL,
        current_input_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'complete')),
        final_frontier_json TEXT,
        final_frontier_digest TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE reduction_nodes (
        job_key TEXT NOT NULL
          REFERENCES reduction_jobs(job_key) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        level INTEGER NOT NULL,
        batch_id TEXT NOT NULL,
        input_json TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        kind TEXT NOT NULL,
        output_json TEXT,
        output_digest TEXT,
        split_trigger TEXT,
        children_json TEXT,
        attempt_count INTEGER NOT NULL,
        producer_run_id TEXT,
        completed_at TEXT NOT NULL,
        PRIMARY KEY(job_key, node_id),
        UNIQUE(job_key, level, batch_id)
      );
    `);
    const incompatibleSql = incompatible
      .prepare(
        `SELECT sql FROM sqlite_master
          WHERE type = 'table' AND name = 'reduction_nodes'`,
      )
      .pluck()
      .get();
    incompatible.close();

    await expect(openLedger(incompatiblePath)).rejects.toMatchObject({
      code: "ledger_schema_incompatible",
      errorClass: "ledger_schema_incompatible",
    });
    const incompatibleAfter = new Database(incompatiblePath);
    expect(
      incompatibleAfter
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .pluck()
        .all(),
    ).toEqual([1, 2]);
    expect(
      incompatibleAfter
        .prepare(
          `SELECT sql FROM sqlite_master
            WHERE type = 'table' AND name = 'reduction_nodes'`,
        )
        .pluck()
        .get(),
    ).toBe(incompatibleSql);
    expect(
      incompatibleAfter
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'index' AND name = 'reduction_nodes_level'`,
        )
        .get(),
    ).toBeUndefined();
    incompatibleAfter.close();
  });
  test("journals complete and split nodes idempotently across reopen", async () => {
    const path = await createLegacyLedger();
    const ledger = await openLedger(path);
    const job = ledger.openReductionJob({
      initialInputDigest: digest(initialInputJson),
      initialInputJson,
      limitsJson: '{"maxArtifacts":24}',
      scope,
    });
    expect(job).toMatchObject({
      ...scope,
      currentInputDigest: digest(initialInputJson),
      currentInputJson: initialInputJson,
      currentLevel: 0,
      status: "active",
    });

    const completeInputJson = JSON.stringify([
      { content: "a", path: "a.md", sourceRefs: [] },
    ]);
    const completeOutputJson = JSON.stringify([
      { content: "A", path: "compiled/a.md", sourceRefs: [] },
    ]);
    const completeInput = {
      attemptCount: 1,
      batchId: "0-0",
      inputDigest: digest(completeInputJson),
      inputJson: completeInputJson,
      jobKey: scope.jobKey,
      level: 0,
      nodeId: "node-complete",
      outputDigest: digest(completeOutputJson),
      outputJson: completeOutputJson,
      producerRunId: "run-1",
    };
    const firstComplete = ledger.commitReductionComplete(completeInput);
    expect(ledger.commitReductionComplete(completeInput)).toEqual(
      firstComplete,
    );

    const splitInputJson = initialInputJson;
    const childrenJson = JSON.stringify([
      {
        batchId: "0-1.0",
        inputDigest: digest(completeInputJson),
        inputJson: completeInputJson,
        nodeId: "node-left",
      },
      {
        batchId: "0-1.1",
        inputDigest: digest(
          JSON.stringify([{ content: "b", path: "b.md", sourceRefs: [] }]),
        ),
        inputJson: JSON.stringify([
          { content: "b", path: "b.md", sourceRefs: [] },
        ]),
        nodeId: "node-right",
      },
    ]);
    const splitInput = {
      attemptCount: 2,
      batchId: "0-1",
      childrenJson,
      inputDigest: digest(splitInputJson),
      inputJson: splitInputJson,
      jobKey: scope.jobKey,
      level: 0,
      nodeId: "node-split",
      producerRunId: "run-1",
      splitTrigger: "overload" as const,
    };
    const firstSplit = ledger.commitReductionSplit(splitInput);
    expect(ledger.commitReductionSplit(splitInput)).toEqual(firstSplit);
    expect(() =>
      ledger.commitReductionComplete({
        ...completeInput,
        batchId: "0-9",
        outputDigest: digest("[]"),
        outputJson: "[]",
      }),
    ).toThrow(ReductionCheckpointCorruptionError);
    ledger.close();

    const reopened = await openLedger(path);
    expect(
      reopened.openReductionJob({
        initialInputDigest: digest(initialInputJson),
        initialInputJson,
        limitsJson: '{"maxArtifacts":24}',
        scope,
      }),
    ).toEqual(job);
    expect(reopened.findReductionNode(scope.jobKey, "node-complete")).toEqual(
      firstComplete,
    );
    expect(reopened.findReductionNode(scope.jobKey, "node-split")).toEqual(
      firstSplit,
    );
    expect(() =>
      reopened.openReductionJob({
        initialInputDigest: digest(initialInputJson),
        initialInputJson,
        limitsJson: '{"maxArtifacts":12}',
        scope,
      }),
    ).toThrow(ReductionCheckpointCorruptionError);
    reopened.close();
  });
  test("advances barriers, invalidates final leaves, and cleans all scopes", async () => {
    const path = await createLegacyLedger();
    const ledger = await openLedger(path);
    ledger.openReductionJob({
      initialInputDigest: digest(initialInputJson),
      initialInputJson,
      limitsJson: '{"maxArtifacts":24}',
      scope,
    });
    const levelZeroOutputJson = JSON.stringify([
      { content: "A", path: "a.md", sourceRefs: [] },
      { content: "B", path: "b.md", sourceRefs: [] },
    ]);
    const levelZero = ledger.commitReductionComplete({
      attemptCount: 1,
      batchId: "0-0",
      inputDigest: digest(initialInputJson),
      inputJson: initialInputJson,
      jobKey: scope.jobKey,
      level: 0,
      nodeId: "node-level-zero",
      outputDigest: digest(levelZeroOutputJson),
      outputJson: levelZeroOutputJson,
      producerRunId: "run-1",
    });
    const levelZeroFrontier: ReductionFrontierDescriptor[] = [
      {
        batchId: levelZero.batchId,
        nodeId: levelZero.nodeId,
        outputDigest: levelZero.outputDigest,
      },
    ];
    expect(
      ledger.advanceReductionJob({
        completedFrontier: levelZeroFrontier,
        expectedCurrentInputDigest: digest(initialInputJson),
        expectedLevel: 0,
        jobKey: scope.jobKey,
        transition: {
          inputDigest: digest(levelZeroOutputJson),
          inputJson: levelZeroOutputJson,
          kind: "next",
          level: 1,
        },
      }),
    ).toMatchObject({ currentLevel: 1, status: "active" });

    const leftJson = JSON.stringify([
      { content: "A", path: "a.md", sourceRefs: [] },
    ]);
    const rightJson = JSON.stringify([
      { content: "B", path: "b.md", sourceRefs: [] },
    ]);
    ledger.commitReductionSplit({
      attemptCount: 2,
      batchId: "1-0",
      childrenJson: JSON.stringify([
        {
          batchId: "1-0.0",
          inputDigest: digest(leftJson),
          inputJson: leftJson,
          nodeId: "node-terminal-left",
        },
        {
          batchId: "1-0.1",
          inputDigest: digest(rightJson),
          inputJson: rightJson,
          nodeId: "node-terminal-right",
        },
      ]),
      inputDigest: digest(levelZeroOutputJson),
      inputJson: levelZeroOutputJson,
      jobKey: scope.jobKey,
      level: 1,
      nodeId: "node-terminal-parent",
      producerRunId: "run-1",
      splitTrigger: "timeout",
    });
    const left = ledger.commitReductionComplete({
      attemptCount: 1,
      batchId: "1-0.0",
      inputDigest: digest(leftJson),
      inputJson: leftJson,
      jobKey: scope.jobKey,
      level: 1,
      nodeId: "node-terminal-left",
      outputDigest: digest(leftJson),
      outputJson: leftJson,
      producerRunId: "run-1",
    });
    const right = ledger.commitReductionComplete({
      attemptCount: 1,
      batchId: "1-0.1",
      inputDigest: digest(rightJson),
      inputJson: rightJson,
      jobKey: scope.jobKey,
      level: 1,
      nodeId: "node-terminal-right",
      outputDigest: digest(rightJson),
      outputJson: rightJson,
      producerRunId: "run-1",
    });
    const finalFrontier: ReductionFrontierDescriptor[] = [left, right].map(
      (node) => ({
        batchId: node.batchId,
        nodeId: node.nodeId,
        outputDigest: node.outputDigest,
      }),
    );
    const finalFrontierJson = JSON.stringify(finalFrontier);
    expect(
      ledger.advanceReductionJob({
        completedFrontier: finalFrontier,
        expectedCurrentInputDigest: digest(levelZeroOutputJson),
        expectedLevel: 1,
        jobKey: scope.jobKey,
        transition: {
          frontierDigest: digest(finalFrontierJson),
          frontierJson: finalFrontierJson,
          kind: "complete",
        },
      }),
    ).toMatchObject({
      finalFrontierJson,
      status: "complete",
    });

    ledger.invalidateReductionFrontier(scope.jobKey);
    expect(
      ledger.openReductionJob({
        initialInputDigest: digest(initialInputJson),
        initialInputJson,
        limitsJson: '{"maxArtifacts":24}',
        scope,
      }),
    ).toMatchObject({
      currentInputJson: levelZeroOutputJson,
      currentLevel: 1,
      status: "active",
    });
    expect(
      ledger.findReductionNode(scope.jobKey, "node-terminal-left"),
    ).toBeUndefined();
    expect(
      ledger.findReductionNode(scope.jobKey, "node-terminal-right"),
    ).toBeUndefined();
    expect(
      ledger.findReductionNode(scope.jobKey, "node-terminal-parent"),
    ).toMatchObject({ kind: "split" });
    expect(
      ledger.findReductionNode(scope.jobKey, "node-level-zero"),
    ).toMatchObject({ kind: "complete" });

    ledger.openReductionJob({
      initialInputDigest: digest(initialInputJson),
      initialInputJson,
      limitsJson: '{"maxArtifacts":24}',
      scope: { ...scope, jobKey: "job-b", planId: "plan-b" },
    });
    ledger.clearReductionJobs();
    const database = new Database(path, { readonly: true });
    expect(
      database.prepare("SELECT count(*) FROM reduction_jobs").pluck().get(),
    ).toBe(0);
    expect(
      database.prepare("SELECT count(*) FROM reduction_nodes").pluck().get(),
    ).toBe(0);
    database.close();
    ledger.close();
  });
  test("atomically publishes, finishes the run, and cleans all scopes", async () => {
    const path = await createLegacyLedger();
    const ledger = await openLedger(path);
    ledger.openReductionJob({
      initialInputDigest: digest(initialInputJson),
      initialInputJson,
      limitsJson: '{"maxArtifacts":24}',
      scope,
    });
    const report = {
      counts: {
        contributedChunks: 1,
        contributedDocuments: 1,
        failedChunks: 0,
        failedDocuments: 0,
        mapCalls: 0,
        noContentChunks: 0,
        noContentDocuments: 0,
        plannedChunks: 1,
        reduceCalls: 0,
        reusedChunks: 1,
        reusedDocuments: 1,
        sourceDocuments: 1,
        terminalChunks: 1,
        terminalDocuments: 1,
      },
      errors: [],
      integrity: { changedPaths: [], verified: true },
      publishedPaths: ["legacy.md"],
      runId: "run-legacy",
      snapshotId: "snapshot-legacy",
      status: "complete",
    } satisfies LocalMarkdownCompileReport;

    expect(() =>
      ledger.finalizePublicationAndRun({
        compatibilityKey: "compatibility-legacy",
        report: { ...report, runId: "missing-run" },
        runId: "missing-run",
        snapshotId: "snapshot-legacy",
        targetPath: "/wiki",
      }),
    ).toThrow();
    const beforeSuccess = new Database(path, { readonly: true });
    expect(
      beforeSuccess
        .prepare("SELECT count(*) FROM reduction_jobs")
        .pluck()
        .get(),
    ).toBe(1);
    beforeSuccess.close();

    ledger.finalizePublicationAndRun({
      compatibilityKey: "compatibility-legacy",
      report,
      runId: "run-legacy",
      snapshotId: "snapshot-legacy",
      targetPath: "/wiki",
    });
    const database = new Database(path, { readonly: true });
    expect(
      database
        .prepare(`SELECT status, report_json FROM runs WHERE id = 'run-legacy'`)
        .get(),
    ).toEqual({ report_json: JSON.stringify(report), status: "complete" });
    expect(
      database
        .prepare(
          `SELECT status, paths_json, report_json
             FROM publication_attempts ORDER BY id DESC LIMIT 1`,
        )
        .get(),
    ).toEqual({
      paths_json: JSON.stringify(report.publishedPaths),
      report_json: JSON.stringify(report),
      status: "published",
    });
    expect(
      database.prepare("SELECT count(*) FROM reduction_jobs").pluck().get(),
    ).toBe(0);
    expect(
      database.prepare("SELECT count(*) FROM reduction_nodes").pluck().get(),
    ).toBe(0);
    database.close();
    ledger.close();
  });
});

void LedgerSchemaIncompatibleError;
