import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  lstat,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { OpenWikiLocalShellBackend } from "../../src/agent/docs-only-backend.ts";
import {
  compileLocalMarkdown,
  type LocalMarkdownChunk,
  type LocalMarkdownModelAdapter,
} from "../../src/local-markdown/compiler.ts";

async function sha256(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

function createFakeModel(calls: string[]): LocalMarkdownModelAdapter {
  return {
    identity: {
      model: "deterministic-test-model",
      promptVersion: "test-v1",
      provider: "test",
    },
    compileShard(input) {
      calls.push(`map:${input.shardId}`);
      return Promise.resolve({
        receipts: input.chunks.map((chunk) => ({
          artifacts: [
            {
              content: `# ${chunk.relativePath}\n\n${chunk.content}`,
              path: `${chunk.documentId}-${chunk.index}.md`,
            },
          ],
          chunkId: chunk.id,
          status: "contributed" as const,
        })),
      });
    },
    reduce(input) {
      calls.push(`reduce:${input.level}:${input.batchId}`);
      return Promise.resolve({
        artifacts: input.artifacts,
      });
    },
  };
}

describe("compileLocalMarkdown", () => {
  test("rejects a concurrent compile for the same source while allowing the owner to finish", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    let releaseModel!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    let notifyEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const model = createFakeModel([]);
    const originalCompile = model.compileShard;
    model.compileShard = async (input) => {
      notifyEntered();
      await release;
      return originalCompile(input);
    };
    const request = {
      model,
      sourceId: "exclusive",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    };

    const owner = compileLocalMarkdown(request);
    await entered;
    await expect(compileLocalMarkdown(request)).rejects.toThrow(
      /already compiling/u,
    );
    releaseModel();
    await expect(owner).resolves.toMatchObject({ status: "complete" });
  });

  test("publishes a complete corpus without mutating sources and reuses an unchanged run", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const stateRoot = join(root, "state");
    await mkdir(join(sourceRoot, "nested"), { recursive: true });
    const firstPath = join(sourceRoot, "first.md");
    const dottedPath = join(sourceRoot, "nested", "notes...final.md");
    await writeFile(firstPath, "# First\n\nAlpha evidence.\n", "utf8");
    await writeFile(dottedPath, "# Second\n\nBeta evidence.\n", "utf8");
    await mkdir(wikiRoot, { recursive: true });
    await writeFile(join(wikiRoot, "unmanaged.md"), "keep me\n", "utf8");

    const sourceHashes = await Promise.all([
      sha256(firstPath),
      sha256(dottedPath),
    ]);
    const calls: string[] = [];
    const model = createFakeModel(calls);

    const first = await compileLocalMarkdown({
      model,
      sourceId: "knowledge",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(first.status).toBe("complete");
    expect(first.counts.sourceDocuments).toBe(2);
    expect(first.counts.terminalDocuments).toBe(2);
    expect(first.counts.terminalChunks).toBe(first.counts.plannedChunks);
    expect(first.counts.failedChunks).toBe(0);
    expect(first.integrity.verified).toBe(true);
    expect(first.publishedPaths).not.toHaveLength(0);
    expect(first.publishedPaths).toContain("sources/knowledge/index.md");
    expect(
      (await lstat(join(wikiRoot, "sources", "knowledge"))).isSymbolicLink(),
    ).toBe(true);
    const sourcedPage = first.publishedPaths.find(
      (path) => !path.endsWith("index.md"),
    );
    expect(sourcedPage).toBeDefined();
    expect(
      await readFile(join(wikiRoot, ...sourcedPage!.split("/")), "utf8"),
    ).toContain("openwiki-source://");
    const productionBackend = new OpenWikiLocalShellBackend({
      docsOnly: true,
      outputMode: "local-wiki",
      rootDir: wikiRoot,
      virtualMode: true,
    });
    const backendRead = await productionBackend.read(`/${sourcedPage!}`);
    expect(backendRead.error).toBeUndefined();
    expect(backendRead.content).toContain("openwiki-source://");
    expect(await readFile(join(wikiRoot, "unmanaged.md"), "utf8")).toBe(
      "keep me\n",
    );
    expect(await Promise.all([sha256(firstPath), sha256(dottedPath)])).toEqual(
      sourceHashes,
    );
    expect(calls.some((call) => call.startsWith("map:"))).toBe(true);

    calls.length = 0;
    const second = await compileLocalMarkdown({
      model,
      sourceId: "knowledge",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(second.status).toBe("complete");
    expect(second.counts.reusedChunks).toBe(second.counts.plannedChunks);
    expect(second.counts.reusedDocuments).toBe(2);
    expect(calls).toEqual([]);

    const rebuiltCalls: string[] = [];
    const rebuilt = await compileLocalMarkdown({
      intent: "rebuild",
      model: createFakeModel(rebuiltCalls),
      sourceId: "knowledge",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(rebuilt.status).toBe("complete");
    expect(rebuilt.counts.reusedChunks).toBe(0);
    expect(rebuiltCalls.some((call) => call.startsWith("map:"))).toBe(true);
  });

  test("ignores forged legacy cutover journals without touching their target", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "cutover-recovery",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const sentinelRoot = join(root, "must-not-delete");
    await mkdir(sentinelRoot);
    await writeFile(join(sentinelRoot, "sentinel.md"), "safe\n", "utf8");
    const journalPath = join(
      wikiRoot,
      "sources",
      ".cutover-recovery.cutover.json",
    );
    await writeFile(
      journalPath,
      `${JSON.stringify({
        backupRoot: sentinelRoot,
        preserveBackup: false,
        targetRoot: join(wikiRoot, "sources", "cutover-recovery"),
        version: 1,
      })}\n`,
      "utf8",
    );

    const resumed = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "cutover-recovery",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    await expect(
      readFile(join(sentinelRoot, "sentinel.md"), "utf8"),
    ).resolves.toBe("safe\n");
    await expect(readFile(journalPath, "utf8")).resolves.toContain(
      sentinelRoot,
    );
  });

  test("keeps the managed index continuously readable during pointer updates", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    const sourcePath = join(sourceRoot, "a.md");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(sourcePath, "# First\n", "utf8");
    await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "atomic-reader",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const indexPath = join(wikiRoot, "sources", "atomic-reader", "index.md");
    await writeFile(sourcePath, "# Second\n", "utf8");
    const observedErrors: string[] = [];
    let keepReading = true;
    const reader = (async () => {
      while (keepReading) {
        try {
          expect(await readFile(indexPath, "utf8")).not.toHaveLength(0);
        } catch (error) {
          observedErrors.push((error as NodeJS.ErrnoException).code ?? "error");
        }
        await new Promise<void>((resolveRead) => setImmediate(resolveRead));
      }
    })();

    const updated = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "atomic-reader",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    keepReading = false;
    await reader;

    expect(updated.status).toBe("complete");
    expect(observedErrors).toEqual([]);
    await expect(readFile(indexPath, "utf8")).resolves.not.toHaveLength(0);
  });

  test("recompiles only a changed document while reusing compatible receipts", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# A\n\nFirst.\n", "utf8");
    await writeFile(join(sourceRoot, "b.md"), "# B\n\nStable.\n", "utf8");
    const firstCalls: string[] = [];
    await compileLocalMarkdown({
      model: createFakeModel(firstCalls),
      sourceId: "incremental",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    await writeFile(join(sourceRoot, "a.md"), "# A\n\nChanged.\n", "utf8");
    const updateCalls: string[] = [];
    const updated = await compileLocalMarkdown({
      model: createFakeModel(updateCalls),
      sourceId: "incremental",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(updated.status).toBe("complete");
    expect(updated.counts.reusedDocuments).toBe(1);
    expect(updated.counts.reusedChunks).toBe(1);
    expect(updateCalls.filter((call) => call.startsWith("map:"))).toHaveLength(
      1,
    );
    expect(
      await readdir(
        join(stateRoot, "local-markdown", "incremental", "snapshots"),
      ),
    ).toEqual([updated.snapshotId]);
  });

  test("republishes compatible receipts when the managed output identity or content is stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    function taggedModel(tag: string, calls: string[]) {
      const model = createFakeModel(calls);
      model.identity = { ...model.identity, model: tag };
      model.compileShard = (input) => {
        calls.push(`map:${tag}`);
        return Promise.resolve({
          receipts: input.chunks.map((chunk) => ({
            artifacts: [
              { content: `# ${tag}\n`, path: `${chunk.documentId}.md` },
            ],
            chunkId: chunk.id,
            status: "contributed" as const,
          })),
        });
      };
      return model;
    }

    const first = await compileLocalMarkdown({
      model: taggedModel("model-a", []),
      sourceId: "publication-identity",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const markerPath = join(
      wikiRoot,
      "sources",
      "publication-identity",
      ".openwiki-local-markdown.json",
    );
    const staleMarker = JSON.parse(await readFile(markerPath, "utf8")) as {
      compatibilityKey: string;
    };
    staleMarker.compatibilityKey = "0".repeat(64);
    await writeFile(
      markerPath,
      `${JSON.stringify(staleMarker, null, 2)}\n`,
      "utf8",
    );

    const switchBackCalls: string[] = [];
    const switchedBack = await compileLocalMarkdown({
      model: taggedModel("model-a", switchBackCalls),
      sourceId: "publication-identity",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(switchedBack.counts.mapCalls).toBe(0);
    expect(switchedBack.counts.reduceCalls).toBeGreaterThan(0);
    const conceptPath = switchedBack.publishedPaths.find(
      (path) => !path.endsWith("index.md"),
    );
    expect(conceptPath).toBeDefined();
    expect(
      await readFile(join(wikiRoot, ...conceptPath!.split("/")), "utf8"),
    ).toContain("model-a");

    await writeFile(
      join(wikiRoot, ...conceptPath!.split("/")),
      "tampered\n",
      "utf8",
    );
    const repairCalls: string[] = [];
    const repaired = await compileLocalMarkdown({
      model: taggedModel("model-a", repairCalls),
      sourceId: "publication-identity",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(repaired.counts.mapCalls).toBe(0);
    expect(repaired.counts.reduceCalls).toBeGreaterThan(0);
    expect(
      await readFile(join(wikiRoot, ...conceptPath!.split("/")), "utf8"),
    ).toContain("model-a");
    expect(first.snapshotId).toBe(repaired.snapshotId);
  });

  test("resumes after cancellation without repeating terminal shards", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const stateRoot = join(root, "state");
    await mkdir(sourceRoot, { recursive: true });
    for (const name of ["a.md", "b.md", "c.md"]) {
      await writeFile(
        join(sourceRoot, name),
        `# ${name}\n\nEvidence.\n`,
        "utf8",
      );
    }

    const controller = new AbortController();
    const firstCalls: string[] = [];
    const firstModel = createFakeModel(firstCalls);
    const originalCompile = firstModel.compileShard;
    firstModel.compileShard = async (input) => {
      expect(input.signal).toBeUndefined();
      const result = await originalCompile(input);
      controller.abort();
      return result;
    };

    const interrupted = await compileLocalMarkdown({
      limits: { maxShardDocuments: 1 },
      model: firstModel,
      signal: controller.signal,
      sourceId: "resume",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(interrupted.status).toBe("incomplete");
    expect(interrupted.counts.terminalChunks).toBe(1);

    const resumedCalls: string[] = [];
    const resumed = await compileLocalMarkdown({
      limits: { maxShardDocuments: 1 },
      model: createFakeModel(resumedCalls),
      sourceId: "resume",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(resumed.status).toBe("complete");
    expect(resumed.counts.reusedChunks).toBe(1);
    expect(resumedCalls.filter((call) => call.startsWith("map:"))).toHaveLength(
      2,
    );
  });

  test("detects a source mutation before publication and preserves the last good wiki", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const stateRoot = join(root, "state");
    const sourcePath = join(sourceRoot, "source.md");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(sourcePath, "# Original\n", "utf8");

    const first = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "mutation",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const publishedPath = join(wikiRoot, ...first.publishedPaths[0].split("/"));
    const lastGood = await readFile(publishedPath, "utf8");
    await writeFile(sourcePath, "# Changed before update\n", "utf8");

    const mutatingModel = createFakeModel([]);
    const originalCompile = mutatingModel.compileShard;
    mutatingModel.compileShard = async (input) => {
      const result = await originalCompile(input);
      await writeFile(sourcePath, "# Changed during update\n", "utf8");
      return result;
    };
    const changed = await compileLocalMarkdown({
      model: mutatingModel,
      sourceId: "mutation",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(changed.status).toBe("failed");
    expect(changed.integrity).toEqual({
      changedPaths: ["source.md"],
      verified: false,
    });
    expect(await readFile(publishedPath, "utf8")).toBe(lastGood);
  });

  test("rechecks source integrity after staging starts and rolls back publication", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const stateRoot = join(root, "state");
    const sourcePath = join(sourceRoot, "source.md");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(sourcePath, "# Original\n", "utf8");
    const first = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "staging-mutation",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const publishedPath = join(wikiRoot, ...first.publishedPaths[0].split("/"));
    const lastGood = await readFile(publishedPath, "utf8");

    await writeFile(sourcePath, "# Update candidate\n", "utf8");
    let mutated = false;
    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      onProgress: (event) => {
        if (event.phase === "publication" && !mutated) {
          mutated = true;
          writeFileSync(sourcePath, "# Mutated during staging\n", "utf8");
        }
      },
      sourceId: "staging-mutation",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(report.status).toBe("failed");
    expect(report.integrity.verified).toBe(false);
    expect(report.integrity.changedPaths).toEqual(["source.md"]);
    expect(report.errors).toContainEqual(
      expect.objectContaining({ errorClass: "source_changed" }),
    );
    expect(await readFile(publishedPath, "utf8")).toBe(lastGood);
  });

  test("splits at UTF-8-safe boundaries with exact byte coverage", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const original = "# 标题\n\n证据🙂 repeated.\n".repeat(12);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "utf8.md"), original, "utf8");
    const observed: string[] = [];
    const model = createFakeModel([]);
    const originalCompile = model.compileShard;
    model.compileShard = async (input) => {
      observed.push(...input.chunks.map((chunk) => chunk.content));
      return originalCompile(input);
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 31,
        maxReduceArtifacts: 1_000,
        maxReduceBytes: 1_000_000,
        maxShardBytes: 62,
      },
      model,
      sourceId: "utf8",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(observed.length).toBeGreaterThan(1);
    expect(observed.every((chunk) => Buffer.byteLength(chunk) <= 31)).toBe(
      true,
    );
    expect(observed.join("")).toBe(original);
  });

  test("rejects source symlinks instead of following an escape", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const outsidePath = join(root, "outside.md");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(outsidePath, "private\n", "utf8");
    await symlink(outsidePath, join(sourceRoot, "linked.md"));

    await expect(
      compileLocalMarkdown({
        model: createFakeModel([]),
        sourceId: "unsafe",
        sourceRoot,
        stateRoot: join(root, "state"),
        wikiRoot: join(root, "wiki"),
      }),
    ).rejects.toThrow(/Symbolic links are not allowed/u);
  });

  test("rejects distinct source paths that collide after Unicode normalization", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "é.md"), "composed\n", "utf8");
    await writeFile(join(sourceRoot, "e\u0301.md"), "decomposed\n", "utf8");

    await expect(
      compileLocalMarkdown({
        model: createFakeModel([]),
        sourceId: "unicode",
        sourceRoot,
        stateRoot: join(root, "state"),
        wikiRoot: join(root, "wiki"),
      }),
    ).rejects.toThrow(/Unicode-normalized source paths collide/u);
  });

  test("reclaims a crashed process lock before resuming", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const lockRoot = join(root, "state", "local-markdown", "stale", "run.lock");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await mkdir(lockRoot, { recursive: true });
    await writeFile(
      join(lockRoot, "owner.json"),
      JSON.stringify({
        host: hostname(),
        pid: 99_999_999,
        startedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );

    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "stale",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
  });

  test("reclaims a metadata-less lock left by a crash after the safety grace", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const lockRoot = join(
      root,
      "state",
      "local-markdown",
      "missing-owner",
      "run.lock",
    );
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await mkdir(lockRoot, { recursive: true });
    const staleTime = new Date(Date.now() - 120_000);
    await utimes(lockRoot, staleTime, staleTime);

    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "missing-owner",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
  });

  test("treats a newly added source file as a mid-run integrity change", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    const model = createFakeModel([]);
    const originalCompile = model.compileShard;
    model.compileShard = async (input) => {
      const result = await originalCompile(input);
      await writeFile(join(sourceRoot, "added.md"), "# Added\n", "utf8");
      return result;
    };

    const report = await compileLocalMarkdown({
      model,
      sourceId: "addition",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("failed");
    expect(report.integrity.changedPaths).toEqual(["added.md"]);
  });

  test("turns a non-exact model receipt set into visible failed coverage", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    const model = createFakeModel([]);
    model.compileShard = () => Promise.resolve({ receipts: [] });

    const report = await compileLocalMarkdown({
      model,
      sourceId: "receipts",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("incomplete");
    expect(report.counts.failedChunks).toBe(report.counts.plannedChunks);
    expect(report.counts.terminalChunks).toBe(report.counts.plannedChunks);
    expect(report.publishedPaths).toEqual([]);
  });

  test("retries transient shard failures but stops immediately on authentication errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    let transientAttempts = 0;
    const transientModel = createFakeModel([]);
    const retryMessages: string[] = [];
    const originalCompile = transientModel.compileShard;
    transientModel.compileShard = (input) => {
      transientAttempts += 1;
      return transientAttempts < 3
        ? Promise.reject(new Error("temporary transport failure"))
        : originalCompile(input);
    };
    const recovered = await compileLocalMarkdown({
      model: transientModel,
      onProgress: (event) => {
        if (event.message) retryMessages.push(event.message);
      },
      sourceId: "retry-transient",
      sourceRoot,
      stateRoot: join(root, "transient-state"),
      wikiRoot: join(root, "transient-wiki"),
    });
    expect(recovered.status).toBe("complete");
    expect(recovered.counts.mapCalls).toBe(3);
    expect(retryMessages).toHaveLength(2);
    expect(retryMessages[0]).toMatch(/Retrying shard.+model_error/u);

    let authenticationAttempts = 0;
    const authenticationModel = createFakeModel([]);
    authenticationModel.compileShard = () => {
      authenticationAttempts += 1;
      return Promise.reject(
        Object.assign(new Error("authentication failed"), { status: 401 }),
      );
    };
    const rejected = await compileLocalMarkdown({
      model: authenticationModel,
      sourceId: "retry-auth",
      sourceRoot,
      stateRoot: join(root, "auth-state"),
      wikiRoot: join(root, "auth-wiki"),
    });
    expect(rejected.status).toBe("incomplete");
    expect(authenticationAttempts).toBe(1);
    expect(rejected.counts.failedChunks).toBe(1);
    expect(rejected.errors).toContainEqual(
      expect.objectContaining({ errorClass: "failed_receipts", phase: "map" }),
    );
    const authLedger = new Database(
      join(root, "auth-state", "local-markdown", "retry-auth", "ledger.sqlite"),
    );
    const receiptRow = authLedger
      .prepare(
        "SELECT attempt_count, error_class, provenance_json FROM receipts WHERE status = 'failed'",
      )
      .get() as {
      attempt_count: number;
      error_class: string;
      provenance_json: string;
    };
    expect(receiptRow).toMatchObject({
      attempt_count: 1,
      error_class: "authentication",
    });
    expect(JSON.parse(receiptRow.provenance_json)).toMatchObject({
      model: "deterministic-test-model",
      plannerVersion: "3",
      promptVersion: "test-v1",
      provider: "test",
    });
    authLedger.close();
  });

  test("keeps permanent failures visible until retry-failed explicitly requeues them", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    let failedCalls = 0;
    const failingModel = createFakeModel([]);
    failingModel.compileShard = () => {
      failedCalls += 1;
      return Promise.reject(
        Object.assign(new Error("authentication failed"), { status: 401 }),
      );
    };
    const failed = await compileLocalMarkdown({
      model: failingModel,
      sourceId: "explicit-retry",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(failed.status).toBe("incomplete");
    expect(failedCalls).toBe(1);

    const ordinaryCalls: string[] = [];
    const ordinary = await compileLocalMarkdown({
      model: createFakeModel(ordinaryCalls),
      sourceId: "explicit-retry",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(ordinary.status).toBe("incomplete");
    expect(ordinary.counts.reusedChunks).toBe(1);
    expect(ordinaryCalls).toEqual([]);

    const retryCalls: string[] = [];
    const retried = await compileLocalMarkdown({
      intent: "retry-failed",
      model: createFakeModel(retryCalls),
      sourceId: "explicit-retry",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(retried.status).toBe("complete");
    expect(retried.counts.reusedChunks).toBe(0);
    expect(retryCalls.filter((call) => call.startsWith("map:"))).toHaveLength(
      1,
    );
  });

  test("redacts provider secrets before persisting compile errors", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    const secret = "sk-provider-secret-123456";
    const model = createFakeModel([]);
    model.reduce = () =>
      Promise.reject(new Error(`provider rejected credential ${secret}`));

    const report = await compileLocalMarkdown({
      limits: { retryAttempts: 1 },
      model,
      sourceId: "redacted-report",
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("failed");
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(report.errors[0]?.message).toContain("[REDACTED:API_KEY]");
    const persisted = await readFile(
      join(
        stateRoot,
        "local-markdown",
        "redacted-report",
        "reports",
        `${report.runId}.json`,
      ),
      "utf8",
    );
    expect(persisted).not.toContain(secret);
  });

  test("resumes the persisted plan and replans only pending shard membership", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    for (const name of ["a.md", "b.md", "c.md"]) {
      await writeFile(join(sourceRoot, name), `# ${name}\n`, "utf8");
    }

    const controller = new AbortController();
    const firstModel = createFakeModel([]);
    const originalCompile = firstModel.compileShard;
    firstModel.compileShard = async (input) => {
      const result = await originalCompile(input);
      controller.abort();
      return result;
    };
    const interrupted = await compileLocalMarkdown({
      limits: { maxShardDocuments: 1 },
      model: firstModel,
      signal: controller.signal,
      sourceId: "safe-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(interrupted.counts.terminalChunks).toBe(1);

    const updateCalls: string[] = [];
    const resumedOriginalPlan = await compileLocalMarkdown({
      limits: { maxShardDocuments: 3 },
      model: createFakeModel(updateCalls),
      sourceId: "safe-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(resumedOriginalPlan.status).toBe("complete");
    expect(resumedOriginalPlan.counts.reusedChunks).toBe(1);
    expect(updateCalls.filter((call) => call.startsWith("map:"))).toHaveLength(
      2,
    );

    const rebuiltController = new AbortController();
    const rebuildModel = createFakeModel([]);
    const originalRebuildCompile = rebuildModel.compileShard;
    rebuildModel.compileShard = async (input) => {
      const result = await originalRebuildCompile(input);
      rebuiltController.abort();
      return result;
    };
    await compileLocalMarkdown({
      intent: "rebuild",
      limits: { maxShardDocuments: 1 },
      model: rebuildModel,
      signal: rebuiltController.signal,
      sourceId: "safe-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    const replanCalls: string[] = [];
    const replanned = await compileLocalMarkdown({
      intent: "replan",
      limits: { maxShardDocuments: 3 },
      model: createFakeModel(replanCalls),
      sourceId: "safe-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(replanned.status).toBe("complete");
    expect(replanned.counts.reusedChunks).toBe(1);
    expect(replanCalls.filter((call) => call.startsWith("map:"))).toHaveLength(
      1,
    );
  });

  test("replan can shrink only pending chunks while preserving completed chunk receipts", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(40), "utf8");

    const controller = new AbortController();
    const firstModel = createFakeModel([]);
    const originalCompile = firstModel.compileShard;
    firstModel.compileShard = async (input) => {
      const result = await originalCompile(input);
      controller.abort();
      return result;
    };
    const interrupted = await compileLocalMarkdown({
      limits: { maxChunkBytes: 20, maxShardBytes: 20 },
      model: firstModel,
      signal: controller.signal,
      sourceId: "chunk-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(interrupted.counts.terminalChunks).toBe(1);

    const calls: string[] = [];
    const replanned = await compileLocalMarkdown({
      intent: "replan",
      limits: { maxChunkBytes: 8, maxShardBytes: 64 },
      model: createFakeModel(calls),
      sourceId: "chunk-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(replanned.status).toBe("complete");
    expect(replanned.counts.reusedChunks).toBe(1);
    expect(replanned.counts.plannedChunks).toBe(4);
    expect(calls.filter((call) => call.startsWith("map:"))).toHaveLength(1);
  });

  test("replan preserves successful receipts and requeues failed chunks even when an id is unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await Promise.all([
      writeFile(join(sourceRoot, "a-success.md"), "good", "utf8"),
      writeFile(join(sourceRoot, "b-no-content.md"), "none", "utf8"),
      writeFile(join(sourceRoot, "c-overflow.md"), "x".repeat(40), "utf8"),
      writeFile(join(sourceRoot, "d-small-failure.md"), "fail", "utf8"),
    ]);

    const firstModel = createFakeModel([]);
    const originalCompile = firstModel.compileShard;
    let unchangedFailedChunkId = "";
    firstModel.compileShard = (input) => {
      const chunk = input.chunks[0];
      if (chunk.relativePath === "b-no-content.md") {
        return Promise.resolve({
          receipts: [
            {
              chunkId: chunk.id,
              reason: "No durable concepts",
              status: "no-content" as const,
            },
          ],
        });
      }
      if (chunk.relativePath === "d-small-failure.md") {
        unchangedFailedChunkId = chunk.id;
      }
      return chunk.relativePath.startsWith("c-") ||
        chunk.relativePath.startsWith("d-")
        ? Promise.reject(new Error("provider context length exceeded"))
        : originalCompile(input);
    };
    const failed = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 40,
        maxShardBytes: 40,
        maxShardDocuments: 1,
        retryAttempts: 1,
      },
      model: firstModel,
      sourceId: "overflow-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(failed.status).toBe("incomplete");
    expect(failed.counts.contributedChunks).toBe(1);
    expect(failed.counts.noContentChunks).toBe(1);
    expect(failed.counts.failedChunks).toBe(2);

    const calls: string[] = [];
    const secondModel = createFakeModel(calls);
    const secondCompile = secondModel.compileShard;
    const receivedChunks: LocalMarkdownChunk[] = [];
    secondModel.compileShard = (input) => {
      receivedChunks.push(...input.chunks);
      return secondCompile(input);
    };
    const replanned = await compileLocalMarkdown({
      intent: "replan",
      limits: { maxChunkBytes: 8, maxShardBytes: 64 },
      model: secondModel,
      sourceId: "overflow-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(replanned.status).toBe("complete");
    expect(replanned.counts.reusedChunks).toBe(2);
    expect(replanned.counts.failedChunks).toBe(0);
    expect(replanned.counts.plannedChunks).toBe(8);
    expect(calls.filter((call) => call.startsWith("map:"))).toHaveLength(1);
    expect(
      receivedChunks.some(
        (chunk) =>
          chunk.relativePath === "a-success.md" ||
          chunk.relativePath === "b-no-content.md",
      ),
    ).toBe(false);
    expect(
      receivedChunks.filter((chunk) => chunk.relativePath === "c-overflow.md"),
    ).toHaveLength(5);
    expect(
      receivedChunks
        .filter((chunk) => chunk.relativePath === "c-overflow.md")
        .every((chunk) => Buffer.byteLength(chunk.content) <= 8),
    ).toBe(true);
    expect(receivedChunks).toContainEqual(
      expect.objectContaining({
        id: unchangedFailedChunkId,
        relativePath: "d-small-failure.md",
      }),
    );
  });

  test("replan applies lower token budgets only to pending chunks", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await Promise.all([
      writeFile(join(sourceRoot, "a-large.md"), "x".repeat(8_000), "utf8"),
      writeFile(join(sourceRoot, "b-pending.md"), "pending", "utf8"),
    ]);

    const controller = new AbortController();
    const firstModel = createFakeModel([]);
    const originalCompile = firstModel.compileShard;
    firstModel.compileShard = async (input) => {
      const result = await originalCompile(input);
      controller.abort();
      return result;
    };
    const interrupted = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 10_000,
        maxShardBytes: 10_000,
        maxShardDocuments: 1,
      },
      model: firstModel,
      signal: controller.signal,
      sourceId: "token-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(interrupted.counts.terminalChunks).toBe(1);

    const receivedChunks: LocalMarkdownChunk[] = [];
    const secondModel = createFakeModel([]);
    const secondCompile = secondModel.compileShard;
    secondModel.compileShard = (input) => {
      receivedChunks.push(...input.chunks);
      return secondCompile(input);
    };
    const replanned = await compileLocalMarkdown({
      intent: "replan",
      limits: {
        maxChunkBytes: 10_000,
        maxShardBytes: 10_000,
        maxShardTokens: 1_500,
      },
      model: secondModel,
      sourceId: "token-replan",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(replanned.status).toBe("complete");
    expect(replanned.counts.reusedChunks).toBe(1);
    expect(receivedChunks.map((chunk) => chunk.relativePath)).toEqual([
      "b-pending.md",
    ]);

    const incompatibleCalls: string[] = [];
    const incompatibleModel = createFakeModel(incompatibleCalls);
    incompatibleModel.identity = {
      ...incompatibleModel.identity,
      model: "different-test-model",
    };
    await expect(
      compileLocalMarkdown({
        model: incompatibleModel,
        sourceId: "token-replan",
        sourceRoot,
        stateRoot,
        wikiRoot,
      }),
    ).rejects.toThrow(/--replan or --rebuild/u);
    expect(incompatibleCalls).toEqual([]);
  });

  test("reclaims abandoned shard leases after taking the exclusive source lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "lease-reclaim",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    const ledgerPath = join(
      stateRoot,
      "local-markdown",
      "lease-reclaim",
      "ledger.sqlite",
    );
    const database = new Database(ledgerPath);
    database
      .prepare(
        "UPDATE shards SET status = 'running', lease_until = datetime('now', '+15 minutes') WHERE rowid = (SELECT rowid FROM shards LIMIT 1)",
      )
      .run();
    database.close();

    const messages: string[] = [];
    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      onProgress: (event) => {
        if (event.message) messages.push(event.message);
      },
      sourceId: "lease-reclaim",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(report.status).toBe("complete");
    expect(messages).toContain("Reclaimed 1 abandoned shard lease(s)");
  });

  test("enforces estimated-token limits independently of byte limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "tokens.md"), "x".repeat(24), "utf8");
    const calls: string[] = [];
    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 12,
        maxReduceArtifacts: 20,
        maxReduceBytes: 10_000,
        maxReduceTokens: 10_000,
        maxShardBytes: 10_000,
        maxShardDocuments: 20,
        maxShardTokens: 700,
      },
      model: createFakeModel(calls),
      sourceId: "token-budget",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(calls.filter((call) => call.startsWith("map:"))).toHaveLength(2);
  });

  test("persists the 1m context class with its effective map limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    const report = await compileLocalMarkdown({
      contextWindowClass: "1m",
      model: createFakeModel([]),
      sourceId: "one-million-context",
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const persisted = JSON.parse(
      await readFile(
        join(
          stateRoot,
          "local-markdown",
          "one-million-context",
          "plans",
          `${report.snapshotId}.json`,
        ),
        "utf8",
      ),
    ) as {
      limits: { maxShardBytes: number; maxShardTokens: number };
      packing: {
        contextWindowClass: string;
        contentByteLimit: number;
        effectiveMapInputTokens: number;
        estimatorVersion: string;
      };
      version: string;
    };

    expect(persisted).toMatchObject({
      limits: { maxShardBytes: 3_200_000, maxShardTokens: 800_000 },
      packing: {
        contextWindowClass: "1m",
        contentByteLimit: 3_200_000,
        effectiveMapInputTokens: 800_000,
        estimatorVersion: "mixed-char-v1",
      },
      version: "3",
    });
  });

  test("persists the default 200k context class with its effective map limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "default-context",
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const persisted = JSON.parse(
      await readFile(
        join(
          stateRoot,
          "local-markdown",
          "default-context",
          "plans",
          `${report.snapshotId}.json`,
        ),
        "utf8",
      ),
    ) as {
      limits: { maxShardBytes: number; maxShardTokens: number };
      packing: {
        contentByteLimit: number;
        contextWindowClass: string;
        effectiveMapInputTokens: number;
        estimatorVersion: string;
      };
    };

    expect(persisted).toMatchObject({
      limits: { maxShardBytes: 768_000, maxShardTokens: 192_000 },
      packing: {
        contentByteLimit: 768_000,
        contextWindowClass: "200k",
        effectiveMapInputTokens: 192_000,
        estimatorVersion: "mixed-char-v1",
      },
    });
  });

  test("applies mixed-char-v1 classes, JSON escaping, and both rounding steps", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(
      join(sourceRoot, "mixed.md"),
      '# 表格|Col\n|---|---|\n|中|A9|\n```json\n{"k":"€\\\\🙂"}\n```\n\u0301',
      "utf8",
    );

    const accepted = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 1_000,
        maxShardBytes: 1_000,
        maxShardTokens: 647,
      },
      model: createFakeModel([]),
      sourceId: "mixed-estimator-accepted",
      sourceRoot,
      stateRoot: join(root, "accepted-state"),
      wikiRoot: join(root, "accepted-wiki"),
    });
    expect(accepted.status).toBe("complete");

    await expect(
      compileLocalMarkdown({
        limits: {
          maxChunkBytes: 1_000,
          maxShardBytes: 1_000,
          maxShardTokens: 646,
        },
        model: createFakeModel([]),
        sourceId: "mixed-estimator-rejected",
        sourceRoot,
        stateRoot: join(root, "rejected-state"),
        wikiRoot: join(root, "rejected-wiki"),
      }),
    ).rejects.toThrow(/exceeds the shard token limit/u);
  });

  test("context-only replan preserves every legacy chunk id and byte range", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const sourceId = "context-only-replan";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(
      join(sourceRoot, "large.md"),
      "alpha\n\n".repeat(30),
      "utf8",
    );

    const controller = new AbortController();
    const firstModel = createFakeModel([]);
    const originalCompile = firstModel.compileShard;
    firstModel.compileShard = async (input) => {
      const result = await originalCompile(input);
      controller.abort();
      return result;
    };
    const interrupted = await compileLocalMarkdown({
      limits: { maxChunkBytes: 40, maxShardBytes: 40 },
      model: firstModel,
      signal: controller.signal,
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const planPath = join(
      stateRoot,
      "local-markdown",
      sourceId,
      "plans",
      `${interrupted.snapshotId}.json`,
    );
    const before = JSON.parse(await readFile(planPath, "utf8")) as {
      chunks: Array<{ endByte: number; id: string; startByte: number }>;
    };

    await compileLocalMarkdown({
      contextWindowClass: "1m",
      intent: "replan",
      limits: { maxChunkBytes: 40 },
      model: createFakeModel([]),
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const after = JSON.parse(await readFile(planPath, "utf8")) as {
      chunks: Array<{ endByte: number; id: string; startByte: number }>;
    };

    expect(after.chunks).toEqual(before.chunks);
  });

  test("normal resume leaves a legacy v3 plan byte-for-byte unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    const sourceId = "legacy-plan-resume";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    const first = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const planPath = join(
      stateRoot,
      "local-markdown",
      sourceId,
      "plans",
      `${first.snapshotId}.json`,
    );
    const current = JSON.parse(await readFile(planPath, "utf8")) as Record<
      string,
      unknown
    >;
    delete current.packing;
    delete current.planId;
    const legacy = `${JSON.stringify(current, null, 2)}\n`;
    await writeFile(planPath, legacy, "utf8");

    const resumed = await compileLocalMarkdown({
      contextWindowClass: "1m",
      model: createFakeModel([]),
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(resumed.status).toBe("complete");
    expect(resumed.counts.mapCalls).toBe(0);
    expect(await readFile(planPath, "utf8")).toBe(legacy);
  });

  test("persists a context split before either child is invoked", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const sourceId = "context-split";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
    const observedSizes: number[] = [];
    const model = createFakeModel([]);
    const successfulCompile = model.compileShard;
    model.compileShard = async (input) => {
      observedSizes.push(input.chunks.length);
      if (input.chunks.length > 1) {
        throw Object.assign(new Error("maximum context length exceeded"), {
          code: "context_length_exceeded",
          status: 400,
        });
      }
      const database = new Database(
        join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
      );
      const split = database
        .prepare(
          "SELECT trigger FROM adaptive_splits WHERE left_child_id = ? OR right_child_id = ?",
        )
        .get(input.shardId, input.shardId) as { trigger: string } | undefined;
      database.close();
      expect(split?.trigger).toBe("context_length");
      return successfulCompile(input);
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 40,
        maxShardBytes: 1_000,
        retryBaseDelayMs: 1,
      },
      model,
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(observedSizes).toEqual([2, 1, 1]);
    expect(report.counts.mapCalls).toBe(3);
  });

  test("splits after two adjacent overloads but not after an intervening timeout", async () => {
    async function run(
      sequence: Array<"overload" | "timeout">,
      sourceId: string,
    ) {
      const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
      const sourceRoot = join(root, "source");
      const stateRoot = join(root, "state");
      await mkdir(sourceRoot, { recursive: true });
      await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
      const sizes: number[] = [];
      const model = createFakeModel([]);
      const successfulCompile = model.compileShard;
      let failureIndex = 0;
      model.compileShard = (input) => {
        sizes.push(input.chunks.length);
        if (input.chunks.length > 1 && failureIndex < sequence.length) {
          const kind = sequence[failureIndex++];
          return Promise.reject(
            kind === "overload"
              ? Object.assign(new Error("provider overloaded"), {
                  type: "overloaded_error",
                })
              : Object.assign(new Error("request timed out"), {
                  name: "TimeoutError",
                }),
          );
        }
        return successfulCompile(input);
      };
      const report = await compileLocalMarkdown({
        limits: {
          maxChunkBytes: 40,
          maxShardBytes: 1_000,
          retryAttempts: 3,
          retryBaseDelayMs: 1,
        },
        model,
        sourceId,
        sourceRoot,
        stateRoot,
        wikiRoot: join(root, "wiki"),
      });
      const database = new Database(
        join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
      );
      const splitCount = (
        database
          .prepare("SELECT count(*) AS count FROM adaptive_splits")
          .get() as {
          count: number;
        }
      ).count;
      database.close();
      return { report, sizes, splitCount };
    }

    const adjacent = await run(["overload", "overload"], "overload-split");
    expect(adjacent.report.status).toBe("complete");
    expect(adjacent.sizes).toEqual([2, 2, 1, 1]);
    expect(adjacent.splitCount).toBe(1);

    const separated = await run(
      ["overload", "timeout", "overload"],
      "overload-separated",
    );
    expect(separated.report.status).toBe("complete");
    expect(separated.sizes).toEqual([2, 2, 2, 2]);
    expect(separated.splitCount).toBe(0);
  });

  test.each([
    [
      "admission-capacity",
      () =>
        Object.assign(
          new Error(
            "503 Chat admission capacity is temporarily unavailable. Retry shortly.",
          ),
          { status: 503 },
        ),
      "overload",
    ],
    [
      "adjacent-timeouts",
      () =>
        Object.assign(new Error("request timed out"), { name: "TimeoutError" }),
      "timeout",
    ],
  ])(
    "splits a multi-chunk shard after repeated %s failures",
    async (sourceId, createError, expectedTrigger) => {
      const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
      const sourceRoot = join(root, "source");
      const stateRoot = join(root, "state");
      await mkdir(sourceRoot, { recursive: true });
      await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
      const sizes: number[] = [];
      const model = createFakeModel([]);
      const succeed = model.compileShard;
      model.compileShard = (input) => {
        sizes.push(input.chunks.length);
        return input.chunks.length > 1
          ? Promise.reject(createError())
          : succeed(input);
      };

      const report = await compileLocalMarkdown({
        limits: {
          maxChunkBytes: 40,
          maxShardBytes: 1_000,
          retryAttempts: 3,
          retryBaseDelayMs: 1,
        },
        model,
        sourceId,
        sourceRoot,
        stateRoot,
        wikiRoot: join(root, "wiki"),
      });
      const database = new Database(
        join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
      );
      const split = database
        .prepare("SELECT trigger FROM adaptive_splits LIMIT 1")
        .get() as { trigger: string } | undefined;
      database.close();

      expect(report.status).toBe("complete");
      expect(report.counts.failedChunks).toBe(0);
      expect(sizes).toEqual([2, 2, 1, 1]);
      expect(split?.trigger).toBe(expectedTrigger);
    },
  );

  test.each([
    ["rate-limit", { status: 429 }, "rate_limit"],
    ["server-error", { status: 500 }, "provider_server"],
  ])(
    "does not split a generic %s response",
    async (sourceId, providerError, expectedClass) => {
      const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
      const sourceRoot = join(root, "source");
      const stateRoot = join(root, "state");
      await mkdir(sourceRoot, { recursive: true });
      await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
      const sizes: number[] = [];
      const model = createFakeModel([]);
      model.compileShard = (input) => {
        sizes.push(input.chunks.length);
        return Promise.reject(
          Object.assign(new Error("generic provider failure"), providerError),
        );
      };

      const report = await compileLocalMarkdown({
        limits: {
          maxChunkBytes: 40,
          maxShardBytes: 1_000,
          retryAttempts: 2,
          retryBaseDelayMs: 1,
        },
        model,
        sourceId,
        sourceRoot,
        stateRoot,
        wikiRoot: join(root, "wiki"),
      });
      const database = new Database(
        join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
      );
      const splitCount = (
        database
          .prepare("SELECT count(*) AS count FROM adaptive_splits")
          .get() as {
          count: number;
        }
      ).count;
      const receipt = database
        .prepare("SELECT error_class FROM receipts LIMIT 1")
        .get() as { error_class: string };
      database.close();

      expect(report.status).toBe("incomplete");
      expect(report.counts.failedChunks).toBe(2);
      expect(sizes).toEqual([2, 2]);
      expect(splitCount).toBe(0);
      expect(receipt.error_class).toBe(expectedClass);
    },
  );

  test("keeps a context-failing single chunk visible without split lineage", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const sourceId = "unsplittable-context";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "single.md"), "evidence", "utf8");
    const model = createFakeModel([]);
    model.compileShard = () =>
      Promise.reject(
        Object.assign(new Error("maximum context length exceeded"), {
          code: "context_length_exceeded",
          status: 400,
        }),
      );

    const report = await compileLocalMarkdown({
      limits: { retryAttempts: 2, retryBaseDelayMs: 1 },
      model,
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const database = new Database(
      join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
    );
    const splitCount = (
      database
        .prepare("SELECT count(*) AS count FROM adaptive_splits")
        .get() as {
        count: number;
      }
    ).count;
    database.close();

    expect(report.status).toBe("incomplete");
    expect(report.counts.failedChunks).toBe(1);
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ errorClass: "failed_receipts" }),
      ]),
    );
    expect(splitCount).toBe(0);
  });

  test.each([
    ["timeout-code", "ETIMEDOUT", "timeout"],
    ["transport-code", "ECONNRESET", "transport"],
    ["filesystem-code", "EACCES", "filesystem"],
  ])(
    "persists normalized %s diagnostics",
    async (sourceId, code, expectedClass) => {
      const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
      const sourceRoot = join(root, "source");
      const stateRoot = join(root, "state");
      await mkdir(sourceRoot, { recursive: true });
      await writeFile(join(sourceRoot, "a.md"), "evidence", "utf8");
      const model = createFakeModel([]);
      model.compileShard = () =>
        Promise.reject(Object.assign(new Error("provider failure"), { code }));

      await compileLocalMarkdown({
        limits: { retryAttempts: 1 },
        model,
        sourceId,
        sourceRoot,
        stateRoot,
        wikiRoot: join(root, "wiki"),
      });
      const database = new Database(
        join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
      );
      const receipt = database
        .prepare("SELECT error_class FROM receipts")
        .get() as { error_class: string };
      database.close();

      expect(receipt.error_class).toBe(expectedClass);
    },
  );

  test("starts each split child with a fresh overload counter", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const sourceId = "child-overload-counter";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(160), "utf8");
    const attempts = new Map<string, number>();
    const sizes: number[] = [];
    const model = createFakeModel([]);
    const succeed = model.compileShard;
    model.compileShard = (input) => {
      sizes.push(input.chunks.length);
      const attempt = (attempts.get(input.shardId) ?? 0) + 1;
      attempts.set(input.shardId, attempt);
      if (input.chunks.length === 4 || attempt === 1) {
        return Promise.reject(
          Object.assign(new Error("provider overloaded"), {
            type: "overloaded_error",
          }),
        );
      }
      return succeed(input);
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 40,
        maxShardBytes: 1_000,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
      },
      model,
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(sizes).toEqual([4, 4, 2, 2, 2, 2]);
  });

  test("retries an invalid receipt set before marking the shard failed", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
    const model = createFakeModel([]);
    const succeed = model.compileShard;
    let attempts = 0;
    model.compileShard = async (input) => {
      attempts += 1;
      const result = await succeed(input);
      return attempts === 1
        ? { receipts: result.receipts.slice(0, 1) }
        : result;
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 40,
        maxShardBytes: 1_000,
        retryAttempts: 2,
        retryBaseDelayMs: 1,
      },
      model,
      sourceId: "invalid-receipt-retry",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(report.counts.failedChunks).toBe(0);
    expect(report.counts.mapCalls).toBe(2);
    expect(attempts).toBe(2);
  });

  test("persists exhausted receipt validation as invalid_response", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const sourceId = "invalid-receipt-failure";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(40), "utf8");
    const model = createFakeModel([]);
    const succeed = model.compileShard;
    model.compileShard = async (input) => {
      const result = await succeed(input);
      return { receipts: result.receipts.slice(0, 0) };
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 40,
        maxShardBytes: 1_000,
        retryAttempts: 2,
        retryBaseDelayMs: 1,
      },
      model,
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const database = new Database(
      join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
    );
    const receipt = database
      .prepare(
        "SELECT attempt_count, error_class, error_detail FROM receipts LIMIT 1",
      )
      .get() as {
      attempt_count: number;
      error_class: string;
      error_detail: string;
    };
    database.close();

    expect(report.status).toBe("incomplete");
    expect(report.counts.mapCalls).toBe(2);
    expect(receipt).toMatchObject({
      attempt_count: 2,
      error_class: "invalid_response",
    });
    expect(receipt.error_detail).toContain("Model returned 0 receipts for 1");
  });

  test("splits a multi-chunk shard after invalid receipt retries are exhausted", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const sourceId = "invalid-receipt-split";
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
    const model = createFakeModel([]);
    const succeed = model.compileShard;
    const sizes: number[] = [];
    model.compileShard = async (input) => {
      sizes.push(input.chunks.length);
      const result = await succeed(input);
      return input.chunks.length > 1
        ? { receipts: result.receipts.slice(0, -1) }
        : result;
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxChunkBytes: 40,
        maxShardBytes: 1_000,
        retryAttempts: 2,
        retryBaseDelayMs: 1,
      },
      model,
      sourceId,
      sourceRoot,
      stateRoot,
      wikiRoot: join(root, "wiki"),
    });
    const database = new Database(
      join(stateRoot, "local-markdown", sourceId, "ledger.sqlite"),
    );
    const split = database
      .prepare("SELECT trigger FROM adaptive_splits LIMIT 1")
      .get() as { trigger: string } | undefined;
    database.close();

    expect(report.status).toBe("complete");
    expect(report.counts.failedChunks).toBe(0);
    expect(report.counts.mapCalls).toBe(4);
    expect(sizes).toEqual([2, 2, 1, 1]);
    expect(split?.trigger).toBe("invalid_response");
  });

  test("resumes split children without reconstructing the parent or repeating success", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, "state");
    const wikiRoot = join(root, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "large.md"), "x".repeat(80), "utf8");
    const controller = new AbortController();
    const firstSizes: number[] = [];
    const firstModel = createFakeModel([]);
    const firstSuccess = firstModel.compileShard;
    firstModel.compileShard = async (input) => {
      firstSizes.push(input.chunks.length);
      if (input.chunks.length > 1) {
        throw Object.assign(new Error("context length exceeded"), {
          code: "context_length_exceeded",
        });
      }
      const result = await firstSuccess(input);
      controller.abort();
      return result;
    };
    const interrupted = await compileLocalMarkdown({
      limits: { maxChunkBytes: 40, maxShardBytes: 1_000 },
      model: firstModel,
      signal: controller.signal,
      sourceId: "split-resume",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    expect(interrupted.status).toBe("incomplete");
    expect(interrupted.counts.terminalChunks).toBe(1);
    expect(firstSizes).toEqual([2, 1]);

    const resumedSizes: number[] = [];
    const resumedModel = createFakeModel([]);
    const resumedSuccess = resumedModel.compileShard;
    resumedModel.compileShard = (input) => {
      resumedSizes.push(input.chunks.length);
      return resumedSuccess(input);
    };
    const resumed = await compileLocalMarkdown({
      limits: { maxChunkBytes: 40, maxShardBytes: 1_000 },
      model: resumedModel,
      sourceId: "split-resume",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(resumed.status).toBe("complete");
    expect(resumed.counts.reusedChunks).toBe(1);
    expect(resumedSizes).toEqual([1]);
  });

  test("rejects source, state, and wiki roots that overlap", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    await expect(
      compileLocalMarkdown({
        model: createFakeModel([]),
        sourceId: "overlap",
        sourceRoot,
        stateRoot: join(sourceRoot, "state"),
        wikiRoot: join(root, "wiki"),
      }),
    ).rejects.toThrow(/must not overlap/u);
    expect(await readFile(join(sourceRoot, "a.md"), "utf8")).toBe(
      "# Evidence\n",
    );
  });

  test("supports the production layout where stateRoot contains wikiRoot", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const stateRoot = join(root, ".openwiki");
    const wikiRoot = join(stateRoot, "wiki");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");

    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "production-layout",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(report.status).toBe("complete");
    expect(report.integrity.verified).toBe(true);
  });

  test("refuses to replace an unmanaged publication namespace", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const legacyRoot = join(wikiRoot, "sources", "legacy");
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await writeFile(join(legacyRoot, "keep.md"), "legacy output\n", "utf8");

    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "legacy",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot,
    });

    expect(report.status).toBe("failed");
    expect(report.publishedPaths).toEqual([]);
    expect(await readFile(join(legacyRoot, "keep.md"), "utf8")).toBe(
      "legacy output\n",
    );
  });

  test("rejects a managed pointer outside its generation root without touching it", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const targetRoot = join(wikiRoot, "sources", "unsafe-pointer");
    const outsideRoot = join(root, "outside-generation");
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(join(wikiRoot, "sources"), { recursive: true });
    await mkdir(outsideRoot);
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await writeFile(join(outsideRoot, "sentinel.md"), "safe\n", "utf8");
    await symlink(outsideRoot, targetRoot, "dir");

    const report = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "unsafe-pointer",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot,
    });

    expect(report.status).toBe("failed");
    expect(
      report.errors.some(
        (error) =>
          error.phase === "publication" &&
          error.message.includes("outside its generation root"),
      ),
    ).toBe(true);
    expect(await readFile(join(outsideRoot, "sentinel.md"), "utf8")).toBe(
      "safe\n",
    );
  });

  test.each(["sources", ".openwiki-local-markdown"])(
    "rejects a symlinked %s managed ancestor without writing outside the wiki",
    async (managedAncestor) => {
      const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
      const sourceRoot = join(root, "source");
      const wikiRoot = join(root, "wiki");
      const outsideRoot = join(root, "outside-managed-root");
      await mkdir(sourceRoot, { recursive: true });
      await mkdir(wikiRoot, { recursive: true });
      await mkdir(outsideRoot, { recursive: true });
      await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
      await writeFile(join(outsideRoot, "sentinel.md"), "safe\n", "utf8");
      await symlink(outsideRoot, join(wikiRoot, managedAncestor), "dir");

      const report = await compileLocalMarkdown({
        model: createFakeModel([]),
        sourceId: "unsafe-ancestor",
        sourceRoot,
        stateRoot: join(root, "state"),
        wikiRoot,
      });

      expect(report.status).toBe("failed");
      expect(
        report.errors.some(
          (error) =>
            error.phase === "publication" &&
            error.message.includes("managed path"),
        ),
      ).toBe(true);
      expect(await readdir(outsideRoot)).toEqual(["sentinel.md"]);
      expect(await readFile(join(outsideRoot, "sentinel.md"), "utf8")).toBe(
        "safe\n",
      );
    },
  );

  test("refuses non-atomic online adoption and leaves the legacy directory unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const stateRoot = join(root, "state");
    const legacyRoot = join(wikiRoot, "sources", "adopted");
    await mkdir(sourceRoot, { recursive: true });
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(sourceRoot, "a.md"), "# Evidence\n", "utf8");
    await writeFile(join(legacyRoot, "legacy.md"), "legacy output\n", "utf8");

    const report = await compileLocalMarkdown({
      adoptLegacy: true,
      model: createFakeModel([]),
      sourceId: "adopted",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(report.status).toBe("failed");
    expect(
      report.errors.some(
        (error) =>
          error.phase === "publication" &&
          error.message.includes("existing directory was left unchanged"),
      ),
    ).toBe(true);
    expect(await readFile(join(legacyRoot, "legacy.md"), "utf8")).toBe(
      "legacy output\n",
    );
  });

  test("keeps the last good publication when staging link validation fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    const wikiRoot = join(root, "wiki");
    const stateRoot = join(root, "state");
    const sourcePath = join(sourceRoot, "a.md");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(sourcePath, "# Original\n", "utf8");
    const first = await compileLocalMarkdown({
      model: createFakeModel([]),
      sourceId: "validation",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });
    const publishedPath = join(wikiRoot, ...first.publishedPaths[0].split("/"));
    const lastGood = await readFile(publishedPath, "utf8");

    await writeFile(sourcePath, "# Updated\n", "utf8");
    const invalidModel = createFakeModel([]);
    invalidModel.reduce = () =>
      Promise.resolve({
        artifacts: [
          {
            content: "# Broken\n\n[missing](does-not-exist.md)\n",
            path: "broken.md",
          },
        ],
      });
    const failed = await compileLocalMarkdown({
      model: invalidModel,
      sourceId: "validation",
      sourceRoot,
      stateRoot,
      wikiRoot,
    });

    expect(failed.status).toBe("failed");
    expect(await readFile(publishedPath, "utf8")).toBe(lastGood);
  });

  test("reduces oversized intermediate sets through bounded hierarchy", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md"]) {
      await writeFile(join(sourceRoot, name), `# ${name}\n`, "utf8");
    }
    const reduceInputs: number[] = [];
    const model = createFakeModel([]);
    model.reduce = (input) => {
      reduceInputs.push(input.artifacts.length);
      return Promise.resolve({
        artifacts: [
          {
            content: `# Reduced level ${String(input.level)}\n`,
            path: `reduced/${input.level}-${input.batchId}.md`,
          },
        ],
      });
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxReduceArtifacts: 2,
        maxReduceBytes: 1_000,
        maxShardDocuments: 1,
      },
      model,
      sourceId: "hierarchy",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(reduceInputs.length).toBeGreaterThan(3);
    expect(reduceInputs.every((count) => count <= 2)).toBe(true);
    expect(report.counts.reduceCalls).toBe(reduceInputs.length);
  });

  test("bounds parallel Reduce calls while preserving deterministic level order", async () => {
    const root = await mkdtemp(join(tmpdir(), "openwiki-local-markdown-"));
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    for (const name of [
      "a.md",
      "b.md",
      "c.md",
      "d.md",
      "e.md",
      "f.md",
      "g.md",
      "h.md",
    ]) {
      await writeFile(join(sourceRoot, name), `# ${name}\n`, "utf8");
    }

    let activeLevelZero = 0;
    let maxActiveLevelZero = 0;
    const levelOneInputs = new Map<string, string[]>();
    const model = createFakeModel([]);
    model.reduce = async (input) => {
      if (input.level === 0) {
        activeLevelZero += 1;
        maxActiveLevelZero = Math.max(maxActiveLevelZero, activeLevelZero);
        const index = Number(input.batchId.slice("0-".length));
        await new Promise((resolve) => setTimeout(resolve, (4 - index) * 10));
        activeLevelZero -= 1;
      } else if (input.level === 1) {
        levelOneInputs.set(
          input.batchId,
          input.artifacts.map((artifact) => artifact.path),
        );
      }
      return {
        artifacts: [
          {
            content: `# Reduced ${input.batchId}\n`,
            path: `reduced/${input.batchId}.md`,
          },
        ],
      };
    };

    const report = await compileLocalMarkdown({
      limits: {
        maxReduceArtifacts: 2,
        maxReduceBytes: 1_000,
        maxShardDocuments: 1,
      },
      model,
      reduceMaxConcurrency: 4,
      sourceId: "parallel-reduction",
      sourceRoot,
      stateRoot: join(root, "state"),
      wikiRoot: join(root, "wiki"),
    });

    expect(report.status).toBe("complete");
    expect(maxActiveLevelZero).toBe(4);
    expect(levelOneInputs.get("1-0")).toEqual([
      "reduced/0-0.md",
      "reduced/0-1.md",
    ]);
    expect(levelOneInputs.get("1-1")).toEqual([
      "reduced/0-2.md",
      "reduced/0-3.md",
    ]);
  });
});
