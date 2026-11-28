# Changelog

All notable changes to Arbor are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Arbor is currently in pre-release development (`0.0.0`); see [FIRST-RELEASE.md](FIRST-RELEASE.md) and [docs/RELEASE_PROGRESS.md](docs/RELEASE_PROGRESS.md) for current release qualification boundaries.

## [Unreleased]

### Added

- Frozen normative design chain (`docs/design/00-problem-goals.md` through `03-detailed-implementation-design.md`) with SHA-256 chain verification (`scripts/governance/check-design-chain.mjs`).
- Hexagonal TypeScript + Effect v4 monorepo across `packages/*`, `adapters/*`, and `apps/*`, enforced by DAG architecture tests (`tests/architecture/**`).
- SQLite runtime persistence up to schema `57`, cross-process writer lock, and offline copy upgrader supporting disposable qualification sources `36–38` and `44–57`.
- Linux native sandbox execution (`adapters/sandbox-native-posix`, `bwrap` + seccomp) with `WorkspaceWrite × Enabled` initialization under `NativeOsSupportedOnly` qualification rules, plus temporary-copy independent verification capture/cleanup.
- First-run model configuration gate (`ModelSetupGate`) for OpenAI-compatible providers and the React 19 / TanStack Query / Tailwind CSS v4 / Radix Web workbench (`@arbor/web`).
- Impact-driven multi-job CI pipeline (`.github/workflows/ci.yml`), CodeQL static analysis (`.github/workflows/codeql.yml`), `Arbor Merge Gate`, engineering health snapshot (`scripts/ci/health-metrics.mjs`), and monotonic source-size and semantic-naming ratchet gates.
- Repository governance, contribution, security, code-ownership, and Dependabot configurations (`GOVERNANCE.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODEOWNERS`, `.github/dependabot.yml`).
