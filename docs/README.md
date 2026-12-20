# Arbor Documentation Hub

This index organizes Arbor's documentation by authority. The frozen design chain (`docs/design/**`) owns product semantics and says what the code **should** do; [`CURRENT_STATE.md`](CURRENT_STATE.md) says what the code **does** today and lists every known gap between the two. Any other conflict with the design chain is recorded as a Design Gap under [GOVERNANCE.md](../GOVERNANCE.md).

Language: the design chain and decision records are written in Chinese; user guides, status and engineering documents are in English.

## 1. User Guides (`docs/guides/`)

| Document | Purpose |
|---|---|
| [guides/WORKFLOW.md](guides/WORKFLOW.md) | Daily workflow: workspace partitioning, `Plan`/`Ask`/`Bypass` modes, independent verification, and diff acceptance |
| [guides/NETWORK_REQUIREMENTS.md](guides/NETWORK_REQUIREMENTS.md) | Network modes, domain approvals, configured destinations, and host proxy/firewall requirements |
| [guides/PROVIDERS.md](guides/PROVIDERS.md) | Model provider support matrix, `arbor.config.json` configuration, and credential security |
| [guides/BACKUP_RESTORE.md](guides/BACKUP_RESTORE.md) | User-data backup, verification, and restore procedures |
| [guides/TROUBLESHOOTING.md](guides/TROUBLESHOOTING.md) | Linux environment troubleshooting (`bwrap`/seccomp, `systemd --user`, proxies, ports, DB recovery) |

## 2. Current State

| Document | Purpose |
|---|---|
| [CURRENT_STATE.md](CURRENT_STATE.md) | What the code does today, release readiness, and the v4.0 design gaps |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Current implementation map, package DAG, and runtime wiring |
| [CURRENT_FOCUS.md](CURRENT_FOCUS.md) | Owner's steering card: priorities, freeze zones, protected paths, automation knobs |
| [KNOWN_PROBLEMS.md](KNOWN_PROBLEMS.md) | Historical `KP-000`–`KP-021` index mapped to GitHub Issues |
| [reports/ENGINEERING_HEALTH.md](reports/ENGINEERING_HEALTH.md) | Health metrics, coverage, complexity, and quality-gate baselines |
| [reports/architecture-audit/README.md](reports/architecture-audit/README.md) | Reproducible architecture audit reports |

## 3. Frozen Design Chain (v4.0, Chinese)

`docs/design/**` is manually governed and verified by `scripts/governance/check-design-chain.mjs` against [`design/v4-baseline-manifest.json`](design/v4-baseline-manifest.json).

| Document | Owns |
|---|---|
| [00-problem-goals.md](design/00-problem-goals.md) | Problems P1–P9, goals G1–G9, success criteria, non-goals |
| [01-scenarios.md](design/01-scenarios.md) | Observable scenarios S0–S5 and the scenario–goal matrix |
| [02-system-design.md](design/02-system-design.md) | Domain semantics: workspaces and work, dual-axis permissions, network and control-plane boundaries, context and memory, verification, recovery, extension governance, invariants |
| [03-detailed-implementation-design.md](design/03-detailed-implementation-design.md) | Commands, tools, ports, persistence, transport, v4.0 roadmap (`V4-S1`–`S4`), and the parameter table (all numeric values) |
| [implementation/README.md](design/implementation/README.md) | Index of implementation contracts |
| [implementation/00-naming-conventions.md](design/implementation/00-naming-conventions.md) | Plain terms used in the design chain and their code identifiers |

Domain contracts (`design/implementation/domains/`):

| Contract | Scope |
|---|---|
| [01-workspace-and-isolation.md](design/implementation/domains/01-workspace-and-isolation.md) | Project binding, isolation roots, protected paths, changeset delivery and merge |
| [02-work-verification-acceptance.md](design/implementation/domains/02-work-verification-acceptance.md) | `Work` lifecycle, steering, in-place recovery, delivery gate, verification, atomic acceptance |
| [03-permissions-sandbox-network.md](design/implementation/domains/03-permissions-sandbox-network.md) | Dual-axis permissions, unified approvals, `bwrap`, proxy, domain list, network grants, preview gateway |
| [04-conversation-context-runtime.md](design/implementation/domains/04-conversation-context-runtime.md) | Planner × executor runtime, context management, event inbox, session generations, memory |
| [05-tools-and-providers.md](design/implementation/domains/05-tools-and-providers.md) | Tool surface, command classifier, model protocol adapters |
| [06-persistence-recovery-ops.md](design/implementation/domains/06-persistence-recovery-ops.md) | SQLite, crash recovery, background activities, backup and upgrade |
| [07-transport-and-web-surface.md](design/implementation/domains/07-transport-and-web-surface.md) | Control-plane authentication, routes, Web workbench, TUI and headless CLI |
| [08-inter-workspace-protocol.md](design/implementation/domains/08-inter-workspace-protocol.md) | Tree-shaped workspace collaboration protocol |
| [09-extensions.md](design/implementation/domains/09-extensions.md) | Extension sources and trust, Skills, MCP, hooks, plugins, schedules, notifications, integrations, destination rules |

## 4. Decision Records (`docs/decisions/`)

Decision records explain why and how a change to the design chain was authorized. The current baseline is set by:

- [`2026-12-20-arbor-v4-0-docs-reorganization-network-and-extensions.md`](decisions/2026-12-20-arbor-v4-0-docs-reorganization-network-and-extensions.md) — v4.0: documentation reorganization, controlled default network, control-plane isolation, extension governance, plain naming (SHA-256 pinned by the v4 manifest)

Earlier records (v1 product decisions, v2 convergence, v3.0 and v3.1 runtime decisions, security fixes) remain in [`decisions/`](decisions/) for provenance. Pre-v2.0 phase archives are preserved in git history (tag `v0.1.0`).

## 5. Engineering Practices (`docs/engineering/`)

- [engineering/README.md](engineering/README.md) — Module boundaries, 800-line source limit, testing, and CI overview
- [engineering/ci-architecture.md](engineering/ci-architecture.md) — PR, Main, Nightly, and Release CI architecture
- [engineering/issue-triage.md](engineering/issue-triage.md) — Issue forms, labels, Definition of Ready and Done
- [engineering/code-organization.md](engineering/code-organization.md) — File placement and structural conventions
- [engineering/effect-conventions.md](engineering/effect-conventions.md) — Effect v4 development standards
- [engineering/semantic-naming-policy.md](engineering/semantic-naming-policy.md) — Semantic naming policy for code identifiers
- [engineering/provider-boundaries.md](engineering/provider-boundaries.md) — Model provider boundary rules
- [engineering/test-effectiveness.md](engineering/test-effectiveness.md) — Proof levels, escape analysis, and test governance

## 6. Repository-Root Policies

- [README.md](../README.md) / [README.zh-CN.md](../README.zh-CN.md) — Project overview and Quick Start
- [AGENTS.md](../AGENTS.md) — Agent entry point: hard rules and pointers
- [GOVERNANCE.md](../GOVERNANCE.md) — Authority map, change control, and branch protection
- [CONTRIBUTING.md](../CONTRIBUTING.md) — Change lifecycle and verification commands
- [SECURITY.md](../SECURITY.md) — Supported versions, security boundaries, and vulnerability reporting
- [SUPPORT.md](../SUPPORT.md) — Support and issue routing
- [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) — Contributor Covenant v2.1
- [CHANGELOG.md](../CHANGELOG.md) — Release notes
