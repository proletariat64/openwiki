# UAT-2 progressive sample manifests (ticket #18, Wayfinder #14 child)

Progressive sample sets for the large local corpus at `/home/ubuntu/docs/graphify-ready`
(4,588 markdown docs, ~109MB, mostly Chinese product/PRD docs).

## Files

- `smoke-10.manifest.json` — 10 docs, 10 chunks, 11,133 bytes total.
- `gate-34.manifest.json` — 34 docs, 42 chunks, 1,568,310 bytes total. Superset of smoke.

Each entry: `{relativePath, documentId, chunkCount, bytes}`. `relativePath` is relative to
the corpus root; `documentId`/`chunkCount` are cross-checked against the completed
full-corpus map run in the ledger
(`~/.openwiki/local-markdown/local-markdown-1/ledger.sqlite`, run
`fa091c8b-6563-4e21-abaf-b0442aa4b048`; all 16 recorded runs are byte-identical).
Every sampled path exists on disk with a byte-identical size, and every chunk is
≤ 65,536 bytes (`maxChunkBytes`).

## Stratification rationale

The corpus has 20 top-level strata (17 product-domain directories + 3 root-level files),
heavily skewed (`Planning-and-progress-of-key-projects` 1,341 docs … single-file strata).
Files with `..` in the basename (3 docs, e.g. `Updating...`) are excluded — known guard
issue, out of scope.

- **Smoke (10 docs):** one doc per each of the 10 largest strata; smallest 1-chunk doc
  ≥1KB in each stratum. 10 chunks total at ~5min/chunk keeps a full
  map→reduce→publish run well under 30min. Small docs only; no long PRDs here.
- **Gate (34 docs, superset of smoke):** smoke 10 + longest 1-chunk doc in each of the
  remaining 10 strata (all 20 strata covered) + 8 two-chunk docs and 6 long 1-chunk docs
  drawn round-robin from the largest strata. The 2-chunk docs are long Chinese PRDs
  (up to ~130KB each) that exercise chunking and reduce. Total 42 chunks ≈ 3.5h map at
  ~5min/chunk — inside the accepted 2–3.5h gate window.

## Materializing a sourceRoot (do NOT commit the trees)

```bash
CORPUS=/home/ubuntu/docs/graphify-ready
UAT2=/home/ubuntu/dev/dogopenwiki/.scratch/uat-2

# smoke-root
mkdir -p "$UAT2/smoke-root"
( cd "$CORPUS" && python3 -c '
import json
for d in json.load(open("'"$UAT2"'/smoke-10.manifest.json")): print(d["relativePath"])
' | rsync -R --files-from=- . "$UAT2/smoke-root/" )

# gate-root
mkdir -p "$UAT2/gate-root"
( cd "$CORPUS" && python3 -c '
import json
for d in json.load(open("'"$UAT2"'/gate-34.manifest.json")): print(d["relativePath"])
' | rsync -R --files-from=- . "$UAT2/gate-root/" )
```

`rsync -R --files-from=-` preserves the relative directory structure, so the materialized
tree is a valid `sourceRoot` for a compile run with the same relative paths as the full
corpus.

Note: paths contain non-ASCII (Chinese) characters and spaces — always pipe via
`--files-from` (NUL-safe if needed with `--from0`), never word-split shell expansion.
