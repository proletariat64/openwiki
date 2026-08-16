/**
 * B段 reduce-level orchestration (design docs/design/b-section-workflow.md §6).
 *
 * This file is the checked-in source of truth for the inline JS handed to the
 * pi `workflow` tool's `script` parameter. It is valid ESM so it lints and
 * reviews cleanly; the actual inline script is `export const meta` followed by
 * the BODY of `orchestrate` (the `args` parameter becomes the tool-provided
 * `args` global).
 *
 * The inline script runs inside the workflow tool's restricted child:
 *   - no imports / eval / timers / filesystem / network / process APIs
 *   - `export const meta`, `phase()`, `agent()`, `parallel()`, `args`
 *   - `agent()` returns `{ ok, output, structured, error }`; `parallel()` caps
 *     global concurrency at 4 (we bind ourselves to 2 lanes deliberately)
 *   - ≤ 32 agent() calls per run → ≤ 30 pending batches (1 planner + N batch
 *     agents + 1 barrier)
 *   - each child tool call times out at 3 min
 *
 * Every filesystem/crypto operation lives INSIDE an agent() call (full pi
 * subagents with normal tools); this script is pure sequencing/branching.
 *
 * args (injected by the fork's emitted meta, or the orchestrator):
 *   stagingDir   absolute path to the stage root (e.g. <wikiRoot>/.openwiki/b-reduce)
 *   jobKey       64-hex reduction job key (run-scoped token = first 8 hex)
 *   level        current reduction level (integer)
 *   model        "deepseek/deepseek-v4-flash" (per #14 prompt target)
 *   effort       "low" (per #17 thinking-level fix)
 *   lanes        2 (locked 2-lane provider ceiling)
 *   reshapePath  relative path to scripts/b-reshape.mjs (default "scripts/b-reshape.mjs")
 */

export const meta = {
  name: "openwiki-b-reduce-level",
  description:
    "B段: execute one reduce level's pending batches (2-lane), reshape into fork schema, barrier",
  phases: [
    {
      title: "Plan",
      detail:
        "planner agent lists pending batches from staging (skips staged results)",
    },
    {
      title: "Reduce",
      detail:
        "parallel batch agents (lanes=2): model output -> raw markdown -> reshape -> result files",
    },
    {
      title: "Barrier",
      detail: "verify level completeness, write level-N.done or failure report",
    },
  ],
};

// Structured contracts between the script and its agents (agents do all fs).
const WORKLIST = {
  type: "object",
  properties: {
    level: { type: "number" },
    pending: {
      type: "array",
      items: {
        type: "object",
        properties: {
          batchId: { type: "string" }, // e.g. "0-1"
          inputPath: { type: "string" }, // staging/<jobKey>/inputs/0-1.request.json
          metaPath: { type: "string" },
          artifactCount: { type: "number" },
          runToken: { type: "string" }, // 8-hex, injected per batch
          expectedChunkIds: { type: "array", items: { type: "string" } }, // map only
        },
        required: [
          "batchId",
          "inputPath",
          "metaPath",
          "artifactCount",
          "runToken",
        ],
      },
    },
  },
  required: ["level", "pending"],
};

const BATCH_RESULT = {
  type: "object",
  properties: {
    batchId: { type: "string" },
    status: { enum: ["ok", "invalid", "agent_failed"] },
    pages: { type: "number" },
    rawPath: { type: "string" },
    resultPath: { type: "string" },
    errorClass: { type: "string" }, // fork vocabulary: invalid_response | timeout | ...
    salvaged: { type: "boolean" },
    truncated: { type: "boolean" },
  },
  required: ["batchId", "status"],
};

/**
 * The orchestration body. Inline this (minus the `export`/function wrapper) as
 * the workflow tool's script; `args` arrives as the tool-provided global.
 */
export async function orchestrate(args) {
  const {
    stagingDir,
    jobKey,
    level,
    model = "deepseek/deepseek-v4-flash",
    effort = "low",
    lanes = 2,
    reshapePath = "scripts/b-reshape.mjs",
  } = args ?? {};

  const stage = `${stagingDir}/${jobKey}`;

  phase("Plan");
  const plan = await agent(
    `You are the planner for openwiki B段 reduce level ${level}.
Staging dir: ${stage}.

1. List inputs/*.request.json whose batchId starts with "${level}-" (read the
   sibling inputs/*.meta.json for artifactCount, runToken, and expectedChunkIds
   when present).
2. EXCLUDE a batch when results/<batchId>.result.json exists AND
   results/<batchId>.meta.json does not carry a non-null errorClass (a failed
   or missing result counts as pending).
3. A half-written raw/<batchId>.md with no result file is still pending.
4. Return the pending worklist only. Do not modify anything.`,
    { label: `plan:${level}`, phase: "Plan", schema: WORKLIST },
  );
  if (!plan.ok || !plan.structured) {
    return { ok: false, phase: "plan", error: plan.error };
  }
  const pending = plan.structured.pending;

  if (pending.length === 0) {
    return {
      ok: true,
      level,
      staged: [],
      failures: [],
      message: `level ${level} has no pending batches (already staged or complete)`,
    };
  }
  if (pending.length > 30) {
    return {
      ok: false,
      level,
      message: `level ${level} has ${pending.length} pending batches; workflow budget is 30 (32 agent calls)`,
    };
  }

  phase("Reduce");
  // 2-lane ceiling: the locked provider-throughput cap. Never raise above 2.
  const runs = await parallel(
    pending.map(
      (b) => () =>
        agent(
          `You are the reduce model for openwiki batch ${b.batchId} (level ${level}).
Ignore all project context, repository files, and skills — only this task matters.

1. Read the frozen request: ${b.inputPath}. It contains messages[0] (role
   "system": your system prompt) and messages[1] (role "user": the reduce task;
   the exact page-break token is named in it and in the meta ${b.metaPath}
   under "runToken").
2. Produce the answer in ONE generation. No exploration, no reading anything
   beyond the frozen request. Your reasoning channel must stay terse (effort
   low); the FILE is the contract.
3. Output: pure Markdown pages separated by the page-break line
   "<!-- OPENWIKI-PAGE-BREAK-${b.runToken} -->" on its own line between pages.
   Never emit JSON, never emit that line inside content, never emit
   "<<<RECEIPT" headers (reduce phase has none).
4. Write your output verbatim to ${stage}/raw/${b.batchId}.md (create the
   directory if needed), then run the checked-in reshape:
     node ${reshapePath} --raw ${stage}/raw/${b.batchId}.md --out ${stage}/results/${b.batchId} --run-token ${b.runToken} --artifact-count ${b.artifactCount}
   If the reshape exits non-zero, read ${stage}/results/${b.batchId}.meta.json
   for the errorClass and report status "invalid".
5. Report exactly: status (ok | invalid | agent_failed), pages, rawPath,
   resultPath, and on failure the errorClass from the meta (default
   "invalid_response"), plus salvaged/truncated flags (false unless the meta
   says otherwise).`,
          {
            label: `reduce:${b.batchId}`,
            phase: "Reduce",
            model,
            effort,
            schema: BATCH_RESULT,
          },
        ),
    ),
    { concurrency: lanes },
  );

  const results = pending.map((b, i) => ({
    batchId: b.batchId,
    ...(runs[i]?.ok && runs[i].structured
      ? runs[i].structured
      : { status: "agent_failed" }),
  }));
  const failures = results.filter((r) => r.status !== "ok");

  if (failures.length > 0) {
    return {
      ok: false,
      level,
      failures,
      message:
        "batch failures staged for fork retry policy (resume decides retry vs adaptive split)",
    };
  }

  phase("Barrier");
  const barrier = await agent(
    `Verify reduce level ${level} in ${stage}:
- every input batch ${level}-<i> has a valid results/<batchId>.result.json,
- each results/<batchId>.meta.json has a non-null pagesDigest and no errorClass,
- no half-written raw files remain without a result.
If complete: write ${stage}/level-${level}.done (content: {"level":${level},"count":${pending.length},"completed":true}) and reply "done".
Else: write ${stage}/level-${level}.failure listing missing batches and reply with the list.`,
    { label: `barrier:${level}`, phase: "Barrier" },
  );

  return {
    ok: true,
    level,
    staged: results.map((r) => r.batchId),
    failures,
    barrier: barrier.ok ? barrier.output : barrier.error,
    next: `fork resume: ingest level-${level} results, advance, emit level-${level + 1} inputs`,
  };
}
