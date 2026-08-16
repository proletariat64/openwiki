#!/usr/bin/env node
/**
 * B段 reshape (delimiter contract, design docs/design/b-section-workflow.md §2).
 *
 * Pure-Node ESM, zero dependencies. Two entry styles:
 *   1. CLI (run by the batch agent):  node scripts/b-reshape.mjs --raw ... --out ...
 *   2. Module (run by tests):         import { reshape, splitPages, ... } from "./b-reshape.mjs"
 *
 * The model NEVER writes JSON. It emits pure markdown pages separated by a
 * run-scoped page-break token, plus (map phase only) machine receipt header
 * lines. This script splits + validates + wraps into the fork's schema shapes:
 *     reduce -> {"pages":[{"content":"string"}]}
 *     map    -> {"receipts":[{chunkId, status, reason?, content?}]}
 *
 * Violations exit non-zero and are stamped with `errorClass: "invalid_response"`
 * so the fork's classifyModelError (internal/retry.ts) drives retry/split
 * exactly as the langchain/pi-rpc adapters do.
 *
 * NOTE: the authoritative canonical output digest (outputDigest over
 * {content, path, sourceRefs}) is computed at fork INGEST, not here — only the
 * fork knows the canonical artifact path convention and sourceRefs merge.
 * This script writes a `pagesDigest` (sha256 of the result body) so the
 * barrier agent can detect tampering between write and ingest.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const TOKEN_RE = /^[0-9a-f]{8}$/u;
const CHUNK_ID_RE = /^[A-Za-z0-9._-]+$/u;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function invalid(message) {
  return Object.assign(new Error(message), { errorClass: "invalid_response" });
}

// ---------------------------------------------------------------------------
// Page separator scanning (§2.1)
// ---------------------------------------------------------------------------

/**
 * Find the byte/line positions of page-break separators.
 *
 * A separator is recognized ONLY when all hold:
 *   - the line, trimmed, equals exactly `<!-- OPENWIKI-PAGE-BREAK-<token8> -->`
 *   - it is not inside a fenced code block (``` fences are tracked)
 *   - it is not inside a multi-line HTML comment (<!-- ... --> is tracked)
 *
 * Consecutive separators are collapsed at split time (§2.1 "collapsed");
 * trailing/leading separators are tolerated (dropped).
 *
 * @returns {{ indices: number[], separator: string }}
 */
export function findSeparators(raw, token8) {
  if (typeof raw !== "string" || !TOKEN_RE.test(token8 ?? "")) {
    throw invalid(`invalid run token: ${String(token8)}`);
  }
  const separator = `<!-- OPENWIKI-PAGE-BREAK-${token8} -->`;
  const lines = raw.split("\n");
  const indices = [];
  let inFence = false;
  let inHtmlComment = false;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence; // open or close a fence; never a separator
      continue;
    }
    if (inFence) continue;
    if (!inHtmlComment && trimmed === separator) {
      indices.push(i);
      continue; // the separator opens+closes its own comment on one line
    }
    if (!inHtmlComment && trimmed.startsWith("<!--")) {
      if (!trimmed.includes("-->")) inHtmlComment = true;
      continue;
    }
    if (inHtmlComment && trimmed.includes("-->")) {
      inHtmlComment = false;
      continue;
    }
  }
  return { indices, separator };
}

/**
 * Split raw markdown into trimmed pages on the run-scoped separator.
 * Empty pages are dropped (collapsing consecutive/trailing/leading
 * separators, §2.1). Returns `sawSeparator` so callers can enforce the
 * zero-separator rule for multi-artifact batches.
 */
export function splitPages(raw, token8) {
  const { indices } = findSeparators(raw, token8);
  const lines = raw.split("\n");
  const pieces = [];
  let start = 0;
  for (const idx of indices) {
    pieces.push(lines.slice(start, idx).join("\n"));
    start = idx + 1;
  }
  pieces.push(lines.slice(start).join("\n"));
  const pages = pieces.map((p) => p.trim()).filter((p) => p.length > 0);
  return { pages, sawSeparator: indices.length > 0 };
}

// ---------------------------------------------------------------------------
// Receipt header parsing (§2.2, map phase only)
// ---------------------------------------------------------------------------

/** One `<<<RECEIPT ...>>>` line -> { chunkId, status, reason? }. */
function parseReceiptLine(line) {
  const trimmed = line.trim();
  const match = /^<<<RECEIPT\s+([\s\S]+?)>>>$/u.exec(trimmed);
  if (match === null) return null;
  const fields = new Map();
  // Split on whitespace-delimited k=v tokens; reason= is urlencoded and may
  // contain encoded spaces, so it never contains raw whitespace.
  for (const token of match[1].trim().split(/\s+/u)) {
    const eq = token.indexOf("=");
    if (eq <= 0) continue;
    const key = token.slice(0, eq);
    const value = token.slice(eq + 1);
    if (key === "reason") {
      fields.set(key, decodeURIComponent(value));
    } else {
      fields.set(key, value);
    }
  }
  const chunkId = fields.get("chunkId");
  const status = fields.get("status");
  if (typeof chunkId !== "string" || !CHUNK_ID_RE.test(chunkId)) {
    throw invalid("receipt header has an invalid chunkId");
  }
  if (status !== "ok" && status !== "fail" && status !== "missing") {
    throw invalid(`receipt header has an invalid status: ${String(status)}`);
  }
  if (status === "fail") {
    const reason = fields.get("reason");
    if (typeof reason !== "string" || reason.trim().length === 0) {
      throw invalid(`receipt for ${chunkId} is fail without a reason=`);
    }
    return { chunkId, reason, status };
  }
  const reason = fields.get("reason");
  return { chunkId, reason, status };
}

/**
 * Parse the header block (before the first page separator) into receipts and
 * validate chunkId set equality against the expected set (both directions),
 * rejecting duplicates and unknown ids as invalid_response.
 */
export function parseReceipts(raw, token8, expectedChunkIds) {
  const expected = new Set(expectedChunkIds ?? []);
  const { indices } = findSeparators(raw, token8);
  const lines = raw.split("\n");
  const headerLines = indices.length > 0 ? lines.slice(0, indices[0]) : lines;
  const receipts = [];
  const seen = new Set();
  for (const line of headerLines) {
    if (!line.trim().startsWith("<<<RECEIPT")) continue;
    const receipt = parseReceiptLine(line);
    if (receipt === null) continue;
    if (!expected.has(receipt.chunkId)) {
      throw invalid(
        `receipt header has an unknown chunkId: ${receipt.chunkId}`,
      );
    }
    if (seen.has(receipt.chunkId)) {
      throw invalid(`receipt header duplicates chunkId: ${receipt.chunkId}`);
    }
    seen.add(receipt.chunkId);
    receipts.push(receipt);
  }
  if (receipts.length !== expected.size) {
    const missing = [...expected].filter((id) => !seen.has(id));
    throw invalid(
      `receipt headers cover ${String(receipts.length)} of ${String(
        expected.size,
      )} expected chunks (missing: ${missing.join(",")})`,
    );
  }
  return receipts;
}

// ---------------------------------------------------------------------------
// Reduce reshape (§2.3)
// ---------------------------------------------------------------------------

export function reshapeReduce(raw, input) {
  const token8 = input.token8;
  const artifactCount = Number(input.artifactCount);
  if (!Number.isSafeInteger(artifactCount) || artifactCount < 1) {
    throw invalid(`invalid artifactCount: ${String(input.artifactCount)}`);
  }
  const { pages, sawSeparator } = splitPages(raw, token8);
  if (pages.length === 0) {
    throw invalid("reduce output produced no non-empty pages");
  }
  if (artifactCount > 1 && !sawSeparator) {
    throw invalid(
      "reduce output is missing the required page separator for a multi-artifact batch",
    );
  }
  return { result: { pages: pages.map((content) => ({ content })) }, pages };
}

// ---------------------------------------------------------------------------
// Map reshape (§2.2 + §2.3, follow-up; map stays A段 for the B段 gate)
// ---------------------------------------------------------------------------

export function reshapeMap(raw, input) {
  const token8 = input.token8;
  const expectedChunkIds = input.expectedChunkIds ?? [];
  const receipts = parseReceipts(raw, token8, expectedChunkIds);
  // Content pages live AFTER the first separator; the header block before it
  // is receipts, never a page. Re-split only the body region.
  const { indices } = findSeparators(raw, token8);
  const body =
    indices.length === 0
      ? ""
      : raw
          .split("\n")
          .slice(indices[0] + 1)
          .join("\n");
  const { pages } = splitPages(body, token8);
  // Bind contributed receipts to pages by order of `ok` receipts. Provisional:
  // B段-map is a follow-up; the fork-side map ingest is not wired this ticket.
  let pageIndex = 0;
  const okReceipts = receipts.filter((r) => r.status === "ok");
  const mapped = receipts.map((receipt) => {
    if (receipt.status === "ok") {
      const content = pages[pageIndex] ?? null;
      pageIndex += 1;
      return {
        chunkId: receipt.chunkId,
        content,
        reason: null,
        status: "contributed",
      };
    }
    return {
      chunkId: receipt.chunkId,
      content: null,
      reason: receipt.reason ?? null,
      status: receipt.status === "fail" ? "failed" : "no-content",
    };
  });
  if (pageIndex !== pages.length) {
    throw invalid(
      `map output has ${String(pages.length)} page(s) but ${String(
        okReceipts.length,
      )} ok receipt(s)`,
    );
  }
  return { result: { receipts: mapped }, pages };
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

function pagesDigest(resultBody) {
  return createHash("sha256").update(resultBody).digest("hex");
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * Run the full reshape. Returns { result, meta }. Throws (errorClass
 * invalid_response) on any contract violation.
 */
export function reshape(raw, input) {
  const token8 = input.token8;
  const phase = input.phase ?? "reduce";
  const started = Date.now();
  let outcome;
  try {
    outcome =
      phase === "map" ? reshapeMap(raw, input) : reshapeReduce(raw, input);
  } catch (error) {
    throw Object.assign(error, {
      errorClass: error.errorClass ?? "invalid_response",
    });
  }
  const resultBody = JSON.stringify(outcome.result);
  return {
    result: outcome.result,
    meta: {
      attempts: 1,
      elapsedMs: Date.now() - started,
      errorClass: null,
      pages: outcome.pages.length,
      pagesDigest: pagesDigest(resultBody),
      phase,
      runToken: token8,
      salvaged: Boolean(input.salvaged),
      truncated: Boolean(input.truncated),
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgv(argv) {
  const args = { phase: "reduce", expectedChunkIds: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const take = () => {
      i += 1;
      if (i >= argv.length) throw invalid(`missing value for ${flag}`);
      return argv[i];
    };
    if (flag === "--raw") args.raw = take();
    else if (flag === "--out") args.out = take();
    else if (flag === "--run-token") args.runToken = take();
    else if (flag === "--artifact-count") args.artifactCount = take();
    else if (flag === "--phase") args.phase = take();
    else if (flag === "--expected-chunks")
      args.expectedChunkIds = take().split(",").filter(Boolean);
    else if (flag === "--salvaged") args.salvaged = true;
    else if (flag === "--truncated") args.truncated = true;
    else throw invalid(`unknown flag: ${flag}`);
  }
  for (const required of ["raw", "out", "runToken", "artifactCount"]) {
    if (args[required] === undefined) {
      throw invalid(
        `missing required flag: --${required.replace(/([A-Z])/gu, "-$1").toLowerCase()}`,
      );
    }
  }
  return args;
}

async function runCli(argv) {
  const args = parseArgv(argv);
  const raw = await readFile(args.raw, "utf8");
  const { result, meta } = reshape(raw, {
    artifactCount: args.artifactCount,
    expectedChunkIds: args.expectedChunkIds,
    phase: args.phase,
    salvaged: args.salvaged,
    token8: args.runToken,
    truncated: args.truncated,
  });
  await writeFile(
    `${args.out}.result.json`,
    `${JSON.stringify(result)}\n`,
    "utf8",
  );
  await writeFile(
    `${args.out}.meta.json`,
    `${JSON.stringify({ ...meta, completedAt: nowIso() })}\n`,
    "utf8",
  );
}

// Node-only CLI block. `globalThis.process` is used instead of the bare
// `process` global so the file lints cleanly under every eslint config
// (the .mjs globals block is belt-and-suspenders).
const nodeProcess = globalThis.process;

const isDirectRun =
  nodeProcess.argv[1] !== undefined &&
  (nodeProcess.argv[1].endsWith("b-reshape.mjs") ||
    nodeProcess.argv[1].endsWith("b-reshape"));

if (isDirectRun) {
  try {
    await runCli(nodeProcess.argv.slice(2));
  } catch (error) {
    const errorClass = error?.errorClass ?? "invalid_response";
    const message = error instanceof Error ? error.message : String(error);
    const args = (() => {
      try {
        return parseArgv(nodeProcess.argv.slice(2));
      } catch {
        return {};
      }
    })();
    if (args.out !== undefined) {
      await writeFile(
        `${args.out}.meta.json`,
        `${JSON.stringify({
          completedAt: nowIso(),
          errorClass,
          message,
          phase: args.phase ?? "reduce",
        })}\n`,
        "utf8",
      );
    }
    nodeProcess.stderr.write(`${errorClass}: ${message}\n`);
    nodeProcess.exitCode = 1;
  }
}
