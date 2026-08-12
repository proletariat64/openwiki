import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  opendir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { OpenWikiLocalShellBackend } from "../../agent/docs-only-backend.js";
import { validateWikiInternalLinks } from "../../agent/wiki-link-validator.js";
import { validateWikiMermaid } from "../../mermaid/wiki.js";
import { validateOkfFrontmatter } from "../../okf/frontmatter.js";
import {
  migrateWikiToOkf,
  synchronizeWikiIndexes,
} from "../../okf/index-sync.js";
import type {
  LocalMarkdownArtifact,
  LocalMarkdownSourceReference,
} from "../types.js";

const MANAGED_MARKER = ".openwiki-local-markdown.json";

type ManagedMarker = {
  compatibilityKey: string;
  files: Record<string, string>;
  snapshotId: string;
  sourceId: string;
  version: 2;
};

const RUN_ID_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

export class SourceChangedDuringPublicationError extends Error {
  readonly changedPaths: string[];

  constructor(changedPaths: string[]) {
    super("Local Markdown source changed during publication");
    this.name = "SourceChangedDuringPublicationError";
    this.changedPaths = changedPaths;
  }
}

export class PublicationMigrationRequiredError extends Error {
  constructor(targetRoot: string) {
    super(
      `Atomic Local Markdown publication requires a managed pointer at ${targetRoot}; the existing directory was left unchanged`,
    );
    this.name = "PublicationMigrationRequiredError";
  }
}

export class UnsafePublicationPointerError extends Error {
  constructor(targetRoot: string) {
    super(
      `Managed Local Markdown pointer resolves outside its generation root: ${targetRoot}`,
    );
    this.name = "UnsafePublicationPointerError";
  }
}

export class UnsafePublicationPathError extends Error {
  constructor(path: string) {
    super(
      `Unsafe Local Markdown managed path escapes the wiki root or uses a symbolic link: ${path}`,
    );
    this.name = "UnsafePublicationPathError";
  }
}

function assertArtifactPath(path: string): void {
  if (
    path.length === 0 ||
    path.includes("\0") ||
    isAbsolute(path) ||
    path.split(/[\\/]/u).some((segment) => segment === "..") ||
    !path.toLowerCase().endsWith(".md")
  ) {
    throw new Error(`Unsafe generated artifact path: ${JSON.stringify(path)}`);
  }
}

function normalizeArtifactPath(path: string): string {
  assertArtifactPath(path);
  return path.split(/[\\/]/u).filter(Boolean).join("/");
}

async function readMarker(
  targetRoot: string,
): Promise<ManagedMarker | undefined> {
  try {
    const marker = JSON.parse(
      await readFile(join(targetRoot, MANAGED_MARKER), "utf8"),
    ) as Partial<ManagedMarker>;
    if (
      marker.version !== 2 ||
      typeof marker.sourceId !== "string" ||
      typeof marker.snapshotId !== "string" ||
      typeof marker.compatibilityKey !== "string" ||
      marker.files === null ||
      typeof marker.files !== "object" ||
      Array.isArray(marker.files) ||
      !Object.entries(marker.files).every(
        ([path, hash]) =>
          path.length > 0 &&
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/u.test(hash),
      )
    ) {
      throw new Error(
        `Invalid managed Local Markdown marker: ${join(targetRoot, MANAGED_MARKER)}`,
      );
    }
    return marker as ManagedMarker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export function managedPublicationRoot(
  wikiRoot: string,
  sourceId: string,
): string {
  return join(wikiRoot, "sources", sourceId);
}

export async function isPublicationCurrent(input: {
  compatibilityKey: string;
  paths: string[];
  snapshotId: string;
  sourceId: string;
  wikiRoot: string;
}): Promise<boolean> {
  let wikiRoot: string;
  try {
    wikiRoot = await realpath(input.wikiRoot);
    await assertSafeDirectoryPath(wikiRoot, join(wikiRoot, "sources"));
    await assertSafeDirectoryPath(
      wikiRoot,
      managedGenerationsRoot(wikiRoot, input.sourceId),
    );
  } catch {
    return false;
  }
  const targetRoot = managedPublicationRoot(wikiRoot, input.sourceId);
  const generationsRoot = managedGenerationsRoot(wikiRoot, input.sourceId);
  try {
    const target = await describeExistingTarget(targetRoot, [generationsRoot]);
    if (target.kind !== "pointer") return false;
  } catch {
    return false;
  }
  const marker = await readMarker(targetRoot);
  if (
    marker?.version !== 2 ||
    marker.compatibilityKey !== input.compatibilityKey ||
    marker.sourceId !== input.sourceId ||
    marker.snapshotId !== input.snapshotId
  ) {
    return false;
  }
  try {
    const expectedPaths = input.paths.map((path) =>
      relative(targetRoot, join(wikiRoot, ...path.split("/")))
        .split(sep)
        .join("/"),
    );
    if (
      expectedPaths.some(
        (path) => path === ".." || path.startsWith("../") || isAbsolute(path),
      ) ||
      expectedPaths.length !== Object.keys(marker.files).length ||
      expectedPaths.some((path) => marker.files[path] === undefined)
    ) {
      return false;
    }
    const hashes = await Promise.all(
      expectedPaths.map(async (path) =>
        hashContents(await readFile(join(targetRoot, ...path.split("/")))),
      ),
    );
    return expectedPaths.every(
      (path, index) => marker.files[path] === hashes[index],
    );
  } catch {
    return false;
  }
}

export async function publishArtifacts(input: {
  adoptLegacy?: boolean;
  artifacts: LocalMarkdownArtifact[];
  compatibilityKey: string;
  runId: string;
  snapshotId: string;
  sourceId: string;
  verifySourceIntegrity: () => Promise<string[]>;
  wikiRoot: string;
}): Promise<string[]> {
  if (!RUN_ID_PATTERN.test(input.runId)) {
    throw new Error("Local Markdown publication run id must be a UUID");
  }
  const sourceArtifacts = input.artifacts.map((artifact) => ({
    ...artifact,
    path: normalizeArtifactPath(artifact.path),
  }));
  const normalizedArtifacts = sourceArtifacts.filter(
    (artifact) => artifact.path !== "index.md",
  );
  const normalizedNames = new Set<string>();
  for (const artifact of normalizedArtifacts) {
    if (artifact.content.length === 0) {
      throw new Error(`Generated artifact is empty: ${artifact.path}`);
    }
    const normalized = artifact.path.normalize("NFC");
    if (normalizedNames.has(normalized)) {
      throw new Error(`Duplicate generated artifact path: ${artifact.path}`);
    }
    normalizedNames.add(normalized);
  }
  const publicationArtifacts = normalizedArtifacts.map((artifact) => ({
    ...artifact,
    content: appendSourceEvidence(artifact.content, artifact.sourceRefs ?? []),
  }));

  await mkdir(input.wikiRoot, { recursive: true });
  const wikiRoot = await realpath(input.wikiRoot);
  const targetRoot = managedPublicationRoot(wikiRoot, input.sourceId);
  const targetParent = dirname(targetRoot);
  const managedSourceRoot = join(
    wikiRoot,
    ".openwiki-local-markdown",
    input.sourceId,
  );
  const stagingParent = join(managedSourceRoot, "staging");
  const generationsRoot = managedGenerationsRoot(wikiRoot, input.sourceId);
  await assertSafeDirectoryPath(wikiRoot, targetParent);
  await assertSafeDirectoryPath(wikiRoot, managedSourceRoot);
  await mkdir(targetParent, { recursive: true });
  await mkdir(managedSourceRoot, { recursive: true });
  await mkdir(stagingParent, { recursive: true });
  await mkdir(generationsRoot, { recursive: true });
  await Promise.all([
    assertSafeDirectoryPath(wikiRoot, targetParent),
    assertSafeDirectoryPath(wikiRoot, stagingParent),
    assertSafeDirectoryPath(wikiRoot, generationsRoot),
  ]);
  let existingTarget: ExistingTarget | { kind: "absent" } = {
    kind: "absent",
  };
  try {
    existingTarget = await describeExistingTarget(targetRoot, [
      generationsRoot,
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const existingMarker =
    existingTarget.kind === "absent" ? undefined : await readMarker(targetRoot);
  if (existingTarget.kind === "directory") {
    if (existingMarker === undefined && input.adoptLegacy !== true) {
      throw new Error(
        `Refusing to replace unmanaged local Markdown output: ${targetRoot}`,
      );
    }
    throw new PublicationMigrationRequiredError(targetRoot);
  }
  if (existingTarget.kind === "pointer") {
    if (
      existingMarker !== undefined &&
      existingMarker.sourceId !== input.sourceId
    ) {
      throw new Error(
        `Managed local Markdown output belongs to another source: ${targetRoot}`,
      );
    }
    if (existingMarker === undefined) {
      throw new Error(
        `Managed local Markdown pointer has no valid marker: ${targetRoot}`,
      );
    }
  }

  const [targetDevice, stagingDevice] = await Promise.all([
    stat(targetParent),
    stat(stagingParent),
  ]);
  if (targetDevice.dev !== stagingDevice.dev) {
    throw new Error(
      "Local Markdown staging and publication target must share a filesystem",
    );
  }

  const stagingRoot = join(
    stagingParent,
    `${input.sourceId}-${input.runId}.staging`,
  );
  const generationRoot = join(generationsRoot, input.runId);
  await mkdir(stagingRoot, { recursive: false });
  try {
    for (const artifact of publicationArtifacts) {
      const destination = join(stagingRoot, ...artifact.path.split("/"));
      const relativeDestination = relative(stagingRoot, destination);
      if (
        relativeDestination === ".." ||
        relativeDestination.startsWith(`..${sep}`) ||
        isAbsolute(relativeDestination)
      ) {
        throw new Error(`Generated artifact escapes staging: ${artifact.path}`);
      }
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, artifact.content, "utf8");
    }
    const publishedRelativePaths = await prepareAndValidateStaging(stagingRoot);
    const hashedFiles = await Promise.all(
      publishedRelativePaths.map(
        async (artifactPath): Promise<readonly [string, string]> => [
          artifactPath,
          hashContents(
            await readFile(join(stagingRoot, ...artifactPath.split("/"))),
          ),
        ],
      ),
    );
    const files: Record<string, string> = {};
    for (const [path, hash] of hashedFiles) files[path] = hash;
    await writeFile(
      join(stagingRoot, MANAGED_MARKER),
      `${JSON.stringify(
        {
          compatibilityKey: input.compatibilityKey,
          files,
          snapshotId: input.snapshotId,
          sourceId: input.sourceId,
          version: 2,
        } satisfies ManagedMarker,
        null,
        2,
      )}\n`,
      "utf8",
    );

    const changesBeforeCommit = await input.verifySourceIntegrity();
    if (changesBeforeCommit.length > 0) {
      throw new SourceChangedDuringPublicationError(changesBeforeCommit);
    }

    await rename(stagingRoot, generationRoot);
    const nextPointer = join(
      targetParent,
      `.${input.sourceId}-${input.runId}.next`,
    );
    let installedPointer = false;
    try {
      await rm(nextPointer, { force: true });
      await createDirectoryPointer(nextPointer, generationRoot);
      // Replacing a directory pointer with another pointer is one atomic
      // rename: readers see either the complete old generation or the new one.
      await rename(nextPointer, targetRoot);
      installedPointer = true;
      const changesAfterCommit = await input.verifySourceIntegrity();
      if (changesAfterCommit.length > 0) {
        throw new SourceChangedDuringPublicationError(changesAfterCommit);
      }
    } catch (error) {
      await rollbackCutover({
        existingTarget,
        installedPointer,
        runId: input.runId,
        targetRoot,
      });
      await rm(nextPointer, { force: true });
      if ((error as NodeJS.ErrnoException).code === "EXDEV") {
        throw new Error(
          "Atomic local Markdown publication failed across filesystems",
          { cause: error },
        );
      }
      throw error;
    }
    // Cleanup only validated, direct-child managed generations. It is
    // best-effort after the pointer commit and final integrity check.
    try {
      const retainedGenerationRoots = new Set([generationRoot]);
      if (
        existingTarget.kind === "pointer" &&
        (await isCanonicalDirectChild(
          generationsRoot,
          existingTarget.generationRoot,
        ))
      ) {
        retainedGenerationRoots.add(existingTarget.generationRoot);
      }
      await pruneManagedGenerations(generationsRoot, retainedGenerationRoots);
    } catch {
      // A later run may prune harmless orphaned generations.
    }
    return publishedRelativePaths.map((artifactPath) =>
      relative(wikiRoot, join(targetRoot, ...artifactPath.split("/")))
        .split(sep)
        .join("/"),
    );
  } catch (error) {
    await rm(stagingRoot, { force: true, recursive: true });
    throw error;
  }
}

function managedGenerationsRoot(wikiRoot: string, sourceId: string): string {
  return join(wikiRoot, ".openwiki-local-markdown", sourceId, "generations");
}

type ExistingTarget =
  { generationRoot: string; kind: "pointer" } | { kind: "directory" };

async function describeExistingTarget(
  targetRoot: string,
  allowedGenerationRoots: string[],
): Promise<ExistingTarget> {
  const metadata = await lstat(targetRoot);
  if (!metadata.isSymbolicLink()) {
    if (!metadata.isDirectory()) {
      throw new Error(
        `Local Markdown publication target is not a directory: ${targetRoot}`,
      );
    }
    return { kind: "directory" };
  }
  const link = await readlink(targetRoot);
  const generationRoot = resolve(dirname(targetRoot), link);
  let isAllowed = false;
  for (const root of allowedGenerationRoots) {
    if (await isCanonicalDirectChild(root, generationRoot)) {
      isAllowed = true;
      break;
    }
  }
  if (!isAllowed) {
    throw new UnsafePublicationPointerError(targetRoot);
  }
  const generationMetadata = await lstat(generationRoot);
  if (
    !generationMetadata.isDirectory() ||
    generationMetadata.isSymbolicLink()
  ) {
    throw new UnsafePublicationPointerError(targetRoot);
  }
  return {
    generationRoot,
    kind: "pointer",
  };
}

async function createDirectoryPointer(
  pointerPath: string,
  generationRoot: string,
): Promise<void> {
  const target =
    process.platform === "win32"
      ? generationRoot
      : relative(dirname(pointerPath), generationRoot);
  await symlink(
    target,
    pointerPath,
    process.platform === "win32" ? "junction" : "dir",
  );
}

async function rollbackCutover(input: {
  existingTarget: ExistingTarget | { kind: "absent" };
  installedPointer: boolean;
  runId: string;
  targetRoot: string;
}): Promise<void> {
  if (input.installedPointer) {
    if (input.existingTarget.kind === "pointer") {
      const rollbackPointer = `${input.targetRoot}.${input.runId}.rollback`;
      await rm(rollbackPointer, { force: true });
      await createDirectoryPointer(
        rollbackPointer,
        input.existingTarget.generationRoot,
      );
      await rename(rollbackPointer, input.targetRoot);
    } else {
      await rm(input.targetRoot, { force: true });
    }
  }
}

function isContained(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return (
    pathFromRoot === "" ||
    (pathFromRoot !== ".." &&
      !pathFromRoot.startsWith(`..${sep}`) &&
      !isAbsolute(pathFromRoot))
  );
}

async function assertSafeDirectoryPath(
  wikiRoot: string,
  candidate: string,
): Promise<void> {
  const canonicalRoot = await realpath(wikiRoot);
  const resolvedCandidate = resolve(candidate);
  if (!isContained(canonicalRoot, resolvedCandidate)) {
    throw new UnsafePublicationPathError(candidate);
  }
  const pathFromRoot = relative(canonicalRoot, resolvedCandidate);
  if (pathFromRoot === "") return;

  let current = canonicalRoot;
  for (const segment of pathFromRoot.split(sep)) {
    current = join(current, segment);
    let metadata;
    try {
      metadata = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new UnsafePublicationPathError(current);
    }
  }

  const canonicalCandidate = await realpath(resolvedCandidate);
  if (!isContained(canonicalRoot, canonicalCandidate)) {
    throw new UnsafePublicationPathError(candidate);
  }
}

async function isCanonicalDirectChild(
  root: string,
  candidate: string,
): Promise<boolean> {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  if (
    dirname(resolvedCandidate) !== resolvedRoot ||
    !RUN_ID_PATTERN.test(basename(resolvedCandidate))
  ) {
    return false;
  }
  try {
    const [rootMetadata, candidateMetadata, canonicalRoot, canonicalCandidate] =
      await Promise.all([
        lstat(resolvedRoot),
        lstat(resolvedCandidate),
        realpath(resolvedRoot),
        realpath(resolvedCandidate),
      ]);
    return (
      rootMetadata.isDirectory() &&
      !rootMetadata.isSymbolicLink() &&
      candidateMetadata.isDirectory() &&
      !candidateMetadata.isSymbolicLink() &&
      dirname(canonicalCandidate) === canonicalRoot &&
      RUN_ID_PATTERN.test(basename(canonicalCandidate))
    );
  } catch {
    return false;
  }
}

async function pruneManagedGenerations(
  generationsRoot: string,
  retainedGenerationRoots: Set<string>,
): Promise<void> {
  const names = await readdir(generationsRoot);
  for (const name of names) {
    const candidate = join(generationsRoot, name);
    if (
      retainedGenerationRoots.has(candidate) ||
      !RUN_ID_PATTERN.test(name) ||
      !(await isCanonicalDirectChild(generationsRoot, candidate))
    ) {
      continue;
    }
    const metadata = await lstat(candidate);
    if (
      metadata.isDirectory() &&
      !metadata.isSymbolicLink() &&
      Date.now() - metadata.mtimeMs >= 24 * 60 * 60 * 1_000
    ) {
      await rm(candidate, { force: true, recursive: true });
    }
  }
}

function appendSourceEvidence(
  content: string,
  references: LocalMarkdownSourceReference[],
): string {
  if (references.length === 0) return content;
  const unique = new Map(
    references.map((reference) => [reference.chunkId, reference]),
  );
  const lines = [...unique.values()]
    .sort((left, right) => left.chunkId.localeCompare(right.chunkId))
    .map((reference) => {
      const label = reference.relativePath.replaceAll("`", "\\`");
      const target =
        `openwiki-source://${reference.documentId}` +
        `?sha256=${reference.sourceHash}` +
        `#bytes=${String(reference.startByte)}-${String(reference.endByte)}`;
      return `- [source ${reference.chunkId.slice(0, 12)}](${target}) — \`${label}\``;
    });
  return `${content.trimEnd()}\n\n## Source evidence\n\n${lines.join("\n")}\n`;
}

function hashContents(contents: string | Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

async function prepareAndValidateStaging(
  stagingRoot: string,
): Promise<string[]> {
  const backend = new OpenWikiLocalShellBackend({
    docsOnly: true,
    outputMode: "local-wiki",
    rootDir: stagingRoot,
    virtualMode: true,
  });
  await migrateWikiToOkf(backend, "local-wiki");
  await validateWikiMermaid(backend, "local-wiki");
  await synchronizeWikiIndexes(backend, "local-wiki");
  const linkReport = await validateWikiInternalLinks(backend, "local-wiki");
  if (linkReport.issuesFound > 0) {
    throw new Error(
      `Generated local Markdown wiki has ${String(linkReport.issuesFound)} broken internal links`,
    );
  }

  const markdownPaths = await listMarkdownPaths(stagingRoot);
  for (const relativePath of markdownPaths) {
    if (basename(relativePath) === "index.md") {
      continue;
    }
    const content = await readFile(
      join(stagingRoot, ...relativePath.split("/")),
      "utf8",
    );
    if (!validateOkfFrontmatter(content).valid) {
      throw new Error(
        `Generated local Markdown page has invalid OKF metadata: ${relativePath}`,
      );
    }
  }
  return markdownPaths;
}

async function listMarkdownPaths(root: string): Promise<string[]> {
  const paths: string[] = [];
  async function walk(directory: string): Promise<void> {
    const handle = await opendir(directory);
    for await (const entry of handle) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        paths.push(relative(root, absolutePath).split(sep).join("/"));
      }
    }
  }
  await walk(root);
  return paths.sort();
}
