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

type ReductionJobRow = {
  checkpoint_version: string;
  compatibility_key: string;
  created_at: string;
  current_input_digest: string;
  current_input_json: string;
  current_level: number;
  final_frontier_digest: string | null;
  final_frontier_json: string | null;
  initial_input_digest: string;
  initial_input_json: string;
  job_key: string;
  limits_json: string;
  plan_id: string;
  snapshot_id: string;
  status: "active" | "complete";
  updated_at: string;
};

type ReductionNodeRow = {
  attempt_count: number;
  batch_id: string;
  children_json: string | null;
  completed_at: string;
  input_digest: string;
  input_json: string;
  job_key: string;
  kind: "complete" | "split";
  level: number;
  node_id: string;
  output_digest: string | null;
  output_json: string | null;
  producer_run_id: string | null;
  split_trigger: ReductionSplitNode["splitTrigger"] | null;
};

export class LedgerSchemaIncompatibleError extends Error {
  readonly code = "ledger_schema_incompatible";
  readonly errorClass = "ledger_schema_incompatible";

  constructor(message: string) {
    super(message);
    this.name = "LedgerSchemaIncompatibleError";
  }
}

export class ReductionCheckpointCorruptionError extends Error {
  readonly code = "reduction_checkpoint_corrupt";
  readonly errorClass = "reduction_checkpoint_corrupt";

  constructor(message: string) {
    super(message);
    this.name = "ReductionCheckpointCorruptionError";
  }
}

export class ReductionFinalizationError extends Error {
  readonly code = "reduction_finalization";
  readonly errorClass = "reduction_finalization";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReductionFinalizationError";
  }
}

export type ReductionJobScope = {
  checkpointVersion: string;
  compatibilityKey: string;
  jobKey: string;
  planId: string;
  snapshotId: string;
};

export type ReductionFrontierDescriptor = {
  batchId: string;
  nodeId: string;
  outputDigest: string;
};

export type ReductionChildDescriptor = {
  batchId: string;
  inputDigest: string;
  inputJson: string;
  nodeId: string;
};

export type ReductionJob = ReductionJobScope & {
  createdAt: string;
  currentInputDigest: string;
  currentInputJson: string;
  currentLevel: number;
  finalFrontierDigest?: string;
  finalFrontierJson?: string;
  initialInputDigest: string;
  initialInputJson: string;
  limitsJson: string;
  status: "active" | "complete";
  updatedAt: string;
};

type ReductionNodeBase = {
  attemptCount: number;
  batchId: string;
  completedAt: string;
  inputDigest: string;
  inputJson: string;
  jobKey: string;
  level: number;
  nodeId: string;
  producerRunId?: string;
};

export type ReductionCompleteNode = ReductionNodeBase & {
  kind: "complete";
  outputDigest: string;
  outputJson: string;
};

export type ReductionSplitNode = ReductionNodeBase & {
  childrenJson: string;
  kind: "split";
  splitTrigger: "context_length" | "invalid_response" | "overload" | "timeout";
};

export type ReductionNode = ReductionCompleteNode | ReductionSplitNode;

export type ReductionJobTransition =
  | {
      completedFrontierDigest?: string;
      completedFrontierJson?: string;
      inputDigest: string;
      inputJson: string;
      kind: "next";
      level: number;
    }
  | {
      frontierDigest: string;
      frontierJson: string;
      kind: "complete";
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
    trigger: "context_length" | "invalid_response" | "overload" | "timeout";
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
  openReductionJob: (input: {
    initialInputDigest: string;
    initialInputJson: string;
    limitsJson: string;
    scope: ReductionJobScope;
  }) => ReductionJob;
  findReductionNode: (
    jobKey: string,
    nodeId: string,
  ) => ReductionNode | undefined;
  commitReductionComplete: (input: {
    attemptCount: number;
    batchId: string;
    inputDigest: string;
    inputJson: string;
    jobKey: string;
    level: number;
    nodeId: string;
    outputDigest: string;
    outputJson: string;
    producerRunId?: string;
  }) => ReductionCompleteNode;
  commitReductionSplit: (input: {
    attemptCount: number;
    batchId: string;
    childrenJson: string;
    inputDigest: string;
    inputJson: string;
    jobKey: string;
    level: number;
    nodeId: string;
    producerRunId?: string;
    splitTrigger: ReductionSplitNode["splitTrigger"];
  }) => ReductionSplitNode;
  advanceReductionJob: (input: {
    completedFrontier?: ReductionFrontierDescriptor[];
    expectedCurrentInputDigest: string;
    expectedLevel: number;
    jobKey: string;
    transition: ReductionJobTransition;
  }) => ReductionJob;
  invalidateReductionFrontier: (jobKey: string) => void;
  clearReductionJobs: () => void;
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
  finalizePublicationAndRun: (input: {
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
  try {
    migrateReductionSchema(database);
  } catch (error) {
    database.close();
    throw error;
  }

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
      trigger: "context_length" | "invalid_response" | "overload" | "timeout";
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

  const findReductionJobRow = database.prepare(`
    SELECT * FROM reduction_jobs WHERE job_key = ?
  `);
  const findReductionNodeRow = database.prepare(`
    SELECT * FROM reduction_nodes WHERE job_key = ? AND node_id = ?
  `);
  const findReductionNodeByLabelRow = database.prepare(`
    SELECT * FROM reduction_nodes
      WHERE job_key = ? AND level = ? AND batch_id = ?
  `);
  const openReductionJobTransaction = database.transaction(
    (input: {
      initialInputDigest: string;
      initialInputJson: string;
      limitsJson: string;
      scope: ReductionJobScope;
    }): ReductionJob => {
      assertCanonicalJsonObject(input.limitsJson, "reduction limits");
      assertCanonicalNonEmptyArrayJson(
        input.initialInputJson,
        input.initialInputDigest,
        "reduction initial input",
      );
      assertScope(input.scope);
      const existing = findReductionJobRow.get(input.scope.jobKey) as
        ReductionJobRow | undefined;
      if (existing !== undefined) {
        const job = reductionJobFromRow(existing);
        validateReductionJob(job);
        if (
          job.status === "complete" &&
          job.finalFrontierJson !== undefined &&
          job.finalFrontierDigest !== undefined
        ) {
          validateReductionFrontier(
            database,
            job.jobKey,
            job.currentLevel,
            job.finalFrontierJson,
            job.finalFrontierDigest,
          );
        }
        const expected = {
          checkpointVersion: input.scope.checkpointVersion,
          compatibilityKey: input.scope.compatibilityKey,
          initialInputDigest: input.initialInputDigest,
          initialInputJson: input.initialInputJson,
          jobKey: input.scope.jobKey,
          limitsJson: input.limitsJson,
          planId: input.scope.planId,
          snapshotId: input.scope.snapshotId,
        };
        for (const [field, value] of Object.entries(expected)) {
          if (job[field as keyof ReductionJob] !== value) {
            throw checkpointCorruption(
              `Reduction job ${input.scope.jobKey} does not match ${field}`,
            );
          }
        }
        return job;
      }
      const timestamp = new Date().toISOString();
      database
        .prepare(
          `INSERT INTO reduction_jobs(
             job_key, snapshot_id, compatibility_key, plan_id,
             checkpoint_version, limits_json, initial_input_json,
             initial_input_digest, current_level, current_input_json,
             current_input_digest, status, final_frontier_json,
             final_frontier_digest, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'active', NULL, NULL, ?, ?)`,
        )
        .run(
          input.scope.jobKey,
          input.scope.snapshotId,
          input.scope.compatibilityKey,
          input.scope.planId,
          input.scope.checkpointVersion,
          input.limitsJson,
          input.initialInputJson,
          input.initialInputDigest,
          input.initialInputJson,
          input.initialInputDigest,
          timestamp,
          timestamp,
        );
      return reductionJobFromRow(
        findReductionJobRow.get(input.scope.jobKey) as ReductionJobRow,
      );
    },
  );

  const commitReductionNodeTransaction = database.transaction(
    (node: ReductionNode): ReductionNode => {
      const jobRow = findReductionJobRow.get(node.jobKey) as
        ReductionJobRow | undefined;
      if (jobRow === undefined) {
        throw checkpointCorruption(
          `Reduction node ${node.nodeId} references a missing job`,
        );
      }
      const job = reductionJobFromRow(jobRow);
      validateReductionJob(job);
      if (job.status !== "active" || job.currentLevel !== node.level) {
        throw checkpointCorruption(
          `Reduction node ${node.nodeId} is outside the active job level`,
        );
      }
      validateReductionNode(node);
      const existingById = findReductionNodeRow.get(
        node.jobKey,
        node.nodeId,
      ) as ReductionNodeRow | undefined;
      if (existingById !== undefined) {
        const existing = reductionNodeFromRow(existingById);
        validateReductionNode(existing);
        if (!sameReductionNode(existing, node)) {
          throw checkpointCorruption(
            `Reduction node ${node.nodeId} was recommitted with different data`,
          );
        }
        return existing;
      }
      const existingByLabel = findReductionNodeByLabelRow.get(
        node.jobKey,
        node.level,
        node.batchId,
      ) as ReductionNodeRow | undefined;
      if (existingByLabel !== undefined) {
        throw checkpointCorruption(
          `Reduction batch ${node.batchId} already belongs to another node`,
        );
      }
      database
        .prepare(
          `INSERT INTO reduction_nodes(
             job_key, node_id, level, batch_id, input_json, input_digest,
             kind, output_json, output_digest, split_trigger, children_json,
             attempt_count, producer_run_id, completed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          node.jobKey,
          node.nodeId,
          node.level,
          node.batchId,
          node.inputJson,
          node.inputDigest,
          node.kind,
          node.kind === "complete" ? node.outputJson : null,
          node.kind === "complete" ? node.outputDigest : null,
          node.kind === "split" ? node.splitTrigger : null,
          node.kind === "split" ? node.childrenJson : null,
          node.attemptCount,
          node.producerRunId ?? null,
          node.completedAt,
        );
      return reductionNodeFromRow(
        findReductionNodeRow.get(node.jobKey, node.nodeId) as ReductionNodeRow,
      );
    },
  );
  const advanceReductionJobTransaction = database.transaction(
    (input: {
      completedFrontier?: ReductionFrontierDescriptor[];
      expectedCurrentInputDigest: string;
      expectedLevel: number;
      jobKey: string;
      transition: ReductionJobTransition;
    }): ReductionJob => {
      const row = findReductionJobRow.get(input.jobKey) as
        ReductionJobRow | undefined;
      if (row === undefined) {
        throw checkpointCorruption(`Reduction job ${input.jobKey} is missing`);
      }
      const job = reductionJobFromRow(row);
      validateReductionJob(job);
      if (
        job.status !== "active" ||
        job.currentLevel !== input.expectedLevel ||
        job.currentInputDigest !== input.expectedCurrentInputDigest
      ) {
        throw checkpointCorruption(
          `Reduction job ${input.jobKey} changed before its level barrier`,
        );
      }

      if (input.transition.kind === "next") {
        if (input.transition.level !== input.expectedLevel + 1) {
          throw checkpointCorruption(
            `Reduction job ${input.jobKey} cannot skip a level`,
          );
        }
        const suppliedFrontierJson =
          input.transition.completedFrontierJson ??
          (input.completedFrontier === undefined
            ? undefined
            : JSON.stringify(input.completedFrontier));
        const suppliedFrontierDigest =
          input.transition.completedFrontierDigest ??
          (suppliedFrontierJson === undefined
            ? undefined
            : createHash("sha256").update(suppliedFrontierJson).digest("hex"));
        if (
          suppliedFrontierJson === undefined ||
          suppliedFrontierDigest === undefined ||
          (input.completedFrontier !== undefined &&
            suppliedFrontierJson !== JSON.stringify(input.completedFrontier))
        ) {
          throw checkpointCorruption(
            `Reduction job ${input.jobKey} next frontier fields disagree`,
          );
        }
        const nodes = validateReductionFrontier(
          database,
          input.jobKey,
          input.expectedLevel,
          suppliedFrontierJson,
          suppliedFrontierDigest,
        );
        assertCanonicalNonEmptyArrayJson(
          input.transition.inputJson,
          input.transition.inputDigest,
          `Reduction job ${input.jobKey} next input`,
        );
        const combinedOutput = JSON.stringify(
          nodes.flatMap((node) => JSON.parse(node.outputJson) as unknown[]),
        );
        if (combinedOutput !== input.transition.inputJson) {
          throw checkpointCorruption(
            `Reduction job ${input.jobKey} next input does not match its completed frontier`,
          );
        }
        database
          .prepare(
            `UPDATE reduction_jobs
                SET current_level = ?, current_input_json = ?,
                    current_input_digest = ?, updated_at = ?
              WHERE job_key = ? AND status = 'active'
                AND current_level = ? AND current_input_digest = ?`,
          )
          .run(
            input.transition.level,
            input.transition.inputJson,
            input.transition.inputDigest,
            new Date().toISOString(),
            input.jobKey,
            input.expectedLevel,
            input.expectedCurrentInputDigest,
          );
      } else {
        if (
          (input.completedFrontier !== undefined &&
            input.transition.frontierJson !==
              JSON.stringify(input.completedFrontier)) ||
          input.transition.frontierDigest !==
            createHash("sha256")
              .update(input.transition.frontierJson)
              .digest("hex")
        ) {
          throw checkpointCorruption(
            `Reduction job ${input.jobKey} terminal frontier fields disagree`,
          );
        }
        validateReductionFrontier(
          database,
          input.jobKey,
          input.expectedLevel,
          input.transition.frontierJson,
          input.transition.frontierDigest,
        );
        database
          .prepare(
            `UPDATE reduction_jobs
                SET status = 'complete', final_frontier_json = ?,
                    final_frontier_digest = ?, updated_at = ?
              WHERE job_key = ? AND status = 'active'
                AND current_level = ? AND current_input_digest = ?`,
          )
          .run(
            input.transition.frontierJson,
            input.transition.frontierDigest,
            new Date().toISOString(),
            input.jobKey,
            input.expectedLevel,
            input.expectedCurrentInputDigest,
          );
      }
      const updated = reductionJobFromRow(
        findReductionJobRow.get(input.jobKey) as ReductionJobRow,
      );
      validateReductionJob(updated);
      return updated;
    },
  );
  const invalidateReductionFrontierTransaction = database.transaction(
    (jobKey: string): void => {
      const row = findReductionJobRow.get(jobKey) as
        ReductionJobRow | undefined;
      if (row === undefined) {
        throw checkpointCorruption(`Reduction job ${jobKey} is missing`);
      }
      const job = reductionJobFromRow(row);
      validateReductionJob(job);
      if (
        job.status !== "complete" ||
        job.finalFrontierJson === undefined ||
        job.finalFrontierDigest === undefined
      ) {
        throw checkpointCorruption(
          `Reduction job ${jobKey} has no terminal frontier to invalidate`,
        );
      }
      const nodes = validateReductionFrontier(
        database,
        jobKey,
        job.currentLevel,
        job.finalFrontierJson,
        job.finalFrontierDigest,
      );
      const remove = database.prepare(
        `DELETE FROM reduction_nodes
          WHERE job_key = ? AND node_id = ? AND kind = 'complete'
            AND output_digest = ?`,
      );
      for (const node of nodes) {
        if (remove.run(jobKey, node.nodeId, node.outputDigest).changes !== 1) {
          throw checkpointCorruption(
            `Reduction job ${jobKey} terminal node changed during invalidation`,
          );
        }
      }
      if (
        database
          .prepare(
            `UPDATE reduction_jobs
                SET status = 'active', final_frontier_json = NULL,
                    final_frontier_digest = NULL, updated_at = ?
              WHERE job_key = ? AND status = 'complete'`,
          )
          .run(new Date().toISOString(), jobKey).changes !== 1
      ) {
        throw checkpointCorruption(
          `Reduction job ${jobKey} changed during invalidation`,
        );
      }
    },
  );
  const finalizePublicationAndRunTransaction = database.transaction(
    (input: {
      compatibilityKey: string;
      report: LocalMarkdownCompileReport;
      runId: string;
      snapshotId: string;
      targetPath: string;
    }): void => {
      if (
        input.report.status !== "complete" ||
        input.report.runId !== input.runId ||
        input.report.snapshotId !== input.snapshotId
      ) {
        throw checkpointCorruption(
          "Successful publication finalization received an inconsistent report",
        );
      }
      const timestamp = new Date().toISOString();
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
          timestamp,
        );
      if (
        database
          .prepare(
            `UPDATE runs SET status = 'complete', finished_at = ?,
                             report_json = ?
              WHERE id = ?`,
          )
          .run(timestamp, JSON.stringify(input.report), input.runId).changes !==
        1
      ) {
        throw checkpointCorruption(
          `Successful publication references missing run ${input.runId}`,
        );
      }
      database.prepare("DELETE FROM reduction_jobs").run();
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
    openReductionJob: (input) => openReductionJobTransaction(input),
    findReductionNode(jobKey, nodeId) {
      const row = findReductionNodeRow.get(jobKey, nodeId) as
        ReductionNodeRow | undefined;
      if (row === undefined) return undefined;
      const node = reductionNodeFromRow(row);
      validateReductionNode(node);
      return node;
    },
    commitReductionComplete(input) {
      return commitReductionNodeTransaction({
        ...input,
        completedAt: new Date().toISOString(),
        kind: "complete",
      }) as ReductionCompleteNode;
    },
    commitReductionSplit(input) {
      return commitReductionNodeTransaction({
        ...input,
        completedAt: new Date().toISOString(),
        kind: "split",
      }) as ReductionSplitNode;
    },
    advanceReductionJob: (input) => advanceReductionJobTransaction(input),
    invalidateReductionFrontier: (jobKey) =>
      invalidateReductionFrontierTransaction(jobKey),
    clearReductionJobs() {
      database.prepare("DELETE FROM reduction_jobs").run();
    },
    finalizePublicationAndRun(input) {
      try {
        finalizePublicationAndRunTransaction(input);
      } catch (error) {
        if (error instanceof ReductionCheckpointCorruptionError) throw error;
        throw new ReductionFinalizationError(
          "Local Markdown publication could not be finalized",
          { cause: error },
        );
      }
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

function checkpointCorruption(
  message: string,
): ReductionCheckpointCorruptionError {
  return new ReductionCheckpointCorruptionError(message);
}

function parseCanonicalJson(json: string, label: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw checkpointCorruption(`${label} is not valid JSON`);
  }
  if (JSON.stringify(parsed) !== json) {
    throw checkpointCorruption(`${label} is not canonical JSON`);
  }
  return parsed;
}

function assertCanonicalJsonObject(json: string, label: string): void {
  const parsed = parseCanonicalJson(json, label);
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw checkpointCorruption(`${label} must be a JSON object`);
  }
}

function assertDigest(json: string, digest: string, label: string): void {
  const actual = createHash("sha256").update(json).digest("hex");
  if (digest !== actual) {
    throw checkpointCorruption(`${label} digest does not match its JSON`);
  }
}

function canonicalNonEmptyArray(
  json: string,
  digest: string,
  label: string,
): unknown[] {
  const parsed = parseCanonicalJson(json, label);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw checkpointCorruption(`${label} must be a non-empty JSON array`);
  }
  assertDigest(json, digest, label);
  return parsed;
}

function assertCanonicalNonEmptyArrayJson(
  json: string,
  digest: string,
  label: string,
): void {
  canonicalNonEmptyArray(json, digest, label);
}

function assertNonEmptyString(value: string, label: string): void {
  if (value.length === 0) {
    throw checkpointCorruption(`${label} must not be empty`);
  }
}

function assertScope(scope: ReductionJobScope): void {
  for (const [field, value] of Object.entries(scope)) {
    assertNonEmptyString(value, `Reduction scope ${field}`);
  }
}

function reductionJobFromRow(row: ReductionJobRow): ReductionJob {
  return {
    checkpointVersion: row.checkpoint_version,
    compatibilityKey: row.compatibility_key,
    createdAt: row.created_at,
    currentInputDigest: row.current_input_digest,
    currentInputJson: row.current_input_json,
    currentLevel: row.current_level,
    ...(row.final_frontier_digest === null
      ? {}
      : { finalFrontierDigest: row.final_frontier_digest }),
    ...(row.final_frontier_json === null
      ? {}
      : { finalFrontierJson: row.final_frontier_json }),
    initialInputDigest: row.initial_input_digest,
    initialInputJson: row.initial_input_json,
    jobKey: row.job_key,
    limitsJson: row.limits_json,
    planId: row.plan_id,
    snapshotId: row.snapshot_id,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

function validateReductionJob(job: ReductionJob): void {
  assertScope(job);
  assertCanonicalJsonObject(job.limitsJson, "reduction limits");
  assertCanonicalNonEmptyArrayJson(
    job.initialInputJson,
    job.initialInputDigest,
    "reduction initial input",
  );
  assertCanonicalNonEmptyArrayJson(
    job.currentInputJson,
    job.currentInputDigest,
    "reduction current input",
  );
  if (!Number.isInteger(job.currentLevel) || job.currentLevel < 0) {
    throw checkpointCorruption("Reduction job has an invalid current level");
  }
  if (job.status === "active") {
    if (
      job.finalFrontierJson !== undefined ||
      job.finalFrontierDigest !== undefined
    ) {
      throw checkpointCorruption(
        "Active reduction job unexpectedly has a final frontier",
      );
    }
  } else if (
    job.finalFrontierJson === undefined ||
    job.finalFrontierDigest === undefined
  ) {
    throw checkpointCorruption("Complete reduction job has no final frontier");
  }
}

function reductionNodeFromRow(row: ReductionNodeRow): ReductionNode {
  const common: ReductionNodeBase = {
    attemptCount: row.attempt_count,
    batchId: row.batch_id,
    completedAt: row.completed_at,
    inputDigest: row.input_digest,
    inputJson: row.input_json,
    jobKey: row.job_key,
    level: row.level,
    nodeId: row.node_id,
    ...(row.producer_run_id === null
      ? {}
      : { producerRunId: row.producer_run_id }),
  };
  if (row.kind === "complete") {
    if (
      row.output_json === null ||
      row.output_digest === null ||
      row.split_trigger !== null ||
      row.children_json !== null
    ) {
      throw checkpointCorruption(
        `Complete reduction node ${row.node_id} has incompatible fields`,
      );
    }
    return {
      ...common,
      kind: "complete",
      outputDigest: row.output_digest,
      outputJson: row.output_json,
    };
  }
  if (
    row.kind !== "split" ||
    row.output_json !== null ||
    row.output_digest !== null ||
    row.split_trigger === null ||
    row.children_json === null
  ) {
    throw checkpointCorruption(
      `Split reduction node ${row.node_id} has incompatible fields`,
    );
  }
  return {
    ...common,
    childrenJson: row.children_json,
    kind: "split",
    splitTrigger: row.split_trigger,
  };
}

function validateReductionNode(node: ReductionNode): void {
  assertNonEmptyString(node.jobKey, "Reduction node job key");
  assertNonEmptyString(node.nodeId, "Reduction node ID");
  assertNonEmptyString(node.batchId, "Reduction node batch ID");
  if (!Number.isInteger(node.level) || node.level < 0) {
    throw checkpointCorruption(`Reduction node ${node.nodeId} has bad level`);
  }
  if (!Number.isInteger(node.attemptCount) || node.attemptCount < 1) {
    throw checkpointCorruption(
      `Reduction node ${node.nodeId} has bad attempt count`,
    );
  }
  const input = canonicalNonEmptyArray(
    node.inputJson,
    node.inputDigest,
    `Reduction node ${node.nodeId} input`,
  );
  if (node.kind === "complete") {
    assertCanonicalNonEmptyArrayJson(
      node.outputJson,
      node.outputDigest,
      `Reduction node ${node.nodeId} output`,
    );
    return;
  }
  if (
    !["context_length", "invalid_response", "overload", "timeout"].includes(
      node.splitTrigger,
    )
  ) {
    throw checkpointCorruption(
      `Reduction node ${node.nodeId} has bad split trigger`,
    );
  }
  const children = parseCanonicalJson(
    node.childrenJson,
    `Reduction node ${node.nodeId} children`,
  );
  if (!Array.isArray(children) || children.length !== 2) {
    throw checkpointCorruption(
      `Reduction node ${node.nodeId} must have exactly two children`,
    );
  }
  const childInputs = children.map((candidate, index) => {
    if (
      candidate === null ||
      Array.isArray(candidate) ||
      typeof candidate !== "object"
    ) {
      throw checkpointCorruption(
        `Reduction node ${node.nodeId} child ${String(index)} is invalid`,
      );
    }
    const child = candidate as Partial<ReductionChildDescriptor>;
    if (
      typeof child.nodeId !== "string" ||
      typeof child.batchId !== "string" ||
      typeof child.inputJson !== "string" ||
      typeof child.inputDigest !== "string" ||
      child.batchId !== `${node.batchId}.${String(index)}`
    ) {
      throw checkpointCorruption(
        `Reduction node ${node.nodeId} child ${String(index)} identity is invalid`,
      );
    }
    assertNonEmptyString(child.nodeId, "Reduction child node ID");
    return canonicalNonEmptyArray(
      child.inputJson,
      child.inputDigest,
      `Reduction node ${node.nodeId} child ${String(index)} input`,
    );
  });
  if (
    childInputs[0]?.length !== Math.ceil(input.length / 2) ||
    childInputs[1]?.length !== Math.floor(input.length / 2) ||
    JSON.stringify(childInputs.flat()) !== node.inputJson
  ) {
    throw checkpointCorruption(
      `Reduction node ${node.nodeId} children do not form its deterministic half split`,
    );
  }
}

function sameReductionNode(left: ReductionNode, right: ReductionNode): boolean {
  const comparable = (node: ReductionNode): unknown[] => [
    node.jobKey,
    node.nodeId,
    node.level,
    node.batchId,
    node.inputJson,
    node.inputDigest,
    node.kind,
    node.kind === "complete" ? node.outputJson : null,
    node.kind === "complete" ? node.outputDigest : null,
    node.kind === "split" ? node.splitTrigger : null,
    node.kind === "split" ? node.childrenJson : null,
    node.attemptCount,
    node.producerRunId ?? null,
  ];
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right));
}

function validateReductionFrontier(
  database: Database.Database,
  jobKey: string,
  level: number,
  frontierJson: string,
  frontierDigest: string,
): ReductionCompleteNode[] {
  const rawDescriptors = canonicalNonEmptyArray(
    frontierJson,
    frontierDigest,
    `Reduction job ${jobKey} frontier`,
  );
  const seen = new Set<string>();
  const nodes = rawDescriptors.map((candidate) => {
    if (
      candidate === null ||
      Array.isArray(candidate) ||
      typeof candidate !== "object"
    ) {
      throw checkpointCorruption(
        `Reduction job ${jobKey} has an invalid frontier descriptor`,
      );
    }
    const descriptor = candidate as Partial<ReductionFrontierDescriptor>;
    if (
      typeof descriptor.nodeId !== "string" ||
      typeof descriptor.batchId !== "string" ||
      typeof descriptor.outputDigest !== "string" ||
      seen.has(descriptor.nodeId)
    ) {
      throw checkpointCorruption(
        `Reduction job ${jobKey} has an invalid or duplicate frontier descriptor`,
      );
    }
    seen.add(descriptor.nodeId);
    const row = database
      .prepare(
        `SELECT * FROM reduction_nodes
          WHERE job_key = ? AND node_id = ?`,
      )
      .get(jobKey, descriptor.nodeId) as ReductionNodeRow | undefined;
    if (row === undefined) {
      throw checkpointCorruption(
        `Reduction job ${jobKey} frontier references a missing node`,
      );
    }
    const node = reductionNodeFromRow(row);
    validateReductionNode(node);
    if (
      node.kind !== "complete" ||
      node.level !== level ||
      node.batchId !== descriptor.batchId ||
      node.outputDigest !== descriptor.outputDigest
    ) {
      throw checkpointCorruption(
        `Reduction job ${jobKey} frontier does not match its committed node`,
      );
    }
    return node;
  });
  const completeNodeIds = database
    .prepare(
      `SELECT node_id FROM reduction_nodes
        WHERE job_key = ? AND level = ? AND kind = 'complete'`,
    )
    .pluck()
    .all(jobKey, level) as string[];
  if (
    completeNodeIds.length !== seen.size ||
    completeNodeIds.some((nodeId) => !seen.has(nodeId))
  ) {
    throw checkpointCorruption(
      `Reduction job ${jobKey} frontier does not cover its committed level leaves`,
    );
  }
  return nodes;
}

type ExpectedColumn = {
  name: string;
  notnull: 0 | 1;
  pk: number;
  type: string;
};

const reductionJobsColumns: ExpectedColumn[] = [
  { name: "job_key", notnull: 0, pk: 1, type: "TEXT" },
  { name: "snapshot_id", notnull: 1, pk: 0, type: "TEXT" },
  { name: "compatibility_key", notnull: 1, pk: 0, type: "TEXT" },
  { name: "plan_id", notnull: 1, pk: 0, type: "TEXT" },
  { name: "checkpoint_version", notnull: 1, pk: 0, type: "TEXT" },
  { name: "limits_json", notnull: 1, pk: 0, type: "TEXT" },
  { name: "initial_input_json", notnull: 1, pk: 0, type: "TEXT" },
  { name: "initial_input_digest", notnull: 1, pk: 0, type: "TEXT" },
  { name: "current_level", notnull: 1, pk: 0, type: "INTEGER" },
  { name: "current_input_json", notnull: 1, pk: 0, type: "TEXT" },
  { name: "current_input_digest", notnull: 1, pk: 0, type: "TEXT" },
  { name: "status", notnull: 1, pk: 0, type: "TEXT" },
  { name: "final_frontier_json", notnull: 0, pk: 0, type: "TEXT" },
  { name: "final_frontier_digest", notnull: 0, pk: 0, type: "TEXT" },
  { name: "created_at", notnull: 1, pk: 0, type: "TEXT" },
  { name: "updated_at", notnull: 1, pk: 0, type: "TEXT" },
];

const reductionNodesColumns: ExpectedColumn[] = [
  { name: "job_key", notnull: 1, pk: 1, type: "TEXT" },
  { name: "node_id", notnull: 1, pk: 2, type: "TEXT" },
  { name: "level", notnull: 1, pk: 0, type: "INTEGER" },
  { name: "batch_id", notnull: 1, pk: 0, type: "TEXT" },
  { name: "input_json", notnull: 1, pk: 0, type: "TEXT" },
  { name: "input_digest", notnull: 1, pk: 0, type: "TEXT" },
  { name: "kind", notnull: 1, pk: 0, type: "TEXT" },
  { name: "output_json", notnull: 0, pk: 0, type: "TEXT" },
  { name: "output_digest", notnull: 0, pk: 0, type: "TEXT" },
  { name: "split_trigger", notnull: 0, pk: 0, type: "TEXT" },
  { name: "children_json", notnull: 0, pk: 0, type: "TEXT" },
  { name: "attempt_count", notnull: 1, pk: 0, type: "INTEGER" },
  { name: "producer_run_id", notnull: 0, pk: 0, type: "TEXT" },
  { name: "completed_at", notnull: 1, pk: 0, type: "TEXT" },
];

const createReductionJobsSql = `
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
  )
`;

const createReductionNodesSql = `
  CREATE TABLE reduction_nodes (
    job_key TEXT NOT NULL
      REFERENCES reduction_jobs(job_key) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    level INTEGER NOT NULL,
    batch_id TEXT NOT NULL,
    input_json TEXT NOT NULL,
    input_digest TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('complete', 'split')),
    output_json TEXT,
    output_digest TEXT,
    split_trigger TEXT,
    children_json TEXT,
    attempt_count INTEGER NOT NULL,
    producer_run_id TEXT,
    completed_at TEXT NOT NULL,
    PRIMARY KEY(job_key, node_id),
    UNIQUE(job_key, level, batch_id)
  )
`;

function migrateReductionSchema(database: Database.Database): void {
  database.transaction(() => {
    ensureExactReductionTable(
      database,
      "reduction_jobs",
      createReductionJobsSql,
      reductionJobsColumns,
    );
    ensureExactReductionTable(
      database,
      "reduction_nodes",
      createReductionNodesSql,
      reductionNodesColumns,
    );
    validateReductionConstraints(database);
    ensureReductionLevelIndex(database);
    database
      .prepare(
        `INSERT OR IGNORE INTO schema_migrations(version, applied_at)
         VALUES (3, datetime('now'))`,
      )
      .run();
  })();
}

function ensureExactReductionTable(
  database: Database.Database,
  table: string,
  createSql: string,
  expectedColumns: ExpectedColumn[],
): void {
  const existing = database
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { sql: string } | undefined;
  if (existing === undefined) {
    database.exec(createSql);
  }
  const actualColumns = database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((column) => {
      const typed = column as {
        name: string;
        notnull: 0 | 1;
        pk: number;
        type: string;
      };
      return {
        name: typed.name,
        notnull: typed.notnull,
        pk: typed.pk,
        type: typed.type.toUpperCase(),
      };
    });
  if (JSON.stringify(actualColumns) !== JSON.stringify(expectedColumns)) {
    throw new LedgerSchemaIncompatibleError(
      `Local Markdown ledger table ${table} has an incompatible shape`,
    );
  }
  const actualSql = database
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .pluck()
    .get(table) as string;
  if (normalizeSchemaSql(actualSql) !== normalizeSchemaSql(createSql)) {
    throw new LedgerSchemaIncompatibleError(
      `Local Markdown ledger table ${table} has incompatible constraints`,
    );
  }
}

function normalizeSchemaSql(sql: string): string {
  return sql
    .toLowerCase()
    .replaceAll(/\s+/gu, "")
    .replaceAll('"', "")
    .replace(/^createtableifnotexists/u, "createtable");
}

function validateReductionConstraints(database: Database.Database): void {
  const jobsSql = database
    .prepare(
      `SELECT sql FROM sqlite_master
        WHERE type = 'table' AND name = 'reduction_jobs'`,
    )
    .pluck()
    .get() as string;
  if (
    !normalizeSchemaSql(jobsSql).includes(
      "check(statusin('active','complete'))",
    )
  ) {
    throw new LedgerSchemaIncompatibleError(
      "Local Markdown ledger table reduction_jobs has an incompatible status constraint",
    );
  }

  const nodesSql = database
    .prepare(
      `SELECT sql FROM sqlite_master
        WHERE type = 'table' AND name = 'reduction_nodes'`,
    )
    .pluck()
    .get() as string;
  if (
    !normalizeSchemaSql(nodesSql).includes("check(kindin('complete','split'))")
  ) {
    throw new LedgerSchemaIncompatibleError(
      "Local Markdown ledger table reduction_nodes has an incompatible kind constraint",
    );
  }

  const foreignKeys = database
    .prepare("PRAGMA foreign_key_list(reduction_nodes)")
    .all() as Array<{
    from: string;
    on_delete: string;
    table: string;
    to: string;
  }>;
  if (
    foreignKeys.length !== 1 ||
    foreignKeys[0]?.from !== "job_key" ||
    foreignKeys[0]?.table !== "reduction_jobs" ||
    foreignKeys[0]?.to !== "job_key" ||
    foreignKeys[0]?.on_delete.toUpperCase() !== "CASCADE"
  ) {
    throw new LedgerSchemaIncompatibleError(
      "Local Markdown ledger table reduction_nodes has an incompatible foreign key",
    );
  }

  const uniqueIndexes = (
    database.prepare("PRAGMA index_list(reduction_nodes)").all() as Array<{
      name: string;
      origin: string;
      partial: 0 | 1;
      unique: 0 | 1;
    }>
  ).filter((index) => index.origin === "u");
  const hasBatchIdentity = uniqueIndexes.some((index) => {
    const columns = database
      .prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`)
      .all()
      .map((column) => (column as { name: string }).name);
    return (
      index.unique === 1 &&
      index.partial === 0 &&
      JSON.stringify(columns) ===
        JSON.stringify(["job_key", "level", "batch_id"])
    );
  });
  if (uniqueIndexes.length !== 1 || !hasBatchIdentity) {
    throw new LedgerSchemaIncompatibleError(
      "Local Markdown ledger table reduction_nodes has an incompatible unique constraint",
    );
  }
}

function ensureReductionLevelIndex(database: Database.Database): void {
  const existing = database
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'reduction_nodes_level'`,
    )
    .get();
  if (existing === undefined) {
    database.exec(`
      CREATE INDEX reduction_nodes_level
        ON reduction_nodes(job_key, level, batch_id)
    `);
  }
  const index = (
    database.prepare("PRAGMA index_list(reduction_nodes)").all() as Array<{
      name: string;
      origin: string;
      partial: 0 | 1;
      unique: 0 | 1;
    }>
  ).find((candidate) => candidate.name === "reduction_nodes_level");
  const columns = database
    .prepare(`PRAGMA index_info(${JSON.stringify("reduction_nodes_level")})`)
    .all()
    .map((column) => (column as { name: string }).name);
  if (
    index === undefined ||
    index.unique !== 0 ||
    index.partial !== 0 ||
    index.origin !== "c" ||
    JSON.stringify(columns) !== JSON.stringify(["job_key", "level", "batch_id"])
  ) {
    throw new LedgerSchemaIncompatibleError(
      "Local Markdown ledger index reduction_nodes_level has an incompatible shape",
    );
  }
}
