import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import type {
  LocalMarkdownArtifact,
  LocalMarkdownChunkReceipt,
  LocalMarkdownCompileReport,
  LocalMarkdownModelIdentity,
} from "../types.js";
import type { SourceManifest } from "./manifest.js";
import {
  LOCAL_MARKDOWN_PLANNER_VERSION,
  type PlannedShard,
  type ResolvedPlannerLimits,
} from "./planner.js";

type ReceiptRow = {
  artifacts_json: string;
  chunk_id: string;
  reason: string | null;
  status: LocalMarkdownChunkReceipt["status"];
};

type PublicationRow = {
  paths_json: string;
  report_json: string;
};

export type LocalMarkdownLedger = {
  beginRun: (input: {
    limits: ResolvedPlannerLimits;
    manifest: SourceManifest;
    runId: string;
    shards: PlannedShard[];
  }) => void;
  replaceShardWithChildren: (input: {
    children: PlannedShard[];
    compatibilityKey: string;
    parentShardId: string;
    planId: string;
    runId: string;
    snapshotId: string;
    trigger:
      | "context_length"
      | "invalid_response"
      | "overload"
      | "timeout";
  }) => void;
  resolveAdaptiveShards: (input: {
    compatibilityKey: string;
    planId: string;
    shards: PlannedShard[];
    snapshotId: string;
  }) => PlannedShard[];
  close: () => void;
  completeShard: (input: {
    attempts: number;
    compatibilityKey: string;
    errorClass?: string;
    modelIdentity: LocalMarkdownModelIdentity;
    receipts: LocalMarkdownChunkReceipt[];
    runId: string;
    shard: PlannedShard;
    snapshotId: string;
  }) => void;
  findPublication: (
    snapshotId: string,
    compatibilityKey: string,
  ) => { paths: string[]; report: LocalMarkdownCompileReport } | undefined;
  findReceipt: (
    chunkId: string,
    compatibilityKey: string,
  ) => LocalMarkdownChunkReceipt | undefined;
  finishRun: (runId: string, report: LocalMarkdownCompileReport) => void;
  markShard: (
    runId: string,
    shardId: string,
    status: "failed" | "running",
    error?: string,
  ) => void;
  reclaimAbandonedShards: () => number;
  recordPublication: (input: {
    compatibilityKey: string;
    report: LocalMarkdownCompileReport;
    runId: string;
    snapshotId: string;
    targetPath: string;
  }) => void;
  prune: (input: {
    compatibilityKey: string;
    currentChunkIds: string[];
  }) => void;
  resetReceipts: (chunkIds: string[], compatibilityKey: string) => void;
  resetFailedReceipts: (chunkIds: string[], compatibilityKey: string) => void;
};

function artifactHash(artifact: LocalMarkdownArtifact): string {
  return createHash("sha256")
    .update(artifact.path)
    .update("\0")
    .update(artifact.content)
    .update("\0")
    .update(JSON.stringify(artifact.sourceRefs ?? []))
    .digest("hex");
}

export function createCompatibilityKey(
  identity: LocalMarkdownModelIdentity,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        model: identity.model,
        plannerVersion: LOCAL_MARKDOWN_PLANNER_VERSION,
        promptVersion: identity.promptVersion,
        provider: identity.provider,
      }),
    )
    .digest("hex");
}

export async function openLedger(path: string): Promise<LocalMarkdownLedger> {
  await mkdir(dirname(path), { recursive: true });
  const database = new Database(path);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO schema_migrations(version, applied_at)
      VALUES (1, datetime('now'));

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      snapshot_id TEXT NOT NULL,
      planner_version TEXT NOT NULL,
      limits_json TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      report_json TEXT
    );
    CREATE TABLE IF NOT EXISTS documents (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      source_hash TEXT NOT NULL,
      size INTEGER NOT NULL,
      PRIMARY KEY (run_id, document_id)
    );
    CREATE TABLE IF NOT EXISTS chunks (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      chunk_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      start_byte INTEGER NOT NULL,
      end_byte INTEGER NOT NULL,
      source_hash TEXT NOT NULL,
      PRIMARY KEY (run_id, chunk_id)
    );
    CREATE TABLE IF NOT EXISTS shards (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      shard_id TEXT NOT NULL,
      status TEXT NOT NULL,
      lease_until TEXT,
      error TEXT,
      PRIMARY KEY (run_id, shard_id)
    );
    CREATE TABLE IF NOT EXISTS shard_chunks (
      run_id TEXT NOT NULL,
      shard_id TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (run_id, shard_id, chunk_id),
      FOREIGN KEY (run_id, shard_id) REFERENCES shards(run_id, shard_id)
        ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS receipts (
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
    CREATE TABLE IF NOT EXISTS artifacts (
      chunk_id TEXT NOT NULL,
      compatibility_key TEXT NOT NULL,
      path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      PRIMARY KEY (chunk_id, compatibility_key, path),
      FOREIGN KEY (chunk_id, compatibility_key)
        REFERENCES receipts(chunk_id, compatibility_key) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS publication_attempts (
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
    CREATE TABLE IF NOT EXISTS adaptive_splits (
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
    CREATE TABLE IF NOT EXISTS adaptive_split_chunks (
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
    DROP INDEX IF EXISTS publication_success;
    CREATE INDEX IF NOT EXISTS publication_success
      ON publication_attempts(snapshot_id, compatibility_key)
      WHERE status = 'published';
  `);
  ensureColumn(
    database,
    "receipts",
    "attempt_count",
    "INTEGER NOT NULL DEFAULT 1",
  );
  ensureColumn(database, "receipts", "error_class", "TEXT");
  ensureColumn(database, "receipts", "error_detail", "TEXT");
  database
    .prepare(
      `INSERT OR IGNORE INTO schema_migrations(version, applied_at)
       VALUES (2, datetime('now'))`,
    )
    .run();

  const insertRun = database.prepare(`
    INSERT INTO runs(
      id, snapshot_id, planner_version, limits_json, status, started_at
    ) VALUES (?, ?, ?, ?, 'running', ?)
  `);
  const insertDocument = database.prepare(`
    INSERT INTO documents(
      run_id, document_id, relative_path, source_hash, size
    ) VALUES (?, ?, ?, ?, ?)
  `);
  const insertChunk = database.prepare(`
    INSERT INTO chunks(
      run_id, chunk_id, document_id, start_byte, end_byte, source_hash
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertShard = database.prepare(`
    INSERT INTO shards(run_id, shard_id, status) VALUES (?, ?, 'pending')
  `);
  const insertShardChunk = database.prepare(`
    INSERT INTO shard_chunks(run_id, shard_id, chunk_id, position)
      VALUES (?, ?, ?, ?)
  `);

  const beginRunTransaction = database.transaction(
    (input: {
      limits: ResolvedPlannerLimits;
      manifest: SourceManifest;
      runId: string;
      shards: PlannedShard[];
    }) => {
      insertRun.run(
        input.runId,
        input.manifest.snapshotId,
        LOCAL_MARKDOWN_PLANNER_VERSION,
        JSON.stringify(input.limits),
        new Date().toISOString(),
      );
      for (const entry of input.manifest.entries) {
        insertDocument.run(
          input.runId,
          entry.documentId,
          entry.relativePath,
          entry.hash,
          entry.size,
        );
      }
      const seenChunks = new Set<string>();
      for (const shard of input.shards) {
        insertShard.run(input.runId, shard.id);
        shard.chunks.forEach((chunk, position) => {
          if (!seenChunks.has(chunk.id)) {
            insertChunk.run(
              input.runId,
              chunk.id,
              chunk.documentId,
              chunk.startByte,
              chunk.endByte,
              chunk.sourceHash,
            );
            seenChunks.add(chunk.id);
          }
          insertShardChunk.run(input.runId, shard.id, chunk.id, position);
        });
      }
    },
  );

  const findReceiptStatement = database.prepare(`
    SELECT chunk_id, status, reason, artifacts_json
      FROM receipts WHERE chunk_id = ? AND compatibility_key = ?
  `);
  const insertReceipt = database.prepare(`
    INSERT INTO receipts(
      chunk_id, compatibility_key, snapshot_id, status, reason,
      artifacts_json, provenance_json, completed_at, attempt_count,
      error_class, error_detail
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chunk_id, compatibility_key) DO UPDATE SET
      snapshot_id = excluded.snapshot_id,
      status = excluded.status,
      reason = excluded.reason,
      artifacts_json = excluded.artifacts_json,
      provenance_json = excluded.provenance_json,
      completed_at = excluded.completed_at,
      attempt_count = excluded.attempt_count,
      error_class = excluded.error_class,
      error_detail = excluded.error_detail
    WHERE receipts.status = 'failed'
  `);
  const insertArtifact = database.prepare(`
    INSERT INTO artifacts(chunk_id, compatibility_key, path, content_hash)
      VALUES (?, ?, ?, ?)
  `);
  const updateShard = database.prepare(`
    UPDATE shards SET status = ?, lease_until = NULL, error = ?
      WHERE run_id = ? AND shard_id = ?
  `);
  const completeShardTransaction = database.transaction(
    (input: {
      attempts: number;
      compatibilityKey: string;
      errorClass?: string;
      modelIdentity: LocalMarkdownModelIdentity;
      receipts: LocalMarkdownChunkReceipt[];
      runId: string;
      shard: PlannedShard;
      snapshotId: string;
    }) => {
      const completedAt = new Date().toISOString();
      for (const receipt of input.receipts) {
        const artifacts = receipt.artifacts ?? [];
        insertReceipt.run(
          receipt.chunkId,
          input.compatibilityKey,
          input.snapshotId,
          receipt.status,
          receipt.reason ?? null,
          JSON.stringify(artifacts),
          JSON.stringify({
            attempts: input.attempts,
            completedAt,
            model: input.modelIdentity.model,
            plannerVersion: LOCAL_MARKDOWN_PLANNER_VERSION,
            promptVersion: input.modelIdentity.promptVersion,
            provider: input.modelIdentity.provider,
            snapshotId: input.snapshotId,
          }),
          completedAt,
          input.attempts,
          receipt.status === "failed"
            ? (input.errorClass ?? "model_reported_failure")
            : null,
          receipt.status === "failed" ? (receipt.reason ?? null) : null,
        );
        for (const artifact of artifacts) {
          insertArtifact.run(
            receipt.chunkId,
            input.compatibilityKey,
            artifact.path,
            artifactHash(artifact),
          );
        }
      }
      updateShard.run("complete", null, input.runId, input.shard.id);
    },
  );
  const replaceShardWithChildrenTransaction = database.transaction(
    (input: {
      children: PlannedShard[];
      compatibilityKey: string;
      parentShardId: string;
      planId: string;
      runId: string;
      snapshotId: string;
      trigger:
        | "context_length"
        | "invalid_response"
        | "overload"
        | "timeout";
    }) => {
      if (input.children.length !== 2) {
        throw new Error("Adaptive shard replacement requires two children");
      }
      const [left, right] = input.children;
      database
        .prepare(
          `INSERT INTO adaptive_splits(
             plan_id, snapshot_id, compatibility_key, parent_shard_id,
             left_child_id, right_child_id, trigger, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.planId,
          input.snapshotId,
          input.compatibilityKey,
          input.parentShardId,
          left.id,
          right.id,
          input.trigger,
          new Date().toISOString(),
        );
      updateShard.run(
        "replaced",
        input.trigger,
        input.runId,
        input.parentShardId,
      );
      for (const child of input.children) {
        insertShard.run(input.runId, child.id);
        child.chunks.forEach((chunk, position) => {
          insertShardChunk.run(input.runId, child.id, chunk.id, position);
          database
            .prepare(
              `INSERT INTO adaptive_split_chunks(
                 plan_id, snapshot_id, compatibility_key, child_shard_id,
                 chunk_id, position
               ) VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.planId,
              input.snapshotId,
              input.compatibilityKey,
              child.id,
              chunk.id,
              position,
            );
        });
      }
    },
  );

  return {
    beginRun: (input) => beginRunTransaction(input),
    close: () => database.close(),
    completeShard: (input) => completeShardTransaction(input),
    replaceShardWithChildren: (input) =>
      replaceShardWithChildrenTransaction(input),
    resolveAdaptiveShards(input) {
      const chunkById = new Map(
        input.shards.flatMap((shard) =>
          shard.chunks.map((chunk) => [chunk.id, chunk] as const),
        ),
      );
      const splitRows = database
        .prepare(
          `SELECT parent_shard_id, left_child_id, right_child_id
             FROM adaptive_splits
            WHERE plan_id = ? AND snapshot_id = ? AND compatibility_key = ?`,
        )
        .all(input.planId, input.snapshotId, input.compatibilityKey) as Array<{
        left_child_id: string;
        parent_shard_id: string;
        right_child_id: string;
      }>;
      const memberships = database
        .prepare(
          `SELECT child_shard_id, chunk_id, position
             FROM adaptive_split_chunks
            WHERE plan_id = ? AND snapshot_id = ? AND compatibility_key = ?
            ORDER BY child_shard_id, position`,
        )
        .all(input.planId, input.snapshotId, input.compatibilityKey) as Array<{
        child_shard_id: string;
        chunk_id: string;
        position: number;
      }>;
      const childMembership = new Map<string, PlannedShard["chunks"]>();
      for (const membership of memberships) {
        const chunk = chunkById.get(membership.chunk_id);
        if (chunk === undefined) {
          throw new Error("Adaptive split references an unknown plan chunk");
        }
        const childChunks =
          childMembership.get(membership.child_shard_id) ?? [];
        childChunks.push(chunk);
        childMembership.set(membership.child_shard_id, childChunks);
      }
      const splits = new Map(
        splitRows.map((row) => [row.parent_shard_id, row] as const),
      );
      const expand = (shard: PlannedShard): PlannedShard[] => {
        const split = splits.get(shard.id);
        if (split === undefined) return [shard];
        return [split.left_child_id, split.right_child_id].flatMap((id) => {
          const chunks = childMembership.get(id);
          if (chunks === undefined || chunks.length === 0) {
            throw new Error("Adaptive split has missing child membership");
          }
          return expand({ chunks, id });
        });
      };
      return input.shards.flatMap(expand);
    },
    findPublication(snapshotId, compatibilityKey) {
      const row = database
        .prepare(
          `SELECT paths_json, report_json FROM publication_attempts
             WHERE snapshot_id = ? AND compatibility_key = ?
               AND status = 'published'
             ORDER BY id DESC LIMIT 1`,
        )
        .get(snapshotId, compatibilityKey) as PublicationRow | undefined;
      return row === undefined
        ? undefined
        : {
            paths: JSON.parse(row.paths_json) as string[],
            report: JSON.parse(row.report_json) as LocalMarkdownCompileReport,
          };
    },
    findReceipt(chunkId, compatibilityKey) {
      const row = findReceiptStatement.get(chunkId, compatibilityKey) as
        ReceiptRow | undefined;
      return row === undefined
        ? undefined
        : {
            artifacts: JSON.parse(
              row.artifacts_json,
            ) as LocalMarkdownArtifact[],
            chunkId: row.chunk_id,
            reason: row.reason ?? undefined,
            status: row.status,
          };
    },
    finishRun(runId, report) {
      database
        .prepare(
          `UPDATE runs SET status = ?, finished_at = ?, report_json = ?
             WHERE id = ?`,
        )
        .run(
          report.status,
          new Date().toISOString(),
          JSON.stringify(report),
          runId,
        );
    },
    markShard(runId, shardId, status, error) {
      if (status === "running") {
        database
          .prepare(
            `UPDATE shards SET status = 'running',
               lease_until = datetime('now', '+15 minutes'), error = NULL
               WHERE run_id = ? AND shard_id = ?`,
          )
          .run(runId, shardId);
        return;
      }
      updateShard.run(status, error ?? null, runId, shardId);
    },
    reclaimAbandonedShards() {
      return database
        .prepare(
          `UPDATE shards SET status = 'pending', lease_until = NULL,
             error = 'reclaimed after previous compiler stopped'
             WHERE status = 'running'`,
        )
        .run().changes;
    },
    recordPublication(input) {
      database
        .prepare(
          `INSERT INTO publication_attempts(
             run_id, snapshot_id, compatibility_key, target_path, status,
             paths_json, report_json, attempted_at
           ) VALUES (?, ?, ?, ?, 'published', ?, ?, ?)`,
        )
        .run(
          input.runId,
          input.snapshotId,
          input.compatibilityKey,
          input.targetPath,
          JSON.stringify(input.report.publishedPaths),
          JSON.stringify(input.report),
          new Date().toISOString(),
        );
    },
    prune(input) {
      database.exec(`
        CREATE TEMP TABLE IF NOT EXISTS retained_local_markdown_chunks (
          chunk_id TEXT PRIMARY KEY
        );
        DELETE FROM retained_local_markdown_chunks;
      `);
      const retainChunk = database.prepare(
        `INSERT INTO retained_local_markdown_chunks(chunk_id) VALUES (?)`,
      );
      database.transaction(() => {
        for (const chunkId of input.currentChunkIds) {
          retainChunk.run(chunkId);
        }
        database
          .prepare(
            `DELETE FROM receipts
               WHERE compatibility_key <> ?
                  OR chunk_id NOT IN (
                    SELECT chunk_id FROM retained_local_markdown_chunks
                  )`,
          )
          .run(input.compatibilityKey);
        database.exec(`
          DELETE FROM runs
            WHERE id NOT IN (
              SELECT id FROM runs
                ORDER BY started_at DESC, rowid DESC LIMIT 20
            );
        `);
      })();
    },
    resetReceipts(chunkIds, compatibilityKey) {
      const remove = database.prepare(
        `DELETE FROM receipts WHERE chunk_id = ? AND compatibility_key = ?`,
      );
      database.transaction(() => {
        for (const chunkId of chunkIds) {
          remove.run(chunkId, compatibilityKey);
        }
      })();
    },
    resetFailedReceipts(chunkIds, compatibilityKey) {
      const remove = database.prepare(
        `DELETE FROM receipts
           WHERE chunk_id = ? AND compatibility_key = ? AND status = 'failed'`,
      );
      database.transaction(() => {
        for (const chunkId of chunkIds) {
          remove.run(chunkId, compatibilityKey);
        }
      })();
    },
  };
}

function ensureColumn(
  database: Database.Database,
  table: string,
  column: string,
  declaration: string,
): void {
  const columns = database
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{
    name: string;
  }>;
  if (!columns.some((existing) => existing.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
  }
}
