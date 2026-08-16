# Pi integration modes: RPC subprocess vs headless one-shot vs in-process SDK

Date: 2026-08-16
Source baseline: commit `87fd64a` (`fix/large-local-corpus-ingestion`)
Research ticket: [pi 三种接入方式稳定性事实 (RPC / headless / SDK AgentSession)](https://github.com/proletariat64/openwiki/issues/15)
Parent map: [Wayfinder decision map](https://github.com/proletariat64/openwiki/issues/14)
Scope: facts only. The mode DECISION is HITL ticket [#19](https://github.com/proletariat64/openwiki/issues/19) and is not made here.

Workload being sized: ~5,000 map-chunk calls + 220+ reduce-batch calls per large-corpus run. Current production path is LangChain `withStructuredOutput(zodSchema)` (`src/local-markdown/model-adapter.ts:106-109`) with a 20-minute per-call timeout (`MODEL_CALL_TIMEOUT_MS`, `model-adapter.ts:11`).

## Sources

- pi docs (installed `@earendil-works/pi-coding-agent`): `docs/rpc.md`, `docs/sdk.md`, `docs/usage.md`, `docs/json.md`
- UAT harness: `.scratch/reduce-compare-1-30-20260815/run-pi-rpc.mjs`
- UAT logs: `.scratch/reduce-compare-1-30-20260815/pi-deepseek-v4-pro/logs/pi-rpc.jsonl` (success, 7m48s) and `pi-deepseek-v4-flash/logs/pi-rpc.jsonl` (harness-timeout kill; root cause is ticket #17, out of scope here)
- Headless launcher precedent: `/tmp/run-clean-pi.sh`

## Comparison table

| Axis | 1. Long-lived `pi --mode rpc` | 2. Headless `pi -p` per call | 3. In-process SDK `AgentSession` |
|---|---|---|---|
| Process isolation | One child process; host survives pi crash; in-flight call lost on crash | Fresh OS process per call — strongest isolation; a crash/hang is scoped to exactly one call | None — pi shares the host Node process; a pi hang/fault is the host's hang/fault |
| Session isolation | `new_session` command resets conversation in the same warm process; `--no-session` disables persistence | Trivially fresh per call (new process); `--no-session` skips persistence | `runtime.newSession()` replaces the session, or create a fresh `createAgentSession({ sessionManager: SessionManager.inMemory() })` per call |
| Context-reset semantics | `new_session` response carries `data.cancelled` (an extension can veto); messages/history dropped, model+auth+resources stay loaded | N/A (no carryover possible) | After `newSession()` `runtime.session` changes identity; event subscriptions must be re-attached; `bindExtensions()` must be re-called if extensions are used |
| Structured output | No response-schema field. Schema bridge (proven in UAT): append JSON contract to the prompt, `get_last_assistant_text`, strip ```` ``` ```` fences, fallback-slice first `{` to last `}`, `JSON.parse`, validate (zod-equivalent manual checks in harness) | Same bridge: parse stdout text, validate with zod. `--mode json` variant exposes full event stream if needed | Same bridge: `await session.prompt(...)` resolves at run end; read last assistant message from `session.messages`, validate with zod. No schema field in `PromptOptions` either |
| Completion signal | Command response = acceptance only. Wait for `agent_settled` event (`agent_end` can be followed by auto-retry, compaction retry, or queued continuations) | Process exit (code 0) + stdout text | `session.prompt()` promise resolution |
| Abort / timeout | `abort` command; `abort_retry` for retry loops; `set_auto_retry` toggles transient-error retry. No built-in per-call deadline — harness enforced its own 20-min timer + SIGTERM | Host kills the child (SIGTERM/SIGKILL); no abort channel mid-call | `session.abort()`; `AbortSignal` on ModelRuntime ops; host owns all deadlines (docs are explicit: SDK apps own deadline policy) |
| Throughput (5,220 calls) | One startup total; must continuously drain stdout (42,742 `message_update` events / 12.2 MB JSONL for ONE reduce batch in UAT) — backpressure blocks pi if undrained | 5,220 × full process startup (spawn, resource discovery, auth/model resolution). Observed spawn-to-first-RPC-response ≈ 0.65 s; print-mode startup is the same order | No spawn, no JSONL (de)serialization of the event stream — lowest per-call overhead; events are in-process callbacks |
| Concurrency model | One prompt at a time per process (`prompt` during streaming errors unless `streamingBehavior: steer/followUp`); pool = N child processes | Naturally parallel — one process per in-flight call | One streaming run per session; parallel = multiple sessions/runtimes in one process |

## Per-mode facts

### 1. Long-lived `pi --mode rpc`

Protocol (`docs/rpc.md`):

- JSONL over stdin/stdout, LF-only framing. Node `readline` is **not** protocol-compliant (it also splits on U+2028/U+2029, valid inside JSON strings). Clients must split on `\n` and strip a trailing `\r`. The UAT harness implements this correctly with a manual buffer scan.
- Commands accept an optional `id`; matching `type:"response"` carries the same `id`. `success:true` on `prompt` means accepted/queued, not finished.
- Events stream asynchronously: `agent_start`, `turn_start/end`, `message_start/update/end`, `tool_execution_*`, `auto_retry_start/end` (transient overloaded/rate-limit/5xx), `compaction_*`, `agent_end`, `agent_settled`.
- `message_update` is delta-only (no cumulative snapshot); `message_end.message` is authoritative; `get_last_assistant_text` is the simplest result channel after `agent_settled`.
- Non-interactive modes skip the project-trust prompt; untrusted projects ignore project-local resources unless `--approve` or `defaultProjectTrust:"always"`.

Schema bridge (as actually run in `run-pi-rpc.mjs`):

```text
Appended to the user prompt:
"OpenWiki structured-output transport contract:
 The automatic runner supplies this response schema out-of-band. Pi RPC has no schema field.
 Return only valid JSON matching exactly: {"pages":[{"content":"string"}]}
 Do not add Markdown fences or commentary outside the JSON object."
```

Then: `get_last_assistant_text` → strip ```` ```json ```` fence if present → else slice first-`{`-to-last-`}` → `JSON.parse` → structural validation (non-empty `pages`, each `content` a non-empty string; in production this slot takes the existing `reduceResultSchema`/`mapResultSchema` zod validators). The harness records prompt hashes proving the system prompt was byte-exact and the only mutation was the appended bridge (`timing.json.promptParity`).

UAT evidence (deepseek, batch `1-30`, thinking `high`, context window 1M, maxTokens 384k):

- `deepseek-v4-pro`: 05:07:58 → 05:15:46 (468,390 ms ≈ 7m48s), exit clean. Event counts: 42,742 `message_update`, 2×`message_start`/`message_end`, 1×`turn_end`, `agent_end`, `agent_settled`. Protocol log 12.2 MB for a single call.
- `deepseek-v4-flash`: killed by the harness's own 20-min timer while still actively streaming `text_delta` events (last event 05:27:12.605, mid-sentence). No `agent_end`. Diagnosis belongs to ticket #17. Operational quirks visible here: (a) the stream was alive at kill time — no stall detector in the harness, only a wall clock; (b) the killed run shows `message_start`×2 but `message_end`×1, so consumers must tolerate incomplete event sequences on abort; (c) both runs produced zero stderr.
- Both runs: `get_state` round-trip ~0.65 s after spawn; verified provider/model before prompting (guard against silent model fallback).
- Failure modes handled by the harness: non-zero child exit rejects all pending requests and the settle promise; JSON parse failure of a line rejects the run; final-text parse failure throws "did not contain a JSON object".

### 2. Headless one-shot `pi -p`

From `docs/usage.md` / `docs/json.md`:

- `-p/--print`: print response, exit. Piped stdin is merged into the initial prompt (`cat README.md | pi -p "Summarize"`). `--mode json` emits the same event family as RPC as JSONL, first line a session header.
- Clean-room flags (proven in `/tmp/run-clean-pi.sh`): `--no-extensions --no-skills --no-prompt-templates --no-context-files --no-themes`, plus `--model provider/id` and `--system-prompt`. These bypass all discovery that could inject local behavior or block on trust.
- Isolation is per-call and total: no cross-call state, no long-lived process to poison, retry = spawn again. Cost is per-call startup (Node boot + resource load + auth/model resolution; the UAT RPC spawn needed ~0.65 s to answer `get_state`, and print mode pays the same order of cost plus session setup).
- Abort = signal the process. There is no mid-call abort channel; the only control is kill.
- Output hygiene: the final assistant text is on stdout; keep diagnostics on stderr and/or use `--mode json` and select `message_end`/`agent_end` records. No structured-output field exists here either — same prompt-bridge + zod pattern applies.
- No headless one-shot UAT was run for this workload (the clean-pi script was a smoke test only), so per-call startup overhead at 5,000-call scale is an estimate, not a measurement.

### 3. In-process SDK `AgentSession`

From `docs/sdk.md` (docs explicitly recommend this for Node apps: "SDK is preferred when you want type safety, you're in the same Node.js process, you need direct access to agent state, or you want to customize tools/extensions programmatically"):

- `createAgentSession({ model, modelRuntime, sessionManager, settingsManager, resourceLoader, tools, customTools })` → `{ session }`. `SessionManager.inMemory()` = no persistence. `SettingsManager.inMemory({ compaction, retry })` = no settings file I/O; retry policy (`retry: { enabled, maxRetries }`) is settable there.
- `await session.prompt(text, options)` resolves only after the full accepted run finishes including retries; `options.preflightResult(success)` distinguishes rejection-before-acceptance from in-run failures (which surface via events/messages). `prompt()` during streaming throws unless `streamingBehavior` is given — same one-at-a-time rule as RPC.
- Events via `session.subscribe(listener)` with full TypeScript types; same event taxonomy as RPC/json modes.
- Session reset: `createAgentSessionRuntime(...)` → `runtime.newSession()`. Caveats (all documented): `runtime.session` identity changes; re-subscribe listeners; re-call `bindExtensions()` when using extensions; replacement failure throws to the caller. Simplest reset for a batch pipeline is a fresh `createAgentSession` + `SessionManager.inMemory()` per call, or one session reused with `agent.state.messages` replaced.
- Model/auth: `ModelRuntime.create()` resolves auth from `auth.json`, env vars, or `setRuntimeApiKey` (runtime-only). `ModelRuntime.create({ allowModelNetwork, modelRefreshTimeoutMs })` bounds catalog refresh; `PI_OFFLINE` disables model network access — relevant for hermetic batch runs.
- Abort: `session.abort()`; `dispose()` for cleanup. All deadlines are host-owned.
- Failure modes unique to this mode: no process boundary (a native fault or event-loop stall in pi takes the host down); listener leaks if subscriptions are not dropped across `newSession()`; extension errors surface as `extension_error` events rather than process failures.
- Zero per-call IPC: no JSONL framing, no 12 MB event log on the wire — the 42k-event reduce stream becomes in-process callbacks the consumer can sample or ignore.

## Known cross-cutting facts

- No pi mode has an out-of-band structured-output/schema field. Every mode needs the same prompt-bridge + parse + zod-validate shim to replace LangChain `withStructuredOutput`. The bridge is proven end-to-end once (pro run) at the exact reduce payload size.
- Retry on transient provider errors is built into all modes (`auto_retry_*` events; `retry` settings). Neither UAT run emitted a retry event.
- Context-window pressure is a non-issue for single map/reduce calls (1M window vs. batch payloads), and `--no-tools`/fresh-session-per-call makes auto-compaction irrelevant if sessions are reset per call.
- The 20-min timeout in both the current adapter and the UAT harness is a policy carried by the host, not by pi — every mode requires the host to supply it.

## Open gaps (not blocking ticket #19)

- No measured per-call startup cost for `pi -p` at scale (5,000 × spawn); only the ~0.65 s RPC spawn-to-first-response data point exists.
- No multi-call longevity UAT for a long-lived RPC process (only single-call-per-process was exercised).
- SDK mode has no UAT at all in this repo.
