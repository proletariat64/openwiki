import { realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

export async function assertIndependentRoots(input: {
  sourceRoot: string;
  stateRoot: string;
  wikiRoot: string;
}): Promise<void> {
  const [sourceRoot, stateRoot, wikiRoot] = await Promise.all([
    resolvePotentialPath(input.sourceRoot),
    resolvePotentialPath(input.stateRoot),
    resolvePotentialPath(input.wikiRoot),
  ]);
  if (pathsOverlap(sourceRoot, stateRoot)) {
    throw new Error("Local Markdown sourceRoot and stateRoot must not overlap");
  }
  if (pathsOverlap(sourceRoot, wikiRoot)) {
    throw new Error("Local Markdown sourceRoot and wikiRoot must not overlap");
  }
  if (isContained(wikiRoot, stateRoot)) {
    throw new Error(
      "Local Markdown stateRoot must not be inside the generated wikiRoot",
    );
  }
}

function pathsOverlap(left: string, right: string): boolean {
  return isContained(left, right) || isContained(right, left);
}

function isContained(root: string, candidate: string): boolean {
  const fromRoot = relative(root, candidate);
  return (
    fromRoot === "" ||
    (fromRoot !== ".." &&
      !fromRoot.startsWith(`..${sep}`) &&
      !isAbsolute(fromRoot))
  );
}

async function resolvePotentialPath(path: string): Promise<string> {
  let existing = resolve(path);
  const missing: string[] = [];
  while (true) {
    try {
      const canonical = await realpath(existing);
      return resolve(canonical, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      missing.push(basename(existing));
      existing = parent;
    }
  }
}
