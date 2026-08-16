# B段 design: reduce/map orchestration inside pi (workflow extension, 2-lane)

Date: 2026-08-16
Baseline: `87fd64a` (`fix/large-local-corpus-ingestion`)
Ticket: [B段: delimiter contract + TS reshape workflow](https://github.com/proletariat64/openwiki/issues/24) (child of [map #14](https://github.com/proletariat64/openwiki/issues/14))
Status: design artifact for human reaction — NOT implemented; nothing in this doc writes the real ledger yet.

## 0. Locked constraints (restated from #14 / #24)

- Personal mode only. Data structure, storage, Visit unchanged. Native-compatibility = fork publication/storage contract unchanged.
- A段 (adapter, pure prompt JSON bridge) stays the default until gate [#25](https://github.com/proletariat64/openwiki/issues/25) passes; B段 flips default only after its own gate evidence (see §5).
- Stability > implementation cost > latency. 2-lane parallelism ≈ provider throughput ceiling (historical UAT data).
- Prompt target: `deepseek/deepseek-v4-flash` only, for now. Thinking-level fix from [#17](https://github.com/proletariat64/openwiki/issues/17): `low` (kills the draft-answer-in-reasoning pathology), per-batch budget 45 min.
- Model never writes JSON. Model emits pure markdown separated by a unique token; receipts as machine header lines. TS (dynamic, inside pi) splits/validates/wraps into `{"pages":[...]}` / `{"receipts":[...]}`. Prompt and workflow both live inside pi — blackbox to the fork.
- Fork compiler/ledger remains source of truth for checkpoint/resume (deterministic nodeId + digest verification, `reduction.ts` / `ledger.ts` untouched).

## 1. Architecture

### 1.1 Division of responsibility

B段 splits the compile loop by *what each side can safely own*:

| Concern | Owner | Why |
|---|---|---|
| Deterministic partition, level loop, batch ids (`{level}-{batchIndex}`), bounded-progress checks | fork (`reduction.ts`, unchanged) | must write the ledger; already UAT-proven |
| Ledger checkpointing (openReductionJob, commitReductionComplete/Split, advanceReductionJob) | fork (unchanged) | single writer of `reduction_nodes`; storage contract frozen |
| Adaptive-split policy (`withAdaptiveBatchRetries`: `context_length`/`invalid_response`/`overload`/`timeout` triggers) | fork (unchanged, `retry.ts`) | see §3.3 — fork keeps split authority |
| Executing each batch model call, 2-lane fan-out, per-batch budget | pi workflow (`agent()` calls) | this is B段's whole point |
| Delimiter split, validation, TS reshape into schema JSON, digest computation | pi side (batch agent runs checked-in reshape script) | model never writes JSON |
| Retry-on-resume of failed batches, errorClass vocabulary | fork (`retry.ts` `classifyModelError` semantics reused at ingest) | stability-first |

Flow per level:

```
fork:  openReductionJob → partition level N → freeze inputs
       staging/<jobKey>/inputs/{level}-{batchIndex}.request.json   (UAT pattern: messages[0]=system, messages[1]=user)
       staging/<jobKey>/inputs/{level}-{batchIndex}.meta.json      (artifactCount, expected chunkIds for map, limitsJson, deadline=now+45min)
       fork exits with status "waiting"
   ↓ user runs pi workflow (per level; see §1.3 for run scoping)
pi:    workflow script → planner agent reads staging (the ONLY fs access in the loop lives in agents)
       → parallel(2) batch agents: read frozen request, produce reduce output as pure markdown,
         write staging/<jobKey>/raw/{batchId}.md, then run reshape script → results/{batchId}.result.json
       → barrier agent: verify all level-N batches staged → write level-N.done (or failure report)
   ↓ user runs fork resume
fork:  ingest results → verify deterministic nodeId/inputDigest/outputDigest → commitReductionComplete
       → advanceReductionJob → partition level N+1 → emit inputs → pause
       (failed batches: fork applies retry policy; adaptive split commits children and emits them instead)
```

The fork's B段 entry point is a new mode (`--orchestrator pi-b`), a thin driver that reuses the existing `reduceArtifacts` state machine but substitutes the model call with *freeze-emit* and *ingest-staged*. `reduction.ts`'s `processBatch` (checkpoint-first, `allowProvider` paths) is the skeleton for ingest: `findReductionNode` → reuse; missing → import staged result (digest-verified) or report failure. Ledger APIs untouched.

### 1.2 Why agents, not script

The pi `workflow` orchestration child is restricted: no fs, no network, no crypto/sha256, no timers, no imports; ≤ 32 `agent()` calls per run; global `parallel()` concurrency cap 4; child tool calls time out at 3 min. Consequences that shape the design:

- **All fs/db/hash work must happen inside `agent()` calls** (full pi subagents with normal tools). The workflow script is pure sequencing/branching over structured results. Deterministic nodeId, digests, and the reshape are computed by agents (checked-in TS scripts run via the agent's tools), never in the script.
- **Per-batch wall-clock budget cannot be enforced by the script** (no timers) — it is enforced fork-side at resume (deadline on stage file mtime) and mitigated inside the batch agent (see §3.2).
- **32-call budget** forces per-run scoping: one workflow run processes at most ~15 batches (1 planner + 15 batch agents + 1 barrier, with reshape folded into the batch agent). A corpus-level run (220+ reduce batches) is 12+ workflow invocations, one per level — which is exactly the per-level barrier anyway (§4.3). UAT-2 gate (34 docs / 42 chunks, ~2-3 batches at level 0, then 1 batch/level) fits in one run per level trivially.

### 1.3 Run model

- `pi` session, user invokes the workflow tool with `args = { stagingDir, jobKey, level, model: "deepseek/deepseek-v4-flash", effort: "low", lanes: 2 }`.
- Batch agent = the model run: it reads the frozen request (system + user messages), then its own generation IS the reduce answer. Instructed: ignore project context/skills (mirrors UAT's `--no-extensions --no-skills --no-context-files` hygiene); use no tools except writing the output file; put all reasoning in the thinking channel; the file must contain only contract output. `agent({ model, effort: "low" })` per call (model/effort override is per-agent).
- The fork never talks to pi's internals — only to staging files. Blackbox preserved.

### 1.4 Map shards (optional)

Same skeleton with the receipts contract (§2.2). Recommended sequencing: map stays A段 adapter during the B段 gate (map is not the playground; reduce is, per #14). B段-map is a follow-up reusing the identical workflow + receipts reshape; chunkId set equality validation is already specified here so nothing is re-designed later.

## 2. Delimiter contract

### 2.1 Page separator (both phases)

```
\n<!-- OPENWIKI-PAGE-BREAK-<runToken> -->\n
```

- `runToken` = first 8 hex chars of `sha256(jobKey)` — run-scoped uniqueness so separator text copied verbatim from a foreign sample (or an old run's artifact) cannot collide. Model is told the exact token per batch (injected into the frozen user prompt at freeze time, so the prompt remains byte-frozen per batch).
- Only recognized when: on its own line (nothing but the token between `\n` and the trailing `\n`), and not inside a fenced code block (scanner tracks `` ``` `` fences) and not inside an HTML comment. Model instruction: never emit this line in content.
- Escaping: none — markdown needs no escaping because the model never emits JSON. Zero escaping bugs by construction.
- Zero-separator rule: if input artifact count > 1, at least one separator is required (else `invalid_response`). Single-artifact batches may emit a bare page (no separator) — this is the only case where a separator-less output is valid.
- Trailing separator tolerated (dropped). Consecutive separators tolerated (collapsed) — stream-truncation salvage friendliness.

### 2.2 Receipt header (map phase only)

```
<<<RECEIPT chunkId=<id> status=<ok|fail|missing>>>
```

- One line per chunk, at the very start of the response, before the first page separator. `chunkId` is the fork's chunk id (no escaping needed — fork chunk ids are `[A-Za-z0-9._-]`-safe; reshape rejects any header with an unknown chunkId as `invalid_response`).
- Status vocabulary: `ok` | `fail` | `missing`. `fail` requires a one-line `reason=` suffix (urlencoded) — reshape maps `fail`/`missing` to the fork's `LocalMarkdownChunkReceipt` failure shape.
- Reduce phase emits no receipts; a stray `<<<RECEIPT` line in reduce output is content (only the map reshape parses headers) — but the map reshape treats a bare `<<<RECEIPT` in reduce... no: reduce reshape does not parse headers; the header token is reserved and the reduce model is told never to emit it.

### 2.3 Reshape + validation (TS, checked-in script `scripts/b-reshape.mjs`, run by the batch agent)

1. Read raw file. Empty → `invalid_response` (agent_failed path covers missing file).
2. Split on separator per §2.1 recognition rules → pages; trim; drop empties at ends.
3. Validation, mapped to fork `errorClass` vocabulary (`retry.ts` `classifyModelError`):
   - pages.length === 0 → `invalid_response` (contract: page count > 0).
   - any page empty after trim → `invalid_response`.
   - map: chunkId set equality (parsed header ids == expected ids from meta.json, both directions; duplicates → `invalid_response`).
   - separator required but absent (artifactCount > 1) → `invalid_response`.
   - Output written as `{"pages":[{"content": "..."}]}` (+ optional sourceRefs passthrough) or `{"receipts":[...]}` — exactly the fork's `reduceResultSchema` / `mapResultSchema` shapes. Result file also carries `outputDigest` (sha256 of the canonical artifacts JSON — computed by the agent, verified again at fork ingest).
4. Meta (`results/{batchId}.meta.json`): attempts, elapsed, `salvaged` flag, `errorClass` if failed, `truncated` flag.

### 2.4 Salvage policy (last resort)

- **Stream truncation**: if the raw file ends mid-page with no trailing separator, the last page is accepted as-is (partial-output salvage — the reason the delimiter contract beats one big JSON blob) with `truncated: true` in meta. If the last page is empty, it is dropped and the previous pages stand.
- **Empty text, full thinking draft** (observed possible in the deepseek-pro candidate run): last resort — if the final text is empty and the agent's reasoning channel contains a complete drafted output (separators present), the reshape script extracts the draft between the thinking delimiters, re-runs §2.3, and flags `salvaged: true`. Salvage is heuristic → counted as a full attempt (not a retry), but the meta flag lets the fork log it; if the draft also fails validation → `invalid_response` as usual.
- Salvage never synthesizes content; it only relocates the model's own draft.

## 3. 2-lane concurrency + retry/timeout

### 3.1 The ceiling

- `parallel(thunks, { concurrency: 2 })` for batch agents — this IS the locked 2-lane ceiling (provider throughput ceiling per historical UAT; also matches A段's `OPENWIKI_PI_MAX_CONCURRENCY=2` pool). Never higher for reduce batches; map shards same cap. Global workflow cap (4) is not the binding constraint; we bind ourselves to 2 deliberately.
- `parallel()` returns in order; the workflow script maps `{batchId → result}` and skips re-dispatch of staged batches (resume idempotence, §4).

### 3.2 Per-batch budget (45 min)

- The script cannot enforce wall-clock (no timers). Three layers instead:
  1. **In-agent**: batch agent instructed to produce the answer in one generation, write the file, return — no exploratory tool use. `effort: "low"` removes the 16-min draft-in-reasoning pathology (#17). Child tool calls cap at 3 min each, bounding pathological tool loops.
  2. **Fork-side deadline**: meta.json carries `deadline = emitTime + 45min`; at resume, a batch without a staged result past deadline is treated as `timeout` (fork errorClass) — retried or adaptive-split per policy, re-emitted as a fresh batch. This is the real enforcement point.
  3. **Dispatch-level retry**: workflow re-dispatches an `agent()` that returned `{ok:false}` (infra failure) up to 3 times (fork's `retryAttempts`), with the frozen input — cheap and policy-free.
- Model-level `invalid_response` retry: NOT inside the workflow run (a bad batch would burn the 32-call budget). The batch failure record lands in stage meta; the fork's `withAdaptiveBatchRetries` (retryAttempts=3, backoff 500ms·2^n cap 4s) runs at resume and re-emits the batch. Same semantics as A段, same errorClass vocabulary, just moved in time.

### 3.3 Adaptive split: fork keeps authority (recommendation)

**Recommend: fork retains adaptive-split authority.** When the fork's policy triggers (`context_length` (immediate, itemCount>1), `invalid_response` after 3 attempts, 2 adjacent `overload`/`timeout`), the fork commits `commitReductionSplit` (children `{batchId}.0` / `{batchId}.1`, deterministic child nodeIds) and emits the two child inputs; the next workflow run picks them up as ordinary batches.

Reasons: (a) split must write the ledger anyway — the fork is the only ledger writer, so doing the decision in the fork avoids a two-phase handshake; (b) the policy is already UAT-proven in `retry.ts`; (c) restricted script JS cannot replicate the adjacency/attempt logic cleanly (no state persistence between runs). 

Rejected alternative: workflow re-invokes with smaller input on validation failure. Duplicates policy, splits the authority, risks ledger divergence, and burns the 32-call budget on retries inside a run. The workflow's only split-adjacent duty: report the failure record with the trigger-relevant errorClass so the fork's policy fires identically to A段.

## 4. Checkpoint/resume

### 4.1 Stage layout (workflow's resume ledger)

```
staging/<jobKey>/
  inputs/{level}-{batchIndex}.request.json   # frozen, sha256 recorded in meta
  inputs/{level}-{batchIndex}.meta.json      # artifactCount, expected chunkIds, limitsJson, deadline
  raw/{batchId}.md                           # model output (pure markdown, contract)
  results/{batchId}.result.json              # reshaped schema JSON + outputDigest
  results/{batchId}.meta.json                # attempts, elapsed, salvaged, truncated, errorClass
  level-N.done                               # per-level barrier marker (written by barrier agent)
```

`staging/` lives under the snapshot working dir, gitignored (`.openwiki/b-reduce/`). Everything is keyed by the same deterministic identifiers the fork computes (`jobKey`, `nodeId` = sha256 of {snapshotId, compatibilityKey, planId, checkpointVersion, level, batchId, orderedInputArtifactHashes}) — by construction the stage files name the exact ledger rows they will produce.

### 4.2 Who wins on re-run: the fork ledger

- Fork `reduction_nodes` (SQLite) is authoritative. Workflow stage files are a disposable cache.
- Resume path in fork (`processBatch`-shaped): `findReductionNode` hit → reuse, stage files for that batch ignored (stale or not). Miss → import staged result: recompute `inputDigest` from the batch's own artifacts, `outputDigest` from the reshaped artifacts JSON, re-run `validateArtifactArray` over the staged `{"pages":[...]}`; mismatch or invalid shape → discard stage, `ReductionCheckpointCorruptionError` logged, batch re-emitted (fresh freeze). The fork's `assertStoredNode` already throws on any mismatch — ingest runs through the same gauntlet.
- A staged result can only become a ledger row through fork ingest; the workflow never writes the DB. Tamper/orphan stage files are therefore harmless.
- Deterministic nodeId means a re-emitted batch (retry/split child) maps to a distinct nodeId or the same nodeId with same digest — no ambiguity.

### 4.3 Crash semantics + per-level barrier

- Workflow killed mid-run: staged `raw`/`results` for completed batches persist. Re-run the same workflow: planner agent skips batches with a valid result file (and meta not marked retry-pending); a half-written `raw` file (no result file) is re-dispatched.
- The fork advances a level only when: all level-N result files exist AND `level-N.done` present (barrier agent verifies count + digest presence). `advanceReductionJob`'s expected-digest checks then hold as today. Incomplete level → fork re-pauses and re-emits only missing batches; `openReductionJob` is idempotent per jobKey.
- This makes the workflow restartable at any granularity: per-batch (dispatch skip), per-run (re-run planner), per-level (fork barrier).

## 5. Migration path

| Stage | Entry point | Default | Evidence gate |
|---|---|---|---|
| A段 (shipped, #29/#22) | `OPENWIKI_MODEL_BACKEND=pi` adapter | default after #25 passes | UAT-2 smoke PASS (#22); gate #25 = 30-50-doc UAT-2 gate |
| B段 (this design) | `--orchestrator pi-b` (separate entry point, `OPENWIKI_ORCHESTRATOR=pi-b`), NOT a flag inside the adapter | stays off; A段 remains default | B段 gate: UAT-2 gate manifest re-run (uat2/sample-manifests: 34 docs / 42 chunks / 20 layers), see below |
| B段-map (follow-up) | same workflow, receipts contract | off | own gate after reduce stable |

Feature-flag discipline: B段 is a separate entry point so A段 code paths are untouched (A段 stays the rollback path). `OPENWIKI_MODEL_BACKEND` (langchain vs pi adapter) and `OPENWIKI_ORCHESTRATOR` (fork-led vs workflow-led) are orthogonal switches; the matrix default is {langchain→pi, fork-led} until #25, {pi, fork-led} after #25, {pi, workflow-led} only after the B段 gate.

B段 gate evidence (all required, mirroring #22's evidence bar):

1. Full UAT-2 gate run in B段 mode completes: all levels reduced, publication succeeds, dot-path web visit works (per #27), chat Q&A smoke answers over compiled output.
2. Ledger-verified equivalence: chunk/page counts and every `reduction_nodes` row digest-verified; `salvaged` count == 0 and `truncated` count ≤ small bound (stability bar — matches "stability first").
3. Quality vs A段 baseline on the same gate manifest: page count within tolerance of A段's run (2.32× compression in smoke as reference), benchmark compare vs terra reduce-0 per #14 thresholds.
4. Latency: full gate ≤ 3.5h (locked UAT-2 acceptable window) at 2 lanes.
5. Resume proven: at least one mid-run kill + re-run with digest-verified reuse, and one synthetic `invalid_response` batch that flows through fork retry → adaptive split → children complete.

Rollback: flip `OPENWIKI_ORCHESTRATOR` back; stage files are orphaned garbage (never committed); no ledger migration needed because B段 never wrote the ledger.

## 6. Workflow script sketch (skeleton — reaction target, not production)

`scripts/b-reduce-level.mjs`, run via the pi workflow tool with `args` from the fork's meta.json. Constraint reminders in comments: no fs/imports/timers in the script; every I/O is an agent; ≤32 agent calls; concurrency 2.

```js
export const meta = {
  name: "openwiki-b-reduce-level",
  description: "B段: execute one reduce level's pending batches (2-lane), reshape into fork schema, barrier",
  phases: [
    { title: "Plan", detail: "planner agent lists pending batches from staging (skips staged results)" },
    { title: "Reduce", detail: "parallel batch agents (lanes=2): model output -> raw markdown -> reshape -> result files" },
    { title: "Barrier", detail: "verify level completeness, write level-N.done or failure report" },
  ],
};

// Structured contracts between script and agents (agents do all fs/crypto work)
const WORKLIST = {
  type: "object",
  properties: {
    level: { type: "number" },
    pending: {
      type: "array",
      items: {
        type: "object",
        properties: {
          batchId: { type: "string" },          // e.g. "0-1"
          inputPath: { type: "string" },        // staging/<jobKey>/inputs/0-1.request.json
          metaPath: { type: "string" },
          artifactCount: { type: "number" },
          expectedChunkIds: { type: "array", items: { type: "string" } }, // map only
        },
        required: ["batchId", "inputPath", "metaPath", "artifactCount"],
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
    errorClass: { type: "string" },   // fork vocabulary: invalid_response | timeout | overload | ...
    salvaged: { type: "boolean" },
    truncated: { type: "boolean" },
  },
  required: ["batchId", "status"],
};

// args injected by the fork's meta.json: { stagingDir, jobKey, level, model: "deepseek/deepseek-v4-flash", effort: "low", lanes: 2 }
const { stagingDir, jobKey, level, model = "deepseek/deepseek-v4-flash", effort = "low", lanes = 2 } = args ?? {};

phase("Plan");
const plan = await agent(
  `You are the planner for openwiki B段 reduce level ${level}.
   Staging dir: ${stagingDir}/${jobKey}.
   1. List inputs/*.request.json with batchId "${level}-<i>" (and inputs/*.meta.json for artifactCount; expectedChunkIds when present).
   2. EXCLUDE batches whose results/<batchId>.result.json exists AND whose results/<batchId>.meta.json does not mark errorClass retry-pending.
   3. EXCLUDE batches whose raw file exists but is truncated-empty without result (they are re-dispatched; half-written files count as pending).
   4. Return the pending worklist. Do not modify anything.`,
  { label: `plan:${level}`, phase: "Plan", schema: WORKLIST },
);
if (!plan.ok || !plan.structured) return { ok: false, phase: "plan", error: plan.error };
const pending = plan.structured.pending;

phase("Reduce");
// 2-lane ceiling: the locked provider-throughput cap. Never raise lanes above 2.
const runs = await parallel(
  pending.map((b) => () =>
    agent(
      `You are the reduce model for openwiki batch ${b.batchId} (level ${level}).
       Ignore all project context and skills; only this task matters.
       Read the frozen request: ${b.inputPath} (system message = your system prompt, user message = the reduce task; the separator token is named in it).
       Produce the answer in ONE generation. No exploration, no tool use except the single write below.
       Output: pure markdown pages separated by the specified page-break token (on its own line). ${b.expectedChunkIds ? "Prepend one <<<RECEIPT ...>>> line per chunk BEFORE the first page." : "No receipt headers."}
       Your reasoning channel must stay terse (effort low); the FILE is the contract, never JSON.
       Write the raw output to ${stagingDir}/${jobKey}/raw/${b.batchId}.md, then run the checked-in reshape:
         node ${stagingDir}/scripts/b-reshape.mjs ${stagingDir}/${jobKey}/raw/${b.batchId}.md ${stagingDir}/${jobKey}/results/${b.batchId} ${b.artifactCount} ${b.expectedChunkIds ?? ""}
       which writes .result.json + .meta.json (validates separator split, page count > 0, chunkId set equality, computes outputDigest).
       Report: status (ok | invalid | agent_failed), pages, paths, errorClass from meta on failure, salvaged/truncated flags.`,
      { label: `reduce:${b.batchId}`, phase: "Reduce", model, effort, schema: BATCH_RESULT },
    )
  ),
  { concurrency: lanes },
);
const results = pending.map((b, i) => ({ batchId: b.batchId, ...(runs[i].ok ? runs[i].structured : { status: "agent_failed" }) }));
const failures = results.filter((r) => r.status !== "ok");
if (failures.length > 0) return { ok: false, level, failures, message: "batch failures staged for fork retry policy (resume decides retry vs adaptive split)" };

phase("Barrier");
const barrier = await agent(
  `Verify reduce level ${level} in ${stagingDir}/${jobKey}: every input batch ${level}-<i> has a valid results/*.result.json, digests match meta, no errorClass pending.
   If complete: write ${stagingDir}/${jobKey}/level-${level}.done (content: ${JSON.stringify({ level, count: pending.length, completedAt: "now" })}).
   Else: write ${stagingDir}/${jobKey}/level-${level}.failure listing missing batches. Reply with the verdict.`,
  { label: `barrier:${level}`, phase: "Barrier" },
);

return {
  ok: true,
  level,
  staged: results.map((r) => r.batchId),
  failures,
  barrier: barrier.ok ? barrier.output : barrier.error,
  next: `fork resume: openwiki compile --resume --orchestrator pi-b (ingests level-${level} results, advances, emits level-${level + 1} inputs)`,
};
```

Budget check (≤ 32 agent calls): 1 planner + `pending.length` batch agents + 1 barrier ≤ 32 → max 30 pending batches per run; the fork emits ≤ 30 batch inputs per level anyway (planner limits: 24 artifacts / 192KB / 96K-token per batch; the UAT-2 gate produces ≤ ~3). If a level ever exceeds 30 batches, the fork splits the emission into two sub-levels (same batch ids, two workflow runs before the barrier).

Alternatives deliberately rejected in this sketch: separate reshape agents (halves batch capacity for no gain — the batch agent runs the same checked-in script); script-side reshape (impossible: no fs, and digests need real crypto); lanes > 2 (locked ceiling).

## 7. Open questions for the human

1. **Split authority** — fork-keeps-authority (§3.3) is recommended. Accept, or do you want the workflow to own the split decision (requires ledger write handoff, weaker stability)?
2. **Fork B段 entry point** — new `--orchestrator pi-b` mode reusing `reduceArtifacts` internals vs a separate driver that imports `processBatch`-equivalent logic. First option recommended (no fork-internal duplication).
3. **Map in B段 scope for the gate?** — recommended: no (reduce only, per #14 "Playground = reduce level 1"); receipts contract already specced for the follow-up.
4. **Salvage acceptance** — thinking-draft salvage is heuristic; OK as last resort with `salvaged` flag, or should it be a hard `invalid_response` (retry) instead?
5. **Deadline granularity** — 45 min per batch measured fork-side at resume; acceptable, or do you want a liveness check (planner marks stale raw files as timeout mid-run) — costs one extra planner pass per run.
6. **Stage dir location** — `.openwiki/b-reduce/<jobKey>/` gitignored under the snapshot working dir; or prefer `/tmp`-style outside the repo (loses portability across the fork's snapshot lifecycle)?

## References

- #14 locked constraints; #24 delimiter-contract + TS-reshape direction (user-confirmed); #17 flash timeout root cause (effort low + 45 min); #19 RPC decision (pool=2, schema bridge); #21/#29 A段 adapter; #22 UAT-2 smoke PASS; #25 UAT-2 gate; #27 visit dot-path acceptance.
- Research: `docs/research/2026-08-16-pi-integration-modes.md` (research/pi-integration-modes), `docs/research/2026-08-16-flash-timeout-rootcause.md` (research/flash-timeout-rootcause).
- Fork internals (read-only): `src/local-markdown/internal/reduction.ts` (levels 0-11, batch ids, deterministic nodeId, per-level barrier via advanceReductionJob), `retry.ts` (errorClass vocabulary, adaptive triggers), `ledger.ts` (ReductionNode/Job shapes, commit/advance/invalidate), `planner.ts` (limits: 24 artifacts / 192KB / 96K-token per reduce batch), `types.ts` (`LocalMarkdownModelAdapter.compileShard/reduce`, `reduceMaxConcurrency`).
- UAT harness (2-lane precedent + frozen-input pattern): `.scratch/reduce-compare-1-30-20260815/run-pi-rpc.mjs`, `run-kimi-acp.mjs`, `source/inputs/`.
- pi workflow tool mechanics: orchestration script in restricted JS child (no imports/fs/network/timers), `agent()` fan-out with per-agent model/effort override, `parallel()` global cap 4, ≤32 agent calls/run, child tool timeout 3 min.
