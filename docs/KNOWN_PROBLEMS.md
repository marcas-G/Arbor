# Known Problems (Migrated to GitHub Issues)

> [!IMPORTANT]
> **Governance Migration Notice (2026-11-29, Issue [#71](https://github.com/marcas-G/Arbor/issues/71)):** This file is no longer maintained as an active defect tracker. All active defects, release blockers, technical debt, and architecture cleanup items are tracked in **GitHub Issues** and **GitHub Milestones**.
>
> **Do not add new `## KP-` or `### KP-` sections to this file**—CI governance guards (`scripts/governance/check-planning-archive.mjs` and `scripts/ci/health-metrics.mjs --enforce`) fail closed if any inline problem block is reintroduced.

## How to View and File Issues

- **Browse active defects and roadmap items**:
  - All confirmed bugs: [`is:issue is:open label:type/bug`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Atype%2Fbug)
  - Release blockers (`P0`): [`is:issue is:open label:priority/p0`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Apriority%2Fp0)
  - High-priority issues (`P1`): [`is:issue is:open label:priority/p1`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Apriority%2Fp1)
  - Technical debt & structural convergence: [`is:issue is:open label:type/technical-debt`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Atype%2Ftechnical-debt)
- **File a new issue**: Use the repository issue forms (`.github/ISSUE_TEMPLATE/`: `bug_report.yml`, `technical_debt.yml`, `feature_or_proposal.yml`) and apply `type/*`, `priority/*`, and `area/*` labels per `.github/labels.json`. Triage and closure rules are documented in [`docs/engineering/issue-triage.md`](engineering/issue-triage.md).
- **Frozen Design Chain Design Gaps**: Both `R1-01` (`DeliverableId` prefix aligned to `del_`) and `R1-02` (automatic backup manifest filename aligned to `backup.json`) were formally resolved via manual governance in [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md) and archived in [`docs/OPEN_QUESTIONS.md`](OPEN_QUESTIONS.md). **`0` open Design Gaps** remain. Any newly discovered semantic conflict with `docs/design/**` must be recorded as a Design Gap rather than silently edited on a coding branch.

## Historical `KP-000`–`KP-021` Migration Index

The full historical log is preserved in Git history (final pre-migration snapshot at `279776ea:docs/KNOWN_PROBLEMS.md`). All 22 historical `KP-*` IDs map one-to-one to permanent GitHub Issues below:

| Historical ID | GitHub Issue | Status at Migration | Priority Label | Summary |
|---|---|---|---|---|
| `KP-000` | [#77](https://github.com/marcas-G/Arbor/issues/77) | OPEN | `priority/p0` | Missing installable official Linux release artifacts for end users |
| `KP-001` | [#80](https://github.com/marcas-G/Arbor/issues/80) | OPEN | `priority/p0` | Missing clean-checkout bundle smoke test and release qualification gate |
| `KP-002` | [#78](https://github.com/marcas-G/Arbor/issues/78) | OPEN | `priority/p0` | Cross-version automatic upgrade preserving user databases (filed at schema 57; public baseline is now schema 59) |
| `KP-003` | [#79](https://github.com/marcas-G/Arbor/issues/79) | OPEN | `priority/p0` | Full command-task end-to-end delivery qualification on Linux (unqualified hosts default to `Disabled`) |
| `KP-004` | [#81](https://github.com/marcas-G/Arbor/issues/81) | OPEN | `priority/p2` | Transport layer lacks multi-principal remote Project visibility isolation |
| `KP-005` | [#82](https://github.com/marcas-G/Arbor/issues/82) | OPEN | `priority/p0` | Native real-provider protocol adapters and release support matrix |
| `KP-006` | [#83](https://github.com/marcas-G/Arbor/issues/83) | OPEN | `priority/p1` | Disposition and manifest cleanup for `tests/functional/pending/` |
| `KP-007` | [#84](https://github.com/marcas-G/Arbor/issues/84) | OPEN | `priority/p1` | Drift between historical audit evidence and maintained status/gap markers |
| `KP-008` | [#132](https://github.com/marcas-G/Arbor/issues/132) | CLOSED (`completed`) | `priority/p3` | Web single-chunk > 500 kB build warning (resolved via route-level `React.lazy` in `AppRouter.tsx`) |
| `KP-009` | [#85](https://github.com/marcas-G/Arbor/issues/85) | OPEN | `priority/p1` | Real-provider scenario qualification journey not yet wired into a controlled CI channel |
| `KP-010` | [#133](https://github.com/marcas-G/Arbor/issues/133) | CLOSED (`completed`) | `priority/p0` | Local HTTP/WebSocket `Host` and `Origin` validation gap (fixed in `transport/server.ts`) |
| `KP-011` | [#86](https://github.com/marcas-G/Arbor/issues/86) | OPEN | `priority/p0` | Missing scheduled automatic backups and user-facing missing-blob recovery UI |
| `KP-012` | [#134](https://github.com/marcas-G/Arbor/issues/134) | CLOSED (`completed`) | `priority/p0` | Persistent block and UI grant recovery after file-write permission denial (fixed and verified; command/verifier scope tracked in #79 / #76) |
| `KP-013` | [#87](https://github.com/marcas-G/Arbor/issues/87) | OPEN | `priority/p0` | Tool surface missing standalone `edit`/`delete`/`move` and web-query tools |
| `KP-014` | [#88](https://github.com/marcas-G/Arbor/issues/88) | OPEN | `priority/p0` | Network tools and external extensions missing production-grade isolated execution boundaries |
| `KP-015` | [#89](https://github.com/marcas-G/Arbor/issues/89) | OPEN | `priority/p0` | Unified real-world acceptance for parallel Child Workspaces, networking, and stop/resume |
| `KP-016` | [#90](https://github.com/marcas-G/Arbor/issues/90) | OPEN | `priority/p0` | Workspace default sandbox execution landed in source (filed at schema 57; current baseline schema 59), full bundle acceptance pending |
| `KP-017` | [#76](https://github.com/marcas-G/Arbor/issues/76) | OPEN | `priority/p0` | Independent verifier command sandbox policy binding for automated command verification |
| `KP-018` | [#75](https://github.com/marcas-G/Arbor/issues/75) | OPEN | `priority/p1` | Executable command approval form redacted `command`/`cwd` to `[redacted]` while still permitting approval |
| `KP-019` | [#91](https://github.com/marcas-G/Arbor/issues/91) | OPEN | `priority/p1` | `provider-fake` / `provider-testecho` statically imported by production composition root |
| `KP-020` | [#92](https://github.com/marcas-G/Arbor/issues/92) | OPEN | `priority/p0` | Full release-bundle journey acceptance for terminal provider-failure `Work`-revision readmission hold |
| `KP-021` | [#135](https://github.com/marcas-G/Arbor/issues/135) | CLOSED (`completed`) | `priority/p1` | Intermittent count-assertion flake in reconcilable approval-drift functional test (fixed in PR #12 / #22) |

<!--
Frozen historical KP ID anchors retained solely for scripts/testing/check-manifest.mjs pending-disposition cross-reference validation (KP-000..KP-021; do not append new entries):
## KP-000 -> #77
## KP-001 -> #80
## KP-002 -> #78
## KP-003 -> #79
## KP-004 -> #81
## KP-005 -> #82
## KP-006 -> #83
## KP-007 -> #84
## KP-008 -> #132
## KP-009 -> #85
## KP-010 -> #133
## KP-011 -> #86
## KP-012 -> #134
## KP-013 -> #87
## KP-014 -> #88
## KP-015 -> #89
## KP-016 -> #90
## KP-017 -> #76
## KP-018 -> #75
## KP-019 -> #91
## KP-020 -> #92
## KP-021 -> #135
-->
