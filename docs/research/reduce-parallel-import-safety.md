# Checkpoint-safe export and import for four independent Reduce batches

Date: 2026-08-14  
Source baseline: commit `4bb43a3`  
Decision ticket: [Prove checkpoint-safe export and import for four independent Reduce batches](https://github.com/proletariat64/openwiki/issues/9)  
Governing spec: [Persist and resume Local Markdown Reduce batches](https://github.com/proletariat64/openwiki/issues/7)

## Decision

A one-wave experiment for base batches `0-127` through `0-130` can be made checkpoint-safe without changing production source, provided the standalone coordinator follows this protocol:

1. acquire and retain the source's existing `run.lock` for the whole export, worker wave, and import;
2. freeze one active level-0 job and reconstruct those four base inputs from its exact `current_input_json` and stored limits;
3. let four workers use the same provider, model, prompt, snapshot, limits, batch labels, retry policy, and provenance overwrite, but write only isolated scratch state and signed/digested result packages;
4. treat a base batch as successful only when its complete adaptive split tree is present and valid;
5. import every valid successful tree, and no row from an unsuccessful tree, in one SQLite transaction; and
6. insert only immutable `reduction_nodes` facts. The importer must not update `reduction_jobs`, advance the current level, construct a frontier, publish, or finish a run.

This preserves the existing resume behavior: imported nodes are reused, while a failed or absent base tree remains missing and is retried by the normal sequential Reducer. The current code does not itself expose a package-import API, so the rehearsal must prove that the standalone script's mirrored canonicalization and validation are byte-for-byte compatible before it is allowed near the paused ledger.

No live UAT root, ledger, lock, process, or provider was accessed for this research.

## Why the protocol is compatible

The production Reducer has two distinct identities:

- The job scope is `snapshotId + compatibilityKey + planId + reduce-checkpoint-v1`; the compatibility key itself binds provider, model, prompt version, and planner version ([`ledger.ts:296-308`](../../src/local-markdown/internal/ledger.ts#L296), [`reduction.ts:267-289`](../../src/local-markdown/internal/reduction.ts#L267), Issue 7 §§5.1-5.3).
- A node ID additionally binds the level, provider-visible `batchId`, and ordered hashes of the exact canonical input artifacts ([`reduction.ts:198-226`](../../src/local-markdown/internal/reduction.ts#L198), [`reduction-identity.test.ts:34-65`](../../test/local-markdown/reduction-identity.test.ts#L34)).

Consequently, independently obtained output is reusable only if it is attached to the exact already-frozen job and the exact deterministic base/lineage node. A plausible-looking Markdown result is not enough.

The normal loop reconstructs base labels as `${level}-${index}`, walks stored split lineage, reuses valid complete nodes, and calls the provider only for a missing node ([`reduction.ts:292-523`](../../src/local-markdown/internal/reduction.ts#L292), [`reduction.ts:588-653`](../../src/local-markdown/internal/reduction.ts#L588)). This is why importing terminal node facts is sufficient and why no queue, lease, or durable running state is needed.

## Immutable export scope

The coordinator must acquire the same per-source directory lock used by `compileLocalMarkdown`; lock-directory creation is the atomic exclusion operation ([`compiler.ts:132-146`](../../src/local-markdown/internal/compiler.ts#L132), [`compiler.ts:640-643`](../../src/local-markdown/internal/compiler.ts#L640), [`run-lock.ts:8-49`](../../src/local-markdown/internal/run-lock.ts#L8)). It must retain that lock until the import transaction commits or the experiment is abandoned. Merely observing that `run.lock` is absent and then opening SQLite leaves a race with an ordinary resume.

Under the held lock, export one immutable anchor containing the exact live `reduction_jobs` values:

- `job_key`, `snapshot_id`, `compatibility_key`, `plan_id`, `checkpoint_version`;
- `limits_json`;
- `initial_input_json` and `initial_input_digest`;
- `current_level`, `current_input_json`, and `current_input_digest`;
- `status`, `final_frontier_json`, and `final_frontier_digest`; and
- a SHA-256 digest of the canonical anchor.

For this ticket the exporter must require `status = active`, `current_level = 0`, and no final frontier. It must abort rather than reinterpret `0-127` through `0-130` if the job is at another level. Existing job reopen logic already treats disagreement in scope, limits, or initial input as checkpoint corruption ([`ledger.ts:668-747`](../../src/local-markdown/internal/ledger.ts#L668), [`ledger.ts:1406-1431`](../../src/local-markdown/internal/ledger.ts#L1406)).

Using the production partition rules and frozen limits, reconstruct all level-0 base batches from `current_input_json`, then select indexes 127, 128, 129, and 130. For each selected batch, export:

- exact `batchId` (`0-127` through `0-130`);
- exact ordered canonical `input_json` and SHA-256 `input_digest`;
- the recomputed root `node_id`; and
- the common job anchor digest.

The exporter must verify each selected root is pending: no conflicting row may exist by either `(job_key, node_id)` or `(job_key, level, batch_id)`. The schema deliberately enforces both identities ([`ledger.ts:1734-1753`](../../src/local-markdown/internal/ledger.ts#L1734)). An exact pre-existing tree means the wave is stale or already imported and should be reported rather than rerun silently.

## Worker result package

Each worker receives one immutable base package and invokes the same model adapter with the frozen `snapshotId`, level `0`, exact base/lineage `batchId`, exact input artifacts, and `signal: undefined`. It must retain the current adaptive policy: a qualifying multi-artifact outcome is split at `ceil(n/2)`, children are suffixed `.0` and `.1`, and nested splits repeat deterministically ([`reduction.ts:415-500`](../../src/local-markdown/internal/reduction.ts#L415), [`retry.ts:149-199`](../../src/local-markdown/internal/retry.ts#L149), Issue 7 §§4, 5.5, 6, and 11).

The package has two classes of data:

- **Importable facts:** a parent-first ordered list of complete/split node rows for one fully successful base tree.
- **Experiment-only telemetry:** worker status, start/end/duration, provider attempts, normalized failure class/detail, and package digest. Telemetry and failed attempts never become live checkpoint rows.

Every importable row carries all schema fields:

| Common                                                                                                                                       | Complete only                                                   | Split only                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| `job_key`, `node_id`, `level`, `batch_id`, `input_json`, `input_digest`, `kind`, `attempt_count`, nullable `producer_run_id`, `completed_at` | non-empty `output_json`, `output_digest`; split fields are null | `split_trigger`, `children_json`; output fields are null |

These are the fields represented by `ReductionNode` and the two-table schema ([`ledger.ts:130-155`](../../src/local-markdown/internal/ledger.ts#L130), [`ledger.ts:1696-1753`](../../src/local-markdown/internal/ledger.ts#L1696)). `producer_run_id` is diagnostic and has no foreign key (Issue 7 §7), but it and `attempt_count` are still part of the production recommit-equivalence check ([`ledger.ts:1573-1589`](../../src/local-markdown/internal/ledger.ts#L1573)). The package therefore preserves them rather than inventing replacements during import.

## Whole-tree success rule

A package is successful only when all of these checks pass recursively:

1. Its root exactly matches the exported base input, label, level, job, and recomputed node ID.
2. A `complete` node has a non-empty canonical output array and no split fields.
3. A `split` node has no output fields, has an allowed trigger, and has exactly two canonical non-empty child descriptors.
4. Child labels are exactly `parent.0` and `parent.1`; their inputs are exact ceil/floor halves whose concatenation is the parent input; each child input digest and node ID recomputes exactly.
5. Every referenced child row is present and recursively valid; every leaf is complete.
6. No package row is orphaned, duplicated by ID or label, outside level 0, or outside that base root.

Production validates the mutually exclusive complete/split shapes, trigger, two-child shape, and deterministic half membership ([`ledger.ts:1445-1571`](../../src/local-markdown/internal/ledger.ts#L1445)). It also persists the split parent before invoking either child, so resume never sees an ambiguous active parent and child set ([`reduction.ts:454-500`](../../src/local-markdown/internal/reduction.ts#L454); the behavior is exercised in [`reduction-checkpoint.test.ts:195-238`](../../test/local-markdown/reduction-checkpoint.test.ts#L195)).

If any descendant fails, the entire base package is unsuccessful. Even if its scratch state contains a split parent or one successful child, none of that tree is imported in this experiment. The failure remains in the external experiment report and the corresponding live base node remains absent.

## Artifact, output, and provenance validation

The importer must distrust worker JSON and independently repeat the production read-path checks:

- parse every input/output as a non-empty array;
- require each artifact to have a safe relative `.md` path (no absolute path, NUL, or `..`), string content, and valid source references;
- canonicalize source references by `chunkId`, with last-value deduplication and ascending `chunkId` order;
- recompute each artifact hash, ordered node ID, canonical JSON, input digest, and output digest;
- for every complete node, compute the sorted/deduplicated union of the node input's source references and require every output artifact to carry that exact union; and
- validate every split descriptor and descendant using the same rules.

These rules are implemented by artifact validation/canonicalization, safe-path checks, provenance merge, and stored-node reuse validation in [`reduction.ts:27-165`](../../src/local-markdown/internal/reduction.ts#L27) and [`reduction.ts:292-413`](../../src/local-markdown/internal/reduction.ts#L292). Existing tests deliberately tamper input JSON/digest, output/sourceRefs, split membership, batch label, and node ID and require fail-closed behavior ([`reduction-checkpoint.test.ts:644-735`](../../test/local-markdown/reduction-checkpoint.test.ts#L644)).

## One-transaction partial-success import

"Partial success" means the selected set may contain one to four fully successful base trees; it does **not** mean importing a partial tree.

After all workers stop, and while still holding `run.lock`, the coordinator must:

1. classify the four packages; stop scheduling further work after any failure, but retain every already completed success;
2. fully validate all successful packages outside the live database;
3. open the live ledger, start one immediate SQLite transaction, and re-read the job anchor;
4. require the live job row and anchor digest to match the export exactly, including `active`, level 0, and unchanged current input/digest;
5. recheck node-ID and `(job_key, level, batch_id)` collisions for every row;
6. insert all rows of all successful trees parent-first; and
7. commit once.

If any package, precondition, collision, constraint, or insert fails, roll back the transaction and import none of the successful set. Never use `INSERT OR REPLACE`, broad `INSERT OR IGNORE`, or per-worker commits. An idempotent retry may accept a pre-existing row only when all fields used by the production `sameReductionNode` comparison match exactly; a disagreement is corruption, not a winner-selection rule ([`ledger.ts:750-818`](../../src/local-markdown/internal/ledger.ts#L750)).

The import receipt should record the export anchor digest, four base labels/root IDs, each package digest/status, exact inserted node IDs, transaction start/finish, and final SQLite `quick_check`/foreign-key result. It must contain no prompt, source content, credentials, or authorization headers.

## Rollback

There are two rollback layers:

- **Before commit:** SQLite transaction rollback is authoritative and leaves the live checkpoint byte-for-byte unchanged.
- **After commit but before normal resume:** retain an import manifest with the exact inserted node IDs. Under the same source lock, after verifying the job remains active at the unchanged level/input and no later node depends on the imports, one transaction may delete exactly those inserted rows. If normal Reduce has resumed, the barrier/job changed, or downstream nodes exist, selective deletion is unsafe; stop and restore only from a previously verified SQLite online backup and its matching state rollback set, following Issue 7 §18.3.

The rehearsal should always create and verify an online backup before the first live import. Raw copying of `ledger.sqlite`, WAL, or SHM files is not an acceptable rollback mechanism (Issue 7 §§18.1 and 18.3).

## Why workers must never write the live database

Four live writers would destroy the safety argument:

- the current ledger has no claim/lease/running-node protocol for Reduce; it stores only terminal facts (Issue 7 §§7 and 9.2);
- separate transactions could leave a subset of worker trees committed after a coordinator failure;
- workers could race on the unique node/label identities and on the active-level precondition;
- any worker capable of calling `advanceReductionJob` could cross the level barrier before all base batches are resolved; and
- workers would hold or bypass the source lock inconsistently, allowing an ordinary compiler resume to interleave.

Scratch ledgers or package files isolate provider execution from production state. Only the coordinator owns the live lock and the single import transaction.

## Why the importer must not advance the level barrier

The four targets are only a subset of level 0. The production barrier is valid only after **every** active leaf at the current level is complete. It validates the full ordered frontier, verifies that its concatenated outputs exactly form the next input, then changes `current_level/current_input_json/current_input_digest` in the same transaction ([`ledger.ts:820-950`](../../src/local-markdown/internal/ledger.ts#L820), [`ledger.ts:1592-1668`](../../src/local-markdown/internal/ledger.ts#L1592), Issue 7 §§6.7 and 9.3).

Advancing after four successes would omit pending batches, reorder level output, and cause ordinary resume to reconstruct a different history. Conversely, imported node rows alone are safe: the normal reducer scans the deterministic level-0 partition, reuses each valid imported complete/split tree, executes missing batches in order, and performs the barrier itself only when the whole level is complete. The existing barrier-gap test proves that completed split leaves can be reused and the barrier completed later with zero provider replay ([`reduction-checkpoint.test.ts:556-638`](../../test/local-markdown/reduction-checkpoint.test.ts#L556)).

## Rehearsal gates before live use

The standalone script is acceptable for a copied-state rehearsal only if it proves:

- the four exported roots are exactly `0-127` through `0-130` from the frozen level-0 partition;
- one each of complete, split-complete, failed, and tampered-package fixtures behaves as specified;
- failed/incomplete trees contribute zero rows;
- a mixed-success wave commits all and only whole successful trees in one transaction;
- an injected insert failure rolls back the entire success set;
- the job row is byte-for-byte unchanged by import;
- reopening the normal reducer reuses imported nodes and calls only failed/missing base batches;
- the normal reducer, not the importer, later advances the barrier; and
- the script refuses to run without exclusive source lock ownership or when the anchor changes.

Issue 7 intentionally keeps production Reduce sequential and has no worker/import seam (§§6.14, 17.3.8, and 20). Therefore source inspection establishes the required invariants, but copied-state rehearsal is the empirical gate that establishes the standalone script implements them correctly.

The primary-source contract tests passed on the same `4bb43a3` baseline: `reduction-identity`, `reduction-ledger`, and `reduction-checkpoint` (3 files, 25 tests). They use temporary roots and fake adapters; no live provider or UAT path is involved.

## Scope impact

No new Wayfinder decision is required. The newly concrete work—package format, copied-state rehearsal, atomic importer, and experiment evidence—is already covered by [Rehearse the standalone four-worker runner and atomic importer](https://github.com/proletariat64/openwiki/issues/12) and [Define evidence for the one-wave four-way Reduce experiment](https://github.com/proletariat64/openwiki/issues/13). There is no additional fog from this investigation.
