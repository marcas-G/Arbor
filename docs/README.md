# Arbor Documentation Hub

This index organizes Arbor's documentation by authority and purpose. When a status or engineering note disagrees with the frozen design chain, the frozen design chain owns product semantics and any conflict must be recorded as a Design Gap under [GOVERNANCE.md](../GOVERNANCE.md).

## 1. User Guides (`docs/guides/`)

| Document | Purpose |
|---|---|
| [guides/WORKFLOW.md](guides/WORKFLOW.md) | Daily workflow: workspace partitioning, `Plan`/`Ask`/`Bypass` modes, independent verification, and diff acceptance |
| [guides/PROVIDERS.md](guides/PROVIDERS.md) | Model provider support matrix, `arbor.config.json` configuration, and credential security |
| [guides/TROUBLESHOOTING.md](guides/TROUBLESHOOTING.md) | Linux environment troubleshooting (`bwrap`/seccomp, `systemd --user`, proxies, ports, DB recovery) |
| [guides/BACKUP_RESTORE.md](guides/BACKUP_RESTORE.md) | User-data backup, verification, and restore procedures |
| [guides/NETWORK_REQUIREMENTS.md](guides/NETWORK_REQUIREMENTS.md) | Controlled network egress and sandboxed proxy requirements |

## 2. Current State & Product Overview

| Document | Purpose |
|---|---|
| [PROJECT_INTENT.md](PROJECT_INTENT.md) | Product-facing purpose and target boundaries (non-normative) |
| [CURRENT_FOCUS.md](CURRENT_FOCUS.md) | Human steering card: active priorities, freeze zones, protected boundaries, and automation backpressure knobs |
| [CURRENT_STATE.md](CURRENT_STATE.md) | Current executable implementation snapshot, schema `59` baseline, and qualification limits |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Current implementation map, package DAG, and runtime wiring |
| [reports/RELEASE_PROGRESS.md](reports/RELEASE_PROGRESS.md) | Linux delivery readiness matrix and remaining release blockers |
| [KNOWN_PROBLEMS.md](KNOWN_PROBLEMS.md) | Historical `KP-000`–`KP-021` index mapped to active GitHub Issues |
| [OPEN_QUESTIONS.md](OPEN_QUESTIONS.md) | Resolved product decisions and closed Design Gaps (`R1-01`, `R1-02`) |
| [reports/ENGINEERING_HEALTH.md](reports/ENGINEERING_HEALTH.md) | Health metrics, coverage, complexity, and quality-gate baselines |
| [reports/architecture-audit/README.md](reports/architecture-audit/README.md) | Reproducible architecture complexity audit reports |

## 3. Frozen Normative Design Chain (`v3.0`)

`docs/design/**` is manually governed source of truth and verified by `scripts/governance/check-design-chain.mjs` against [`docs/design/v3-baseline-manifest.json`](design/v3-baseline-manifest.json).

- [00-problem-goals.md](design/00-problem-goals.md) — Purpose, goals, and success criteria
- [01-scenarios.md](design/01-scenarios.md) — Observable end-to-end scenarios
- [02-system-design.md](design/02-system-design.md) — Domain semantics, Dual-LLM Semantic-CPU architecture, two-tier Dreaming memory, and invariants
- [03-detailed-implementation-design.md](design/03-detailed-implementation-design.md) — Executable contracts, Schema 60, ports, package DAG, and v3.0 implementation roadmap (`V3-S1`–`V3-S3`)
- [implementation/README.md](design/implementation/README.md) & [implementation/00-naming-conventions.md](design/implementation/00-naming-conventions.md) — Implementation contract index and canonical naming conventions
- Domain sub-contracts (`docs/design/implementation/domains/`):
  - [01-workspace-and-isolation.md](design/implementation/domains/01-workspace-and-isolation.md)
  - [02-work-verification-acceptance.md](design/implementation/domains/02-work-verification-acceptance.md)
  - [03-permissions-sandbox-network.md](design/implementation/domains/03-permissions-sandbox-network.md)
  - [04-conversation-context-runtime.md](design/implementation/domains/04-conversation-context-runtime.md)
  - [05-tools-and-providers.md](design/implementation/domains/05-tools-and-providers.md)
  - [06-persistence-recovery-ops.md](design/implementation/domains/06-persistence-recovery-ops.md)
  - [07-transport-and-web-surface.md](design/implementation/domains/07-transport-and-web-surface.md)
  - [08-inter-workspace-protocol.md](design/implementation/domains/08-inter-workspace-protocol.md)

> **Historical archives:** Prior pre-`v2.0` phase archives (`P1`–`P17`, `MAC`), proposals, verification reports, and planning records are preserved in git history (tag `v0.1.0`) and superseded by the `v3.0` design chain above.

## 4. Engineering Practices (`docs/engineering/`)

- [engineering/README.md](engineering/README.md) — Module boundaries, 800-line source limit, testing, and CI overview
- [engineering/ci-architecture.md](engineering/ci-architecture.md) — PR, Main, Nightly, and Release CI architecture, sharding, and caching
- [engineering/issue-triage.md](engineering/issue-triage.md) — Structured issue forms, declarative labels, DoR, and DoD
- [engineering/code-organization.md](engineering/code-organization.md) — File placement and structural conventions
- [engineering/effect-conventions.md](engineering/effect-conventions.md) — Effect v4 development standards (`E01`–`E12`)
- [engineering/semantic-naming-policy.md](engineering/semantic-naming-policy.md) & [engineering/naming-vocabulary.md](engineering/naming-vocabulary.md) — Semantic naming policy and vocabulary reference
- [engineering/architecture-evolution.md](engineering/architecture-evolution.md) — Capability-oriented refactoring plan
- [engineering/provider-boundaries.md](engineering/provider-boundaries.md) — Model provider boundary rules
- [engineering/test-effectiveness.md](engineering/test-effectiveness.md) — Proof levels, escape analysis, and test governance
- [engineering/source-governance-backlog.md](engineering/source-governance-backlog.md) & [engineering/agent-runtime-module-audit.md](engineering/agent-runtime-module-audit.md) — Oversized file and runtime module audits

## 5. Accepted Decisions (`docs/decisions/`)

- [`docs/decisions/`](decisions/) — Active current-cycle governance decision records:
  - [`2026-12-16-arbor-v3-dual-llm-semantic-cpu-and-memory.md`](decisions/2026-12-16-arbor-v3-dual-llm-semantic-cpu-and-memory.md) — `v3.0` Dual-LLM Semantic-CPU & Two-Tier Dreaming Memory decision (SHA-256 pinned by `docs/design/v3-baseline-manifest.json`)
  - [`2026-12-08-drp-6-httponly-session-cookie-and-auth-fix.md`](decisions/2026-12-08-drp-6-httponly-session-cookie-and-auth-fix.md) — `DRP-6` HttpOnly session cookie & auth fixes
  - [`2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md) — `R1-01` (`del_`) & `R1-02` (`backup.json`) design-gap resolution
  - [`2026-12-01-design-v2-convergence.md`](decisions/2026-12-01-design-v2-convergence.md) — Historical `v2.0` design-chain convergence decision
  - [`2026-11-29-v1-backend-product-decisions.md`](decisions/2026-11-29-v1-backend-product-decisions.md) — Backend `v1` product decisions
  - [`2026-11-29-v1-frontend-product-decisions.md`](decisions/2026-11-29-v1-frontend-product-decisions.md) — Frontend `v1` product decisions

## 6. Repository-Root Policies & Guides

- [README.md](../README.md) / [README.zh-CN.md](../README.zh-CN.md) — Project storefront and Quick Start
- [AGENTS.md](../AGENTS.md) — Agent entry point, package DAG table, and hard engineering rules
- [GOVERNANCE.md](../GOVERNANCE.md) — Authority map, change control, and branch protection
- [CONTRIBUTING.md](../CONTRIBUTING.md) — Standard change lifecycle and verification commands
- [SECURITY.md](../SECURITY.md) — Supported versions, security boundaries, and vulnerability reporting
- [SUPPORT.md](../SUPPORT.md) — Support and issue routing
- [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) — Contributor Covenant v2.1
- [CHANGELOG.md](../CHANGELOG.md) — Release notes
- [FIRST_RELEASE.md](FIRST_RELEASE.md) — Linux first-release user delivery contract
