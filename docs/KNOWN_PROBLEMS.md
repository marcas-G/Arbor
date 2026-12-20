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
- **Frozen Design Chain Design Gaps**: Both `R1-01` (`DeliverableId` prefix aligned to `del_`) and `R1-02` (automatic backup manifest filename aligned to `backup.json`) were formally resolved via manual governance in [`docs/decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md`](decisions/2026-12-02-r1-01-r1-02-design-gap-resolution.md) (the former `docs/OPEN_QUESTIONS.md` archive was removed in v4.0; history remains in git). The v4.0 design-ahead-of-code items in [`docs/CURRENT_STATE.md`](CURRENT_STATE.md) §4 are accepted design work, not open Design Gaps. Any newly discovered semantic conflict with `docs/design/**` must be recorded as a Design Gap rather than silently edited on a coding branch.

## Historical `KP-000`–`KP-021` Migration Index

The full historical log is preserved in Git history (final pre-migration snapshot at `279776ea:docs/KNOWN_PROBLEMS.md`). All 22 historical `KP-*` IDs map one-to-one to permanent GitHub Issues below:

| Historical ID | GitHub Issue | Current GitHub Status | Priority Label | Summary |
|---|---|---|---|---|
| `KP-000` | [#77](https://github.com/marcas-G/Arbor/issues/77) | CLOSED (`completed`) | `priority/p0` | Installable official Linux release artifacts for end users (`v1.0.0`–`v3.1.0` published) |
| `KP-001` | [#80](https://github.com/marcas-G/Arbor/issues/80) | CLOSED (`completed`) | `priority/p0` | Clean-checkout bundle smoke test and release qualification gate |
| `KP-002` | [#78](https://github.com/marcas-G/Arbor/issues/78) | OPEN | `priority/p0` | Retained user-database cross-version automatic upgrade qualification (`v1.0.0` Schema 59 → `v3.1.0` Schema 61) |
| `KP-003` | [#79](https://github.com/marcas-G/Arbor/issues/79) | OPEN | `priority/p0` | Full command-task & orphan-sandbox cleanup end-to-end delivery qualification on Linux |
| `KP-004` | [#81](https://github.com/marcas-G/Arbor/issues/81) | OPEN | `priority/p2` | Transport layer lacks multi-principal remote Project visibility isolation |
| `KP-005` | [#82](https://github.com/marcas-G/Arbor/issues/82) | CLOSED (`completed`) | `priority/p0` | Native real-provider protocol adapters (`openai-responses`, `anthropic-messages`, `gemini-generate-content`) |
| `KP-006` | [#83](https://github.com/marcas-G/Arbor/issues/83) | CLOSED (`completed`) | `priority/p1` | Disposition ledger and manifest governance for `tests/functional/pending/` |
| `KP-007` | [#84](https://github.com/marcas-G/Arbor/issues/84) | CLOSED (`completed`) | `priority/p1` | Historical audit evidence and maintained status/gap marker convergence |
| `KP-008` | [#132](https://github.com/marcas-G/Arbor/issues/132) | CLOSED (`completed`) | `priority/p3` | Web single-chunk > 500 kB build warning (resolved via route-level `React.lazy` in `AppRouter.tsx`) |
| `KP-009` | [#85](https://github.com/marcas-G/Arbor/issues/85) | OPEN | `priority/p1` | Real-provider scenario qualification journey not yet wired into a controlled CI channel |
| `KP-010` | [#133](https://github.com/marcas-G/Arbor/issues/133) | CLOSED (`completed`) | `priority/p0` | Local HTTP/WebSocket `Host` and `Origin` validation gap (fixed in `transport/server.ts`) |
| `KP-011` | [#86](https://github.com/marcas-G/Arbor/issues/86) | OPEN | `priority/p0` | Scheduled automatic backups and user-facing missing-blob recovery |
| `KP-012` | [#134](https://github.com/marcas-G/Arbor/issues/134) | CLOSED (`completed`) | `priority/p0` | Persistent block and UI grant recovery after file-write permission denial (fixed and verified; command/verifier scope tracked in #79 / #76) |
| `KP-013` | [#87](https://github.com/marcas-G/Arbor/issues/87) | CLOSED (`completed`) | `priority/p0` | Built-in `edit`/`delete`/`move`, `fetch`, and optional user-keyed `websearch` tools |
| `KP-014` | [#88](https://github.com/marcas-G/Arbor/issues/88) | CLOSED (`completed`) | `priority/p0` | Network V2 isolated execution boundaries and disabled unbacked dynamic tools |
| `KP-015` | [#89](https://github.com/marcas-G/Arbor/issues/89) | OPEN | `priority/p0` | Unified real-world acceptance for parallel Child Workspaces, `merge_child`, networking, and stop/resume |
| `KP-016` | [#90](https://github.com/marcas-G/Arbor/issues/90) | OPEN | `priority/p0` | Workspace-sandbox allocate → bind → native `linux-bwrap` execute → teardown acceptance (3-protocol real-provider L3 matrix tracked separately in [#85](https://github.com/marcas-G/Arbor/issues/85)) |
| `KP-017` | [#76](https://github.com/marcas-G/Arbor/issues/76) | OPEN | `priority/p0` | Independent verifier & approval/cancellation restart recovery release-bundle qualification |
| `KP-018` | [#75](https://github.com/marcas-G/Arbor/issues/75) | CLOSED (`completed`) | `priority/p1` | Transparent unredacted executable command approval form context |
| `KP-019` | [#91](https://github.com/marcas-G/Arbor/issues/91) | CLOSED (`completed`) | `priority/p1` | Strict separation of `provider-fake` / `provider-testecho` from production composition root |
| `KP-020` | [#92](https://github.com/marcas-G/Arbor/issues/92) | OPEN | `priority/p0` | Full release-bundle journey acceptance for terminal provider-failure `Work`-revision readmission hold |
| `KP-021` | [#135](https://github.com/marcas-G/Arbor/issues/135) | CLOSED (`completed`) | `priority/p1` | Intermittent count-assertion flake in reconcilable approval-drift functional test (fixed in PR #12 / #22) |

Additional post-migration engineering convergence issues tracked directly in GitHub Milestones M#1–M#3 include [#93](https://github.com/marcas-G/Arbor/issues/93) (Effect stable release migration from `4.0.0-rc.115`) and [#95](https://github.com/marcas-G/Arbor/issues/95) (encapsulating remaining raw SQL queries in `apps/single-workspace` behind `@arbor/ports` / `@arbor/persistence-sqlite`).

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
