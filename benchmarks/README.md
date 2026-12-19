# Arbor End-to-End Optimization Benchmark Platform

Unified two-tier benchmark platform for objectively evaluating Arbor optimizations before and after every change—combining a fast, zero-Docker **Tier 1 Arbor Capability Suite**, the external **Tier 2 SWE-bench Pro V2 Head-to-Head Suite**, a shared **Schema-61 SQLite Telemetry Extractor**, and an **A/B Baseline-vs-Candidate Comparator**.

---

## Architecture Overview

| Layer | Entrypoint | Purpose | Cost & Speed |
| :--- | :--- | :--- | :--- |
| **Tier 1 — Arbor E2E Capability Suite** | `node benchmarks/e2e/run.mjs` (`pnpm bench:e2e`) | Real production daemon + qualified `NativeOsSupportedOnly` `bwrap` sandbox across 4 core dimensions (`coding`, `verification`, `endurance`, `multi-workspace`) with hidden graders | Zero Docker; `fast` (3 tasks, ~3–5m), `standard` (6 tasks), `full` (8 tasks); `--mode deterministic` runs at **$0** |
| **Tier 2 — SWE-bench Pro V2 Head-to-Head** | `node benchmarks/run.mjs` | Anti-overfitting external validation on official `scaleapi/SWE-bench_Pro-os/v2` tasks + pristine Docker grading vs `codex`, `claude-code`, `mini-swe-agent` | `smoke-2`, `curated-30`, `hard-51` |
| **Unified SQLite Telemetry** | `benchmarks/lib/telemetry.mjs` | Read-only Schema-61 telemetry: exact input/output/cache-read/reasoning tokens, Prompt Cache Hit %, USD cost (`2026-12-v1`), tool error rate, Provider 400/429/Timeout counts, Delivery Gate verdicts/reworks, WarmMain/Compaction/Dreaming stats, failure root-cause taxonomy | Shared automatically across Tier 1 & Tier 2 |
| **A/B Comparator** | `node benchmarks/compare.mjs` (`pnpm bench:compare`) | Paired baseline-vs-candidate delta scorecard (`Resolve Δ`, `First-Pass Δ`, `Cost Δ%`, `Latency Δ%`, `Cache Hit Δ`, `Fixed`/`Regressed` transitions) and `--fail-on-regression` gate | Works across two runs or two agents in one run |

---

## Tier 1: Arbor E2E Capability Suite (`benchmarks/e2e/run.mjs`)

All Tier 1 tasks materialize fresh local Git repositories and grade against **strictly hidden post-rollout assertions** (never visible inside the workspace).

| Task ID | Dimension | Tier | Focus |
| :--- | :--- | :---: | :--- |
| `coding-esm-ledger-bugfix` | `coding` | `fast` | Multi-file ESM ledger: Hamilton rounding, idempotency conflict handling, currency isolation |
| `coding-py-log-query-feature` | `coding` | `standard` | Multi-module Python CLI: JSONL parsing, `--min-level`/`--since`/`--service`/`--group-by` |
| `verify-rework-invariant-guard` | `verification` | `fast` | Token-bucket rate limiter exercising OS Delivery Gate preflight, independent verifier & Auto-Rework |
| `verify-qa-zero-overhead-and-fix` | `verification` | `standard` | 3-turn Q&A -> code fix -> Q&A verifying 0 overhead on read-only turns & single verification on fix |
| `endurance-long-context-cjk-refactor` | `endurance` | `standard` | 2-turn CJK spec + large log corpus refactor checking compaction & zero protocol 400 errors |
| `endurance-dreaming-and-finops` | `endurance` | `full` | Working notes + live `POST /api/v1/workspaces/:id/memory/dream` + schema/FinOps check |
| `multiws-dirty-parent-child-merge` | `multi-workspace` | `fast` | Dirty uncommitted parent file + `.gitignore` artifact + Child `IsolatedGitWorktree` delegation & merge |
| `multiws-daemon-restart-recovery` | `multi-workspace` | `full` | Mid-session `SIGTERM` daemon restart on identical Schema-61 DB + durable Turn 2 continuation |

### Quick Start — Tier 1

```bash
# 0. Build dist once before running Arbor daemon trials
pnpm build

# 1. Zero-cost deterministic integrity & daemon boundary self-check ($0 API calls)
#    Verifies nop=0%, oracle=100%, real daemon boot + NativeOsSupportedOnly sandbox + SIGTERM restart + SQLite telemetry
pnpm bench:e2e:smoke

# 2. Fast real-LLM baseline run (3 core tasks across coding + verification + multi-workspace)
node benchmarks/e2e/run.mjs \
  --mode live --tier fast --agents arbor \
  --run-id baseline-master

# 3. Evaluate an optimization branch and auto-generate A/B diff scorecard
node benchmarks/e2e/run.mjs \
  --mode live --tier fast --agents arbor \
  --run-id candidate-opt \
  --compare .arbor/benchmarks/e2e-runs/baseline-master/summary.json \
  --fail-on-regression

# 4. Run full 4-dimension suite across a specific protocol family
node benchmarks/e2e/run.mjs \
  --mode live --tier full --agents arbor \
  --protocol anthropic-messages --model deepseek-chat \
  --run-id full-anthropic-v1 --resume
```

---

## Tier 2: Multi-Agent SWE-bench Pro V2 (`benchmarks/run.mjs`)

Head-to-head external evaluation comparing **Arbor** against **Codex CLI**, **Claude Code**, and **Mini-SWE-agent** on official [`SWE-bench Pro V2`](https://github.com/scaleapi/SWE-bench_Pro-os) tasks, using **identical models, identical task prompts, isolated workspaces, and official pristine Docker grading**.

### Fairness Protocol (`host-fair`)

1. **Same Benchmark & Verifier**: Official `scaleapi/SWE-bench_Pro-os/v2` tasks graded inside fresh pristine official Docker images via Scale AI's `tests/test.sh`.
2. **Same Model & Budget**: Unified provider settings (`--model`, `--endpoint`, `--protocol`, API key) across all agents (`openai-responses`, `anthropic-messages`, `gemini-generate-content`).
3. **Same Workspace & Isolation**: Fresh repo copy per `(task, agent)` trial; Arbor runs a fresh isolated daemon (`ARBOR_DATA_DIR`, `ARBOR_DB`, `ARBOR_BLOB_DIR`, `ARBOR_CONFIG`, qualified `ARBOR_SANDBOX_AUTHORITY_DIR`, `NativeOsSupportedOnly` Linux `bwrap`).
4. **Sanity Controls**: `oracle` (100% pass) and `nop` (0% pass).

### Quick Start — Tier 2

```bash
# 1. Verify grader integrity (0 API calls)
node benchmarks/run.mjs --preset smoke-2 --limit 1 --agents oracle,nop

# 2. Head-to-head run across all 4 agents (resumable, with unified Schema-61 telemetry)
node benchmarks/run.mjs \
  --preset curated-30 \
  --agents arbor,codex,claude-code,mini-swe-agent \
  --timeout 900 \
  --run-id curated30-v1 \
  --resume \
  --compare .arbor/benchmarks/runs/curated30-baseline/summary.json
```

---

## A/B Comparison CLI (`benchmarks/compare.mjs`)

Compare any two runs (before vs after optimization) or two agents inside one head-to-head run:

```bash
# Compare candidate commit against baseline commit (exits 2 on regression)
pnpm bench:compare \
  .arbor/benchmarks/e2e-runs/baseline-master/summary.json \
  .arbor/benchmarks/e2e-runs/candidate-opt/summary.json \
  --out-md compare.md \
  --out-json compare.json \
  --fail-on-regression

# Head-to-head agent diff inside a single SWE-bench summary.json
pnpm bench:compare \
  .arbor/benchmarks/runs/curated30-v1/summary.json \
  --baseline-agent codex \
  --candidate-agent arbor
```

All caches, trial artifacts, `summary.json`, `report.md`, and `compare.md` are stored under `.arbor/benchmarks/` (gitignored).

---

## Automatic Trigger After Every N Merged PRs (`benchmarks/auto-trigger.mjs`)

`benchmarks/auto-trigger.mjs` (`pnpm bench:auto`) counts newly merged PRs on `origin/master` since the last benchmarked commit (`.arbor/benchmarks/auto-trigger-state.json`):

- When `mergedPrCount < --threshold` (default `5`), exits in `< 2s` with **0 build and $0 LLM cost**.
- When `mergedPrCount >= --threshold` (or on initial baseline), acquires an exclusive lockfile, creates an **isolated detached git worktree** at `origin/master` (never touching your current working tree), builds Arbor inside the worktree, runs Tier 1 E2E (`benchmarks/e2e/run.mjs`), auto-compares against the previous baseline (`compare.md`), and—when `--publish-github` is set—appends a compact A/B Scorecard comment to the single `[Benchmark Ledger] Arbor E2E Optimization Scorecard` GitHub Issue.

```bash
# Dry-run threshold check (0 side effects)
pnpm bench:auto -- --threshold 5 --dry-run

# Seed current origin/master as anchor (next 5 merged PRs will trigger run #1)
pnpm bench:auto -- --threshold 5 --seed-only

# Execute auto-trigger gate (used by the hourly :15 local automation)
pnpm bench:auto -- --threshold 5 --mode live --tier fast --publish-github
```

