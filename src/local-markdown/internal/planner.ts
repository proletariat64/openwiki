import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContextWindowClass } from "../../config/constants.js";
import type { LocalMarkdownChunk } from "../types.js";
import type { ManifestEntry, SourceManifest } from "./manifest.js";
import { serializeLocalMarkdownMapRequest } from "./map-message.js";

export const LOCAL_MARKDOWN_PLANNER_VERSION = "3";
export const LOCAL_MARKDOWN_ESTIMATOR_VERSION = "mixed-char-v1";

export type PackingProvenance = {
  contentByteLimit: number;
  contextWindowClass: ContextWindowClass;
  effectiveMapInputTokens: number;
  estimatorVersion: typeof LOCAL_MARKDOWN_ESTIMATOR_VERSION;
};

export type ResolvedPlannerLimits = {
  maxChunkBytes: number;
  maxReduceArtifacts: number;
  maxReduceBytes: number;
  maxReduceTokens: number;
  maxShardBytes: number;
  maxShardDocuments: number;
  maxShardTokens: number;
  retryBaseDelayMs: number;
  retryAttempts: number;
};

export type PlannedShard = {
  chunks: LocalMarkdownChunk[];
  id: string;
};

const DEFAULT_LIMITS = {
  maxChunkBytes: 64 * 1024,
  maxReduceArtifacts: 24,
  maxReduceBytes: 192 * 1024,
  // Keep a 32 Ki-token output margin for a conservative 128 Ki context.
  maxReduceTokens: 96 * 1024,
  maxShardDocuments: 8,
  retryBaseDelayMs: 500,
  retryAttempts: 3,
};

const CONTEXT_CLASS_LIMITS: Record<
  ContextWindowClass,
  Pick<ResolvedPlannerLimits, "maxShardBytes" | "maxShardTokens">
> = {
  "200k": { maxShardBytes: 768_000, maxShardTokens: 192_000 },
  "1m": { maxShardBytes: 3_200_000, maxShardTokens: 800_000 },
};

/** Conservative provider-independent estimate used only for bounded planning. */
export function estimateTokens(value: string): number {
  // Providers can fall back to one token per UTF-8 byte for arbitrary input.
  return Math.max(1, Buffer.byteLength(value));
}

export function estimateMixedTextTokens(value: string): number {
  let weighted = 0;
  for (const character of value) {
    if (/\p{Script=Han}/u.test(character)) weighted += 1;
    else if (/[A-Za-z]/u.test(character)) weighted += 0.4;
    else if (/\p{Number}/u.test(character)) weighted += 0.6;
    else if (/\p{White_Space}/u.test(character)) weighted += 0.2;
    else if (/\p{Punctuation}/u.test(character)) weighted += 0.8;
    else if (/\p{Symbol}/u.test(character)) weighted += 0.8;
    else weighted += 1;
  }
  const estimatedContent = Math.ceil(weighted);
  return Math.max(1, Math.ceil(estimatedContent * 1.1 * 1.3));
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function createChunkId(
  documentId: string,
  startByte: number,
  endByte: number,
): string {
  return digest(
    `${LOCAL_MARKDOWN_PLANNER_VERSION}\0${documentId}\0${String(startByte)}\0${String(endByte)}`,
  );
}

export function createShardId(chunks: LocalMarkdownChunk[]): string {
  return digest(
    `${LOCAL_MARKDOWN_PLANNER_VERSION}\0${chunks.map((chunk) => chunk.id).join("\0")}`,
  );
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0
    ? (value as number)
    : fallback;
}

export function resolvePlannerLimits(
  limits: Partial<ResolvedPlannerLimits> | undefined,
  contextWindowClass: ContextWindowClass = "200k",
): ResolvedPlannerLimits {
  const contextLimits = CONTEXT_CLASS_LIMITS[contextWindowClass];
  const resolved = {
    maxChunkBytes: positiveInteger(
      limits?.maxChunkBytes,
      DEFAULT_LIMITS.maxChunkBytes,
    ),
    maxReduceArtifacts: positiveInteger(
      limits?.maxReduceArtifacts,
      DEFAULT_LIMITS.maxReduceArtifacts,
    ),
    maxReduceBytes: positiveInteger(
      limits?.maxReduceBytes,
      DEFAULT_LIMITS.maxReduceBytes,
    ),
    maxReduceTokens: positiveInteger(
      limits?.maxReduceTokens,
      DEFAULT_LIMITS.maxReduceTokens,
    ),
    maxShardBytes: positiveInteger(
      limits?.maxShardBytes,
      contextLimits.maxShardBytes,
    ),
    maxShardDocuments: positiveInteger(
      limits?.maxShardDocuments,
      DEFAULT_LIMITS.maxShardDocuments,
    ),
    maxShardTokens: positiveInteger(
      limits?.maxShardTokens,
      contextLimits.maxShardTokens,
    ),
    retryBaseDelayMs: positiveInteger(
      limits?.retryBaseDelayMs,
      DEFAULT_LIMITS.retryBaseDelayMs,
    ),
    retryAttempts: positiveInteger(
      limits?.retryAttempts,
      DEFAULT_LIMITS.retryAttempts,
    ),
  };
  if (resolved.maxShardBytes < resolved.maxChunkBytes) {
    throw new Error(
      "maxShardBytes must be greater than or equal to maxChunkBytes",
    );
  }
  return resolved;
}

export function createPackingProvenance(
  contextWindowClass: ContextWindowClass,
  limits: ResolvedPlannerLimits,
): PackingProvenance {
  return {
    contentByteLimit: limits.maxShardBytes,
    contextWindowClass,
    effectiveMapInputTokens: limits.maxShardTokens,
    estimatorVersion: LOCAL_MARKDOWN_ESTIMATOR_VERSION,
  };
}

function utf8Boundary(
  contents: Buffer,
  candidate: number,
  start: number,
): number {
  let boundary = candidate;
  while (
    boundary > start &&
    boundary < contents.byteLength &&
    (contents[boundary] & 0xc0) === 0x80
  ) {
    boundary -= 1;
  }
  return boundary > start ? boundary : candidate;
}

function chooseChunkEnd(
  contents: Buffer,
  start: number,
  maxChunkBytes: number,
  rangeEnd = contents.byteLength,
): number {
  const hardEnd = Math.min(rangeEnd, start + maxChunkBytes);
  if (hardEnd === rangeEnd) {
    return hardEnd;
  }
  const searchStart = start + Math.floor(maxChunkBytes / 2);
  for (const separator of ["\n#", "\n\n", "\n"]) {
    const separatorBytes = Buffer.byteLength(separator);
    const found = contents.lastIndexOf(
      separator,
      hardEnd - separatorBytes,
      "utf8",
    );
    if (found >= searchStart) {
      return utf8Boundary(contents, found + separatorBytes, start);
    }
  }
  return utf8Boundary(contents, hardEnd, start);
}

export function planChunkRange(input: {
  contents: Buffer;
  endByte: number;
  entry: ManifestEntry;
  maxChunkBytes: number;
  startByte: number;
}): LocalMarkdownChunk[] {
  if (input.startByte === 0 && input.endByte === 0 && input.entry.size === 0) {
    return [
      {
        content: "",
        documentId: input.entry.documentId,
        endByte: 0,
        id: createChunkId(input.entry.documentId, 0, 0),
        index: 0,
        relativePath: input.entry.relativePath,
        sourceHash: input.entry.hash,
        startByte: 0,
      },
    ];
  }
  const chunks: LocalMarkdownChunk[] = [];
  let startByte = input.startByte;
  while (startByte < input.endByte) {
    const endByte = chooseChunkEnd(
      input.contents,
      startByte,
      input.maxChunkBytes,
      input.endByte,
    );
    chunks.push({
      content: input.contents.subarray(startByte, endByte).toString("utf8"),
      documentId: input.entry.documentId,
      endByte,
      id: createChunkId(input.entry.documentId, startByte, endByte),
      index: chunks.length,
      relativePath: input.entry.relativePath,
      sourceHash: input.entry.hash,
      startByte,
    });
    startByte = endByte;
  }
  return chunks;
}

export async function planChunks(
  snapshotRoot: string,
  manifest: SourceManifest,
  limits: ResolvedPlannerLimits,
): Promise<LocalMarkdownChunk[]> {
  const chunks: LocalMarkdownChunk[] = [];
  for (const entry of manifest.entries) {
    const contents = await readFile(
      join(snapshotRoot, ...entry.relativePath.split("/")),
    );
    chunks.push(
      ...planChunkRange({
        contents,
        endByte: contents.byteLength,
        entry,
        maxChunkBytes: limits.maxChunkBytes,
        startByte: 0,
      }),
    );
  }
  return chunks;
}

export function planShards(
  chunks: LocalMarkdownChunk[],
  limits: ResolvedPlannerLimits,
  snapshotId: string,
): PlannedShard[] {
  const shards: PlannedShard[] = [];
  let current: LocalMarkdownChunk[] = [];
  let currentBytes = 0;
  let documents = new Set<string>();

  function flush(): void {
    if (current.length === 0) {
      return;
    }
    shards.push({
      chunks: current,
      id: createShardId(current),
    });
    current = [];
    currentBytes = 0;
    documents = new Set<string>();
  }

  for (const chunk of chunks) {
    const nextBytes = Buffer.byteLength(chunk.content);
    const candidate = [...current, chunk];
    const candidateTokens = estimateMixedTextTokens(
      serializeLocalMarkdownMapRequest({
        chunks: candidate,
        shardId: createShardId(candidate),
        snapshotId,
      }),
    );
    if (nextBytes > limits.maxShardBytes) {
      throw new Error(
        `Planned chunk exceeds the shard byte limit: ${chunk.id}`,
      );
    }
    const addsDocument = !documents.has(chunk.documentId);
    if (
      current.length > 0 &&
      (currentBytes + nextBytes > limits.maxShardBytes ||
        candidateTokens > limits.maxShardTokens ||
        (addsDocument && documents.size >= limits.maxShardDocuments))
    ) {
      flush();
    }
    const singletonTokens = estimateMixedTextTokens(
      serializeLocalMarkdownMapRequest({
        chunks: [chunk],
        shardId: createShardId([chunk]),
        snapshotId,
      }),
    );
    if (singletonTokens > limits.maxShardTokens) {
      throw new Error(
        `Planned chunk exceeds the shard token limit: ${chunk.id}`,
      );
    }
    current.push(chunk);
    currentBytes += nextBytes;
    documents.add(chunk.documentId);
  }
  flush();
  return shards;
}
