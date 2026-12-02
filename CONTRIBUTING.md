# Contributing to Arbor

Start with [AGENTS.md](AGENTS.md), the [governance map](GOVERNANCE.md), and the [documentation hub](docs/README.md). Participation in this repository is governed by our [Code of Conduct](CODE_OF_CONDUCT.md); for usage questions, structured issue forms, or private vulnerability reporting, see [SUPPORT.md](SUPPORT.md) and [SECURITY.md](SECURITY.md). Read the owning design clauses, current state, known problems, and affected module before changing behavior. Do not load all historical planning documents by default.

## Quick Local Dev Setup

- **Platform**: Linux (`x64` or `arm64`) with **`bwrap`** (Bubblewrap) installed for native OS sandbox tests.
- **Toolchain**: Node.js `24.21.0` ([`.nvmrc`](.nvmrc)) and `pnpm 12.4.2` ([`package.json`](package.json)).

```bash
pnpm install --frozen-lockfile
pnpm dev                            # Live-reload backend + @arbor/web workbench
pnpm exec vitest run <path/to/test> # Fast single-file test iteration
```

## What PRs Are Welcome vs. Design-Review-First

- **Welcome directly via PR**:
  - Confirmed bug fixes and regressions (browse open [`type/bug`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Atype%2Fbug) issues).
  - Documentation accuracy, examples, and clarity improvements (browse open [`type/documentation`](https://github.com/marcas-G/Arbor/issues?q=is%3Aissue+is%3Aopen+label%3Atype%2Fdocumentation) issues).
  - Scoped test coverage, CI/tooling hygiene, and contract-preserving refactors.
- **Design-review-first (open an issue / Design Gap before coding)**:
  - Any change to product semantics, domain invariants, permission/sandbox boundaries, schema migrations, or frozen design contracts under `docs/design/**` (see [GOVERNANCE.md](GOVERNANCE.md)).

## Standard change lifecycle

1. Identify the problem, user-observable outcome or engineering invariant, and the affected files/modules. Link a tracking issue or existing design gap where one exists.
2. Classify the change. If existing design cannot answer a required semantic question, stop the affected slice and follow manual governance; do not let implementation choose the answer.
3. Create a focused branch from the agreed integration line. Record the baseline SHA. Coordinate concurrent edits by module/file ownership.
4. For behavior changes, reproduce the failure or write the requirement test first. For refactors, pin the existing externally observable behavior, including failure and recovery behavior.
5. Implement the smallest coherent change. Keep unrelated formatting, dependency upgrades, migrations and test changes out of the same PR unless required and explained.
6. Run the relevant focused tests and the existing applicable quality gates. Record commands, results, skips and exact source/artifact identities; never mark unrun checks as passing.
7. Submit a reviewable diff. Explain why, design clauses, risk, alternatives where material, tests, rollback and changes to current knowledge. Review code and evidence against the existing contract.
8. Obtain owner review where required and merge only through the configured integration process. Update current-state/known-problem records only to the extent proved; retain the historical evidence.

## AI-Assisted Contributions

AI coding tools are welcome when used responsibly under strict human accountability:

- **Human accountability**: You are responsible for understanding, verifying, and standing behind every line in your PR.
- **Real verification**: Run the relevant test and check commands locally and report only evidence you actually executed; never fabricate test results or claim coverage from mocks.
- **High-signal PRs**: Do not submit unreviewed AI-generated PR descriptions, drive-by rewrites, or speculative changes that bypass design governance. Disclose substantial AI assistance briefly in the PR summary when helpful for reviewers.

## Checks

The current package scripts are the executable reference:

```bash
pnpm lint
pnpm typecheck
pnpm architecture
pnpm test:manifest
pnpm test
pnpm --filter @arbor/web typecheck
pnpm --filter @arbor/web build
pnpm --filter @arbor/web test
node scripts/governance/check-design-chain.mjs
node --test scripts/governance/check-design-chain.test.mjs
node scripts/governance/audit-imports.mjs
pnpm test:naming
pnpm check:naming:full
```

`check-design-chain.mjs`, `audit-imports.mjs`, `pnpm test:naming`, and the baseline transition ratchets (`check-semantic-naming.mjs --baseline` and `check-source-lines.mjs --baseline`) run in the `static` CI lane; `pnpm check:naming:full` remains a standalone full-inventory audit while legacy symbols migrate. Follow [AGENTS.md](AGENTS.md) and [docs/reports/ENGINEERING_HEALTH.md](docs/reports/ENGINEERING_HEALTH.md) for complete gates; use `pnpm check:release`, packaging, and real-provider qualification when claiming release readiness. `pnpm check:source-lines` is a separate mandatory gate for release promotion: it is not part of `pnpm check` while its baseline is open ([GOVERNANCE.md](GOVERNANCE.md) requires a validated baseline before a gate becomes mandatory), but a release candidate must pass it on the exact promotion SHA. Test on a clean, authorized environment; never test migrations or destructive operations against preserved user data.

## Review

Review semantic correctness, responsibility and dependency direction, error/interrupt paths, transaction and recovery behavior, authority/secret boundaries, tests and truthful documentation. Avoid approving changes simply because line counts or aggregate health scores improve. Refuse scope creep, duplicated authority and evidence inflation. Report existing defects even when they block a release; do not punish disclosure as though it introduced the defect.

Pull-request (`pull_request`), merge-queue (`merge_group`), default manual (`workflow_dispatch` with `runner_pool: hosted`), and CodeQL (`analyze`) workflows run on GitHub-hosted Ubuntu 24.04 (`ubuntu-24.04`) runners; post-merge `push` runs on `master` (and explicit `workflow_dispatch` runs with `runner_pool: local`) execute on the dedicated self-hosted Linux runner pool selected by the `arbor-ci` label. Public fork code must never execute on a persistent self-hosted host: require maintainer approval before any fork workflow runs, and never place credentials or user data on a runner host. Environment-specific qualification outside CI requires an authorized isolated environment and separate evidence. See [engineering practices](docs/engineering/README.md), [CI architecture](docs/engineering/ci-architecture.md), and [issue triage & label lifecycle](docs/engineering/issue-triage.md).

## References

- Google Engineering Practices: https://google.github.io/eng-practices/review/
- Small changes: https://google.github.io/eng-practices/review/developer/small-cls.html
- Rust RFC process: https://github.com/rust-lang/rfcs/blob/main/README.md
