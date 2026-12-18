# Current State (Factual Snapshot)

Updated: 2026-12-19

> This document records executable implementation facts and release boundaries on `master`. Historical day-by-day verification logs and pre-`v2.0` phase archives live in Git history (tag `v0.1.0`) and Release Notes. Active defects and roadmap items are tracked in **GitHub Issues** and **GitHub Milestones** (`11` open issues across Milestones M#1–M#3); historical ID mappings are indexed in [`docs/KNOWN_PROBLEMS.md`](KNOWN_PROBLEMS.md).

---

## 1. Runtime, Design & Release Baseline

| Dimension | Current Fact |
|---|---|
| Frozen Design Chain | `docs/design/00`–`03` (`v3.1`) and `docs/design/implementation/domains/01..08`, SHA-256 verified by `scripts/governance/check-design-chain.mjs` against `docs/design/v3-baseline-manifest.json` (`V3-S1`–`V3-S3`, internal Linux sandbox auto-self-heal, and `V3.1-S1`–`V3.1-S3` long-horizon autonomy, external Independent Verifier Delivery Gate & Workspace autonomy slices all landed on `master`) |
| SQLite Schema | **Schema `61`** (`arbor_release_lineage` `v3.1.0`, upgraded non-destructively from `v1.0.0` Schema `59` and `v3.0.0` Schema `60`) |
| Public Upgrade Commitment | Automatic migration applies to public releases from `v1.0.0` onward (creating consistent SQLite + `.blobs` pre-migration backups and aborting non-destructively on failure); pre-release development schemas `1–58` are outside public user auto-migration commitments |
| GitHub Releases | Official Linux releases (`v3.2.0`, `v3.1.0`, and `v1.0.0` baseline) distributed with **11 release assets** (`x64` & `arm64` self-contained `.tar.gz` bundles + `.sha256`, CycloneDX SBOMs + `.sha256`, `install.sh`, `release-manifest.json`, `SHA256SUMS`) and SLSA provenance attestation |
| Security & Issue Posture | **`0`** open CodeQL alerts, **`0`** open Dependabot alerts, **`0`** Secret Scanning alerts; **`0`** open Design Gaps; **`11`** open GitHub Issues across Milestones M#1–M#3 (`Engineering & Governance Convergence`: 2, `Runtime & Product Hardening`: 6, `Release Qualification & Packaging`: 3) |

---

## 2. Implemented Capabilities

- **Dual-LLM Semantic-CPU Kernel, Dreaming Memory & Long-Horizon Autonomy (`v3.0`–`v3.1`, Schema `61`)**: Workspaces execute through the Planner + WarmMain Semantic-CPU kernel with durable `cpu_warm_sessions` persistence, content-addressed `.blobs` registers, Two-Tier Dreaming Memory consolidation, structured child-workspace delegation (`merge_child`), External Independent Verifier Delivery Gate (`changeset_digest` dedup, `Fast`/`Standard` tiers), and internal Linux sandbox auto-self-heal on startup.
- **Workspaces & Isolation Roots (`v2.0` Convergence Landed)**: `Root` Workspaces bind directly to the project directory (`ProjectRootDirect`); `Child` Workspaces execute in an isolated `git worktree` (`IsolatedGitWorktree`) or snapshot copy (`IsolatedSnapshotCopy`). Temporary subagents (`spawn_agent`) are strictly read-only.
- **Permissions & Linux Sandbox**:
  - Qualified Linux environments default process execution to `NativeOsSupportedOnly` (`bwrap` + seccomp). New Workspaces automatically initialize the bounded `WorkspaceWrite × Enabled` baseline with default `Ask` mode; grants persist across tasks and restarts, Child Workspaces cannot exceed their Parent's ceiling, and user revocations cannot be bypassed by a Parent.
  - Environments lacking qualified sandbox material fail closed to `Disabled` and never silently fall back to unsandboxed execution or synthetic authorization.
  - Outbound networking uses the **Linux Workspace Network V2** broker (`network-proxy-broker-v2.ts`): public HTTPS/HTTP egress, per-project HTTPS Git credentials, same-sandbox loopback, and controlled local dev preview mapping, blocking host intranet traversal and `~/.ssh` forwarding.
- **Built-In Tools (12)**: 10 local core tools (`read`, `write`, `edit`, `patch`, `delete`, `move`, `list`, `glob`, `grep`, `shell`) + 2 controlled network read tools (`fetch`, optional user-keyed `websearch`). Dynamic custom project tools without wired execution authorization remain disabled.
- **Native Model Providers (3 Protocol Families)**: `openai-responses` (preferred: OpenAI, xAI Grok, Volcengine Ark, Azure AI Foundry, vLLM), `anthropic-messages` (fallback: Anthropic Claude, DeepSeek, Qwen, Zhipu GLM, Kimi, MiniMax, OpenRouter), and `gemini-generate-content` (Google exception). Legacy `openai-chat-completions` / `openai-compatible` is removed and fails closed on load. Supports first-run connectivity checks, private local credential persistence, multi-model management and hot-reload in Settings, 429/5xx backoff retries, and streaming idle timeouts. Missing or failing provider configuration blocks task startup fail-closed.
- **Independent Verification & Atomic Acceptance**: Independent verification runs in an isolated temporary copy under `${ARBOR_DATA_DIR}/verification-runs` with read-only tools and test `shell` only (never source-write tools), cleaning up the copy on completion while retaining durable evidence. `AcceptWorkOutcome` atomically completes the `Work` in a single transaction (Human-only for Root Work; Parent-accepted with changeset scope guard for Child Work).
- **Crash Recovery & Readmission Control**: Non-cancelled terminal provider failures write to durable `WorkReadmissionGateStore`, preventing infinite re-entry on the same `Work` revision across executions. `OutcomeUnknown` is never replayed silently—it always suspends and raises an Attention item for human confirmation.
- **Web Workbench & CLI**: Bilingual (English / Simplified Chinese), dual-theme Web workbench (React 19, TanStack Query, Tailwind CSS v4, Radix Primitives) covering project switching, Workspace tree, conversations, inline approval cards, Attention triage, Diff review, and Settings. Unified CLI supports `open`, `start`, `stop`, `doctor`, `sandbox`, `models`, `backup`, `verify-backup`, `restore`, and `upgrade`.
- **Settings & Extension System (`v3.2`)**: End-to-end backend and Web UI management for MCP servers (Streamable HTTP, SSE, Stdio, live discovery, SSRF protection), global/workspace Skills (`SKILL.md` CRUD + planner/executor catalog injection), Lifecycle Hooks (`PreToolUse`/`PostToolUse`/`UserPromptSubmit`), Plugins, Project Memory (`.arbor/MEMORY.md` runtime injection + `.claude`/`.cursor`/`.codex` import), Role Model Routing, daemon-scheduled Cron jobs, WarmMain FinOps budget enforcement, Notification Webhooks, and manual Version Checks.
- **Backup & Restore**: Offline, online, and scheduled automatic consistent backups (SQLite online backup API + `.blobs` + `.project-directories` + workspace memory), SHA-256 verification, automatic retention pruning, and clean-directory restore (see [`docs/guides/BACKUP_RESTORE.md`](guides/BACKUP_RESTORE.md)).
- **Continuous Execution & Anti-Stall Policy**: Work anti-stall nudges, bounded auto-continuation, unified `WorkspaceRunPolicy`, and redacted `safeDiagnostic` passthrough keep long-horizon Workspace runs moving without silent loops.

---

## 3. Architecture & Engineering Governance

- **Package Dependency DAG**: Enforced by `tests/architecture/package-dag.test.ts` with `0` runtime circular dependencies (`rev-dep circular --ignore-type-imports`).
- **CI Quality Gates (`.github/workflows/ci.yml` + `codeql.yml`)**: Runs `plan`, `static` (Biome lint, `tsc -b` + `tsconfig.test.json`, `pnpm architecture`, `pnpm test:manifest`, design-chain verification, doc-link verification, semantic naming and 800-line source gates), `build`, sharded unit tests + V8 coverage, `@arbor/web` build/tests, sharded real-process functional tests, `functional-ui` (Playwright), `health`, and `Arbor CodeQL`, converged under `Arbor Merge Gate`.
- **Architecture Audit & Convergence**: Automated architecture audit reports are maintained in [`docs/reports/architecture-audit/README.md`](reports/architecture-audit/README.md); Batch 1 convergence (`#196`–`#199`) and v2.0 domain convergence have landed on `master`.

---

## 4. Open Boundaries & Tracked Follow-Up Work

- **Qualification & Release Hardening**: Remaining clean-host Linux `x64`/`arm64` real-provider E2E qualification, scheduled periodic backups, and post-`v1.0.0` hardening items are tracked across Milestones M#1–M#3 (`11` open GitHub Issues; see [`docs/reports/RELEASE_PROGRESS.md`](reports/RELEASE_PROGRESS.md)).
- **Design Gaps**: `R1-01` (`del_`) and `R1-02` (`backup.json`) were formally resolved on 2026-12-02; **`0` open Design Gaps** remain (see [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md)).
- **Continued Architecture Convergence**: Remaining structural cleanup (test-only reachable production files, port ownership refinement, and orchestration decomposition) is tracked under Milestone M#1 (`Engineering & Governance Convergence`).
