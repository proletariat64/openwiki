/**
 * Type declarations for scripts/b-reshape.mjs (pure-Node ESM, no build step).
 * The implementation is plain JavaScript; these declarations let the
 * type-checked test suite import and exercise it directly.
 */

export type ReceiptStatus = "ok" | "fail" | "missing";

export type Receipt = {
  chunkId: string;
  reason?: string;
  status: ReceiptStatus;
};

export type ReshapeMeta = {
  attempts: number;
  elapsedMs: number;
  errorClass: string | null;
  pages: number;
  pagesDigest: string;
  phase: string;
  runToken: string;
  salvaged: boolean;
  truncated: boolean;
};

export function findSeparators(
  raw: string,
  token8: string,
): { indices: number[]; separator: string };

export function splitPages(
  raw: string,
  token8: string,
): { pages: string[]; sawSeparator: boolean };

export function parseReceipts(
  raw: string,
  token8: string,
  expectedChunkIds: string[],
): Receipt[];

export function reshapeReduce(
  raw: string,
  input: { token8: string; artifactCount: number | string },
): { result: { pages: Array<{ content: string }> }; pages: string[] };

export function reshapeMap(
  raw: string,
  input: { token8: string; expectedChunkIds?: string[] },
): { result: { receipts: unknown[] }; pages: string[] };

export function reshape(
  raw: string,
  input: {
    token8: string;
    artifactCount: number | string;
    phase?: "reduce" | "map";
    expectedChunkIds?: string[];
    salvaged?: boolean;
    truncated?: boolean;
  },
): { result: unknown; meta: ReshapeMeta };
