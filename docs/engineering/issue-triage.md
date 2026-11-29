# Issue Intake, Label Taxonomy, and Triage Lifecycle

Scope: GitHub Issues intake, label governance, Definition of Ready (DoR), and Definition of Done (DoD) for Arbor. Product semantics remain governed by `docs/design/**` and `GOVERNANCE.md`.

## 1. Issue Intake Forms

Blank issues are disabled in [`.github/ISSUE_TEMPLATE/config.yml`](../../.github/ISSUE_TEMPLATE/config.yml). Contributors open issues through structured YAML forms under [`.github/ISSUE_TEMPLATE/`](../../.github/ISSUE_TEMPLATE/):

- **`bug_report.yml` (`Bug Report`)**: Confirmed defects (`type/bug`), regressions (`type/regression`), performance regressions (`type/performance`), and non-sensitive security hardening issues (`type/security`). Sensitive vulnerabilities must use Private Vulnerability Reporting rather than public issues.
- **`feature_or_proposal.yml` (`Feature or Design Proposal`)**: Undecided design proposals / Design Gaps (`type/proposal`), new capabilities within frozen contracts (`type/feature`), behavioral enhancements (`type/enhancement`), and epics (`type/epic`).
- **`technical_debt.yml` (`Technical Debt or Refactor`)**: Accumulated debt repayment (`type/technical-debt`), behavior-preserving restructuring (`type/refactor`), test infrastructure (`type/testing`), CI/build hygiene (`type/ci`, `type/build`), and engineering documentation (`type/documentation`).

Every intake form enforces seven mandatory sections so triage never depends on guesswork:

1. **Problem**
2. **Current Behavior**
3. **Expected Behavior**
4. **Evidence** (commit SHA, runtime context, reproduction steps, or audit measurement)
5. **Impact**
6. **Acceptance Criteria**
7. **Non-Goals**

## 2. Declarative Label Taxonomy

Repository labels are declaratively tracked in [`.github/labels.json`](../../.github/labels.json) and verified by [`scripts/governance/check-labels.mjs`](../../scripts/governance/check-labels.mjs):

| Namespace | Purpose | Examples |
|---|---|---|
| `type/*` | Primary nature of the work (14 labels; exactly one per triaged issue) | `type/bug`, `type/regression`, `type/feature`, `type/enhancement`, `type/refactor`, `type/technical-debt`, `type/testing`, `type/ci`, `type/proposal`, `type/epic` |
| `priority/*` | Scheduling urgency (4 labels; assigned during triage) | `priority/p0` (blocks release / act now), `priority/p1` (high), `priority/p2` (normal), `priority/p3` (low / on demand) |
| `area/*` | Architectural or operational boundary (15 labels; one or more) | `area/domain`, `area/application`, `area/agent-runtime`, `area/execution-runtime`, `area/provider`, `area/model-context`, `area/tool-runtime`, `area/persistence`, `area/sandbox`, `area/projection`, `area/web`, `area/ci`, `area/release`, `area/testing`, `area/governance` |
| `severity/*` | User or system damage for defects (3 labels) | `severity/critical`, `severity/major`, `severity/minor` |
| `triage/*` | Intake disposition state (4 labels) | `triage/needs-info`, `triage/confirmed`, `triage/accepted`, `triage/rejected` |
| `workflow` | Cross-cutting workflow and CI modifiers | `blocked`, `breaking-change`, `full-qualification` |
| `github-default` | Retained GitHub community labels for ecosystem compatibility | `good first issue`, `help wanted`, `duplicate`, `wontfix`, `accessibility` |

### Verifying and Synchronizing Labels

- **Offline manifest + issue-form check**:
  ```bash
  node scripts/governance/check-labels.mjs
  ```
  Validates `.github/labels.json` schema/colors/namespaces and verifies that `.github/ISSUE_TEMPLATE/*.yml` enforce all required fields and reference only declared labels.
- **Live GitHub drift check**:
  ```bash
  node scripts/governance/check-labels.mjs --live
  ```
  Compares `.github/labels.json` against `gh label list` and fails on missing, extra, or drifted labels.
- **Declarative reconciliation**:
  ```bash
  node scripts/governance/check-labels.mjs --sync
  ```
  Creates missing labels and updates drifted colors/descriptions via `gh label` (`--dry-run` prints planned mutations without applying them).

## 3. Triage Lifecycle & Definition of Ready (DoR)

New issues open with `triage/needs-info` plus the form's default `type/*` label. An issue reaches **Ready** (`triage/confirmed` for defects or `triage/accepted` for capabilities/debt, with `triage/needs-info` removed) only when all conditions below hold:

1. **Classification complete**: Has one `type/*` label, one `priority/*` label, at least one `area/*` label, and (for defects) a `severity/*` label.
2. **Contract clarity**: Does not silently invent product semantics. If resolving the issue requires changing `docs/design/**`, it is labeled `type/proposal` + `blocked` until manual governance accepts a proposal with an auditable digest (`GOVERNANCE.md`).
3. **Reproducible baseline**: Defects name an exact commit SHA, runtime context (`ARBOR_DB`, authority root, provider mode), and reproduction command or failing test; debt items cite concrete file paths and measurements.
4. **Bounded scope**: Acceptance criteria and explicit non-goals fit a reviewable pull request without crossing unrelated ownership boundaries.

## 4. Definition of Done (DoD)

An issue may be closed only when the closing pull request or verification comment establishes:

1. **Contract & boundary integrity**: `docs/design/**` (`check-design-chain.mjs`) and package DAG rules (`pnpm architecture`, `audit-imports.mjs`) remain intact; no fake/test-only shortcut is claimed as release qualification (`AGENTS.md`).
2. **Behavioral verification**:
   - Bug fixes include a failing-before / passing-after regression test and an escape-analysis note (`docs/engineering/test-effectiveness.md`).
   - Test-suite changes keep `pnpm test:manifest` (`tests/manifest.json` + `tests/pending-disposition.json`) green with honest platform skip semantics (`it.skipIf(...)`, never vacuous early `return`).
3. **Ratchet & CI gates green**: `pnpm lint`, `pnpm typecheck`, affected unit/functional/web lanes, `check-source-lines.mjs --baseline <base>`, `check-semantic-naming.mjs --baseline <base>`, and `Arbor Merge Gate` pass on the merged commit.
4. **Traceability**: Maintained status docs (`docs/KNOWN_PROBLEMS.md`, `docs/CURRENT_STATE.md`) are updated if an open `KP-*` status materially changed, and the closing comment or PR cites the exact commit SHA and verification commands.
