import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  opendir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export type ManifestEntry = {
  documentId: string;
  hash: string;
  relativePath: string;
  size: number;
};

export type SourceManifest = {
  entries: ManifestEntry[];
  snapshotId: string;
};

export class UnsafeLocalMarkdownPathError extends Error {}

function digest(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function assertRelativePathSafe(relativePath: string): void {
  if (
    relativePath.includes("\0") ||
    isAbsolute(relativePath) ||
    relativePath.split("/").some((segment) => segment === "..")
  ) {
    throw new UnsafeLocalMarkdownPathError(
      `Unsafe local Markdown path: ${JSON.stringify(relativePath)}`,
    );
  }
}

function isContained(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot === "" ||
    (!fromRoot.startsWith(`..${sep}`) &&
      fromRoot !== ".." &&
      !isAbsolute(fromRoot))
  );
}

export async function buildManifest(
  sourceRoot: string,
): Promise<SourceManifest> {
  const root = await realpath(sourceRoot);
  const rootStat = await stat(root);
  if (!rootStat.isDirectory()) {
    throw new Error(`Local Markdown source is not a directory: ${sourceRoot}`);
  }

  const entries: ManifestEntry[] = [];
  const normalizedPaths = new Map<string, string>();

  async function walk(directory: string): Promise<void> {
    const handle = await opendir(directory);
    for await (const dirent of handle) {
      const absolutePath = join(directory, dirent.name);
      const relativePath = relative(root, absolutePath).split(sep).join("/");
      assertRelativePathSafe(relativePath);

      if (dirent.isSymbolicLink()) {
        throw new UnsafeLocalMarkdownPathError(
          `Symbolic links are not allowed in a local Markdown source: ${relativePath}`,
        );
      }
      if (dirent.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (!dirent.isFile() || !relativePath.toLowerCase().endsWith(".md")) {
        continue;
      }

      const resolved = await realpath(absolutePath);
      if (!isContained(root, resolved)) {
        throw new UnsafeLocalMarkdownPathError(
          `Local Markdown file escapes its source root: ${relativePath}`,
        );
      }

      const normalized = relativePath.normalize("NFC");
      const collision = normalizedPaths.get(normalized);
      if (collision !== undefined && collision !== relativePath) {
        throw new UnsafeLocalMarkdownPathError(
          `Unicode-normalized source paths collide: ${collision} and ${relativePath}`,
        );
      }
      normalizedPaths.set(normalized, relativePath);

      const contents = await readFile(resolved);
      const hash = digest(contents);
      entries.push({
        documentId: digest(`${relativePath}\0${hash}`),
        hash,
        relativePath,
        size: contents.byteLength,
      });
    }
  }

  await walk(root);
  entries.sort((left, right) =>
    left.relativePath < right.relativePath
      ? -1
      : left.relativePath > right.relativePath
        ? 1
        : 0,
  );
  const snapshotId = digest(
    entries
      .map(
        (entry) =>
          `${entry.relativePath}\0${entry.hash}\0${String(entry.size)}\n`,
      )
      .join(""),
  );
  return { entries, snapshotId };
}

export async function ensureSnapshot(
  sourceRoot: string,
  manifest: SourceManifest,
  snapshotsRoot: string,
): Promise<string> {
  const destination = join(snapshotsRoot, manifest.snapshotId);
  try {
    const existing = await stat(destination);
    if (existing.isDirectory()) {
      await verifyTree(destination, manifest);
      return destination;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  await mkdir(snapshotsRoot, { recursive: true });
  const staging = join(
    snapshotsRoot,
    `.${manifest.snapshotId}.${process.pid}.${Date.now()}`,
  );
  await mkdir(staging, { recursive: false });
  try {
    for (const entry of manifest.entries) {
      const destinationPath = join(staging, ...entry.relativePath.split("/"));
      await mkdir(dirname(destinationPath), { recursive: true });
      await copyFile(
        join(sourceRoot, ...entry.relativePath.split("/")),
        destinationPath,
      );
      await chmod(destinationPath, 0o444);
    }
    await verifyTree(staging, manifest);
    await rename(staging, destination);
  } catch (error) {
    await rm(staging, { force: true, recursive: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      await verifyTree(destination, manifest);
      return destination;
    }
    throw error;
  }
  return destination;
}

export async function verifyTree(
  root: string,
  manifest: SourceManifest,
): Promise<string[]> {
  const changedPaths: string[] = [];
  for (const entry of manifest.entries) {
    try {
      const contents = await readFile(
        join(root, ...entry.relativePath.split("/")),
      );
      if (
        contents.byteLength !== entry.size ||
        digest(contents) !== entry.hash
      ) {
        changedPaths.push(entry.relativePath);
      }
    } catch {
      changedPaths.push(entry.relativePath);
    }
  }
  return changedPaths;
}

export async function verifySource(
  sourceRoot: string,
  manifest: SourceManifest,
): Promise<string[]> {
  const current = await buildManifest(sourceRoot);
  if (current.snapshotId === manifest.snapshotId) {
    return [];
  }
  const expected = new Map(
    manifest.entries.map((entry) => [entry.relativePath, entry]),
  );
  const actual = new Map(
    current.entries.map((entry) => [entry.relativePath, entry]),
  );
  return [...new Set([...expected.keys(), ...actual.keys()])]
    .filter((relativePath) => {
      const before = expected.get(relativePath);
      const after = actual.get(relativePath);
      return (
        before === undefined ||
        after === undefined ||
        before.hash !== after.hash ||
        before.size !== after.size
      );
    })
    .sort();
}
