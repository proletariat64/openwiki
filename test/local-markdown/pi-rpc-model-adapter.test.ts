import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  createPiRpcModelAdapter,
  extractJson,
  PiRpcClient,
  PiRpcPool,
} from "../../src/local-markdown/pi-rpc-model-adapter.ts";
import type { LocalMarkdownChunk } from "../../src/local-markdown/types.ts";

const fixturePath = fileURLToPath(
  new URL("./fixtures/pi-rpc-fake.mjs", import.meta.url),
);

const clients: PiRpcClient[] = [];
const pools: PiRpcPool[] = [];
const tmpDirs: string[] = [];

afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose();
  for (const client of clients.splice(0)) client.dispose();
  for (const dir of tmpDirs.splice(0))
    rmSync(dir, { force: true, recursive: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-rpc-test-"));
  tmpDirs.push(dir);
  return dir;
}

function markerFile(dir: string, name: string): string {
  return path.join(dir, name);
}

function startFake(args: Array<string | undefined>): {
  client: PiRpcClient;
  dir: string;
} {
  const dir = tmpDir();
  const argv = [
    process.execPath,
    fixturePath,
    ...args.filter((a) => a !== undefined),
  ];
  const client = PiRpcClient.start({
    cwd: dir,
    model: "fake/test",
    command: argv,
  });
  clients.push(client);
  return { client, dir };
}

function startPool(
  args: Array<string | undefined>,
  size = 1,
): { pool: PiRpcPool; dir: string } {
  const dir = tmpDir();
  const pool = new PiRpcPool({
    cwd: dir,
    model: "fake/test",
    size,
    thinkingLevel: "medium",
    command: [
      process.execPath,
      fixturePath,
      ...args.filter((a) => a !== undefined),
    ],
  });
  pools.push(pool);
  return { pool, dir };
}

async function waitForFile(file: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(file)) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function expectRejectsWithErrorClass(
  promise: Promise<unknown>,
  errorClass: string,
): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    expect(error).toMatchObject({ errorClass });
    return error;
  }
  expect.unreachable("expected the call to reject");
}

const baseChunk = {
  documentId: "document",
  endByte: 1,
  index: 0,
  relativePath: "a.md",
  sourceHash: "hash",
  startByte: 0,
};

function chunk(overrides: Partial<LocalMarkdownChunk>): LocalMarkdownChunk {
  return { ...baseChunk, content: "body", id: "chunk-a", ...overrides };
}

const MAP_ANSWER = JSON.stringify({
  receipts: [
    {
      chunkId: "chunk-a",
      content: "# 编译结果\n",
      reason: null,
      status: "contributed",
    },
    {
      chunkId: "chunk-b",
      content: null,
      reason: "boilerplate",
      status: "no-content",
    },
  ],
});

describe("extractJson", () => {
  test("strips a markdown fence", () => {
    expect(extractJson(`\`\`\`json\n${MAP_ANSWER}\n\`\`\``)).toEqual(
      JSON.parse(MAP_ANSWER),
    );
  });

  test("falls back to the first {..last } slice when prose surrounds the JSON", () => {
    expect(
      extractJson(`Here you go:\n${MAP_ANSWER}\nHope that helps!`),
    ).toEqual(JSON.parse(MAP_ANSWER));
  });

  test("parses a bare JSON object", () => {
    expect(extractJson(MAP_ANSWER)).toEqual(JSON.parse(MAP_ANSWER));
  });

  test("throws errorClass invalid_response when no JSON object exists", () => {
    expect(() => extractJson("no structured output here")).toThrow(
      expect.objectContaining({ errorClass: "invalid_response" }),
    );
  });

  test("throws errorClass invalid_response on unparseable JSON", () => {
    expect(() => extractJson(`{"receipts": [unterminated`)).toThrow(
      expect.objectContaining({ errorClass: "invalid_response" }),
    );
  });
});

describe("PiRpcClient", () => {
  test("splits frames on LF only — U+2028/U+2029 and multi-byte runes inside a string payload survive", async () => {
    const answer = "第一行\u2028第二行\u2029第三行";
    const { client } = startFake(["--answer", answer]);
    const text = await client.callText({
      message: "hello",
      timeoutMs: 5_000,
    });
    expect(text).toBe(answer);
  });

  test("streams a response split across writes with multi-byte runes on the chunk boundary", async () => {
    // The fixture writes every line in two mid-line chunks; force a rune to
    // straddle the split with an odd-length payload.
    const answer = "中文\u2028x".repeat(7);
    const { client } = startFake(["--answer", answer]);
    const text = await client.callText({
      message: "hello",
      timeoutMs: 5_000,
    });
    expect(text).toBe(answer);
  });

  test("times out, sends abort, and rejects with errorClass timeout", async () => {
    const dir = tmpDir();
    const abortMarker = markerFile(dir, "abort.txt");
    const { client } = startFake([
      "--behavior",
      "never-settle",
      "--abort-marker",
      abortMarker,
    ]);
    const error = await expectRejectsWithErrorClass(
      client.callText({ message: "hello", timeoutMs: 300 }),
      "timeout",
    );
    expect(String((error as Error).message)).toContain("timed out");
    await waitForFile(abortMarker); // abort command was actually sent
  });

  test("propagates caller cancellation as AbortError", async () => {
    const controller = new AbortController();
    const { client } = startFake(["--behavior", "never-settle"]);
    const call = client.callText({
      message: "hello",
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
  });

  test("rejects pending calls with errorClass transport when the subprocess crashes", async () => {
    const { client } = startFake(["--behavior", "crash-on-prompt"]);
    await expectRejectsWithErrorClass(
      client.callText({ message: "hello", timeoutMs: 5_000 }),
      "transport",
    );
    expect(client.isDead()).toBe(true);
  });
});

describe("createPiRpcModelAdapter", () => {
  function adapterFor(args: Array<string | undefined>): {
    adapter: ReturnType<typeof createPiRpcModelAdapter>;
    pool: PiRpcPool;
    dir: string;
  } {
    const { pool, dir } = startPool(args);
    return {
      adapter: createPiRpcModelAdapter({
        identity: { model: "test-model", provider: "test-provider" },
        pool,
        thinkingLevel: "medium",
        callTimeoutMs: 5_000,
      }),
      pool,
      dir,
    };
  }

  test("passes map receipts through with map/<chunkId>.md artifact paths and appends the Chinese-output note", async () => {
    const dir = tmpDir();
    const promptMarker = markerFile(dir, "prompt.txt");
    const { adapter, pool } = adapterFor([
      "--answer",
      MAP_ANSWER,
      "--prompt-marker",
      promptMarker,
    ]);

    const mapped = await adapter.compileShard({
      chunks: [
        chunk({ content: "a" }),
        chunk({ id: "chunk-b", content: "b", index: 1 }),
      ],
      shardId: "shard",
      snapshotId: "snapshot",
    });

    expect(adapter.identity.promptVersion).toBe(
      "local-markdown-pipeline-v3-pi-rpc",
    );
    expect(mapped.receipts).toEqual([
      {
        artifacts: [{ content: "# 编译结果\n", path: "map/chunk-a.md" }],
        chunkId: "chunk-a",
        reason: undefined,
        status: "contributed",
      },
      {
        artifacts: undefined,
        chunkId: "chunk-b",
        reason: "boilerplate",
        status: "no-content",
      },
    ]);

    const sent = readFileSync(promptMarker, "utf8");
    expect(sent).toContain(
      "Write all output pages in Chinese (Simplified). Preserve code identifiers, product names, and proper nouns in their original form.",
    );
    expect(sent).toContain(
      'matching the "openwiki_local_markdown_map" contract',
    );
    expect(sent).toContain("snapshotId: snapshot");
    pool.dispose();
  });

  test("accepts a fenced JSON answer", async () => {
    const { adapter, pool } = adapterFor([
      "--answer",
      `\`\`\`json\n${MAP_ANSWER}\n\`\`\``,
    ]);
    const mapped = await adapter.compileShard({
      chunks: [chunk({})],
      shardId: "shard",
      snapshotId: "snapshot",
    });
    expect(mapped.receipts[0]?.status).toBe("contributed");
    pool.dispose();
  });

  test("rejects schema-mismatched answers with errorClass invalid_response", async () => {
    const { adapter, pool } = adapterFor([
      "--answer",
      JSON.stringify({ receipts: "nope" }),
    ]);
    await expectRejectsWithErrorClass(
      adapter.compileShard({
        chunks: [chunk({})],
        shardId: "shard",
        snapshotId: "snapshot",
      }),
      "invalid_response",
    );
    pool.dispose();
  });

  test("rejects unparseable assistant text with errorClass invalid_response", async () => {
    const { adapter, pool } = adapterFor(["--answer", "sorry, no JSON here"]);
    await expectRejectsWithErrorClass(
      adapter.compileShard({
        chunks: [chunk({})],
        shardId: "shard",
        snapshotId: "snapshot",
      }),
      "invalid_response",
    );
    pool.dispose();
  });

  test("builds reduce artifact paths as compiled/level-<level>-<batchId>-<index>.md and sends the full codex-sol prompt", async () => {
    const answer = JSON.stringify({
      pages: [{ content: "# 汇总\n" }, { content: "# 第二页\n" }],
    });
    const dir = tmpDir();
    const promptMarker = markerFile(dir, "reduce-prompt.txt");
    const { adapter, pool } = adapterFor([
      "--answer",
      answer,
      "--prompt-marker",
      promptMarker,
    ]);
    const reduced = await adapter.reduce({
      artifacts: [
        { content: "# A", path: "map/a.md" },
        { content: "# B", path: "map/b.md" },
      ],
      batchId: "batch-1",
      level: 2,
      snapshotId: "snapshot",
    });
    expect(reduced.artifacts).toEqual([
      { content: "# 汇总\n", path: "compiled/level-2-batch-1-0.md" },
      { content: "# 第二页\n", path: "compiled/level-2-batch-1-1.md" },
    ]);

    const sent = readFileSync(promptMarker, "utf8");
    // Both codex-sol sections are inlined into the user message.
    expect(sent).toContain("You are the reduction editor for an OpenWiki");
    expect(sent).toContain("Write all output pages in Simplified Chinese.");
    expect(sent).toContain('shaped as `{"pages":[{"content":"string"}]}`');
    expect(sent).toContain("snapshotId: snapshot");
    expect(sent).toContain("level: 2");
    expect(sent).toContain("batchId: batch-1");
    expect(sent).toContain(
      JSON.stringify([
        { content: "# A", path: "map/a.md" },
        { content: "# B", path: "map/b.md" },
      ]),
    );
    expect(sent).toContain(
      'matching the "openwiki_local_markdown_reduce" contract',
    );
    pool.dispose();
  });

  test("applies the configured thinking level once per spawned process", async () => {
    const dir = tmpDir();
    const thinkingMarker = markerFile(dir, "thinking.txt");
    const { adapter, pool } = adapterFor([
      "--answer",
      MAP_ANSWER,
      "--thinking-marker",
      thinkingMarker,
    ]);
    await adapter.compileShard({
      chunks: [chunk({})],
      shardId: "shard",
      snapshotId: "snapshot",
    });
    await waitForFile(thinkingMarker);
    expect(readFileSync(thinkingMarker, "utf8")).toBe("medium");
    pool.dispose();
  });
});

describe("PiRpcPool", () => {
  test("reuses a healthy client across acquire/release", async () => {
    const { pool } = startPool([]);
    const first = await pool.acquire();
    await first.callText({ message: "hello", timeoutMs: 5_000 });
    pool.release(first);
    const second = await pool.acquire();
    expect(second).toBe(first);
    pool.release(second);
  });

  test("caps concurrency at the configured size and wakes queued acquirers", async () => {
    const { pool } = startPool([], 2);
    const a = await pool.acquire();
    const b = await pool.acquire();
    let thirdResolved = false;
    const third = pool.acquire().then((c) => {
      thirdResolved = true;
      return c;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(thirdResolved).toBe(false); // blocked on the size cap
    pool.release(a);
    expect(await third).toBe(a);
    pool.release(b);
  });

  test("discards a crashed client and respawns lazily on the next acquire", async () => {
    const dir = tmpDir();
    const crashMarker = markerFile(dir, "crashed.txt");
    const { pool } = startPool([
      "--behavior",
      "crash-once",
      "--crash-marker",
      crashMarker,
    ]);
    const first = await pool.acquire();
    await expectRejectsWithErrorClass(
      first.callText({ message: "hello", timeoutMs: 5_000 }),
      "transport",
    );
    expect(first.isDead()).toBe(true);
    pool.release(first);
    await waitForFile(crashMarker);
    const second = await pool.acquire();
    expect(second).not.toBe(first);
    expect(second.isDead()).toBe(false);
    await second.callText({ message: "hello", timeoutMs: 5_000 }); // fresh process settles
    pool.release(second);
  });

  test("rejects acquire after dispose", async () => {
    const { pool } = startPool([]);
    pool.dispose();
    await expect(pool.acquire()).rejects.toMatchObject({
      errorClass: "transport",
    });
  });
});
