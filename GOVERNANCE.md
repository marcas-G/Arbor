# Arbor repository governance

Status: Active (enforced alongside live GitHub Branch Protection and Repository Ruleset `#28325221`). This document governs repository work, not product semantics. No existing frozen design or accepted decision is superseded by it.

## Authority and ownership

| Asset | Authority and responsibility |
|---|---|
| docs/design/00-problem-goals.md | Canonical problem and product goals |
| docs/design/01-scenarios.md | Canonical observable scenarios |
| docs/design/02-system-design.md | Canonical domain semantics and invariants |
| docs/design/03-detailed-implementation-design.md and docs/design/implementation/ (naming conventions, domain contracts 01–09) | Canonical implementation contracts within their respective scopes, including all numeric parameters (03 §10) |
| docs/design/v4-baseline-manifest.json | SHA-256 baseline of the frozen chain, verified by `scripts/governance/check-design-chain.mjs` |
| docs/decisions/ and accepted governance records | Why and how an exact change was authorized; not a second current contract |
| docs/ARCHITECTURE.md | Current implementation map; not normative |
| docs/CURRENT_STATE.md | Current implementation, release readiness, evidence limits, and every known gap between the frozen design and the code |
| docs/KNOWN_PROBLEMS.md | Frozen historical `KP-000`–`KP-021` migration index (read-only stub; no new inline `KP-` blocks) |
| GitHub Issues & Milestones | Active defect inventory, release blockers (`priority/p0`), and technical-debt tracking (migrated via #71) |
| AGENTS.md | Agent entry point: hard rules and pointers |
| docs/CURRENT_FOCUS.md | Owner's steering card for automation priorities and protected paths |
| docs/engineering/ | Repository engineering practices; may not change product contracts |
| GitHub Issues and CI/release artifacts | Active work tracking and commit-scoped verification evidence (historical `planning/` archives are preserved in git history / `v0.1.0`) |

The project owner (marcas-G) retains manual governance authority. Agents propose, implement and verify within authorized scope; they cannot self-authorize product semantics, broaden permissions, waive an invariant, redefine completion, or claim independent human approval. Package ownership describes technical responsibility, not an additional user or security principal.

An unresolved contradiction between authoritative contracts is a Design Gap. Stop the affected slice, identify both exact clauses and their revisions, present a counterexample, and obtain the owner's decision. Do not silently select whichever clause matches the code. An accepted proposal is not implemented until the approved landing is applied, nor qualified until the required evidence exists.

## Change control

Classify changes as defect repair, refactoring, feature/contract change, engineering infrastructure, or documentation. Contract changes require the existing Design Gap/accepted proposal process. Changes within an existing contract use the normal PR path. Changes to repository policy itself require owner review; exceptions are scoped, reasoned, time-limited and recorded in the PR with a tracking item. No exception can bypass a product safety invariant.

One PR should have one coherent intent; split independent work. Integrate frequently into the designated development line and use short-lived work branches. Do not assume a branch is releasable because it contains another branch. The owner selects the integration line, approves branch protections and promotes a release candidate. Do not directly push to the protected default branch or bypass a required check.

## Evidence and state

Distinguish accepted design, implemented behavior, verified behavior and released artifact. Evidence records the commit or artifact digest, command, environment, provider, scope, exit status, failures/skips and limitations. An old result cannot certify a new tree. Preserve failed runs; record a rerun separately. A test fixture, mock, or historical result is not production qualification. Current-state summaries reference evidence rather than duplicating its raw contents.

Use current documents for current facts; use historical records for provenance. Do not rewrite prior results to match new outcomes. Never delete historical evidence merely to reduce repository size; classify and index first, retain required audit material, and move only after reference checks.

## Enforcement

Follow [CONTRIBUTING.md](CONTRIBUTING.md) and [engineering practices](docs/engineering/README.md). Existing package DAG, architecture tests, Biome, strict TypeScript, test manifests and CI remain the primary executable checks. The design-chain checker (`scripts/governance/check-design-chain.mjs`) and production import audit (`scripts/governance/audit-imports.mjs`) run in the `static` CI lane alongside these checks. Enable any new mandatory gate only after its baseline and negative tests are validated. Security restrictions on CI runner access take precedence over convenience.

Review governance on material architecture, release, or team changes; update the owning source instead of adding competing copies.

## Branch protection and repository rules

`master` is protected by live GitHub Branch Protection and Repository Ruleset `#28325221`:

- **Pull requests & history**: Pull requests are required before merging (zero approving reviews required for this single-owner repository), `required_linear_history: true` enforces linear commit history, and force pushes and branch deletion are forbidden.
- **Required status checks (`strict: true`)**: Branches must be up to date with `master` before merging and must pass all required checks:
  - `analyze`
  - `static`
  - `Arbor Merge Gate`
  - `CodeQL`
- **Merge automation & hygiene**: `allow_auto_merge` and `delete_branch_on_merge` are enabled on the repository so qualifying PRs merge cleanly once checks pass and merged feature branches are cleaned up automatically.
- **Policy invariant**: Direct pushes to `master` and check bypasses remain prohibited by policy regardless of administrator permissions.
