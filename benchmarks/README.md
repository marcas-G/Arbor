# Multi-Agent Coding Benchmark Harness (`SWE-bench Pro V2`)

Head-to-head evaluation harness comparing **Arbor** against **Codex CLI**, **Claude Code**, and **Mini-SWE-agent** on official [`SWE-bench Pro V2`](https://github.com/scaleapi/SWE-bench_Pro-os) tasks, using **identical models, identical task prompts, isolated workspaces, and official pristine Docker grading**.

## Fairness Protocol (`host-fair`)

1. **Same Benchmark & Verifier**: Uses official `scaleapi/SWE-bench_Pro-os/v2` tasks (`instruction.md`, sanitized `base_commit` extracted from `ghcr.io/scaleapi/swe-bench_pro-v2:<instance_id>`) and grades every captured `model.patch` inside a **fresh pristine official Docker image** via Scale AI's `tests/test.sh` (test files are never exposed during rollout).
2. **Same Model & Budget**: Resolves one unified provider configuration (`--model`, `--endpoint`, API key) and routes all four agents to the exact same underlying model (e.g., OpenAI Responses for Arbor & Codex CLI, Anthropic Messages for Claude Code, OpenAI Chat for Mini-SWE-agent), with identical per-task timeouts.
3. **Same Workspace & Isolation**:
   - Every `(task, agent)` trial gets a brand-new working copy of the extracted repo.
   - **Arbor** starts a fresh isolated daemon per trial (`ARBOR_DATA_DIR`, `ARBOR_DB`, `ARBOR_CONFIG`, explicit qualified `ARBOR_SANDBOX_AUTHORITY_DIR`, real `NativeOsSupportedOnly` `bwrap` + `systemd-run`, `Bypass` mode).
   - **Codex CLI** runs with `--ephemeral --ignore-user-config --ignore-rules` and an isolated `CODEX_HOME`.
   - **Claude Code** runs with `--bare -p --no-session-persistence --disallowedTools WebFetch,WebSearch`.
   - **Mini-SWE-agent** runs Scale AI's official `mini_toolcall.yaml` in `--yolo --exit-immediately` mode.
4. **Sanity Controls**: Built-in `oracle` (applies `solution/gold_patch.diff`, must pass 100%) and `nop` (empty patch, must pass 0%) agents verify grader integrity on any subset.

## Built-in Presets

- `smoke-2` (`benchmarks/presets/smoke-2.txt`): 2 fast `ansible/ansible` tasks for end-to-end smoke checks.
- `curated-30` (`benchmarks/presets/curated-30.txt`): 30 stratified high-quality tasks across all 11 SWE-bench Pro V2 repositories (Python, Go, JS, TS; 15 from `HARD-51` + 15 standard V2 tasks).
- `hard-51`: Scale AI's official 51-task `HARD-51` subset.

## Quick Start

```bash
# 1. Verify grader integrity (0 API calls)
node benchmarks/run.mjs --preset smoke-2 --limit 1 --agents oracle,nop

# 2. Run 1-task end-to-end smoke comparison across all 4 agents
node benchmarks/run.mjs \
  --preset smoke-2 --limit 1 \
  --agents arbor,codex,claude-code,mini-swe-agent \
  --timeout 420

# 3. Scale up to the 30-task high-quality head-to-head comparison (resumable)
node benchmarks/run.mjs \
  --preset curated-30 \
  --agents arbor,codex,claude-code,mini-swe-agent \
  --timeout 900 \
  --run-id curated30-v1 \
  --resume
```

All caches, pulled repo snapshots, trial artifacts, `summary.json`, and `report.md` are stored under `.arbor/benchmarks/` (gitignored).
