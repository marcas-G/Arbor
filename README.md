# Arbor

**English** | [简体中文](README.zh-CN.md)

[![Arbor CI](https://github.com/marcas-G/Arbor/actions/workflows/ci.yml/badge.svg)](https://github.com/marcas-G/Arbor/actions/workflows/ci.yml)
[![Arbor CodeQL](https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml/badge.svg)](https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml)
[![Arbor Nightly](https://github.com/marcas-G/Arbor/actions/workflows/nightly.yml/badge.svg)](https://github.com/marcas-G/Arbor/actions/workflows/nightly.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 24.21.0](https://img.shields.io/badge/Node.js-24.21.0-339933?logo=node.js&logoColor=white)](.nvmrc)
[![Version 1.0.0](https://img.shields.io/badge/version-1.0.0-0969da)](CHANGELOG.md)

Arbor is an open-source, Linux-first, single-user coding agent organized around long-lived **Workspaces** and **Work** items. It operates inside user-selected project directories using real LLM providers to read and modify files, execute sandboxed commands, run builds and tests, perform independent verification, manage approvals, and recover cleanly across interruptions and restarts.

Arbor is not a chat-only wrapper. Conversation is the entry point into an auditable engineering workbench where real providers, explicit permission ceilings, isolated execution roots, and durable state transitions govern every action.

---

## Core Vocabulary (v2.0)

```text
Workspace   Long-lived responsible identity, not a folder, session, or OS process
Work        Phase outcome requirement: Open, Completed, or Cancelled
Execution   Recoverable execution episode; one active main execution per Workspace
Agent       Runtime execution role, not a persisted long-term entity
Invariant   Verification PASS != Parent Acceptance != Work Completed
```

---

## Key Capabilities & Architecture

- **Linux-first single-user runtime (`v1.0.0`, SQLite schema `59`)**:
  - Durable SQLite + local blob persistence (`arbor_release_lineage` public baseline at schema `59`) with cross-process writer locking, offline copy upgrades, and backup/verify/restore tooling.
  - Fail-closed `NativeOsSupportedOnly` process execution backed by Linux `bwrap` + seccomp BPF isolation (`adapters/sandbox-native-posix`). Unqualified environments stay `Disabled` and surface diagnostics rather than falling back to host shell execution.
- **Dual-axis Workspace permissions & isolated execution roots**:
  - Every Workspace enforces a dual-axis ceiling (`Sandbox Ceiling × Plan/Ask/Bypass`), initialized on qualified Linux environments with a bounded `WorkspaceWrite × Enabled` baseline and default `Ask` mode. Grants persist across tasks and restarts; parents allocate only within their own current ceiling; user revocations remain in force until reversed by the user.
  - Isolated execution roots separate Root Workspaces (`ProjectRootDirect`) from Child Workspaces (`IsolatedGitWorktree` / `IsolatedSnapshotCopy`), while temporary subagents (`spawn_agent`) are strictly read-only.
- **4-protocol real-provider support & first-run model setup**:
  - First-run `ModelSetupGate` configures a real provider, checks live connectivity, stores credentials locally (`0600` / `0700`), and reloads into the workbench. Missing or failing provider configuration blocks task execution—`adapters/provider-fake` is strictly test-only.
  - Native adapters cover four protocols (`openai`, `openai-responses`, `anthropic`, `gemini`) across OpenAI, Anthropic, Google Gemini, DeepSeek, Qwen, OpenRouter, and OpenAI-compatible endpoints.
- **Independent Verification & atomic Acceptance**:
  - Independent verification runs against an isolated temporary copy (`${ARBOR_DATA_DIR}/verification-runs`) with read-only tools and test `shell` only (never source-write tools).
  - `AcceptWorkOutcome` atomically completes `Work` in a single transaction (Human-only for Root Work; Parent-accepted with changeset scope guard for Child Work).
- **Web Workbench & CLI**:
  - `@arbor/web`: React 19, TanStack Query, Tailwind CSS v4, and Radix UI workbench with bilingual UI, dual themes, live WebSocket invalidation, and Attention/approval workflows.
  - `arbor` CLI (`scripts/start-user.mjs`): background daemon management (`open`, `start`, `status`, `stop`, `doctor`), environment qualification (`check-environment`, `install-environment`), schema upgrades (`upgrade`), and user-data backup/restore (`backup`, `verify-backup`, `restore`).
- **Hexagonal Effect v4 Package DAG**:
  - 27 TypeScript backend/shared packages (`packages/*`, `adapters/*`, `apps/single-workspace`) plus `@arbor/web` (28 workspace packages total), strictly enforced by AST architecture tests (`pnpm architecture`) and production import audits (`scripts/governance/audit-imports.mjs`).

```text
                        ┌────────────────────────┐
                        │       apps/web         │
                        │ React 19 + Query + UI  │
                        └───────────┬────────────┘
                                    │ HTTP / WS
                        ┌───────────▼────────────┐
                        │ apps/single-workspace  │
                        │  composition + daemon  │
                        └─────┬────────────┬─────┘
                              │            │
                ┌─────────────▼─┐        ┌─▼──────────────────┐
                │  application  │        │ projection-runtime │
                │  & runtimes   │        └─────────┬──────────┘
                └───────┬───────┘                  │
                        │ ports                    │ ports
                ┌───────▼──────────────────────────▼──────────┐
                │                   ports                     │
                └───────┬──────────────────────────┬──────────┘
                        │                          │
                ┌───────▼───────┐        ┌─────────▼──────────┐
                │    domain     │        │     adapters/*     │
                │  (R = never)  │        │ SQLite/sandbox/LLM │
                └───────────────┘        └────────────────────┘
```

---

## Quick Start (From Source)

### Prerequisites

- Linux (`x64` or `arm64`)
- Node.js `24.21.0` (pinned in [`.nvmrc`](.nvmrc) and [`.node-version`](.node-version))
- `pnpm 12.4.2` (pinned via `packageManager` in [`package.json`](package.json))

### Install & Build

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @arbor/web build
```

### Run Locally

```bash
# User background daemon launcher (initializes XDG user data dir and opens the workbench)
node scripts/start-user.mjs open

# Incremental development mode (TypeScript build + daemon + Vite HMR web server)
pnpm dev

# Local foreground daemon (requires a pre-initialized database)
pnpm start
```

> **Note:** On first launch, configure a real model provider in the Web UI. After connectivity checks pass, Arbor opens the workbench where you can select or create a project directory. `ARBOR_DB`, `ARBOR_CONFIG`, `ARBOR_PROJECT_ROOT`, and port flags are for tests or advanced deployments, not ordinary user setup.

### Backup & Restore

Stop Arbor before taking a backup. Backups capture the SQLite database, content blobs, and project registrations (project source trees, provider API keys, and standalone sandbox authority files are managed separately—see [`docs/BACKUP_RESTORE.md`](docs/BACKUP_RESTORE.md)):

```bash
node scripts/start-user.mjs backup --to /path/to/backup-dir
node scripts/start-user.mjs verify-backup --from /path/to/backup-dir
node scripts/start-user.mjs restore --from /path/to/backup-dir --data-dir /path/to/new-data-dir
```

### Verification & Test Commands

```bash
# Full local static, unit, architecture, and web gate
pnpm check

# Individual checks
pnpm lint
pnpm typecheck
pnpm architecture
pnpm test
pnpm --filter @arbor/web typecheck
pnpm --filter @arbor/web build
pnpm --filter @arbor/web test

# Full release gate (pnpm check + real-process functional suite)
pnpm check:release
```

For current implementation boundaries, v2.0 convergence tracking, and Linux release qualification evidence, see [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) and [`docs/RELEASE_PROGRESS.md`](docs/RELEASE_PROGRESS.md).

---

## Documentation Map

| Area | Document | Description |
|---|---|---|
| Documentation Hub | [`docs/README.md`](docs/README.md) | Full index of product, design, engineering, and decision docs |
| Normative Design (v2.0) | [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) | Canonical problem, goals, and entry point into the frozen `00`–`03` design chain |
| Architecture | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Implementation map, runtime boundaries, and package DAG overview |
| Current State | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) | Executable baseline, schema `59` status, and honest qualification boundaries |
| CI Architecture | [`docs/engineering/ci-architecture.md`](docs/engineering/ci-architecture.md) | Impact-driven PR/Main/Nightly/Release pipelines and sharding design |
| Contributing | [`CONTRIBUTING.md`](CONTRIBUTING.md) | Change lifecycle, required gates, and review standards |
| Governance | [`GOVERNANCE.md`](GOVERNANCE.md) | Authority map, manual design governance, and live branch protection |
| Security | [`SECURITY.md`](SECURITY.md) | Supported versions, security boundaries, and private vulnerability reporting |
| Changelog | [`CHANGELOG.md`](CHANGELOG.md) | Release history (`[1.0.0]` and `[Unreleased]`) |
| Support | [`SUPPORT.md`](SUPPORT.md) | Where to ask questions, file structured issues, or report vulnerabilities |
| Code of Conduct | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | Contributor Covenant v2.1 community standards |
| License | [`LICENSE`](LICENSE) | MIT License |

---

## License

Arbor is licensed under the [MIT License](LICENSE). Bundled Node.js and third-party dependencies retain their respective licenses.
