import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocalMarkdownChunk } from "../types.js";
import type { ManifestEntry, SourceManifest } from "./manifest.js";

export const LOCAL_MARKDOWN_PLANNER_VERSION = "3";
const INPUT_PROMPT_RESERVE_TOKENS = 1024;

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

const DEFAULT_LIMITS: ResolvedPlannerLimits = {
  maxChunkBytes: 64 * 1024,
  maxReduceArtifacts: 24,
  maxReduceBytes: 192 * 1024,
  // Keep a 32 Ki-token output margin for a conservative 128 Ki context.
  maxReduceTokens: 96 * 1024,
  maxShardBytes: 192 * 1024,
  maxShardDocuments: 8,
  maxShardTokens: 96 * 1024,
  retryBaseDelayMs: 500,
  retryAttempts: 3,
};

/** Conservative provider-independent estimate used only for bounded planning. */
export function estimateTokens(value: string): number {
  // Providers can fall back to one token per UTF-8 byte for arbitrary input.
  return Math.max(1, Buffer.byteLength(value));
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
): ResolvedPlannerLimits {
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
      DEFAULT_LIMITS.maxShardBytes,
    ),
    maxShardDocuments: positiveInteger(
      limits?.maxShardDocuments,
      DEFAULT_LIMITS.maxShardDocuments,
    ),
    maxShardTokens: positiveInteger(
      limits?.maxShardTokens,
      DEFAULT_LIMITS.maxShardTokens,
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
): PlannedShard[] {
  const shards: PlannedShard[] = [];
  let current: LocalMarkdownChunk[] = [];
  let currentBytes = 0;
  let currentTokens = INPUT_PROMPT_RESERVE_TOKENS;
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
    currentTokens = INPUT_PROMPT_RESERVE_TOKENS;
    documents = new Set<string>();
  }

  for (const chunk of chunks) {
    const nextBytes = Buffer.byteLength(chunk.content);
    const nextTokens = estimateTokens(
      JSON.stringify({
        chunkId: chunk.id,
        content: chunk.content,
        endByte: chunk.endByte,
        relativePath: chunk.relativePath,
        startByte: chunk.startByte,
      }),
    );
    if (nextBytes > limits.maxShardBytes) {
      throw new Error(
        `Planned chunk exceeds the shard byte limit: ${chunk.id}`,
      );
    }
    if (INPUT_PROMPT_RESERVE_TOKENS + nextTokens > limits.maxShardTokens) {
      throw new Error(
        `Planned chunk exceeds the shard token limit: ${chunk.id}`,
      );
    }
    const addsDocument = !documents.has(chunk.documentId);
    if (
      current.length > 0 &&
      (currentBytes + nextBytes > limits.maxShardBytes ||
        currentTokens + nextTokens > limits.maxShardTokens ||
        (addsDocument && documents.size >= limits.maxShardDocuments))
    ) {
      flush();
    }
    current.push(chunk);
    currentBytes += nextBytes;
    currentTokens += nextTokens;
    documents.add(chunk.documentId);
  }
  flush();
  return shards;
}
