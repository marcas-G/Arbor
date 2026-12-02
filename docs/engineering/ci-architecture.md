# CI Architecture — adopted transformation plan

Status: adopted 2026-11-27 (owner decision, full 16-section source plan
from the owner's parallel analysis). Owner document for the CI campaign.
The multi-job workflow (`plan`, `static`, `build`, `unit`, `functional`, `functional-ui`, `web`, `health`, and `Arbor Merge Gate`) runs `pull_request`, `merge_group`, and default hosted `workflow_dispatch` jobs on GitHub-hosted `ubuntu-24.04` runners (with CodeQL `analyze` also on `ubuntu-24.04`), while post-merge `push` runs on `master` and `workflow_dispatch` runs with `runner_pool: local` execute on the dedicated `arbor-ci` Linux runner pool.

## Problems measured at master@1492bfe2

Single serial quality job; core tests run twice (pnpm test then
test:coverage); three overlapping build paths; 10-file Vitest batches
serialize ~51 process launches; **no independent Web checks** (unit,
typecheck, build absent from CI); full functional journey on every PR;
impact-map exists (scripts/testing/plan-test-impact.mjs +
tests/impact-map.json) but unused by CI; upstream failure
masks downstream results (health reports "coverage missing" instead of
the real fault).

## Target architecture

Four pipelines by verification obligation (not by speed alone):
- **PR CI** — merge-blocking correctness: static / build / core shards
  / web / required integration (smoke + risk-tagged recovery)
- **Main CI** — full deterministic regression on master: complete
  functional, recovery, browser E2E, coverage aggregation
- **Nightly** — expensive/statistical: flakiness repetition, real
  provider eval, benchmarks, mutation, Knip/jscpd, migration matrix,
  long-running leak tests
- **Release CI** — artifact qualification: clean-environment install,
  upgrade/backup/restore, native-sandbox qualification on controlled
  runners, SBOM/provenance, manual Go/No-Go

Safety invariants (permissions, transactions, execution recovery) keep
merge-blocking evidence — slowness never defers a required invariant.

The adopted implementation shards functional journeys across up to ten LPT-balanced
shards and unit suites across four shards in full mode. Container UIDs match the runner
workspace owner, hosted jobs use a writable per-job pnpm store with
`actions/cache` restoration (while local `arbor-ci` jobs exchange plan/build/coverage
artifacts through the shared `/pnpm-store/.arbor-ci-cache` volume), and Linux process-tree cleanup distinguishes
zombie descendants from live processes while retaining the descendant
disappearance check. These boundaries are part of the CI contract because
otherwise a green test result can depend on runner filesystem ownership or
PID-reaping timing.

### Implemented P0 + P1 optimizations (2026-11-29)

- **PR vs Main separation**: `push` to `master`, `merge_group`, `workflow_dispatch`, and PRs
  carrying the `full-ci` label run `plan.mjs --mode full` (complete
  deterministic regression + V8 coverage); ordinary PRs use composable
  impact selection (`docs-only`, `ci`, `provider`, `web`, `domain`,
  `contracts`, `runtime`, `application`, or their union, failing closed to
  full on unknown paths or shared core wiring such as `packages/ports/**`,
  `composition.ts`, and `main.ts`).
- **Manifest-unified LPT functional sharding**: `functional-shard.mjs` reads
  `tests/manifest.json` directly (including
  `tests/capability/black-box/s1-s4-public-api.test.ts`) and uses greedy
  Longest Processing Time bin-packing over `tests/ci-timings.json`, reducing
  6-shard skew from ~1,340s spread (523s–1,867s) to <1s spread (~1,235s each).
- **Build-once, test-many & zero-cost skips**: `.github/actions/setup-arbor`
  restores the hosted pnpm store cache; a single `build` job packages
  `dist/` once for `unit`, `functional`, `functional-ui`, and `web`;
  non-required jobs/shards skip at job level without container startup or
  full checkout; `check-source-lines.mjs` moved to `static` so test jobs use
  shallow checkouts.
- **4-way unit sharding & cross-runner coverage merge**: full `unit` runs
  shard 4-way (`--shard=N/4`, `--maxWorkers=4` on hosted 4-vCPU runners and `--maxWorkers=2` on local 3-CPU containers), cutting core unit wall-clock
  from ~9 min to ~2 min while focused `selected` runs stay 1 shard. Full
  regression runs emit per-shard JSON coverage merged in `health` via
  `scripts/ci/merge-coverage.mjs` (normalizing runner workspace paths,
  merging by source span, and failing closed if any shard is missing).
- **Health & Merge Gate fixes**: `health` now runs after `[plan, static, unit]`
  with the real comparison `base_sha` and `fetch-depth: 0` (fixing empty-diff
  P0/whitespace checks); `Arbor Merge Gate` (`scripts/ci/merge-gate.mjs`)
  validates every job result (including `health`) against `plan` outputs and
  rejects unexpected skips. `static` runs pinned SHA256-verified `actionlint`,
  all artifact uploads set `overwrite: true`, `merge_group` triggers are wired,
  and selection runners fail closed instead of swallowing `< <(...)` errors.
- **Functional matrix slimming**: 30 redundant daemon-boot functional files
  and repetitive sub-boundary Cartesian loops were pruned while preserving
  representative real-daemon sentinels for every invariant (80 files, ~660s
  per LPT shard).
- **Nightly full-depth workflow (`#73` Direction 3 — `.github/workflows/nightly.yml`)**:
  daily cron (`23 21 * * *` UTC / `05:23 CST`) and manual `workflow_dispatch`
  (`runner_pool: local | hosted`, defaulting to `arbor-ci` for scheduled and
  local runs) execute the complete full-mode matrix (`static`, `build`, 4-way
  `unit` shards with V8 coverage, `health` with `ARBOR_COVERAGE_MODE=full` +
  `health-metrics.mjs --enforce` + `pnpm audit --prod`, `web`,
  `functional-ui`, all 10 LPT `functional` shards, and `package-qualification`
  via `pnpm test:package`) gated by `Arbor Nightly Gate`. Dependabot
  (`.github/dependabot.yml`) caps open PRs at 5 per ecosystem and groups
  `minor` + `patch` updates for `npm` and `github-actions` to prevent runner
  floods.
- **Release-qualification gate (`#80` / `KP-001` — `.github/workflows/release-qualification.yml`)**:
  triggered on `push` of `v*` tags and manual `workflow_dispatch` (never
  blocking ordinary PRs), builds workspace and web packages independently from
  source, validates and emits the RC qualification report
  (`scripts/release/report-rc.mjs` + `report-rc.test.mjs`), builds and
  SHA-256-verifies the standalone Linux archive (`scripts/release/build-linux-preview.mjs`),
  and runs `pnpm test:package` (`tests/functional/package/clean-checkout.functional.test.ts`),
  which both runs the clean-checkout black-box suite and extracts the packaged
  `.tar.gz` into an isolated directory with dev tools stripped from `PATH` to
  execute a real HTTP + daemon-restart smoke journey against the installed
  artifact.

### Implemented CI/CD Upgrades 1, 2, and 4 (2026-12-01)

- **Upgrade 1 — Auto-Merge, `merge_group` Concurrency Safety & Native Merge Queue Readiness**:
  - Enabled GitHub repository `allow_auto_merge: true` and `delete_branch_on_merge: true` so approved PRs merge automatically once required checks pass (`analyze`, `static`, `Arbor Merge Gate`, `CodeQL`) and stale head branches are cleaned up automatically under `strict: true` + `required_linear_history: true`.
  - Fixed concurrency cancellation in both `.github/workflows/ci.yml` and `.github/workflows/codeql.yml` to `cancel-in-progress: ${{ github.event_name == 'pull_request' }}`, ensuring in-flight `push` to `master` and `merge_group` verification runs are never cancelled mid-flight while superseded PR pushes still cancel immediately.
  - Both `ci.yml` and `codeql.yml` already declare `merge_group:`, resolve `github.event.merge_group.base_sha`, force `PLAN_MODE='full'`, and route `merge_group` to hosted `ubuntu-24.04` runners, giving 1-click native GitHub Merge Queue activation upon future Organization transfer (GitHub restricts native `merge_queue` rulesets to Organization-owned repositories).
- **Upgrade 2 — Content-Hashed Package & Web Task Cache (`scripts/ci/task-cache.mjs`)**:
  - Zero-dependency pure-Node SHA-256 build cache covering all 27 TypeScript project-reference packages (`dist/` + `dist/.tsbuildinfo`) plus the `@arbor/web` Vite bundle (`apps/web/dist`), incorporating transitive internal `@arbor/*` dependency hashes, `tsconfig*.json`, `pnpm-lock.yaml`, and `process.versions.node`.
  - `.github/actions/setup-arbor/action.yml` exposes `enable_task_cache` and `ARBOR_TASK_CACHE_DIR` (backed by pinned `actions/cache` on hosted `ubuntu-24.04` runners and `/pnpm-store/.arbor-task-cache` on local `arbor-ci` runners), with atomic temp-dir + `renameSync` writes, 3-entry per-target retention pruning, and fail-open handling on corrupt or missing cache entries.
  - In `.github/workflows/ci.yml`, `build` restores cached `dist/` + `.tsbuildinfo` before `pnpm build` (`tsc -b` runs incrementally to verify full type/emit soundness) and skips `@arbor/web` Vite rebuilds when `task-cache.mjs web-hit` reports a hit; `static` restores TypeScript `.tsbuildinfo` and maintains incremental `.cache/tsconfig.test.tsbuildinfo`. Release qualification workflows continue building independently from source without cache.
- **Upgrade 4 — CI Telemetry Scorecard & EMA `tests/ci-timings.json` Auto-Rebalancing (`scripts/ci/ci-telemetry.mjs`)**:
  - Both `.github/workflows/ci.yml` and `.github/workflows/nightly.yml` emit per-shard Vitest JSON timing reports (`--reporter=verbose --reporter=json --outputFile=".test-results/timings-{unit|functional}-shard-${SHARD}.json"`) alongside verbose logs.
  - `scripts/ci/ci-telemetry.mjs` scans shard JSON reports recursively (fail-open, zero `statSync`/`lstatSync`/`existsSync` TOCTOU), computes per-lane shard min/max/spread/skew ratios and straggler identification, lists top-10 slowest functional and unit files, flags retried/flaky/failed files, and audits `tests/manifest.json` coverage against `tests/ci-timings.json`.
  - Appends the **CI Telemetry & Shard Skew Scorecard** to `$GITHUB_STEP_SUMMARY`, uploads structured JSON (`arbor-ci-telemetry-<sha>.json`), and with `--check-drift` computes EMA-smoothed (`alpha = 0.5`) timing updates (ignoring failed, skipped, or zero-duration runs and pruning retired manifest paths), emitting a proposed `ci-timings.rebalanced.json` artifact with simulated 10-shard LPT before/after skew whenever `functional` shard skew exceeds `1.25x` or max relative weight drift reaches `>= 20%` (for files `>= 10s`).
  - `tests/ci-timings.json` was recalibrated from green hosted `Arbor CI` Run `46648456633` (eliminating `0.0s` phantom-weight entries and underestimated heavy suites on shards 4 and 8), cutting simulated 10-shard LPT spread on Run `46648456633` actuals from `122.12s` (`1.34x`, `356.73s–478.85s`) down to `0.51s` (`1.00x`, `403.93s–404.44s`).

## PR-CI job DAG (stage-2 target)

plan → {static, build, core(×4 shards), web, integration, security} →
coverage(merge-only) → gate.

- **Sharding**: `vitest run --shard=N/4 --coverage --reporter=blob`,
  fail-fast=false; merge via `--merge-reports --coverage` (verify blob
  paths on Vitest 5.0.1). Coverage NEVER re-executes tests.
  Ramp workers conservatively (1 → 2 → 4) after leak/race observation —
  the old 10-file batching may have masked resource accumulation.
- **Impact analysis**: plan.mjs reuses plan-test-impact.mjs as a
  verification-plan generator emitting an auditable CI Plan
  (sourceSha/baseSha/policyDigest/riskTags/requiredChecks/selection).
  Shadow Mode first: full runs continue; skipped-suggestions must stay
  green for N runs before selection actually reduces scope.
- **Merge gate**: one stable required check ("Arbor Merge Gate")
  validating job results against the plan — success/failure/cancelled/
  unexpected-skip/missing-report/wrong-SHA each decided explicitly;
  never treats a skip as a pass.
- **Health split**: Hard Gate (blocks) / Ratchet Gate (blocks:
  naming, source-size) / Diagnostic (non-blocking trends). Upstream
  failure must surface as itself, not as "coverage missing".
  Structured per-run JSON + GitHub Job Summary tables.

## Build & cache

pnpm store cache on (already landed in #51); playwright browser cache
after measurement; build-artifact sharing measured before adoption;
frozen-lockfile install always runs (cache is speed, not evidence).
Release artifacts always built independently, never from cache.

## Functional reclassification

Existing profiles gain owner/resource/risk tags in the manifest (one
test runs at most once per plan): public-journey / recovery / authority
/ persistence / browser / package channels; PR runs smoke +
risk-selected recovery; Main runs release (full); process-profile
overlap with package deduplicated without losing the install
obligation.

## Implementation sequence (six PRs)

1. Correctness fixes: restore independent Web checks; fix naming-gate
   default empty scan; fix test-classification ledger; keep all
   current obligations.
2. Pipeline split: composite action (setup-arbor: node+pnpm+cache+env
   prep), static/build/web/core split, CodeQL stays independent,
   merge gate lands. (#51 is an early partial of this.)
3. Sharding + coverage merge (baseline timings first; set-equality
   audit of covered files; remove double core execution).
4. Resource isolation (tmpdir/scan conflicts, process/db leak checks,
   worker ramp).
5. Impact analysis shadow mode + Main/Nightly workflows.
6. Release workflow + structured evidence + planning-config migration.

## Acceptance targets (to be calibrated by measurement)

Ordinary PR CI ≤10–15 min; static feedback ≤3 min; zero unplanned test
omissions; zero duplicate core executions; zero unexpected required-
check skips; resource conflicts never hidden by retries; runner-minute
cost tracked against wall-clock; evidence bound to tested SHA; ten
consecutive controlled green full runs before gate switchover.
