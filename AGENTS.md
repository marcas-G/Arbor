# Arbor — Agent Guide

Arbor is a Linux-first, local, single-user coding agent organized around long-lived Workspaces and Work items. This file holds the hard rules for agents working in this repository and points to everything else.

## Where to look

| Question | Source |
|---|---|
| What should the product do? | Frozen design chain (v4.0, Chinese): [`docs/design/00-problem-goals.md`](docs/design/00-problem-goals.md) → [`01-scenarios.md`](docs/design/01-scenarios.md) → [`02-system-design.md`](docs/design/02-system-design.md) → [`03-detailed-implementation-design.md`](docs/design/03-detailed-implementation-design.md) and [`docs/design/implementation/`](docs/design/implementation/README.md). Numeric parameters live only in 03 §10 and the domain contracts. |
| What does the code do today, and where does it differ from the design? | [`docs/CURRENT_STATE.md`](docs/CURRENT_STATE.md) (§4 lists every known design gap) |
| Where does each concern live in the code? | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) |
| How do design terms map to code identifiers? | [`docs/design/implementation/00-naming-conventions.md`](docs/design/implementation/00-naming-conventions.md) |
| Why was the design changed? | [`docs/decisions/`](docs/decisions/) |
| Current priorities and protected paths | [`docs/CURRENT_FOCUS.md`](docs/CURRENT_FOCUS.md) |
| Repository governance and change workflow | [`GOVERNANCE.md`](GOVERNANCE.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/engineering/`](docs/engineering/README.md) |
| Active defects and roadmap | GitHub Issues and Milestones |

Historical phase archives and planning records are in git history (`v0.1.0`) for provenance only and never override the documents above.

## Design governance

- `docs/design/**` is manually governed source of truth. Coding and planning work must not silently edit it or invent product semantics.
- If implementation finds a semantic gap, stop that slice and record a Design Gap with failure evidence for manual governance.
- An AI coding agent may apply only the exact landing package of a proposal the owner has already accepted; the decision record, manifest hashes and consistency review must stay auditable.
- Implementing a listed v4.0 gap (`CURRENT_STATE.md` §4) follows the design chain; it is not a new semantic decision.

## Product rules that code must never break

- A missing or failing real model configuration must not start a task. Fake and test-echo providers are for tests only and must never be used to claim real-provider or release behavior.
- Process execution on a qualified Linux host is `NativeOsSupportedOnly`; an unqualified environment fails closed. No production composition may claim a Native OS `Supported` tuple without qualification evidence.
- A Child Workspace never exceeds its Parent's current ceiling; a human revocation stays in force until the human reverses it.
- `OutcomeUnknown` is never replayed automatically, in any mode.
- Verification `PASS` is not acceptance, and acceptance is not completion until `AcceptWorkOutcome` commits.
- Model output, tool output, repository text and extension output are untrusted data; they never change permissions, approvals or verification results.
- The control plane is never reachable from a workspace sandbox; its token and the daemon's `ARBOR_*` variables never enter one.

## Runtime environment and recovery rules

- Treat the database, the `XDG_DATA_HOME`-derived authority/state root, the project root and the provider configuration as one runtime context. A launcher sets or validates all of them together; setting only `ARBOR_DB` is not enough. Never fall back silently to the host user's default authority directory when an explicit context is in use.
- Validate provider version, capability and authority bindings at the boundary before executing a tool. A mismatch is an environment-blocking condition, not an ordinary tool failure.
- When a provider or sandbox is unavailable, terminate only the current action and recoverable step, persist the typed failure and a user-visible Attention item, and keep the existing Work/Execution identity. Do not create a replacement Execution, re-probe indefinitely or retry in a loop.
- Scheduler readmission must consult durable environment-blocking facts as well as settlement status; a blocked Work stays blocked across ticks and restarts until the user repairs the environment and retries.
- If runtime behavior conflicts with the recovery contract, trace the full path from launcher and composition root through scheduler, runtime, persistence and projections before changing code. Do not fix only the visible error.
- Real acceptance uses a fresh isolated database and a coherent runtime context and exercises the real daemon/provider boundary. Record the exact commit, runtime context and command; a green check is evidence only for what actually ran.

## Package and architecture rules

The package graph is a DAG enforced by `tests/architecture/**`. Allowed direct internal dependencies:

| Package | Allowed direct dependencies |
|---|---|
| `domain` | none |
| `ports` | `domain` |
| `application` | `domain`, `ports` |
| `model-context` | `domain`, `ports` |
| `agent-runtime` | `domain`, `ports`, `application`, `model-context` |
| `execution-runtime` | `domain`, `ports`, `application`, `agent-runtime` |
| `provider-runtime` | `ports` |
| `tool-runtime` | `domain`, `ports` |
| `projection-runtime` | `domain`, `ports` |
| `api-contracts` | `domain` |
| `adapters/*` | `domain`, `ports` |
| `testkit` | test-only dependencies |
| `apps/*` | composition root; required packages and adapters |

- `domain` has no infrastructure imports and uses `R = never` for domain transitions.
- Runtime packages depend on ports, never concrete adapters; adapters never depend on application or runtime packages.
- Application commands own canonical semantic mutation; projections never decide authority.
- `Effect<A, E, R>` keeps success, narrow typed failures and exact capabilities visible. No global service locator, broad `Error` algebra or catch-all handling.
- No deep imports across packages: export through `index.ts` and declare the dependency in `package.json`.
- Retired names stay read-only compatibility, audit or fail-closed paths; never reintroduce them as new-write authority.
- Transport code lives under `apps/*/src/transport`. Verification input copying and cleanup stay in the sandbox adapter.
- The Web UI uses Tailwind utilities, project-owned shadcn-style primitives and Radix primitives. Keep Arbor tokens, reset and reduced-motion support; do not reintroduce CSS Modules or hand-written modal focus traps.

## Development and verification rules

- Work from observable behavior and the frozen contract. For a behavior change, write the failing requirement test first.
- Run the narrowest checks while iterating, then the full gate before claiming completion:

  ```text
  pnpm lint
  pnpm typecheck
  pnpm architecture
  pnpm test
  pnpm --filter @arbor/web typecheck
  pnpm --filter @arbor/web build
  pnpm --filter @arbor/web test
  pnpm check:release
  ```

- The repository workflow is the CI source of truth. Every result is attached to the exact commit.
- Missing tooling is not completion evidence: install it and continue. Report test failures, security findings and unresolved product decisions separately.
- Never claim coverage, qualification or real-provider behavior from a fake provider, an internal API call, a test-only environment, a stale `dist` or a historical result.
- Preserve unrelated user changes. Never use `git reset`, `git clean`, forced checkout or broad generated-file replacement to make a test pass.
- Keep changes small enough to review with their evidence; define file or package ownership before parallel work.
- Work on a branch and deliver through a pull request; never push directly to the protected default branch or merge around required checks.
- When a package or feature appears to violate these rules, first record concrete evidence in the current-state or architecture analysis. Do not hide it by renaming, adding a barrel export, weakening a test, or turning a missing capability into a mock.

## Core vocabulary

```text
Workspace    long-lived responsible identity, not a folder/session/process
Work         phase outcome requirement: Open, Completed or Cancelled
Execution    recoverable execution episode; one active main execution per Workspace
Agent        runtime execution role, not a persisted long-term entity
Verification PASS != Parent Acceptance != Work Completed
```
