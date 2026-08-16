# Root cause: deepseek-v4-flash pi RPC timeout on reduce batch 1-30

Ticket: proletariat64/openwiki#17 (child of Wayfinder decision map #14)
Evidence: `/home/ubuntu/dev/dogopenwiki/.scratch/reduce-compare-1-30-20260815/`

## Verdict

The flash run was killed mid-stream by the runner's hard 20-minute timeout
(`run-pi-rpc.mjs`: `setTimeout(..., 20 * 60 * 1000)` -> `SIGTERM`). The model
never finished its response, so no `message_end`/`turn_end`/`agent_end` ever
arrived and no response artifact was written. Two compounding causes:

1. **Reasoning blow-up (primary).** Flash spent ~16 minutes (05:08:01 ->
   05:23:55) emitting 130,818 chars of `thinking_delta` before producing a
   single answer token. The thinking trace shows it drafting the *entire*
   multi-page output inside the reasoning block, then planning to re-emit it
   verbatim ("I'll copy the drafted text into strings, replacing each line
   break with \n ... Let's build"). It effectively generated the long answer
   twice.
2. **Slow flash decode (contributing).** Flash streamed 38848 deltas over
   1151s (~34 deltas/s, ~149k chars total) vs pro's 42742 deltas over 467s
   (~92 deltas/s, ~214k chars). Flash's chars/min was erratic (679-23k) with
   multi-second provider stalls (gaps up to ~22s) in minutes 2-6. At its
   observed text rate (~18k chars in 3.3 min), the remaining ~77k chars of
   answer needed ~14 more minutes; total projected ~33 min — far over the
   20-min cap.

Timeline (flash): prompt accepted 05:07:58.5 -> thinking-only stream until
05:23:55 -> JSON text starts, 18,212 chars emitted -> last delta 05:27:12.6 ->
log ends. No assistant `message_end`, no `turn_end`, no `agent_end`, empty
`outputs/`, no `timing.json`, empty `stderr`. Pro on the byte-identical input
(same sha256 `8226302c...`) finished cleanly: thinking 05:08:00 -> 05:15:46,
`agent_settled` at 05:15:46.9, 7m48s elapsed.

## Hypothesis scoreboard

| # | Hypothesis | Verdict | Evidence |
|---|-----------|---------|----------|
| (a) | Input size vs flash context window | KILLED | Identical 99,152-byte frozen request (sha256 match); both models report 1M context window; prompt accepted in <1s |
| (b) | Provider-side slowness/queueing | PARTIAL (contributing) | Flash decode ~3x slower than pro on same provider in the same wall-clock window, with 5-22s stream stalls; but pro was fast, so not a provider-wide outage — flash-serving-specific |
| (c) | Retry storm | KILLED | Exactly 1 `prompt` request, 1 `turn_start`, zero re-requests in 38,857 log lines |
| (d) | Schema-bridge rejection loop | KILLED | No completed output was ever produced to reject; single turn, no re-prompt |
| (e) | pi-side timeout config (20min) | CONFIRMED (proximate killer) | `run-pi-rpc.mjs` line 140: `setTimeout` -> `settleReject("Pi RPC run exceeded 20 minutes")` + `SIGTERM`; log truncates mid-`text_delta` with stream still active |
| (f) | Tool-call loop | KILLED | Runner spawns pi with `--no-tools`; zero tool events in the log |

Non-pi runners on the same batch for scale: terra-medium 2m26s, luna-high
4m22s, kimi-acp 8m05s, pi-deepseek-v4-pro 7m48s. All well under 20 min.

## Smallest change that would have made it complete

Raise the runner's hard timeout for slow-reasoning models (e.g. 20 -> 45 min
in `run-pi-rpc.mjs`). Flash was mid-answer and on track to finish in ~30-35
min.

Cheaper alternative (fixes the cause, not the budget): drop flash's thinking
level from `high` to `low` — the model's `thinkingLevelMap` supports `low`.
That eliminates the 16-minute draft-the-whole-answer-in-reasoning phase,
which is what actually burned the budget.
