<div align="center">

# Arbor

**A coding agent workbench for partitioning and managing agent work over the long term.**

Organize your codebase into persistent, sandboxed workspaces where agents take clear ownership, work in parallel, verify independently, and only surface what truly needs your attention.

<p>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/ci.yml"><img src="https://github.com/marcas-G/Arbor/actions/workflows/ci.yml/badge.svg" alt="Arbor CI" /></a>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml"><img src="https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml/badge.svg" alt="CodeQL" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/release-v1.0.0-0969da" alt="v1.0.0" /></a>
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

</div>

---

## Why Arbor?

Most coding agents treat engineering work as a throwaway chat thread. Arbor treats it as durable, partitioned work you can delegate and supervise over weeks.

| | Typical session-based coding agent | Arbor |
|---|---|---|
| **Task Partitioning** | Everything crowds into one fragile chat thread | Clear root workspace + isolated parallel child workspaces (`git worktree` or snapshot copy) |
| **Long-Term Management** | Context, conventions, and decisions vanish when a session ends | Persistent workspaces retain decisions, boundaries, permission grants, and history across tasks |
| **Your Attention** | Constant babysitting, re-prompting, and tool-by-tool micromanagement | Routine work runs autonomously; interrupts only for high-risk approvals, unknown blockers, and final diff review |
| **Trust & Recovery** | Prompt-only guardrails and self-graded checks | OS-enforced Linux sandboxes (`bwrap` + seccomp), independent read-only verification, and crash-safe in-place recovery |

---

## How It Works

```text
You  (goals, task boundaries, approvals, final diff review)
 │
 ▼
Root Workspace  (long-lived project owner · coordinates child work)
 ├── Child Workspace A  (git worktree / snapshot · Linux sandbox)
 ├── Child Workspace B  (git worktree / snapshot · Linux sandbox)
 └─► Independent Verification  (isolated copy · read-only + tests)
      └─► Parent & Human Review ──► Merge
```

- **Partition** — Give each long-lived area or parallel feature its own isolated workspace and permission ceiling.
- **Verify** — Every completed change is checked in a fresh temporary copy with read-only inspection and test commands only.
- **Accept** — Passing checks inform review, but never bypass parent or human acceptance before changes land.

---

## Quick Start

### Prerequisites

- **Linux** (`x64` or `arm64`) with **`bwrap`** (Bubblewrap) for native OS sandboxing
- **Node.js `24.21.0`** ([`.nvmrc`](.nvmrc)) and **`pnpm 12.4.2`** ([`package.json`](package.json))

### Install, Build & Launch

```bash
git clone https://github.com/marcas-G/Arbor.git && cd Arbor
pnpm install --frozen-lockfile
pnpm build && pnpm --filter @arbor/web build
node scripts/start-user.mjs open
```

On first launch, Arbor opens a browser setup wizard to connect a real model provider (**OpenAI**, **Anthropic**, **Google Gemini**, or any **OpenAI-compatible** endpoint such as DeepSeek, Qwen, or OpenRouter), verifies connectivity, and saves credentials locally before opening the workbench.

### Managing the Local Service

```bash
node scripts/start-user.mjs start   # Start background daemon
node scripts/start-user.mjs status  # Check daemon status
node scripts/start-user.mjs stop    # Stop background daemon
```

Run `node scripts/start-user.mjs doctor` to check local environment readiness, or use `pnpm start` (foreground daemon) and `pnpm dev` (live-reload development).

---

## Key Capabilities

- **Persistent Workspaces & Parallel Isolation** — Partition a repository into a long-lived root workspace and parallel child workspaces (`git worktree` or snapshot copy) so agents keep decisions and boundaries across tasks without colliding.

- **OS-Enforced Linux Sandboxes** — Confine agent commands inside `bwrap` + seccomp sandboxes with persistent per-workspace permission ceilings (`Plan`, `Ask`, or `Bypass`) and fail-closed defaults instead of prompt-only guardrails.

- **Attention-First Governance** — Let agents execute routine engineering work autonomously and surface a focused queue only when human judgment matters: out-of-bounds approvals, unresolved blockers, or final diff acceptance.

- **Independent Verification & Explicit Acceptance** — Run verification against an isolated temporary copy with read-only inspection and test commands only—passing tests never bypass parent or human acceptance before merge.

- **Multi-Provider & Crash-Safe Local Runtime** — Connect OpenAI, Anthropic, Google Gemini, or OpenAI-compatible models backed by durable local SQLite state, in-place recovery after interruptions, and built-in [backup & restore](docs/BACKUP_RESTORE.md).

---

## Development & Documentation

Contributors can iterate locally with `pnpm dev` and run the full release verification gate with `pnpm check:release` before opening a pull request.

| Area | Document | What You'll Find |
|---|---|---|
| Documentation Hub | [`docs/README.md`](docs/README.md) | Complete index of product, design, engineering, and decision docs |
| Problem & Goals | [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) | Core product goals and entry point into the canonical design chain |
| Architecture | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Runtime boundaries, package graph, and implementation map |
| Current State | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) | Executable baseline, capabilities, and honest release boundaries |
| CI Architecture | [`docs/engineering/ci-architecture.md`](docs/engineering/ci-architecture.md) | Impact-driven PR, Main, Nightly, and Release verification pipelines |
| Contributing | [`CONTRIBUTING.md`](CONTRIBUTING.md) | Development workflow, required gates, and review standards |
| Governance | [`GOVERNANCE.md`](GOVERNANCE.md) | Maintainer authority, design governance, and branch protection |
| Security | [`SECURITY.md`](SECURITY.md) | Security boundaries, supported versions, and private vulnerability reporting |
| Changelog | [`CHANGELOG.md`](CHANGELOG.md) | Release history and upcoming changes |
| Support | [`SUPPORT.md`](SUPPORT.md) | Questions, issue reporting, and escalation channels |
| Code of Conduct | [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | Community standards and expectations |
| License | [`LICENSE`](LICENSE) | MIT License |

---

Arbor is open-source software licensed under the [MIT License](LICENSE).
