<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arbor-hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/arbor-hero-light.svg" />
  <img src="docs/assets/arbor-hero-light.svg" alt="Arbor" width="420" />
</picture>

**A coding agent workbench for partitioning and managing agent work over the long term.**

Organize your codebase into persistent, sandboxed workspaces where agents take clear ownership, work in parallel, verify independently, and only surface what truly needs your attention.

<p>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/marcas-G/Arbor/ci.yml?branch=master&amp;style=flat-square&amp;label=CI" alt="Arbor CI" /></a>
  <a href="https://github.com/marcas-G/Arbor/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/marcas-G/Arbor/codeql.yml?branch=master&amp;style=flat-square&amp;label=CodeQL" alt="CodeQL" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f6a4b?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/marcas-G/Arbor/releases/latest"><img src="https://img.shields.io/github/v/release/marcas-G/Arbor?style=flat-square&amp;label=Release&amp;color=2b5b78" alt="GitHub Release" /></a>
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="#why-arbor">Why Arbor</a> ·
  <a href="#how-it-works">How It Works</a> ·
  <a href="#permission-modes">Permission Modes</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Docs</a>
</p>

<br />

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arbor-workbench-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/arbor-workbench-light.png" />
    <img src="docs/assets/arbor-workbench-light.png" alt="Arbor Workbench showing a root workspace coordinating isolated child workspaces, Plan/Ask/Bypass permission modes, and independent verification summaries" width="880" />
  </picture>
  <br />
  <em>Arbor Workbench — partition work across persistent child workspaces, control per-workspace permissions, and review independently verified outcomes.</em>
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

**Scope.** Arbor is a Linux-first, local, single-user coding agent. It reads and edits files in a project directory you choose, runs commands, builds and tests inside a sandbox, and supports approvals, verification, stop and in-place recovery. It is not a chat-only product, and it does not offer multi-user or remote shared access.

---

## How It Works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/arbor-flow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/arbor-flow-light.svg" />
    <img src="docs/assets/arbor-flow-light.svg" alt="Arbor workflow: You set goals and boundaries, Root Workspace partitions work into sandboxed Child Workspaces and Read-Only Subagents, changes pass through Independent Verification on a read-only copy, and land only after Diff Review and Acceptance." width="840" />
  </picture>
  <br />
  <em>Partition work into isolated workspaces, verify changes on a fresh read-only copy, and merge only after explicit review.</em>
</p>

- **Partition** — Give each long-lived area or parallel feature its own isolated workspace and permission ceiling.
- **Verify** — Every completed change is checked in a fresh temporary copy with read-only inspection and test commands only.
- **Accept** — Passing checks inform review, but never bypass parent or human acceptance before changes land.

---

## Permission Modes

Every workspace runs inside a Linux OS sandbox (`bwrap` + seccomp) paired with an explicit, persistent permission mode:

| Mode | What the Agent Can Do | When to Use |
|---|---|---|
| **`Plan`** | Read files, inspect history, and propose plans — no edits or mutating commands | Scoping refactors, auditing unfamiliar code, or reviewing risks |
| **`Ask`** *(Default)* | Work autonomously inside the workspace sandbox; pauses to ask before high-risk or out-of-bounds actions | Everyday feature work and supervised parallel delegation |
| **`Bypass`** | Execute autonomously up to the workspace's OS sandbox ceiling without per-action prompts | Trusted, tightly scoped child workspaces with clear diff review |

Permission grants persist across tasks and restarts, and a child workspace can never exceed its parent's current ceiling.

> [!NOTE]
> In `v3.2.0`, new workspaces start with the sandbox's host-network mode. The v4.0 design changes the default to a proxy-controlled network that blocks local and private addresses, with per-domain approval in `Ask` mode; see [`docs/guides/NETWORK_REQUIREMENTS.md`](docs/guides/NETWORK_REQUIREMENTS.md) and [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) for what has landed.

---

## Quick Start

### Install the Linux Release *(Recommended)*

**Prerequisites:** **Linux** (`x64` or `arm64`) with **`bwrap`** (Bubblewrap). Prebuilt [GitHub Releases](https://github.com/marcas-G/Arbor/releases/latest) (`v3.2.0`) bundle their own Node.js runtime and verify SHA-256 checksums automatically.

```bash
curl -fsSL https://github.com/marcas-G/Arbor/releases/latest/download/install.sh | bash
arbor open
```

Prefer manual verification? Download `arbor-3.2.0-linux-x64.tar.gz` or `arbor-3.2.0-linux-arm64.tar.gz` together with `SHA256SUMS` from the [latest release](https://github.com/marcas-G/Arbor/releases/latest), then pass `--archive` to `install.sh`.

> [!TIP]
> On first launch, Arbor opens a local browser setup wizard to connect a real model provider (**OpenAI**, **Anthropic**, **Google Gemini**, or any **OpenAI-compatible** endpoint such as DeepSeek, Qwen, or OpenRouter), verifies connectivity, and saves credentials privately before opening the workbench.

### Run from Source

Requires **Node.js `24.21.0`** ([`.nvmrc`](.nvmrc)) and **`pnpm 12.4.2`** ([`package.json`](package.json)) in addition to Linux with `bwrap`:

```bash
git clone https://github.com/marcas-G/Arbor.git && cd Arbor
pnpm install --frozen-lockfile
pnpm build && pnpm --filter @arbor/web build
node scripts/cli/start-user.mjs open
```

<details>
<summary>More CLI &amp; contributor commands</summary>

```bash
# Installed CLI lifecycle & diagnostics
arbor start                         # Start background daemon
arbor status                        # Check daemon status
arbor stop                          # Stop background daemon
arbor doctor                        # Check Linux sandbox & runtime readiness

# From-source & contributor commands
node scripts/cli/start-user.mjs doctor  # Check sandbox & runtime readiness from source
pnpm start                              # Foreground daemon
pnpm dev                                # Live-reload development workbench
pnpm check:release                      # Full contributor release verification gate
```

</details>

---

## Key Capabilities

- **Persistent Workspaces & Parallel Isolation** — Partition a repository into a long-lived root workspace and parallel child workspaces (`git worktree` or snapshot copy) so agents retain decisions across tasks without colliding.
- **OS-Enforced Linux Sandboxes** — Confine agent commands inside `bwrap` + seccomp sandboxes with persistent per-workspace permission ceilings (`Plan`, `Ask`, or `Bypass`) and fail-closed defaults.
- **Attention-First Governance** — Execute routine engineering work autonomously and surface a focused queue only for out-of-bounds approvals, unresolved blockers, or final diff acceptance.
- **Independent Verification & Explicit Acceptance** — Check finished work in an isolated temporary copy with read-only tools and tests only; passing checks never bypass parent or human sign-off.
- **Extensions** — MCP servers, Skills, lifecycle hooks and plugins, scheduled prompts and notification webhooks, all running inside the same workspace sandbox and approval rules.
- **Multi-Provider & Crash-Safe Local Runtime** — Connect OpenAI, Anthropic, Google Gemini, or OpenAI-compatible models backed by durable local SQLite state, in-place recovery, and [backup & restore](docs/guides/BACKUP_RESTORE.md).

---

## Documentation

| Area | Document | Summary |
|---|---|---|
| Daily Workflow | [`docs/guides/WORKFLOW.md`](docs/guides/WORKFLOW.md) | End-to-end walkthrough of workspace partitioning, `Plan`/`Ask`/`Bypass` modes, verification, and diff acceptance |
| Model Providers | [`docs/guides/PROVIDERS.md`](docs/guides/PROVIDERS.md) | Native provider matrix, `arbor.config.json` setup, secret handling, and connectivity checks |
| Network | [`docs/guides/NETWORK_REQUIREMENTS.md`](docs/guides/NETWORK_REQUIREMENTS.md) | Network modes, domain approvals, proxies, and what workspaces can reach |
| Backup & Restore | [`docs/guides/BACKUP_RESTORE.md`](docs/guides/BACKUP_RESTORE.md) | Manual, scheduled and pre-upgrade backups, verification, and restore |
| Troubleshooting | [`docs/guides/TROUBLESHOOTING.md`](docs/guides/TROUBLESHOOTING.md) | Common Linux fixes for `bwrap`/seccomp, `systemd --user`, proxies, ports, and recovery |
| Documentation Hub | [`docs/README.md`](docs/README.md) | Complete index of user guides, design specs, engineering docs, and decision records |
| Problem & Goals | [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) | Core product goals and entry point to the canonical design chain |
| Architecture | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Runtime boundaries, package graph, and implementation map |
| Current State | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) | Executable baseline, capabilities, and honest release boundaries |
| Contributing | [`CONTRIBUTING.md`](CONTRIBUTING.md) | Local dev setup, workflow, required gates, and review standards |

<details>
<summary>Governance, security &amp; community policies</summary>

- [`GOVERNANCE.md`](GOVERNANCE.md) — Maintainer authority, design governance, and branch protection
- [`SECURITY.md`](SECURITY.md) — Threat model, supported versions, and private vulnerability reporting
- [`SUPPORT.md`](SUPPORT.md) — Questions, structured issue forms, and escalation channels
- [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — Community standards and expectations
- [`CHANGELOG.md`](CHANGELOG.md) — Release history and upcoming changes
- [`docs/engineering/ci-architecture.md`](docs/engineering/ci-architecture.md) — PR, Main, Nightly, and Release CI pipelines

</details>

---

Arbor is open-source software licensed under the [MIT License](LICENSE).
