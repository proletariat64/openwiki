import { createHash } from "node:crypto";
import type {
  LocalMarkdownArtifact,
  LocalMarkdownCompileRequest,
  LocalMarkdownSourceReference,
} from "../types.js";
import {
  ReductionCheckpointCorruptionError,
  type LocalMarkdownLedger,
  type ReductionFrontierDescriptor,
  type ReductionNode,
} from "./ledger.js";
import { estimateTokens, type ResolvedPlannerLimits } from "./planner.js";
import type { CompileCounters } from "./reporting.js";
import {
  asInvalidModelResponseError,
  InvalidModelResponseError,
  withAdaptiveBatchRetries,
} from "./retry.js";

const REDUCTION_CHECKPOINT_VERSION = "reduce-checkpoint-v1";
const REDUCTION_PROMPT_RESERVE_TOKENS = 1024;

export type ReductionResult = {
  artifacts: LocalMarkdownArtifact[];
  invalidateAfterPublicationFailure: () => void;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalReferences(
  references: LocalMarkdownSourceReference[] | undefined,
): LocalMarkdownSourceReference[] {
  const byChunk = new Map<string, LocalMarkdownSourceReference>();
  for (const reference of references ?? []) {
    byChunk.set(reference.chunkId, {
      chunkId: reference.chunkId,
      documentId: reference.documentId,
      endByte: reference.endByte,
      relativePath: reference.relativePath,
      sourceHash: reference.sourceHash,
      startByte: reference.startByte,
    });
  }
  return [...byChunk.values()].sort((left, right) =>
    left.chunkId.localeCompare(right.chunkId),
  );
}

function isSafeArtifactPath(path: string): boolean {
  return (
    path.length > 0 &&
    !path.includes("\0") &&
    !/^(?:[A-Za-z]:)?[\\/]/u.test(path) &&
    !path.split(/[\\/]/u).some((segment) => segment === "..") &&
    path.toLowerCase().endsWith(".md")
  );
}

function isSourceReference(
  value: unknown,
): value is LocalMarkdownSourceReference {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const reference = value as Partial<LocalMarkdownSourceReference>;
  return (
    typeof reference.chunkId === "string" &&
    reference.chunkId.length > 0 &&
    typeof reference.documentId === "string" &&
    reference.documentId.length > 0 &&
    Number.isInteger(reference.startByte) &&
    Number.isInteger(reference.endByte) &&
    (reference.startByte ?? -1) >= 0 &&
    (reference.endByte ?? -1) >= (reference.startByte ?? 0) &&
    typeof reference.relativePath === "string" &&
    reference.relativePath.length > 0 &&
    typeof reference.sourceHash === "string" &&
    reference.sourceHash.length > 0
  );
}

function validateArtifactArray(
  value: unknown,
  invalid: (message: string) => Error,
): LocalMarkdownArtifact[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid("artifact collection must be a non-empty array");
  }
  return value.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw invalid(`artifact ${String(index)} is not an object`);
    }
    const artifact = item as Partial<LocalMarkdownArtifact>;
    if (
      typeof artifact.path !== "string" ||
      !isSafeArtifactPath(artifact.path) ||
      typeof artifact.content !== "string" ||
      (artifact.sourceRefs !== undefined &&
        (!Array.isArray(artifact.sourceRefs) ||
          !artifact.sourceRefs.every(isSourceReference)))
    ) {
      throw invalid(`artifact ${String(index)} has an invalid shape or path`);
    }
    return {
      content: artifact.content,
      path: artifact.path,
      sourceRefs: canonicalReferences(artifact.sourceRefs),
    };
  });
}

function canonicalArtifacts(
  artifacts: LocalMarkdownArtifact[],
): LocalMarkdownArtifact[] {
  return artifacts.map((artifact) => ({
    content: artifact.content,
    path: artifact.path,
    sourceRefs: canonicalReferences(artifact.sourceRefs),
  }));
}

function artifactsJson(artifacts: LocalMarkdownArtifact[]): string {
  return JSON.stringify(canonicalArtifacts(artifacts));
}

function artifactHash(artifact: LocalMarkdownArtifact): string {
  return sha256(
    JSON.stringify({
      path: artifact.path,
      content: artifact.content,
      sourceRefs: canonicalReferences(artifact.sourceRefs),
    }),
  );
}

function parseArtifacts(value: string, label: string): LocalMarkdownArtifact[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ReductionCheckpointCorruptionError(
      `Stored reduction ${label} is not valid JSON`,
    );
  }
  return validateArtifactArray(
    parsed,
    (message) =>
      new ReductionCheckpointCorruptionError(
        `Stored reduction ${label} ${message}`,
      ),
  );
}

function mergeSourceReferences(
  artifacts: LocalMarkdownArtifact[],
): LocalMarkdownSourceReference[] {
  return canonicalReferences(
    artifacts.flatMap((artifact) => artifact.sourceRefs ?? []),
  );
}

function partitionArtifacts(
  artifacts: LocalMarkdownArtifact[],
  limits: ResolvedPlannerLimits,
): LocalMarkdownArtifact[][] {
  const batches: LocalMarkdownArtifact[][] = [];
  let batch: LocalMarkdownArtifact[] = [];
  let bytes = 0;
  let tokens = REDUCTION_PROMPT_RESERVE_TOKENS;
  for (const artifact of artifacts) {
    const artifactBytes =
      Buffer.byteLength(artifact.path) + Buffer.byteLength(artifact.content);
    const artifactTokens = estimateTokens(
      JSON.stringify({ content: artifact.content, path: artifact.path }),
    );
    if (
      batch.length > 0 &&
      (batch.length >= limits.maxReduceArtifacts ||
        bytes + artifactBytes > limits.maxReduceBytes ||
        tokens + artifactTokens > limits.maxReduceTokens)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
      tokens = REDUCTION_PROMPT_RESERVE_TOKENS;
    }
    if (
      artifactBytes > limits.maxReduceBytes ||
      REDUCTION_PROMPT_RESERVE_TOKENS + artifactTokens > limits.maxReduceTokens
    ) {
      throw new Error(
        `Model artifact exceeds a reduction limit: ${artifact.path}`,
      );
    }
    batch.push(artifact);
    bytes += artifactBytes;
    tokens += artifactTokens;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export function createReductionCheckpointNodeId(input: {
  artifacts: LocalMarkdownArtifact[];
  batchId: string;
  checkpointVersion: string;
  compatibilityKey: string;
  level: number;
  planId: string;
  snapshotId: string;
}): string {
  return sha256(
    JSON.stringify({
      snapshotId: input.snapshotId,
      compatibilityKey: input.compatibilityKey,
      planId: input.planId,
      checkpointVersion: input.checkpointVersion,
      level: input.level,
      batchId: input.batchId,
      orderedInputArtifactHashes: input.artifacts.map((artifact) =>
        artifactHash(artifact),
      ),
    }),
  );
}

function assertStoredNode(
  node: ReductionNode,
  expected: {
    batchId: string;
    inputDigest: string;
    inputJson: string;
    level: number;
  },
): void {
  if (
    node.batchId !== expected.batchId ||
    node.inputDigest !== expected.inputDigest ||
    node.inputJson !== expected.inputJson ||
    node.level !== expected.level
  ) {
    throw new ReductionCheckpointCorruptionError(
      `Stored reduction node does not match ${expected.batchId}`,
    );
  }
}

type CompletedBatch = {
  artifacts: LocalMarkdownArtifact[];
  frontier: ReductionFrontierDescriptor[];
};

async function mapInStableOrder<T, Result>(input: {
  items: T[];
  maxConcurrency: number;
  operation: (item: T, index: number) => Promise<Result>;
}): Promise<Result[]> {
  if (!Number.isSafeInteger(input.maxConcurrency) || input.maxConcurrency < 1) {
    throw new Error("Reduce max concurrency must be a positive integer");
  }
  const results = new Array<Result>(input.items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex;
      if (index >= input.items.length) return;
      nextIndex += 1;
      try {
        results[index] = await input.operation(input.items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(input.maxConcurrency, input.items.length) },
      () => worker(),
    ),
  );
  if (failed) {
    if (firstError instanceof Error) throw firstError;
    throw new Error("Reduce batch failed", { cause: firstError });
  }
  return results;
}

export async function reduceArtifacts(input: {
  artifacts: LocalMarkdownArtifact[];
  compatibilityKey: string;
  counters: CompileCounters;
  ledger: LocalMarkdownLedger;
  limits: ResolvedPlannerLimits;
  planId: string;
  request: LocalMarkdownCompileRequest;
  runId: string;
  snapshotId: string;
}): Promise<ReductionResult> {
  if (input.artifacts.length === 0) {
    return { artifacts: [], invalidateAfterPublicationFailure: () => {} };
  }

  const initialArtifacts = canonicalArtifacts(input.artifacts);
  const initialInputJson = artifactsJson(initialArtifacts);
  const initialInputDigest = sha256(initialInputJson);
  const limitsJson = JSON.stringify(input.limits);
  const jobKey = sha256(
    JSON.stringify({
      snapshotId: input.snapshotId,
      compatibilityKey: input.compatibilityKey,
      planId: input.planId,
      checkpointVersion: REDUCTION_CHECKPOINT_VERSION,
    }),
  );
  const job = input.ledger.openReductionJob({
    initialInputDigest,
    initialInputJson,
    limitsJson,
    scope: {
      checkpointVersion: REDUCTION_CHECKPOINT_VERSION,
      compatibilityKey: input.compatibilityKey,
      jobKey,
      planId: input.planId,
      snapshotId: input.snapshotId,
    },
  });

  const processBatch = async (
    artifacts: LocalMarkdownArtifact[],
    level: number,
    batchId: string,
    allowProvider = true,
  ): Promise<CompletedBatch> => {
    const canonicalInput = canonicalArtifacts(artifacts);
    const inputJson = artifactsJson(canonicalInput);
    const inputDigest = sha256(inputJson);
    const id = createReductionCheckpointNodeId({
      artifacts: canonicalInput,
      batchId,
      checkpointVersion: REDUCTION_CHECKPOINT_VERSION,
      compatibilityKey: input.compatibilityKey,
      level,
      planId: input.planId,
      snapshotId: input.snapshotId,
    });
    const stored = input.ledger.findReductionNode(jobKey, id);
    if (stored !== undefined) {
      assertStoredNode(stored, { batchId, inputDigest, inputJson, level });
      if (stored.kind === "complete") {
        const output = parseArtifacts(stored.outputJson, `node ${id}`);
        if (sha256(artifactsJson(output)) !== stored.outputDigest) {
          throw new ReductionCheckpointCorruptionError(
            `Stored reduction output digest mismatch: ${id}`,
          );
        }
        const expectedReferences = mergeSourceReferences(canonicalInput);
        if (
          output.some(
            (artifact) =>
              JSON.stringify(artifact.sourceRefs ?? []) !==
              JSON.stringify(expectedReferences),
          )
        ) {
          throw new ReductionCheckpointCorruptionError(
            `Stored reduction provenance mismatch: ${id}`,
          );
        }
        return {
          artifacts: output,
          frontier: [
            { batchId, nodeId: id, outputDigest: stored.outputDigest },
          ],
        };
      }
      let children: unknown;
      try {
        children = JSON.parse(stored.childrenJson) as unknown;
      } catch {
        throw new ReductionCheckpointCorruptionError(
          `Stored reduction split is invalid JSON: ${id}`,
        );
      }
      if (!Array.isArray(children) || children.length !== 2) {
        throw new ReductionCheckpointCorruptionError(
          `Stored reduction split is invalid: ${id}`,
        );
      }
      const results: CompletedBatch[] = [];
      for (const [index, child] of children.entries()) {
        if (
          child === null ||
          typeof child !== "object" ||
          typeof (child as { batchId?: unknown }).batchId !== "string" ||
          typeof (child as { inputJson?: unknown }).inputJson !== "string"
        ) {
          throw new ReductionCheckpointCorruptionError(
            `Stored reduction child is invalid: ${id}`,
          );
        }
        const childArtifacts = parseArtifacts(
          (child as { inputJson: string }).inputJson,
          `child of ${id}`,
        );
        const expectedBatchId = `${batchId}.${String(index)}`;
        const expectedJson = artifactsJson(childArtifacts);
        const expectedDigest = sha256(expectedJson);
        const expectedNodeId = createReductionCheckpointNodeId({
          artifacts: childArtifacts,
          batchId: expectedBatchId,
          checkpointVersion: REDUCTION_CHECKPOINT_VERSION,
          compatibilityKey: input.compatibilityKey,
          level,
          planId: input.planId,
          snapshotId: input.snapshotId,
        });
        if (
          (child as { batchId: string }).batchId !== expectedBatchId ||
          (child as { inputJson: string }).inputJson !== expectedJson ||
          (child as { inputDigest?: unknown }).inputDigest !== expectedDigest ||
          (child as { nodeId?: unknown }).nodeId !== expectedNodeId
        ) {
          throw new ReductionCheckpointCorruptionError(
            `Stored reduction child identity is invalid: ${id}`,
          );
        }
        results.push(
          await processBatch(
            childArtifacts,
            level,
            expectedBatchId,
            allowProvider,
          ),
        );
      }
      return {
        artifacts: results.flatMap((result) => result.artifacts),
        frontier: results.flatMap((result) => result.frontier),
      };
    }

    if (!allowProvider) {
      throw new ReductionCheckpointCorruptionError(
        `Complete reduction checkpoint is missing node ${id}`,
      );
    }

    const sourceRefs = mergeSourceReferences(canonicalInput);
    const result = await withAdaptiveBatchRetries({
      itemCount: canonicalInput.length,
      limits: input.limits,
      onAttempt: () => {
        input.counters.reduceCalls += 1;
      },
      onRetry: ({ attempt, delayMs, errorClass }) => {
        input.request.onProgress?.({
          message: `Retrying reduction ${batchId} after attempt ${String(attempt)} (${errorClass}, ${String(delayMs)}ms)`,
          phase: "reduction",
        });
      },
      operation: async () => {
        try {
          const modelResult = await input.request.model.reduce({
            artifacts: canonicalInput,
            batchId,
            level,
            signal: undefined,
            snapshotId: input.snapshotId,
          });
          const validated = validateArtifactArray(
            modelResult.artifacts,
            (message) =>
              new InvalidModelResponseError(
                `Model reduction returned invalid output: ${message}`,
              ),
          );
          return canonicalArtifacts(
            validated.map((artifact) => ({
              ...artifact,
              sourceRefs,
            })),
          );
        } catch (error) {
          throw asInvalidModelResponseError(error);
        }
      },
      signal: input.request.signal,
    });

    if ("trigger" in result) {
      const middle = Math.ceil(canonicalInput.length / 2);
      const childInputs = [
        canonicalInput.slice(0, middle),
        canonicalInput.slice(middle),
      ];
      const children = childInputs.map((childArtifacts, index) => {
        const childBatchId = `${batchId}.${String(index)}`;
        const childJson = artifactsJson(childArtifacts);
        return {
          batchId: childBatchId,
          inputDigest: sha256(childJson),
          inputJson: childJson,
          nodeId: createReductionCheckpointNodeId({
            artifacts: childArtifacts,
            batchId: childBatchId,
            checkpointVersion: REDUCTION_CHECKPOINT_VERSION,
            compatibilityKey: input.compatibilityKey,
            level,
            planId: input.planId,
            snapshotId: input.snapshotId,
          }),
        };
      });
      input.ledger.commitReductionSplit({
        attemptCount: result.attempts,
        batchId,
        childrenJson: JSON.stringify(children),
        inputDigest,
        inputJson,
        jobKey,
        level,
        nodeId: id,
        producerRunId: input.runId,
        splitTrigger: result.trigger,
      });
      const results: CompletedBatch[] = [];
      for (const [index, child] of childInputs.entries()) {
        results.push(
          await processBatch(child, level, `${batchId}.${String(index)}`),
        );
      }
      return {
        artifacts: results.flatMap((item) => item.artifacts),
        frontier: results.flatMap((item) => item.frontier),
      };
    }

    const outputJson = artifactsJson(result.value);
    const outputDigest = sha256(outputJson);
    input.ledger.commitReductionComplete({
      attemptCount: result.attempts,
      batchId,
      inputDigest,
      inputJson,
      jobKey,
      level,
      nodeId: id,
      outputDigest,
      outputJson,
      producerRunId: input.runId,
    });
    return {
      artifacts: result.value,
      frontier: [{ batchId, nodeId: id, outputDigest }],
    };
  };

  let current = parseArtifacts(job.initialInputJson, "initial input");
  for (
    let completedLevel = 0;
    completedLevel < job.currentLevel;
    completedLevel += 1
  ) {
    const completed: CompletedBatch[] = [];
    for (const [batchIndex, artifacts] of partitionArtifacts(
      current,
      input.limits,
    ).entries()) {
      completed.push(
        await processBatch(
          artifacts,
          completedLevel,
          `${String(completedLevel)}-${String(batchIndex)}`,
          false,
        ),
      );
    }
    current = completed.flatMap((item) => item.artifacts);
  }
  if (
    artifactsJson(current) !== job.currentInputJson ||
    sha256(artifactsJson(current)) !== job.currentInputDigest
  ) {
    throw new ReductionCheckpointCorruptionError(
      "Reduction current input does not match its committed level history",
    );
  }
  let level = job.currentLevel;
  const maxConcurrency = input.request.reduceMaxConcurrency ?? 1;
  if (job.status === "complete") {
    const completed: CompletedBatch[] = [];
    for (const [batchIndex, artifacts] of partitionArtifacts(
      current,
      input.limits,
    ).entries()) {
      completed.push(
        await processBatch(
          artifacts,
          level,
          `${String(level)}-${String(batchIndex)}`,
          false,
        ),
      );
    }
    const frontier = completed.flatMap((item) => item.frontier);
    const frontierJson = JSON.stringify(frontier);
    if (
      job.finalFrontierJson !== frontierJson ||
      job.finalFrontierDigest !== sha256(frontierJson)
    ) {
      throw new ReductionCheckpointCorruptionError(
        "Complete reduction frontier does not match deterministic lineage",
      );
    }
    return {
      artifacts: completed.flatMap((item) => item.artifacts),
      invalidateAfterPublicationFailure: () => {
        input.ledger.invalidateReductionFrontier(jobKey);
      },
    };
  }
  for (; level < 12; level += 1) {
    const batches = partitionArtifacts(current, input.limits);
    const completed = await mapInStableOrder({
      items: batches,
      maxConcurrency,
      operation: (artifacts, batchIndex) =>
        processBatch(
          artifacts,
          level,
          `${String(level)}-${String(batchIndex)}`,
        ),
    });
    const reduced = completed.flatMap((item) => item.artifacts);
    const frontier = completed.flatMap((item) => item.frontier);
    const reducedJson = artifactsJson(reduced);
    const reducedDigest = sha256(reducedJson);
    if (
      batches.length === 1 &&
      partitionArtifacts(reduced, input.limits).length === 1
    ) {
      input.ledger.advanceReductionJob({
        expectedCurrentInputDigest: sha256(artifactsJson(current)),
        expectedLevel: level,
        jobKey,
        transition: {
          frontierDigest: sha256(JSON.stringify(frontier)),
          frontierJson: JSON.stringify(frontier),
          kind: "complete",
        },
      });
      return {
        artifacts: reduced,
        invalidateAfterPublicationFailure: () => {
          input.ledger.invalidateReductionFrontier(jobKey);
        },
      };
    }
    const previousBytes = current.reduce(
      (sum, artifact) => sum + Buffer.byteLength(artifact.content),
      0,
    );
    const reducedBytes = reduced.reduce(
      (sum, artifact) => sum + Buffer.byteLength(artifact.content),
      0,
    );
    if (
      reduced.length >= current.length &&
      reducedBytes >= previousBytes &&
      partitionArtifacts(reduced, input.limits).length > 1
    ) {
      throw new Error("Model reduction did not make bounded progress");
    }
    input.ledger.advanceReductionJob({
      expectedCurrentInputDigest: sha256(artifactsJson(current)),
      expectedLevel: level,
      jobKey,
      transition: {
        completedFrontierDigest: sha256(JSON.stringify(frontier)),
        completedFrontierJson: JSON.stringify(frontier),
        inputDigest: reducedDigest,
        inputJson: reducedJson,
        kind: "next",
        level: level + 1,
      },
    });
    current = reduced;
  }
  throw new Error("Model reduction exceeded the maximum hierarchy depth");
}
