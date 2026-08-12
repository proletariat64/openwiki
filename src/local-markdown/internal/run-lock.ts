import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

const INCOMPLETE_LOCK_GRACE_MS = 60_000;

/**
 * Acquires the per-source compile lock and returns its idempotent release
 * function. The directory creation is the atomic lock operation; owner.json is
 * diagnostic metadata and old metadata-less directories are recoverable.
 */
export async function acquireRunLock(
  stateDirectory: string,
): Promise<() => Promise<void>> {
  const lockPath = join(stateDirectory, "run.lock");
  await mkdir(stateDirectory, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(lockPath);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await inspectExistingLock(lockPath);
      if (existing.stale && attempt === 0) {
        await rm(lockPath, { force: true, recursive: true });
        continue;
      }
      throw new Error(
        `Local Markdown source is already compiling (${existing.owner})`,
        { cause: error },
      );
    }
  }
  try {
    await writeFile(
      join(lockPath, "owner.json"),
      `${JSON.stringify({ host: hostname(), pid: process.pid, startedAt: new Date().toISOString() })}\n`,
      "utf8",
    );
  } catch (error) {
    await rm(lockPath, { force: true, recursive: true });
    throw error;
  }
  return async () => {
    await rm(lockPath, { force: true, recursive: true });
  };
}

async function inspectExistingLock(
  lockPath: string,
): Promise<{ owner: string; stale: boolean }> {
  try {
    const record = JSON.parse(
      await readFile(join(lockPath, "owner.json"), "utf8"),
    ) as { host?: string; pid?: number; startedAt?: string };
    return {
      owner: `pid ${String(record.pid ?? "unknown")} since ${record.startedAt ?? "unknown"}`,
      stale:
        record.host === hostname() &&
        typeof record.pid === "number" &&
        !isProcessRunning(record.pid),
    };
  } catch {
    try {
      const lockStat = await stat(lockPath);
      const stale = Date.now() - lockStat.mtimeMs >= INCOMPLETE_LOCK_GRACE_MS;
      return {
        owner: stale ? "incomplete stale lock" : "another process",
        stale,
      };
    } catch {
      // The lock changed while it was inspected; reclaiming would be unsafe.
      return { owner: "another process", stale: false };
    }
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
