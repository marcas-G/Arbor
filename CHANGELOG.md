# Changelog

All notable changes to Arbor are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) starting from the [`v1.0.0`](https://github.com/marcas-G/Arbor/releases/tag/v1.0.0) public baseline (SQLite schema `59`, published `2026-12-02` with Linux `x64`/`arm64` bundles, CycloneDX SBOMs, `install.sh`, and SLSA provenance). See [docs/CURRENT_STATE.md](docs/CURRENT_STATE.md) and [docs/reports/RELEASE_PROGRESS.md](docs/reports/RELEASE_PROGRESS.md) for current implementation and Linux qualification status.

## [Unreleased]

### Changed

- Harmonized user guides (`docs/guides/*`) and top-level documentation (`docs/*`) to idiomatic English, renamed the hyphenated first-release contract to [`docs/FIRST_RELEASE.md`](docs/FIRST_RELEASE.md), replaced removed historical ADR backtick references with explicit git provenance (`git:0a6b0e39:docs/decisions/...`), and removed unreferenced pre-release snapshots.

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
- Synchronized [`GOVERNANCE.md`](GOVERNANCE.md), [`SECURITY.md`](SECURITY.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), and [`docs/reports/RELEASE_PROGRESS.md`](docs/reports/RELEASE_PROGRESS.md) with the `v1.0.0` / schema `59` runtime baseline and live GitHub branch protection / Ruleset configuration.

## [0.1.0] - 2026-10-29

- Initial GitHub Release (`v0.1.0`, source-only tag; no downloadable binary artifacts).

[Unreleased]: https://github.com/marcas-G/Arbor/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/marcas-G/Arbor/releases/tag/v1.0.0
[0.1.0]: https://github.com/marcas-G/Arbor/releases/tag/v0.1.0
