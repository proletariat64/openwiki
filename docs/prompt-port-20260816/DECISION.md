# Flash reduce-prompt port — decision (#20)

**Winner: `candidates/reduce-codex-sol.md`** (author: gpt-5.6-sol), picked
2026-08-16. Benchmark on frozen reduce-1 batch 1-30 (99KB, deepseek-v4-flash,
thinking=medium):

| candidate | elapsed | pages | ratio | CJK | cross-refs | dup | faithfulness |
|---|---|---|---|---|---|---|---|
| **codex-sol** | 10.5min | 11 | 30.6% | 65.6% | 1 explicit | 0.0% | PASS |
| main-inherit | 7.8min | 9 | 31.5% | 62.1% | 0 | 0.0% | PASS |
| deepseek-pro | 2.1min | 0 | — | — | — | — | FAILED (zero text bytes; full draft stranded in thinking channel) |

Design intent (user): reduce exists for cross-chunk discovery and connection —
not transcription (~99% ratio = copy = failure), not over-compression (terra
19% risks fact loss). codex-sol is the only candidate with explicit page-to-page
linkage.

Map prompt: ports UNCHANGED (10/10 receipt discipline on smoke-10, 2min), plus
the locked Chinese-output line.

Design rule recorded: never put heavy planning/outlining instructions in a
flash prompt — the model drafts the whole answer in the thinking channel and
may emit zero text (the #17 pathology, terminal form).

A段 stays pure prompt-driven JSON schema bridge. The delimiter-contract +
TS/workflow reshape (model writes raw markdown, TS wraps into schema) is
deferred to B段 (inside pi, blackbox) — see #24.
