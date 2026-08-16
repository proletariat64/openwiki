export type LocalMarkdownArtifact = {
  content: string;
  path: string;
  sourceRefs?: LocalMarkdownSourceReference[];
};

export type LocalMarkdownSourceReference = {
  chunkId: string;
  documentId: string;
  endByte: number;
  relativePath: string;
  sourceHash: string;
  startByte: number;
};

export type LocalMarkdownChunk = {
  content: string;
  documentId: string;
  endByte: number;
  id: string;
  index: number;
  relativePath: string;
  sourceHash: string;
  startByte: number;
};

export type LocalMarkdownChunkReceipt = {
  artifacts?: LocalMarkdownArtifact[];
  chunkId: string;
  reason?: string;
  status: "contributed" | "failed" | "no-content";
};

export type LocalMarkdownModelIdentity = {
  model: string;
  promptVersion: string;
  provider: string;
};

export type LocalMarkdownModelAdapter = {
  compileShard: (input: {
    chunks: LocalMarkdownChunk[];
    shardId: string;
    signal?: AbortSignal;
    snapshotId: string;
  }) => Promise<{ receipts: LocalMarkdownChunkReceipt[] }>;
  identity: LocalMarkdownModelIdentity;
  reduce: (input: {
    artifacts: LocalMarkdownArtifact[];
    batchId: string;
    level: number;
    signal?: AbortSignal;
    snapshotId: string;
  }) => Promise<{ artifacts: LocalMarkdownArtifact[] }>;
};

export type LocalMarkdownCompileProgress = {
  completed?: number;
  failed?: number;
  message?: string;
  phase:
    | "integrity"
    | "manifest"
    | "map"
    | "planning"
    | "publication"
    | "reduction"
    | "snapshot"
    | "validation";
  reused?: number;
  total?: number;
};

export type LocalMarkdownCompileError = {
  errorClass: string;
  message: string;
  phase: LocalMarkdownCompileProgress["phase"];
};

export type LocalMarkdownCompileReport = {
  counts: {
    contributedDocuments: number;
    contributedChunks: number;
    failedDocuments: number;
    failedChunks: number;
    mapCalls: number;
    noContentDocuments: number;
    noContentChunks: number;
    plannedChunks: number;
    reduceCalls: number;
    reusedDocuments: number;
    reusedChunks: number;
    sourceDocuments: number;
    terminalDocuments: number;
    terminalChunks: number;
  };
  errors: LocalMarkdownCompileError[];
  integrity: {
    changedPaths: string[];
    verified: boolean;
  };
  publishedPaths: string[];
  runId: string;
  snapshotId: string;
  status: "complete" | "failed" | "incomplete";
};

export type LocalMarkdownCompilerLimits = {
  maxChunkBytes?: number;
  maxReduceArtifacts?: number;
  maxReduceBytes?: number;
  maxReduceTokens?: number;
  maxShardBytes?: number;
  maxShardDocuments?: number;
  maxShardTokens?: number;
  retryBaseDelayMs?: number;
  retryAttempts?: number;
};

export type LocalMarkdownRunIntent =
  | "rebuild"
  | "replan"
  | "retry-failed"
  | "update";

export type LocalMarkdownCompileRequest = {
  adoptLegacy?: boolean;
  contextWindowClass?: ContextWindowClass;
  intent?: LocalMarkdownRunIntent;
  limits?: LocalMarkdownCompilerLimits;
  model: LocalMarkdownModelAdapter;
  onProgress?: (event: LocalMarkdownCompileProgress) => void;
  /** B段: when "pi-b", reduction freezes batches to staging and ingests
   * reshaped results instead of calling the model adapter directly. */
  orchestrator?: "fork-led" | "pi-b";
  reduceMaxConcurrency?: number;
  /** B段 staging root (absolute). Defaults to <wikiRoot>/.openwiki/b-reduce. */
  reductionStagingRoot?: string;
  signal?: AbortSignal;
  sourceId: string;
  sourceRoot: string;
  stateRoot: string;
  wikiRoot: string;
};
import type { ContextWindowClass } from "../config/constants.js";
