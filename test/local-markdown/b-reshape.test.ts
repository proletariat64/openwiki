import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  findSeparators,
  parseReceipts,
  reshape,
  reshapeMap,
  reshapeReduce,
  splitPages,
} from "../../scripts/b-reshape.mjs";

const execFileAsync = promisify(execFile);

const TOKEN = "a1b2c3d4";
const SEP = `<!-- OPENWIKI-PAGE-BREAK-${TOKEN} -->`;
const RESHAPE_PATH = fileURLToPath(
  new URL("../../scripts/b-reshape.mjs", import.meta.url),
);

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "b-reshape-"));
  tmpDirs.push(dir);
  return dir;
}

function invalidResponse(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected an invalid_response error");
}

describe("findSeparators / splitPages (delimiter contract §2.1)", () => {
  test("recognizes a separator only on its own line", () => {
    const raw = `# Title\n\nbody\n\n${SEP}\n\n# Second\n`;
    expect(splitPages(raw, TOKEN)).toEqual({
      pages: ["# Title\n\nbody", "# Second"],
      sawSeparator: true,
    });
  });

  test("ignores a separator embedded mid-line", () => {
    const raw = `# Title\n\ntext ${SEP} tail\n`;
    expect(splitPages(raw, TOKEN).pages).toEqual([
      `# Title\n\ntext ${SEP} tail`,
    ]);
    expect(splitPages(raw, TOKEN).sawSeparator).toBe(false);
  });

  test("ignores a separator inside a fenced code block", () => {
    const raw = `# Title\n\n\`\`\`\n${SEP}\n\`\`\`\n\n${SEP}\n\n# After\n`;
    expect(splitPages(raw, TOKEN)).toEqual({
      pages: [`# Title\n\n\`\`\`\n${SEP}\n\`\`\``, "# After"],
      sawSeparator: true,
    });
  });

  test("ignores a separator inside a multi-line HTML comment", () => {
    const raw = `# Title\n\n<!--\n${SEP}\n-->\n\n${SEP}\n\n# After\n`;
    expect(splitPages(raw, TOKEN)).toEqual({
      pages: [`# Title\n\n<!--\n${SEP}\n-->`, "# After"],
      sawSeparator: true,
    });
  });

  test("collapses consecutive separators and drops leading/trailing ones", () => {
    const raw = `${SEP}\n# One\n${SEP}\n${SEP}\n# Two\n${SEP}\n`;
    expect(splitPages(raw, TOKEN)).toEqual({
      pages: ["# One", "# Two"],
      sawSeparator: true,
    });
  });

  test("rejects a foreign token from a different run", () => {
    const foreign = `<!-- OPENWIKI-PAGE-BREAK-ffffffff -->`;
    const raw = `# One\n\n${foreign}\n\n# Two\n`;
    // The foreign token is NOT the run token, so it is content, not a split.
    expect(splitPages(raw, TOKEN)).toEqual({
      pages: [`# One\n\n${foreign}\n\n# Two`],
      sawSeparator: false,
    });
  });

  test("findSeparators returns exact separator text", () => {
    expect(findSeparators(`${SEP}`, TOKEN).separator).toBe(SEP);
    expect(findSeparators(`${SEP}`, TOKEN).indices).toEqual([0]);
  });
});

describe("reshapeReduce (validation §2.3)", () => {
  test("wraps pages into the fork reduceResultSchema shape", () => {
    const raw = `# A\n\n${SEP}\n\n# B\n`;
    const { result } = reshapeReduce(raw, { token8: TOKEN, artifactCount: 2 });
    expect(result).toEqual({ pages: [{ content: "# A" }, { content: "# B" }] });
  });

  test("accepts a bare single page for a single-artifact batch", () => {
    const { result } = reshapeReduce(`# Solo\n`, {
      token8: TOKEN,
      artifactCount: 1,
    });
    expect(result).toEqual({ pages: [{ content: "# Solo" }] });
  });

  test("rejects a separator-less output for a multi-artifact batch", () => {
    const error = invalidResponse(() =>
      reshapeReduce(`# One page only\n`, { token8: TOKEN, artifactCount: 3 }),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });

  test("rejects an empty output", () => {
    const error = invalidResponse(() =>
      reshapeReduce(`\n\n\n`, { token8: TOKEN, artifactCount: 1 }),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });

  test("rejects output that is only separators", () => {
    const error = invalidResponse(() =>
      reshapeReduce(`${SEP}\n${SEP}\n`, { token8: TOKEN, artifactCount: 1 }),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });
});

describe("parseReceipts / reshapeMap (map header §2.2)", () => {
  test("parses a valid header with ok/fail/missing and set equality", () => {
    const raw = `<<<RECEIPT chunkId=chunk-a status=ok>>>\n<<<RECEIPT chunkId=chunk-b status=fail reason=boilerplate>>>\n<<<RECEIPT chunkId=chunk-c status=missing reason=no%20input>>>\n${SEP}\n# Page A\n`;
    const receipts = parseReceipts(raw, TOKEN, [
      "chunk-a",
      "chunk-b",
      "chunk-c",
    ]);
    expect(receipts).toEqual([
      { chunkId: "chunk-a", reason: undefined, status: "ok" },
      { chunkId: "chunk-b", reason: "boilerplate", status: "fail" },
      { chunkId: "chunk-c", reason: "no input", status: "missing" },
    ]);
  });

  test("rejects an unknown chunkId", () => {
    const error = invalidResponse(() =>
      parseReceipts(
        `<<<RECEIPT chunkId=stranger status=ok>>>\n${SEP}\n# A\n`,
        TOKEN,
        ["chunk-a"],
      ),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });

  test("rejects a duplicate chunkId", () => {
    const error = invalidResponse(() =>
      parseReceipts(
        `<<<RECEIPT chunkId=chunk-a status=ok>>>\n<<<RECEIPT chunkId=chunk-a status=ok>>>\n${SEP}\n# A\n`,
        TOKEN,
        ["chunk-a"],
      ),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });

  test("rejects an incomplete header (missing chunk)", () => {
    const error = invalidResponse(() =>
      parseReceipts(
        `<<<RECEIPT chunkId=chunk-a status=ok>>>\n${SEP}\n# A\n`,
        TOKEN,
        ["chunk-a", "chunk-b"],
      ),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });

  test("rejects fail without reason", () => {
    const error = invalidResponse(() =>
      parseReceipts(
        `<<<RECEIPT chunkId=chunk-a status=fail>>>\n${SEP}\n# A\n`,
        TOKEN,
        ["chunk-a"],
      ),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });

  test("maps ok/fail/missing to the fork receipt shape and binds pages in order", () => {
    const raw = `<<<RECEIPT chunkId=chunk-a status=ok>>>\n<<<RECEIPT chunkId=chunk-b status=fail reason=x>>>\n${SEP}\n# Page A\n`;
    const { result } = reshapeMap(raw, {
      token8: TOKEN,
      expectedChunkIds: ["chunk-a", "chunk-b"],
    });
    expect(result).toEqual({
      receipts: [
        {
          chunkId: "chunk-a",
          content: "# Page A",
          reason: null,
          status: "contributed",
        },
        {
          chunkId: "chunk-b",
          content: null,
          reason: "x",
          status: "failed",
        },
      ],
    });
  });
});

describe("reshape (meta + salvage flags)", () => {
  test("records page count, pagesDigest, salvaged and truncated flags", () => {
    const { result, meta } = reshape(`# A\n\n${SEP}\n\n# B\n`, {
      token8: TOKEN,
      artifactCount: 2,
      salvaged: true,
      truncated: true,
    });
    expect(result).toEqual({ pages: [{ content: "# A" }, { content: "# B" }] });
    expect(meta).toMatchObject({
      pages: 2,
      phase: "reduce",
      runToken: TOKEN,
      salvaged: true,
      truncated: true,
      errorClass: null,
    });
    expect(meta.pagesDigest).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("exposes errorClass on validation failure", () => {
    expect(() => reshape(`\n`, { token8: TOKEN, artifactCount: 1 })).toThrow(
      expect.objectContaining({ errorClass: "invalid_response" }),
    );
  });
});

describe("CLI contract (run by the batch agent)", () => {
  test("writes .result.json + .meta.json and exits 0 on success", async () => {
    const dir = tmpDir();
    const rawPath = join(dir, "raw.md");
    const outPath = join(dir, "batch");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(rawPath, `# One\n\n${SEP}\n\n# Two\n`, "utf8");
    await execFileAsync(process.execPath, [
      RESHAPE_PATH,
      "--raw",
      rawPath,
      "--out",
      outPath,
      "--run-token",
      TOKEN,
      "--artifact-count",
      "2",
    ]);
    const result = JSON.parse(
      readFileSync(`${outPath}.result.json`, "utf8"),
    ) as { pages: Array<{ content: string }> };
    expect(result.pages).toHaveLength(2);
    const meta = JSON.parse(readFileSync(`${outPath}.meta.json`, "utf8")) as {
      errorClass: string | null;
      pages: number;
      runToken: string;
    };
    expect(meta).toMatchObject({ pages: 2, errorClass: null, runToken: TOKEN });
  });

  test("exits 1 with an invalid_response meta on contract violation", async () => {
    const dir = tmpDir();
    const rawPath = join(dir, "raw.md");
    const outPath = join(dir, "batch");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(rawPath, `# One page, no separator\n`, "utf8");
    await expect(
      execFileAsync(process.execPath, [
        RESHAPE_PATH,
        "--raw",
        rawPath,
        "--out",
        outPath,
        "--run-token",
        TOKEN,
        "--artifact-count",
        "3",
      ]),
    ).rejects.toMatchObject({ code: 1 });
    const meta = JSON.parse(readFileSync(`${outPath}.meta.json`, "utf8")) as {
      errorClass: string | null;
      pages: number;
      runToken: string;
    };
    expect(meta.errorClass).toBe("invalid_response");
  });

  test("reports an invalid run token", () => {
    const error = invalidResponse(() =>
      reshape(`# A\n`, { token8: "not-hex!", artifactCount: 1 }),
    );
    expect(error).toMatchObject({ errorClass: "invalid_response" });
  });
});

// Silence an unused-import warning for resolve (kept for path clarity in future
// spawn tests).
void resolve;
