# Reduce prompt benchmark — flash port, batch 1-30

Test run 2026-08-16. Frozen input: `e0-baseline/inputs/1-30.request.json` (99,152 bytes total; artifacts JSON 81,750 bytes, 13 artifacts, paths compiled/level-0-0-{107,108,109,110}-*.md). Runner: `node run-pi-rpc-v2.mjs <ws> deepseek-v4-flash 45 medium 1-30.request.json reduce`. Runs sequential, one at a time. Baselines for context: terra 19.45% / 4 pages; E0 (current) 99.4% / 8 pages / 0% CJK; E1 (+中文行) 30.9% / 8 pages / 68% CJK.

## Table

| candidate | elapsed s | pages | out bytes | ratio % (out/99152) | CJK % | explicit cross-ref lines | pages w/ tables (rows) | dup shingle % (40-char) | verdict |
|---|---|---|---|---|---|---|---|---|---|
| codex-sol | 631 | 11 | 30,309 | 30.6 | 65.6 | 1 | 9 (94) | 0.0 | OK |
| main-inherit | 469 | 9 | 31,231 | 31.5 | 62.1 | 0 | 8 (113) | 0.0 | OK |
| deepseek-pro | 127* | 0 delivered | — | — | — | — | — | — | FAILED* |

*deepseek-pro: runner threw `Pi response did not contain a JSON object` in `extractJson` — assistant message ended with `content_types: ["thinking"]`, zero text bytes (elapsed = prompt→settle from protocol log). No outputs/1-30.response.json, no timing.json written.

## Per-candidate notes

### codex-sol (reduce-codex-sol.md)
- Linkage: 1 explicit page cross-reference — p2 "核算与对账的类型和账户体系见「核算与对账」。" (pointer to accounting page). 15 further `→`-marked lines are intra-page flow arrows (e.g. 发卡订单金额→发卡清算金额→收单清算金额→收单订单金额), not page links. 5 of 11 pages draw on 11-12 of 13 artifacts; median 11; only p9 (天猫国际迁移) is single-source (artifact 3) — justified, distinct topic.
- Aggregation (sample-checked 3): p4 FX table merging concepts + HA/CA/TA advice labels from multiple artifacts; p2 settlement-direction table (应付方向结算/延迟结算 rows); p6 payment-products table (Card/VA/Bpay rows across artifacts 4/9/10). 94 table rows over 9 pages.
- Duplication: 0.0% 40-char shingle overlap across pages.
- Faithfulness: fact 1 "俄罗斯买家 RUB 信用卡 + ALIPAYSG 承担发卡与收单 + DF (RUB→USD)" — PASS (verbatim in frozen input). Fact 2 "支付 100、退款 20 → 净结算 80" (payable-direction settlement) — PASS (verbatim: "A payment of 100 and refund of 20 become a net settlement of 80"); delayed-settlement 02:00-next-working-day claim — PASS (input: "instrument is sent at 02:00 on the next working day after clearing-file delivery").
- Runner: no errors. Elapsed 631 s (model warm-up variance; longest of the three valid spans).

### main-inherit (reduce-main-inherit.md)
- Linkage: 0 explicit cross-page reference phrases; 2 title-stem overlaps ("流动性管理" in p0, "资金方案" in p8) verified as coincidental capability-list/term reuse, not pointers. Linkage relies on topical grouping, not named references.
- Aggregation: every page merges ≥9 artifacts; 8 of 9 pages merge 10-12. Tables: 113 rows over 8 pages (densest row count). Sample-checked: p3 payment lifecycle table (交易前/中/后 stages) + CCY1 role table; p2 settlement table; p4 FX concepts table.
- Duplication: 0.0%.
- Faithfulness: same two facts as codex-sol both PASS (RUB/USD ALIPAYSG example verbatim; 100/20→80 net settlement verbatim; 02:00 delayed-settlement claim matches input).
- Runner: no errors. Fastest valid run (469 s).

### deepseek-pro (reduce-deepseek-pro.md)
- Failure mode: model drafted its complete answer (9 pages, 30,759 B, 31.0% ratio, 65.7% CJK) entirely inside the reasoning channel (31,993 thinking bytes, `thinking_start`→`thinking_end` 126 s), then emitted no final text. Runner reads `get_last_assistant_text` only → empty → extractJson threw → run FAILED, no response/timing files.
- The trapped draft is not recoverable by the runner as written (no output file produced). Draft profile matches the other two candidates (9 pages / 31.0% / 65.7% CJK), suggesting output quality would have been on par, but it is unscorable on delivered output.
- Hypothesis (unverified, for prompt authors): the template's "write the final pages directly — do not narrate, outline, or plan first" (plus system "write the final pages directly") interacts with deepseek-v4-flash's reasoning channel such that the final JSON went into thinking; only this candidate failed this way.

## Observed ranking by design intent (cross-chunk synthesis, not transcription)

1. codex-sol — 30.6% ratio, 65.6% CJK, heavy per-page multi-artifact merging (11-12/13), 94 table rows, and the only run with an explicit page-to-page cross-reference; best realized "connect facts that lived apart".
2. main-inherit — statistically equal synthesis (31.5%, 62.1% CJK, 9-12 artifacts/page, 113 table rows) with faster runtime, but zero explicit cross-page pointers; cleaner 9-page structure.
3. deepseek-pro — FAILED at delivery (answer trapped in thinking channel); draft metrics (31.0%, 65.7%, 9 pages) imply parity with #1/#2 if emitted, but it produced no usable output, so it cannot rank above them.

Both valid candidates hit the intended synthesis band (~31% vs E0's 99.4% transcription and terra's 19.45% over-compression), full Chinese output (vs E0's 0% CJK), and zero cross-page duplication.
