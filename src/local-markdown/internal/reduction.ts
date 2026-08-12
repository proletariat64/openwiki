import type {
  LocalMarkdownArtifact,
  LocalMarkdownCompileRequest,
  LocalMarkdownSourceReference,
} from "../types.js";
import { estimateTokens, type ResolvedPlannerLimits } from "./planner.js";
import type { CompileCounters } from "./reporting.js";
import { withRetries } from "./retry.js";

const REDUCTION_PROMPT_RESERVE_TOKENS = 1024;

function mergeSourceReferences(
  artifacts: LocalMarkdownArtifact[],
): LocalMarkdownSourceReference[] {
  const references = new Map<string, LocalMarkdownSourceReference>();
  for (const reference of artifacts.flatMap(
    (artifact) => artifact.sourceRefs ?? [],
  )) {
    references.set(reference.chunkId, reference);
  }
  return [...references.values()].sort((left, right) =>
    left.chunkId.localeCompare(right.chunkId),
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

export async function reduceArtifacts(input: {
  artifacts: LocalMarkdownArtifact[];
  counters: CompileCounters;
  limits: ResolvedPlannerLimits;
  request: LocalMarkdownCompileRequest;
  snapshotId: string;
}): Promise<LocalMarkdownArtifact[]> {
  if (input.artifacts.length === 0) return [];

  let current = input.artifacts;
  for (let level = 0; level < 12; level += 1) {
    const batches = partitionArtifacts(current, input.limits);
    const reduced: LocalMarkdownArtifact[] = [];
    for (const [batchIndex, artifacts] of batches.entries()) {
      const sourceRefs = mergeSourceReferences(artifacts);
      const result = await withRetries({
        limits: input.limits,
        onAttempt: () => {
          input.counters.reduceCalls += 1;
        },
        onRetry: ({ attempt, delayMs, errorClass }) => {
          input.request.onProgress?.({
            message: `Retrying reduction after attempt ${String(attempt)} (${errorClass}, ${String(delayMs)}ms)`,
            phase: "reduction",
          });
        },
        operation: () =>
          input.request.model.reduce({
            artifacts,
            batchId: `${String(level)}-${String(batchIndex)}`,
            level,
            signal: undefined,
            snapshotId: input.snapshotId,
          }),
        signal: input.request.signal,
      });
      if (result.value.artifacts.length === 0) {
        throw new Error("Model reduction returned no artifacts");
      }
      reduced.push(
        ...result.value.artifacts.map((artifact) => ({
          ...artifact,
          sourceRefs,
        })),
      );
    }
    if (
      batches.length === 1 &&
      partitionArtifacts(reduced, input.limits).length === 1
    ) {
      return reduced;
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
    current = reduced;
  }
  throw new Error("Model reduction exceeded the maximum hierarchy depth");
}
