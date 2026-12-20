# Changelog

All notable changes to Arbor are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) starting from the [`v1.0.0`](https://github.com/marcas-G/Arbor/releases/tag/v1.0.0) public baseline (SQLite schema `59`, published `2026-12-02` with Linux `x64`/`arm64` bundles, CycloneDX SBOMs, `install.sh`, and SLSA provenance). See [docs/CURRENT_STATE.md](docs/CURRENT_STATE.md) for current implementation, Linux qualification status and known design gaps.

## [Unreleased]

### Documentation

- Reorganized the documentation top-down into the v4.0 design chain (decision record `docs/decisions/2026-12-20-arbor-v4-0-docs-reorganization-network-and-extensions.md`, baseline `docs/design/v4-baseline-manifest.json`). The design chain and decision records are in Chinese; user guides, status and engineering documents stay in English.
- The v4.0 design specifies a proxy-controlled default network with per-domain approval, network relaxations granted by humans, read-only Git control files and `.arbor/` inside sandboxes, governance for extensions (trust and content fingerprints, sandboxed execution, destination rules by origin, guarded schedules), and plain naming. These are design targets; [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) §4 lists what is not yet implemented.
- Added domain contract `docs/design/implementation/domains/09-extensions.md`.
- Merged `docs/PROJECT_INTENT.md` and `docs/reports/RELEASE_PROGRESS.md` into the design chain, README and `docs/CURRENT_STATE.md`; removed them together with `docs/FIRST_RELEASE.md`, `docs/OPEN_QUESTIONS.md` and four historical engineering documents (history remains in git).
- Rewrote `docs/guides/NETWORK_REQUIREMENTS.md`; slimmed `AGENTS.md` to rules and pointers.

## [3.2.0] - 2026-12-19

> Official Linux public release (`v3.2.0`) delivering a full backend and Web UI overhaul of Arbor's Settings & Extension System (MCP, Skills, Lifecycle Hooks, Plugins, Project Memory, Role Model Routing, Cron Schedules, FinOps Budgets, Notification Webhooks, Trusted Directories, and Maintenance), scheduled online auto-backups, global Attention/Inbox resolution closure, and parallelized Release CI (retaining SQLite Schema `61`).

### Added

- **Full Settings & Extension System Overhaul (`#340`)**:
  - **MCP Servers**: Streamable HTTP, SSE, and Stdio server management with SSRF protection, live connectivity test & tool discovery (`POST /api/v1/settings/mcp/:id/test`), JSON bulk import, header/env editing, and live hot-reload registration into the Semantic-CPU tool registry.
  - **Skills System**: Full global and workspace `SKILL.md` CRUD (`/api/v1/settings/skills`), automatic Planner/WarmMain skill catalog summary injection, and in-conversation `/skill-id` invocation.
  - **Lifecycle Hooks & Plugins**: Real execution wiring for `PreToolUse`, `PostToolUse`, and `UserPromptSubmit` hooks plus plugin bundle discovery, persistent enable/disable state, and reload (`/api/v1/settings/hooks`, `/api/v1/settings/plugins`).
  - **Memory, Role Routing, Schedules, FinOps & Notifications**: Runtime injection of saved `.arbor/MEMORY.md` into model instructions, `.claude`/`.cursor`/`.codex` rule migration, per-role model routing, daemon-managed Cron schedule execution with on-demand trigger (`POST /api/v1/settings/schedules/:id/run`), WarmMain FinOps budget enforcement, outbound notification webhook dispatching, manual version check (`POST /api/v1/maintenance/version-check`), and full `StudioSettingsModal` ↔ `SettingsPage` 5-tab parity.
- **Scheduled Online Auto-Backups (`#339`, `#86`)**: Automated background online SQLite + `.blobs` backup scheduling with retention pruning alongside manual backup, verify, and restore controls.

### Changed

- **Parallelized Release CI Gate (`#341`)**: Replaced the serial single-runner `pnpm check:release` job in `.github/workflows/release.yml` with reusable full-mode `.github/workflows/ci.yml` shards, cutting release validation wall-clock time from ~64m to ~10m.
- **v3.1 Convergence & Evaluation Harness (`#338`)**: Retired dead `V2RunStore` and superseded tests, aligned SSOT documentation, and checked in the SWE-bench Pro V2 evaluation harness.

### Fixed

- **Global Inbox, Attention, Queue & Work Closure (`#337`)**: Closed every Attention category across Inbox, Queue, and Work surfaces with clear, directly actionable resolution flows and backend authority alignment.
- **Functional Takeover Reliability (`#339`)**: Hardened SQLite timeout handling and failure evidence capture in functional takeover suites.

## [3.1.0] - 2026-12-18

> Official Linux public release (`v3.1.0`) introducing the Dual-LLM Semantic-CPU Kernel, Two-Tier Dreaming Memory, Long-Horizon Autonomy, External Independent Verifier Delivery Gate, and SQLite Schema `61` (automatic non-destructive upgrade from `v1.0.0` Schema `59`).

### Added

- **Dual-LLM Semantic-CPU Kernel & Warm Executor (`v3.0`, Schema `60`)**: Separated strategic planning (`Planner`) from tool-executing `WarmMain` episodes with content-addressed `.blobs` registers, frontier epoch tracking, guarded background `Dreaming` memory consolidation, durable priority IRQ / `WaitExternal` suspension, and Workspace Memory & Blob APIs.
- **Long-Horizon Autonomy & External Independent Verifier Delivery Gate (`v3.1`, Schema `61`)**: Added unified single-engine independent verification with nullable `work_id`, `trigger_kind` (`WorkCompletion | DeliveryGate | HumanManual`), `verification_tier` (`Fast | Standard`), content-addressed `changeset_digest` dedup, durable `cpu_warm_sessions` state across restarts, structured child-workspace delegation, and `merge_child` workflow support.
- **Internal Linux Sandbox Auto-Self-Heal**: Automatic startup self-healing (~12s) for Linux `bwrap` + seccomp qualification with strict fail-closed blocking when sandbox requirements cannot be satisfied (never silently falling back to unsandboxed execution).
- **Adaptive Provider Concurrency & Resilience**: Per-deployment adaptive concurrency admission and priority fair queuing in `@arbor/provider-runtime`, dynamic tool-argument repair with KV-cache preservation, interleaved reasoning preservation, and global agent response language / user instructions preferences.
- **Web Studio & Workbench Upgrades**: Classic light/dark palette and geometric Arbor logo, Workspace Memory Inspector & Dreaming Policy settings, unified right-panel toggle across Studio modes, collapsible inline clarification cards, conversational triage follow-up / agent-redo workflow, and Markdown/diff typography improvements.

### Changed

- Harmonized user guides (`docs/guides/*`) and top-level documentation (`docs/*`) to idiomatic English, renamed the hyphenated first-release contract to `docs/FIRST_RELEASE.md` (removed in the v4.0 documentation reorganization), replaced removed historical ADR backtick references with explicit git provenance (`git:0a6b0e39:docs/decisions/...`), and removed unreferenced pre-release snapshots.
- Upgraded frozen design chain to `v3.1` (`docs/design/00`–`03` and `docs/design/implementation/domains/01..08`) and SQLite runtime schema from `59` to `61` with non-destructive pre-migration backup & upgrade support from `v1.0.0`.
- Consolidated model provider protocol families to `openai-responses`, `anthropic-messages`, and `gemini-generate-content` (failing closed on removed legacy `openai-chat-completions` / `openai-compatible` entries).

### Fixed

- **WarmMain Replay Identity & Dirty-Step Calibration**: Fixed `ToolInvocationIdentityConflict` when a Planner `dispatch_executor` action replays after policy/approval suspension by introducing monotonic inner-tool index allocation honoring persisted receipts, and calibrated WarmMain `netTokenDelta` against turn-1 static overhead to eliminate false Dirty-Step Flushes.
- **TrustedLocal Detached Background Exit**: Fixed `TrustedLocalProcessPort` hanging until `timeoutMs` (triggering terminal `OutcomeUnknown` / `ReconciliationRequired`) when a command spawns a detached background process inheriting stdout/stderr pipes and exits cleanly; the adapter now listens to `exit`, clears the timeout timer immediately, drains buffered stdio over a `250ms` grace window, and settles with the real exit status while preserving PGID cleanup on true timeouts and interruption.
- **Recovery & UI Stability**: Hardened orphan verifier recovery, HalfOpen provider breaker slot reclamation, `RetryVerification` local child authority alignment, memoized Effect composite layers to prevent startup scope blowup, and Virtuoso/SSE streaming stability.

## [1.0.0] - 2026-12-02

> Official Linux public release (`v1.0.0`) establishing the SQLite schema `59` public upgrade baseline (`arbor_release_lineage`).

### Added

- **Normative Design Chain (`v2.0`)**: Consolidated frozen design chain (`docs/design/00-problem-goals.md` through `03-detailed-implementation-design.md`) and 7 domain sub-contracts (`docs/design/implementation/domains/01..07`) with SHA-256 baseline manifest verification (`scripts/governance/check-design-chain.mjs`).
- **Hexagonal Effect v4 Architecture**: 27 TypeScript backend/shared packages (`packages/*`, `adapters/*`, `apps/single-workspace`) plus `@arbor/web`, enforced by AST package-DAG architecture tests (`tests/architecture/**`) and production import audits (`scripts/governance/audit-imports.mjs`).
- **SQLite Schema `59` Public Baseline**: Runtime schema `59` with `V58` three-mode Workspace permission rules, `V59` `arbor_release_lineage` public release lineage and `SealedReadOnly` archival tables, cross-process writer locking, non-destructive pre-migration SQLite + `.blobs` backup for post-`v1.0.0` upgrades, and `arbor backup` / `verify-backup` / `restore` CLI operations.
- **Linux Native Sandbox & Workspace Isolation**: Fail-closed `NativeOsSupportedOnly` execution via Linux `bwrap` + seccomp BPF (`adapters/sandbox-native-posix`), bounded `WorkspaceWrite × Enabled` + `Ask` baseline initialization, dual-axis Workspace permission ceilings (`Sandbox Ceiling × Plan/Ask/Bypass`), and temporary-copy independent verification (`${ARBOR_DATA_DIR}/verification-runs`).
- **4-Protocol Real Provider & Web Workbench**: Native adapters for `openai`, `openai-responses`, `anthropic`, and `gemini`; first-run real-provider configuration gate (`ModelSetupGate`); 12 built-in tools; `/api/v1/*` HTTP/WS routes; and the bilingual, dual-theme React 19 / TanStack Query / Tailwind CSS v4 / Radix UI Web workbench (`@arbor/web`).
- **CI/CD, Security & Governance Hardening**: Impact-driven multi-job CI (`.github/workflows/ci.yml`), CodeQL static analysis (`.github/workflows/codeql.yml`), daily regression (`.github/workflows/nightly.yml`), release workflows (`.github/workflows/release.yml`, `release-qualification.yml`), `Arbor Merge Gate`, engineering health snapshot (`scripts/ci/health-metrics.mjs`), monotonic source-size and semantic-naming ratchets, structured issue forms, declarative labels, and repository governance policies (`GOVERNANCE.md`, `CONTRIBUTING.md`, `SECURITY.md`, [`.github/CODEOWNERS`](.github/CODEOWNERS), `.github/dependabot.yml`).
- Bilingual open-source storefront ([`README.md`](README.md) English-first and [`README.zh-CN.md`](README.zh-CN.md) synchronized Chinese) with workflow status badges, canonical v2.0 vocabulary, and verified source Quick Start instructions.
- Community and documentation infrastructure: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) (Contributor Covenant v2.1), [`SUPPORT.md`](SUPPORT.md), [`docs/README.md`](docs/README.md), and canonical [`.github/CODEOWNERS`](.github/CODEOWNERS).
- Developer experience configurations: [`.editorconfig`](.editorconfig), [`.node-version`](.node-version), [`.vscode/extensions.json`](.vscode/extensions.json), [`.vscode/settings.json`](.vscode/settings.json), and standard repository metadata in [`package.json`](package.json).

### Changed

- Converged v2.0 domain & application contracts: `WorkspaceIsolationRoot` (`ProjectRootDirect | IsolatedGitWorktree | IsolatedSnapshotCopy`) + `ResponsibilityScope` + `ProduceChangesetDeliverable` + `RetireChildWorkspace`; atomic single-transaction `AcceptWorkOutcome` (retiring `completionConsumerDaemon`); strictly read-only `ReadOnlySubagent` (`spawn_agent`, retiring `spawn_specialist` / `Specialist` for new writes); and `CreateProject` retiring `ConversationOnly` with idempotent directory-linked reuse.
- Reconciled maintained documentation (`docs/CURRENT_STATE.md`, `docs/ARCHITECTURE.md`, `docs/KNOWN_PROBLEMS.md`, `docs/OPEN_QUESTIONS.md`, `docs/engineering/provider-boundaries.md`, `docs/engineering/naming-vocabulary.md`, `README.md`, `CHANGELOG.md`, `SECURITY.md`) with the `v2.0` design chain & schema `59` baseline; Design Gaps `R1-01` (`del_`) and `R1-02` (`backup.json`) were resolved via manual governance in [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md) (`0` open Design Gaps).
- Synchronized [`GOVERNANCE.md`](GOVERNANCE.md), [`SECURITY.md`](SECURITY.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), and `docs/reports/RELEASE_PROGRESS.md` (since merged into `docs/CURRENT_STATE.md`) with the `v1.0.0` / schema `59` runtime baseline and live GitHub branch protection / Ruleset configuration.

## [0.1.0] - 2026-10-29

- Initial GitHub Release (`v0.1.0`, source-only tag; no downloadable binary artifacts).

[Unreleased]: https://github.com/marcas-G/Arbor/compare/v3.2.0...HEAD
[3.2.0]: https://github.com/marcas-G/Arbor/compare/v3.1.0...v3.2.0
[3.1.0]: https://github.com/marcas-G/Arbor/compare/v1.0.0...v3.1.0
[1.0.0]: https://github.com/marcas-G/Arbor/releases/tag/v1.0.0
[0.1.0]: https://github.com/marcas-G/Arbor/releases/tag/v0.1.0
