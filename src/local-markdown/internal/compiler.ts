import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  LocalMarkdownChunk,
  LocalMarkdownChunkReceipt,
  LocalMarkdownCompileError,
  LocalMarkdownCompileReport,
  LocalMarkdownCompileRequest,
  LocalMarkdownSourceReference,
} from "../types.js";
import { sanitizeDiagnosticText } from "../../platform/diagnostics.js";
import { assertIndependentRoots } from "./boundaries.js";
import {
  createCompatibilityKey,
  openLedger,
  type LocalMarkdownLedger,
} from "./ledger.js";
import {
  buildManifest,
  ensureSnapshot,
  verifySource,
  verifyTree,
} from "./manifest.js";
import { createShardId, type PlannedShard } from "./planner.js";
import { resolveCompilationPlan } from "./plan-state.js";
import {
  isPublicationCurrent,
  managedPublicationRoot,
  publishArtifacts,
  SourceChangedDuringPublicationError,
} from "./publication.js";
import {
  reduceArtifacts,
  reduceArtifactsPiB,
  type ReductionResult,
} from "./reduction.js";
import {
  compileError,
  createReport,
  finishRun,
  inspectSourceIntegrity,
  pruneAfterSuccess,
  type CompileCounters,
  writeJsonAtomic,
  writeRunReport,
} from "./reporting.js";
import {
  classifyModelError,
  InvalidModelResponseError,
  RetryExhaustedError,
  withAdaptiveShardRetries,
} from "./retry.js";
import { acquireRunLock } from "./run-lock.js";

const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u;

function assertSourceId(sourceId: string): void {
  if (!SOURCE_ID_PATTERN.test(sourceId)) {
    throw new Error(
      "Local Markdown source id must be 1-120 safe alphanumeric, dot, dash, or underscore characters",
    );
  }
}

function validateReceipts(
  shard: PlannedShard,
  receipts: LocalMarkdownChunkReceipt[],
): void {
  const expected = new Set(shard.chunks.map((chunk) => chunk.id));
  const actual = new Set<string>();
  for (const receipt of receipts) {
    if (!expected.has(receipt.chunkId)) {
      throw new InvalidModelResponseError(
        `Model returned an unexpected chunk receipt: ${receipt.chunkId}`,
      );
    }
    if (actual.has(receipt.chunkId)) {
      throw new InvalidModelResponseError(
        `Model returned a duplicate chunk receipt: ${receipt.chunkId}`,
      );
    }
    actual.add(receipt.chunkId);
    if (receipt.status === "contributed" && !receipt.artifacts?.length) {
      throw new InvalidModelResponseError(
        `Contributed chunk has no durable artifact: ${receipt.chunkId}`,
      );
    }
    if (
      (receipt.status === "failed" || receipt.status === "no-content") &&
      !receipt.reason?.trim()
    ) {
      throw new InvalidModelResponseError(
        `${receipt.status} chunk has no terminal reason: ${receipt.chunkId}`,
      );
    }
    if (receipt.status !== "contributed" && receipt.artifacts?.length) {
      throw new InvalidModelResponseError(
        `${receipt.status} chunk returned unexpected artifacts: ${receipt.chunkId}`,
      );
    }
  }
  if (actual.size !== expected.size) {
    throw new InvalidModelResponseError(
      `Model returned ${String(actual.size)} receipts for ${String(expected.size)} planned chunks`,
    );
  }
}

function attachSourceReferences(
  chunks: LocalMarkdownChunk[],
  receipts: LocalMarkdownChunkReceipt[],
): LocalMarkdownChunkReceipt[] {
  const chunksById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
  return receipts.map((receipt) => {
    if (receipt.status !== "contributed") return receipt;
    const chunk = chunksById.get(receipt.chunkId);
    if (chunk === undefined) return receipt;
    const sourceRef: LocalMarkdownSourceReference = {
      chunkId: chunk.id,
      documentId: chunk.documentId,
      endByte: chunk.endByte,
      relativePath: chunk.relativePath,
      sourceHash: chunk.sourceHash,
      startByte: chunk.startByte,
    };
    return {
      ...receipt,
      artifacts: receipt.artifacts?.map((artifact) => ({
        ...artifact,
        sourceRefs: [sourceRef],
      })),
    };
  });
}

export async function compileLocalMarkdown(
  request: LocalMarkdownCompileRequest,
): Promise<LocalMarkdownCompileReport> {
  assertSourceId(request.sourceId);
  await assertIndependentRoots({
    sourceRoot: request.sourceRoot,
    stateRoot: request.stateRoot,
    wikiRoot: request.wikiRoot,
  });
  const stateDirectory = join(
    request.stateRoot,
    "local-markdown",
    request.sourceId,
  );
  const releaseLock = await acquireRunLock(stateDirectory);
  let ledger: LocalMarkdownLedger | undefined;
  try {
    const runId = randomUUID();
    const counters: CompileCounters = {
      mapCalls: 0,
      reduceCalls: 0,
      reusedChunkIds: new Set<string>(),
      reusedChunks: 0,
    };

    request.onProgress?.({ phase: "manifest" });
    const manifest = await buildManifest(request.sourceRoot);
    request.onProgress?.({
      completed: manifest.entries.length,
      phase: "manifest",
      total: manifest.entries.length,
    });

    request.onProgress?.({ phase: "snapshot" });
    const snapshotRoot = await ensureSnapshot(
      request.sourceRoot,
      manifest,
      join(stateDirectory, "snapshots"),
    );
    const snapshotChanges = await verifyTree(snapshotRoot, manifest);
    if (snapshotChanges.length > 0) {
      throw new Error("Private local Markdown snapshot failed verification");
    }
    const sourceChangesAfterSnapshot = await verifySource(
      request.sourceRoot,
      manifest,
    );
    if (sourceChangesAfterSnapshot.length > 0) {
      throw new Error("Local Markdown source changed while snapshotting");
    }

    request.onProgress?.({ phase: "planning" });
    ledger = await openLedger(join(stateDirectory, "ledger.sqlite"));
    const reclaimedShards = ledger.reclaimAbandonedShards();
    if (reclaimedShards > 0) {
      request.onProgress?.({
        message: `Reclaimed ${String(reclaimedShards)} abandoned shard lease(s)`,
        phase: "planning",
      });
    }
    const compatibilityKey = createCompatibilityKey(request.model.identity);
    const resolvedPlan = await resolveCompilationPlan({
      hasReceipt: (chunkId) =>
        ledger?.findReceipt(chunkId, compatibilityKey) !== undefined,
      hasSuccessfulReceipt: (chunkId) => {
        const receipt = ledger?.findReceipt(chunkId, compatibilityKey);
        return (
          receipt?.status === "contributed" || receipt?.status === "no-content"
        );
      },
      manifest,
      plansRoot: join(stateDirectory, "plans"),
      request,
      snapshotRoot,
    });
    const { chunks, limits, planId } = resolvedPlan.plan;
    const shards = ledger.resolveAdaptiveShards({
      compatibilityKey,
      planId,
      shards: resolvedPlan.plan.shards,
      snapshotId: manifest.snapshotId,
    });
    await writeJsonAtomic(
      join(stateDirectory, "manifests", `${manifest.snapshotId}.json`),
      manifest,
    );
    if (resolvedPlan.shouldPersist) {
      await writeJsonAtomic(
        join(stateDirectory, "plans", `${manifest.snapshotId}.json`),
        resolvedPlan.persisted,
      );
    }

    ledger.beginRun({ limits, manifest, runId, shards });
    const receipts = new Map<string, LocalMarkdownChunkReceipt>();
    if (request.intent === "rebuild") {
      ledger.resetReceipts(
        chunks.map((chunk) => chunk.id),
        compatibilityKey,
      );
    } else if (
      request.intent === "retry-failed" ||
      request.intent === "replan"
    ) {
      ledger.resetFailedReceipts(
        chunks.map((chunk) => chunk.id),
        compatibilityKey,
      );
    }
    for (const chunk of chunks) {
      const receipt = ledger.findReceipt(chunk.id, compatibilityKey);
      if (receipt !== undefined) {
        receipts.set(chunk.id, receipt);
        counters.reusedChunkIds.add(chunk.id);
        counters.reusedChunks += 1;
      }
    }

    const previousPublication = ledger.findPublication(
      manifest.snapshotId,
      compatibilityKey,
    );
    if (
      receipts.size === chunks.length &&
      previousPublication !== undefined &&
      (await isPublicationCurrent({
        compatibilityKey,
        paths: previousPublication.paths,
        snapshotId: manifest.snapshotId,
        sourceId: request.sourceId,
        wikiRoot: request.wikiRoot,
      }))
    ) {
      const finalChanges = await verifySource(request.sourceRoot, manifest);
      const report = createReport({
        counters,
        chunks,
        errors:
          finalChanges.length > 0
            ? [
                {
                  errorClass: "source_changed",
                  message:
                    "Source changed after the previous publication was verified",
                  phase: "integrity",
                },
              ]
            : [],
        integrityChangedPaths: finalChanges,
        integrityVerified: true,
        manifest,
        publishedPaths: previousPublication.paths,
        receipts,
        runId,
        status: finalChanges.length === 0 ? "complete" : "failed",
      });
      if (report.status === "complete") {
        ledger.finalizePublicationAndRun({
          compatibilityKey,
          report,
          runId,
          snapshotId: manifest.snapshotId,
          targetPath: managedPublicationRoot(
            request.wikiRoot,
            request.sourceId,
          ),
        });
      }
      const finished =
        report.status === "complete"
          ? await writeRunReport(stateDirectory, report)
          : await finishRun(ledger, stateDirectory, report);
      if (report.status === "complete") {
        await pruneAfterSuccess(
          {
            compatibilityKey,
            currentChunkIds: chunks.map((chunk) => chunk.id),
            currentReportName: `${runId}.json`,
            ledger,
            snapshotId: manifest.snapshotId,
            stateDirectory,
          },
          request,
        );
      }
      return finished;
    }

    let cancelled = request.signal?.aborted ?? false;
    const shardQueue = [...shards];
    while (shardQueue.length > 0) {
      const shard = shardQueue.shift()!;
      if (request.signal?.aborted) {
        cancelled = true;
        break;
      }
      const pendingChunks = shard.chunks.filter(
        (chunk) => !receipts.has(chunk.id),
      );
      if (pendingChunks.length === 0) {
        continue;
      }
      const pendingShard = { chunks: pendingChunks, id: shard.id };
      ledger.markShard(runId, shard.id, "running");
      let modelReceipts: LocalMarkdownChunkReceipt[];
      let shardAttempts = 0;
      let shardErrorClass: string | undefined;
      try {
        const result = await withAdaptiveShardRetries({
          chunkCount: pendingChunks.length,
          limits,
          onAttempt: () => {
            counters.mapCalls += 1;
          },
          onRetry: ({ attempt, delayMs, errorClass }) => {
            request.onProgress?.({
              message: `Retrying shard ${shard.id} after attempt ${String(attempt)} (${errorClass}, ${String(delayMs)}ms)`,
              phase: "map",
            });
          },
          operation: async () => {
            const result = await request.model.compileShard({
              chunks: pendingChunks,
              shardId: shard.id,
              signal: undefined,
              snapshotId: manifest.snapshotId,
            });
            validateReceipts(pendingShard, result.receipts);
            return result;
          },
          signal: request.signal,
        });
        if ("trigger" in result) {
          const middle = Math.ceil(pendingChunks.length / 2);
          const childChunks = [
            pendingChunks.slice(0, middle),
            pendingChunks.slice(middle),
          ];
          const children = childChunks.map((child) => ({
            chunks: child,
            id: createShardId(child),
          }));
          ledger.replaceShardWithChildren({
            children,
            compatibilityKey,
            parentShardId: shard.id,
            planId,
            runId,
            snapshotId: manifest.snapshotId,
            trigger: result.trigger,
          });
          request.onProgress?.({
            message: `Split shard ${shard.id} after ${result.trigger}`,
            phase: "map",
          });
          shardQueue.unshift(...children);
          continue;
        }
        shardAttempts = result.attempts;
        modelReceipts = attachSourceReferences(
          pendingChunks,
          result.value.receipts,
        );
      } catch (error) {
        if (request.signal?.aborted) {
          ledger.markShard(runId, shard.id, "failed", "cancelled");
          cancelled = true;
          break;
        }
        shardAttempts =
          error instanceof RetryExhaustedError ? error.attempts : 1;
        shardErrorClass =
          error instanceof RetryExhaustedError
            ? error.errorClass
            : classifyModelError(error);
        const errorDetail = sanitizeDiagnosticText(
          error instanceof Error ? error.message : String(error),
        );
        modelReceipts = pendingChunks.map((chunk) => ({
          chunkId: chunk.id,
          reason: `Model shard failed after ${String(shardAttempts)} attempt(s) (${shardErrorClass}): ${errorDetail}`,
          status: "failed",
        }));
      }
      ledger.completeShard({
        attempts: shardAttempts,
        compatibilityKey,
        errorClass: shardErrorClass,
        modelIdentity: request.model.identity,
        receipts: modelReceipts,
        runId,
        shard,
        snapshotId: manifest.snapshotId,
      });
      for (const receipt of modelReceipts) {
        receipts.set(receipt.chunkId, receipt);
      }
      request.onProgress?.({
        completed: receipts.size,
        failed: [...receipts.values()].filter(
          (receipt) => receipt.status === "failed",
        ).length,
        phase: "map",
        reused: counters.reusedChunks,
        total: chunks.length,
      });
    }

    const hasFailures = [...receipts.values()].some(
      (receipt) => receipt.status === "failed",
    );
    if (cancelled || hasFailures || receipts.size !== chunks.length) {
      const errors: LocalMarkdownCompileError[] = [];
      if (cancelled) {
        errors.push({
          errorClass: "cancelled",
          message: "Compilation stopped at a shard boundary",
          phase: "map",
        });
      }
      if (hasFailures) {
        errors.push({
          errorClass: "failed_receipts",
          message: `${String(
            [...receipts.values()].filter(
              (receipt) => receipt.status === "failed",
            ).length,
          )} chunk receipt(s) require --retry-failed`,
          phase: "map",
        });
      }
      if (receipts.size !== chunks.length && !cancelled) {
        errors.push({
          errorClass: "missing_receipts",
          message: `${String(chunks.length - receipts.size)} planned chunk(s) have no receipt`,
          phase: "map",
        });
      }
      const integrity = await inspectSourceIntegrity(
        request.sourceRoot,
        manifest,
        errors,
      );
      const report = createReport({
        counters,
        chunks,
        errors,
        integrityChangedPaths: integrity.changedPaths,
        integrityVerified: integrity.verified,
        manifest,
        receipts,
        runId,
        status: "incomplete",
      });
      return await finishRun(ledger, stateDirectory, report);
    }

    request.onProgress?.({ phase: "reduction" });
    const reduceInput = {
      artifacts: chunks.flatMap((chunk) => {
        const receipt = receipts.get(chunk.id);
        return receipt?.status === "contributed"
          ? (receipt.artifacts ?? [])
          : [];
      }),
      compatibilityKey,
      counters,
      ledger,
      limits,
      planId,
      request,
      runId,
      snapshotId: manifest.snapshotId,
    };
    let reduction: ReductionResult;
    try {
      if (request.orchestrator === "pi-b") {
        const stagingRoot =
          request.reductionStagingRoot ??
          join(request.wikiRoot, ".openwiki", "b-reduce");
        const outcome = await reduceArtifactsPiB({
          ...reduceInput,
          stagingRoot,
        });
        if (outcome.kind === "waiting") {
          const message = `B段: frozen ${String(outcome.frozenBatchIds.length)} batch(es) at level ${String(outcome.level)}; run the pi workflow then resume. Staging: ${outcome.stagingDir}`;
          request.onProgress?.({ message, phase: "reduction" });
          const errors: LocalMarkdownCompileError[] = [
            {
              errorClass: "orchestrator_waiting",
              message,
              phase: "reduction",
            },
          ];
          const integrity = await inspectSourceIntegrity(
            request.sourceRoot,
            manifest,
            errors,
          );
          const report = createReport({
            counters,
            chunks,
            errors,
            integrityChangedPaths: integrity.changedPaths,
            integrityVerified: integrity.verified,
            manifest,
            receipts,
            runId,
            status: "incomplete",
          });
          return await finishRun(ledger, stateDirectory, report);
        }
        reduction = {
          artifacts: outcome.artifacts,
          invalidateAfterPublicationFailure:
            outcome.invalidateAfterPublicationFailure,
        };
      } else {
        reduction = await reduceArtifacts(reduceInput);
      }
    } catch (error) {
      const cancelledDuringReduction =
        error instanceof DOMException && error.name === "AbortError";
      const errors = [
        cancelledDuringReduction
          ? {
              errorClass: "cancelled",
              message: "Compilation stopped at a reduction boundary",
              phase: "reduction" as const,
            }
          : compileError("reduction", error),
      ];
      const integrity = await inspectSourceIntegrity(
        request.sourceRoot,
        manifest,
        errors,
      );
      const report = createReport({
        counters,
        chunks,
        errors,
        integrityChangedPaths: integrity.changedPaths,
        integrityVerified: integrity.verified,
        manifest,
        receipts,
        runId,
        status: cancelledDuringReduction ? "incomplete" : "failed",
      });
      return await finishRun(ledger, stateDirectory, report);
    }

    request.onProgress?.({ phase: "integrity" });
    const sourceChangesBeforePublish = await verifySource(
      request.sourceRoot,
      manifest,
    );
    if (sourceChangesBeforePublish.length > 0) {
      const report = createReport({
        counters,
        chunks,
        errors: [
          {
            errorClass: "source_changed",
            message: "Source changed before publication",
            phase: "integrity",
          },
        ],
        integrityChangedPaths: sourceChangesBeforePublish,
        integrityVerified: true,
        manifest,
        receipts,
        runId,
        status: "failed",
      });
      return await finishRun(ledger, stateDirectory, report);
    }

    request.onProgress?.({ phase: "validation" });
    let publishedPaths: string[];
    try {
      request.onProgress?.({ phase: "publication" });
      publishedPaths = await publishArtifacts({
        adoptLegacy: request.adoptLegacy,
        artifacts: reduction.artifacts,
        compatibilityKey,
        runId,
        snapshotId: manifest.snapshotId,
        sourceId: request.sourceId,
        verifySourceIntegrity: () => verifySource(request.sourceRoot, manifest),
        wikiRoot: request.wikiRoot,
      });
    } catch (error) {
      if (!(error instanceof SourceChangedDuringPublicationError)) {
        reduction.invalidateAfterPublicationFailure();
      }
      const errors = [
        compileError(
          "publication",
          error,
          error instanceof SourceChangedDuringPublicationError
            ? "source_changed"
            : "publication",
        ),
      ];
      const integrity =
        error instanceof SourceChangedDuringPublicationError
          ? { changedPaths: error.changedPaths, verified: true }
          : await inspectSourceIntegrity(request.sourceRoot, manifest, errors);
      const report = createReport({
        counters,
        chunks,
        errors,
        integrityChangedPaths: integrity.changedPaths,
        integrityVerified: integrity.verified,
        manifest,
        receipts,
        runId,
        status: "failed",
      });
      return await finishRun(ledger, stateDirectory, report);
    }

    const report = createReport({
      counters,
      chunks,
      integrityVerified: true,
      manifest,
      publishedPaths,
      receipts,
      runId,
      status: "complete",
    });
    ledger.finalizePublicationAndRun({
      compatibilityKey,
      report,
      runId,
      snapshotId: manifest.snapshotId,
      targetPath: managedPublicationRoot(request.wikiRoot, request.sourceId),
    });
    const finished = await writeRunReport(stateDirectory, report);
    await pruneAfterSuccess(
      {
        compatibilityKey,
        currentChunkIds: chunks.map((chunk) => chunk.id),
        currentReportName: `${runId}.json`,
        ledger,
        snapshotId: manifest.snapshotId,
        stateDirectory,
      },
      request,
    );
    return finished;
  } finally {
    ledger?.close();
    await releaseLock();
  }
}
