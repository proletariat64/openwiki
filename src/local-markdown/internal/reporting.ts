import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sanitizeDiagnosticText } from "../../platform/diagnostics.js";
import type {
  LocalMarkdownChunk,
  LocalMarkdownChunkReceipt,
  LocalMarkdownCompileError,
  LocalMarkdownCompileReport,
  LocalMarkdownCompileRequest,
} from "../types.js";
import type { LocalMarkdownLedger } from "./ledger.js";
import { verifySource, type SourceManifest } from "./manifest.js";
import { classifyModelError } from "./retry.js";

export type CompileCounters = {
  mapCalls: number;
  reduceCalls: number;
  reusedChunkIds: Set<string>;
  reusedChunks: number;
};

export function compileError(
  phase: LocalMarkdownCompileError["phase"],
  error: unknown,
  errorClass = classifyModelError(error),
): LocalMarkdownCompileError {
  return {
    errorClass,
    message: sanitizeDiagnosticText(
      error instanceof Error ? error.message : String(error),
    ),
    phase,
  };
}

export function createReport(input: {
  counters: CompileCounters;
  chunks: LocalMarkdownChunk[];
  errors?: LocalMarkdownCompileError[];
  integrityChangedPaths?: string[];
  integrityVerified?: boolean;
  manifest: SourceManifest;
  publishedPaths?: string[];
  receipts: Map<string, LocalMarkdownChunkReceipt>;
  runId: string;
  status: LocalMarkdownCompileReport["status"];
}): LocalMarkdownCompileReport {
  const receipts = [...input.receipts.values()];
  const chunksByDocument = new Map<string, LocalMarkdownChunk[]>();
  for (const chunk of input.chunks) {
    const documentChunks = chunksByDocument.get(chunk.documentId) ?? [];
    documentChunks.push(chunk);
    chunksByDocument.set(chunk.documentId, documentChunks);
  }
  const documentStatuses = [...chunksByDocument.values()].map(
    (documentChunks) => {
      const documentReceipts = documentChunks
        .map((chunk) => input.receipts.get(chunk.id))
        .filter(
          (receipt): receipt is LocalMarkdownChunkReceipt =>
            receipt !== undefined,
        );
      return {
        contributed: documentReceipts.some(
          (receipt) => receipt.status === "contributed",
        ),
        failed: documentReceipts.some((receipt) => receipt.status === "failed"),
        noContent:
          documentReceipts.length === documentChunks.length &&
          documentReceipts.every((receipt) => receipt.status === "no-content"),
        reused: documentChunks.every((chunk) =>
          input.counters.reusedChunkIds.has(chunk.id),
        ),
        terminal: documentReceipts.length === documentChunks.length,
      };
    },
  );
  return {
    counts: {
      contributedDocuments: documentStatuses.filter(
        (status) => status.contributed,
      ).length,
      contributedChunks: receipts.filter(
        (receipt) => receipt.status === "contributed",
      ).length,
      failedDocuments: documentStatuses.filter((status) => status.failed)
        .length,
      failedChunks: receipts.filter((receipt) => receipt.status === "failed")
        .length,
      mapCalls: input.counters.mapCalls,
      noContentDocuments: documentStatuses.filter((status) => status.noContent)
        .length,
      noContentChunks: receipts.filter(
        (receipt) => receipt.status === "no-content",
      ).length,
      plannedChunks: input.chunks.length,
      reduceCalls: input.counters.reduceCalls,
      reusedDocuments: documentStatuses.filter((status) => status.reused)
        .length,
      reusedChunks: input.counters.reusedChunks,
      sourceDocuments: input.manifest.entries.length,
      terminalDocuments: documentStatuses.filter((status) => status.terminal)
        .length,
      terminalChunks: receipts.length,
    },
    errors: input.errors ?? [],
    integrity: {
      changedPaths: input.integrityChangedPaths ?? [],
      verified:
        input.integrityVerified === true &&
        (input.integrityChangedPaths ?? []).length === 0,
    },
    publishedPaths: input.publishedPaths ?? [],
    runId: input.runId,
    snapshotId: input.manifest.snapshotId,
    status: input.status,
  };
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
): Promise<void> {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

export async function finishRun(
  ledger: LocalMarkdownLedger,
  stateDirectory: string,
  report: LocalMarkdownCompileReport,
): Promise<LocalMarkdownCompileReport> {
  ledger.finishRun(report.runId, report);
  return await writeRunReport(stateDirectory, report);
}

export async function writeRunReport(
  stateDirectory: string,
  report: LocalMarkdownCompileReport,
): Promise<LocalMarkdownCompileReport> {
  await mkdir(join(stateDirectory, "reports"), { recursive: true });
  await writeJsonAtomic(
    join(stateDirectory, "reports", `${report.runId}.json`),
    report,
  );
  return report;
}

export async function inspectSourceIntegrity(
  sourceRoot: string,
  manifest: SourceManifest,
  errors: LocalMarkdownCompileError[],
): Promise<{ changedPaths: string[]; verified: boolean }> {
  try {
    return {
      changedPaths: await verifySource(sourceRoot, manifest),
      verified: true,
    };
  } catch (error) {
    errors.push(compileError("integrity", error, "integrity_check"));
    return { changedPaths: [], verified: false };
  }
}

export async function pruneAfterSuccess(
  input: {
    compatibilityKey: string;
    currentChunkIds: string[];
    currentReportName: string;
    ledger: LocalMarkdownLedger;
    snapshotId: string;
    stateDirectory: string;
  },
  request: LocalMarkdownCompileRequest,
): Promise<void> {
  try {
    input.ledger.prune({
      compatibilityKey: input.compatibilityKey,
      currentChunkIds: input.currentChunkIds,
    });
    await Promise.all([
      pruneDirectoryExcept(
        join(input.stateDirectory, "snapshots"),
        new Set([input.snapshotId]),
      ),
      pruneDirectoryExcept(
        join(input.stateDirectory, "manifests"),
        new Set([`${input.snapshotId}.json`]),
      ),
      pruneDirectoryExcept(
        join(input.stateDirectory, "plans"),
        new Set([`${input.snapshotId}.json`]),
      ),
      pruneReports(
        join(input.stateDirectory, "reports"),
        input.currentReportName,
      ),
    ]);
  } catch (error) {
    request.onProgress?.({
      message: `Retention cleanup deferred (${error instanceof Error ? error.name : "UnknownError"})`,
      phase: "publication",
    });
  }
}

async function pruneDirectoryExcept(
  directory: string,
  retainedNames: Set<string>,
): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await Promise.all(
    names
      .filter((name) => !retainedNames.has(name))
      .map((name) =>
        rm(join(directory, name), { force: true, recursive: true }),
      ),
  );
}

async function pruneReports(
  directory: string,
  currentReportName: string,
): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const dated = await Promise.all(
    names.map(async (name) => ({
      modified: (await stat(join(directory, name))).mtimeMs,
      name,
    })),
  );
  const retained = new Set(
    [
      currentReportName,
      ...dated
        .sort((left, right) => right.modified - left.modified)
        .map((entry) => entry.name),
    ].slice(0, 20),
  );
  await Promise.all(
    names
      .filter((name) => !retained.has(name))
      .map((name) => rm(join(directory, name), { force: true })),
  );
}
