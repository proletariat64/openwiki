import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  LocalMarkdownChunk,
  LocalMarkdownCompileRequest,
} from "../types.js";
import type { SourceManifest } from "./manifest.js";
import {
  LOCAL_MARKDOWN_PLANNER_VERSION,
  createPackingProvenance,
  createChunkId,
  createShardId,
  planChunkRange,
  planChunks,
  planShards,
  resolvePlannerLimits,
  type PlannedShard,
  type PackingProvenance,
  type ResolvedPlannerLimits,
} from "./planner.js";

type PersistedChunk = Omit<LocalMarkdownChunk, "content">;

type PersistedPlan = {
  chunks: PersistedChunk[];
  limits: ResolvedPlannerLimits;
  packing?: PackingProvenance;
  planId?: string;
  shards: Array<{ chunkIds: string[]; id: string }>;
  snapshotId: string;
  version: string;
};

export type CompilationPlan = {
  chunks: LocalMarkdownChunk[];
  limits: ResolvedPlannerLimits;
  packing?: PackingProvenance;
  planId: string;
  shards: PlannedShard[];
};

export async function resolveCompilationPlan(input: {
  hasReceipt?: (chunkId: string) => boolean;
  hasSuccessfulReceipt?: (chunkId: string) => boolean;
  manifest: SourceManifest;
  plansRoot: string;
  request: LocalMarkdownCompileRequest;
  snapshotRoot: string;
}): Promise<{
  plan: CompilationPlan;
  persisted: PersistedPlan;
  shouldPersist: boolean;
}> {
  const planPath = join(input.plansRoot, `${input.manifest.snapshotId}.json`);
  const existing = await readPlan(planPath, input.manifest, input.snapshotRoot);
  const intent = input.request.intent ?? "update";

  if (existing !== undefined && intent !== "rebuild") {
    if (intent !== "replan") {
      assertPendingShardsFitLimits(
        existing,
        intent === "retry-failed"
          ? (input.hasSuccessfulReceipt ?? (() => false))
          : (input.hasReceipt ?? (() => false)),
        input.manifest.snapshotId,
      );
      return {
        plan: existing,
        persisted: serializePlan(existing, input.manifest),
        shouldPersist: false,
      };
    }

    const contextWindowClass = input.request.contextWindowClass ?? "200k";
    const requestedLimits = resolvePlannerLimits(
      input.request.limits,
      contextWindowClass,
    );
    const chunks =
      requestedLimits.maxChunkBytes === existing.limits.maxChunkBytes
        ? existing.chunks
        : await replanPendingChunks({
            chunks: existing.chunks,
            hasSuccessfulReceipt: input.hasSuccessfulReceipt ?? (() => false),
            limits: requestedLimits,
            manifest: input.manifest,
            snapshotRoot: input.snapshotRoot,
          });
    const replanned = {
      chunks,
      limits: requestedLimits,
      packing: createPackingProvenance(contextWindowClass, requestedLimits),
      planId: randomUUID(),
      shards: planReplannedShards(
        chunks,
        input.hasSuccessfulReceipt ?? (() => false),
        requestedLimits,
        input.manifest.snapshotId,
      ),
    };
    return {
      plan: replanned,
      persisted: serializePlan(replanned, input.manifest),
      shouldPersist: true,
    };
  }

  const contextWindowClass = input.request.contextWindowClass ?? "200k";
  const limits = resolvePlannerLimits(input.request.limits, contextWindowClass);
  const chunks = await planChunks(input.snapshotRoot, input.manifest, limits);
  const plan = {
    chunks,
    limits,
    packing: createPackingProvenance(contextWindowClass, limits),
    planId: randomUUID(),
    shards: planShards(chunks, limits, input.manifest.snapshotId),
  };
  return {
    plan,
    persisted: serializePlan(plan, input.manifest),
    shouldPersist: true,
  };
}

function assertPendingShardsFitLimits(
  plan: CompilationPlan,
  hasReusableReceipt: (chunkId: string) => boolean,
  snapshotId: string,
): void {
  // Legacy v3 plans predate packing provenance and were validated with their
  // original byte estimator when written. A normal resume must not reinterpret
  // or reject that immutable plan under mixed-char-v1; explicit --replan opts
  // into the new policy.
  if (plan.packing === undefined) return;
  for (const shard of plan.shards) {
    const pending = shard.chunks.filter(
      (chunk) => !hasReusableReceipt(chunk.id),
    );
    if (pending.length === 0) continue;
    try {
      if (planShards(pending, plan.limits, snapshotId).length !== 1) {
        throw new Error("Persisted shard must be split under its limits");
      }
    } catch (error) {
      throw new Error(
        "Persisted Local Markdown plan has pending chunks outside its shard limits; rerun with --replan or --rebuild",
        { cause: error },
      );
    }
  }
}

function planReplannedShards(
  chunks: LocalMarkdownChunk[],
  hasSuccessfulReceipt: (chunkId: string) => boolean,
  limits: ResolvedPlannerLimits,
  snapshotId: string,
): PlannedShard[] {
  const shards: PlannedShard[] = [];
  let pending: LocalMarkdownChunk[] = [];
  const flushPending = (): void => {
    shards.push(...planShards(pending, limits, snapshotId));
    pending = [];
  };

  for (const chunk of chunks) {
    if (hasSuccessfulReceipt(chunk.id)) {
      flushPending();
      // A retained receipt is never sent to the model again, so new execution
      // budgets must not reject it. It remains in the persisted plan as a
      // singleton shard to preserve exact plan coverage and provenance.
      shards.push({ chunks: [chunk], id: createShardId([chunk]) });
    } else {
      pending.push(chunk);
    }
  }
  flushPending();
  return shards;
}

async function replanPendingChunks(input: {
  chunks: LocalMarkdownChunk[];
  hasSuccessfulReceipt: (chunkId: string) => boolean;
  limits: ResolvedPlannerLimits;
  manifest: SourceManifest;
  snapshotRoot: string;
}): Promise<LocalMarkdownChunk[]> {
  const chunksByDocument = new Map<string, LocalMarkdownChunk[]>();
  for (const chunk of input.chunks) {
    const documentChunks = chunksByDocument.get(chunk.documentId) ?? [];
    documentChunks.push(chunk);
    chunksByDocument.set(chunk.documentId, documentChunks);
  }
  const replanned: LocalMarkdownChunk[] = [];
  for (const entry of input.manifest.entries) {
    const original = (chunksByDocument.get(entry.documentId) ?? []).sort(
      (left, right) => left.startByte - right.startByte,
    );
    const retained = original.filter((chunk) =>
      input.hasSuccessfulReceipt(chunk.id),
    );
    const contents = await readFile(
      join(input.snapshotRoot, ...entry.relativePath.split("/")),
    );
    const documentChunks: LocalMarkdownChunk[] = [];
    let cursor = 0;
    for (const chunk of retained) {
      if (cursor < chunk.startByte) {
        documentChunks.push(
          ...planChunkRange({
            contents,
            endByte: chunk.startByte,
            entry,
            maxChunkBytes: input.limits.maxChunkBytes,
            startByte: cursor,
          }),
        );
      }
      documentChunks.push(chunk);
      cursor = chunk.endByte;
    }
    if (cursor < entry.size || (entry.size === 0 && retained.length === 0)) {
      documentChunks.push(
        ...planChunkRange({
          contents,
          endByte: entry.size,
          entry,
          maxChunkBytes: input.limits.maxChunkBytes,
          startByte: cursor,
        }),
      );
    }
    replanned.push(
      ...documentChunks.map((chunk, index) => ({ ...chunk, index })),
    );
  }
  assertExactCoverage(replanned, input.manifest);
  return replanned;
}

async function readPlan(
  path: string,
  manifest: SourceManifest,
  snapshotRoot: string,
): Promise<CompilationPlan | undefined> {
  let parsed: PersistedPlan;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as PersistedPlan;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Unable to read persisted Local Markdown plan: ${path}`, {
      cause: error,
    });
  }
  if (parsed.version !== LOCAL_MARKDOWN_PLANNER_VERSION) {
    return undefined;
  }
  if (
    parsed.snapshotId !== manifest.snapshotId ||
    !Array.isArray(parsed.chunks) ||
    !Array.isArray(parsed.shards)
  ) {
    throw new Error("Persisted Local Markdown plan is incompatible or corrupt");
  }
  const limits = resolvePlannerLimits(parsed.limits);
  const entries = new Map(
    manifest.entries.map((entry) => [entry.documentId, entry]),
  );
  const contents = new Map<string, Buffer>();
  const chunks: LocalMarkdownChunk[] = [];
  const chunkById = new Map<string, LocalMarkdownChunk>();
  for (const metadata of parsed.chunks) {
    const entry = entries.get(metadata.documentId);
    if (
      entry === undefined ||
      entry.relativePath !== metadata.relativePath ||
      entry.hash !== metadata.sourceHash ||
      !Number.isSafeInteger(metadata.startByte) ||
      !Number.isSafeInteger(metadata.endByte) ||
      metadata.startByte < 0 ||
      metadata.endByte < metadata.startByte ||
      metadata.endByte > entry.size ||
      metadata.id !==
        createChunkId(
          metadata.documentId,
          metadata.startByte,
          metadata.endByte,
        ) ||
      chunkById.has(metadata.id)
    ) {
      throw new Error(
        "Persisted Local Markdown plan contains an invalid chunk",
      );
    }
    let document = contents.get(entry.documentId);
    if (document === undefined) {
      document = await readFile(
        join(snapshotRoot, ...entry.relativePath.split("/")),
      );
      contents.set(entry.documentId, document);
    }
    const chunk = {
      ...metadata,
      content: document
        .subarray(metadata.startByte, metadata.endByte)
        .toString("utf8"),
    };
    chunks.push(chunk);
    chunkById.set(chunk.id, chunk);
  }
  assertExactCoverage(chunks, manifest);

  const shardChunkIds = new Set<string>();
  const shards = parsed.shards.map((persistedShard) => {
    const shardChunks = persistedShard.chunkIds.map((chunkId) => {
      const chunk = chunkById.get(chunkId);
      if (chunk === undefined || shardChunkIds.has(chunkId)) {
        throw new Error(
          "Persisted Local Markdown plan has invalid shard membership",
        );
      }
      shardChunkIds.add(chunkId);
      return chunk;
    });
    if (shardChunks.length === 0) {
      throw new Error("Persisted Local Markdown plan contains an empty shard");
    }
    if (persistedShard.id !== createShardId(shardChunks)) {
      throw new Error(
        "Persisted Local Markdown plan contains an invalid shard id",
      );
    }
    return { chunks: shardChunks, id: persistedShard.id };
  });
  if (shardChunkIds.size !== chunks.length) {
    throw new Error("Persisted Local Markdown plan omits planned chunks");
  }
  const planId =
    typeof parsed.planId === "string" && parsed.planId.length > 0
      ? parsed.planId
      : createHash("sha256")
          .update(manifest.snapshotId)
          .update("\0")
          .update(
            parsed.shards
              .map((shard) => `${shard.id}:${shard.chunkIds.join(",")}`)
              .join("\0"),
          )
          .digest("hex");
  return { chunks, limits, packing: parsed.packing, planId, shards };
}

function assertExactCoverage(
  chunks: LocalMarkdownChunk[],
  manifest: SourceManifest,
): void {
  const byDocument = new Map<string, LocalMarkdownChunk[]>();
  for (const chunk of chunks) {
    const documentChunks = byDocument.get(chunk.documentId) ?? [];
    documentChunks.push(chunk);
    byDocument.set(chunk.documentId, documentChunks);
  }
  for (const entry of manifest.entries) {
    const documentChunks = (byDocument.get(entry.documentId) ?? []).sort(
      (left, right) => left.startByte - right.startByte,
    );
    if (documentChunks.length === 0) {
      throw new Error("Persisted Local Markdown plan omits a document");
    }
    let expectedStart = 0;
    for (const chunk of documentChunks) {
      if (chunk.startByte !== expectedStart) {
        throw new Error("Persisted Local Markdown plan has a coverage gap");
      }
      expectedStart = chunk.endByte;
    }
    if (expectedStart !== entry.size) {
      throw new Error("Persisted Local Markdown plan has incomplete coverage");
    }
  }
}

function serializePlan(
  plan: CompilationPlan,
  manifest: SourceManifest,
): PersistedPlan {
  return {
    chunks: plan.chunks.map((chunk) => {
      const { content, ...metadata } = chunk;
      void content;
      return metadata;
    }),
    limits: plan.limits,
    ...(plan.packing === undefined ? {} : { packing: plan.packing }),
    planId: plan.planId,
    shards: plan.shards.map((shard) => ({
      chunkIds: shard.chunks.map((chunk) => chunk.id),
      id: shard.id,
    })),
    snapshotId: manifest.snapshotId,
    version: LOCAL_MARKDOWN_PLANNER_VERSION,
  };
}
