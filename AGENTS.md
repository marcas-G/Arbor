# Arbor — Agent Guide

Repository-level governance and change workflow: see
[GOVERNANCE.md](GOVERNANCE.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
Engineering practices and the initial audit are in `docs/engineering/`.
These additions do not supersede the frozen design or the hard rules below.

Arbor is a Linux-first, single-user coding agent organized around long-lived
Workspaces and Work items. Read `docs/design/00-problem-goals.md` before
changing product behavior; the remaining frozen design documents explain the
system contracts.

## Sources of truth

The frozen design chain owns product and implementation semantics:

- `docs/design/00-problem-goals.md` (v3.1) — purpose, goals and success criteria.
- `docs/design/01-scenarios.md` (v3.1) — observable end-to-end scenarios.
- `docs/design/02-system-design.md` (v3.1) — domain semantics and invariants.
- `docs/design/03-detailed-implementation-design.md` (v3.1) and `docs/design/implementation/domains/*` — executable contracts, ports, persistence, package DAG and transport boundaries.

For the current executable state and release limits, use:

- `docs/PROJECT_INTENT.md`
- `docs/CURRENT_STATE.md`
- `docs/ARCHITECTURE.md`
- `docs/KNOWN_PROBLEMS.md`
- `docs/OPEN_QUESTIONS.md`

Historical phase archives and planning records are preserved in git history (`v0.1.0`) for provenance only. They must not override the maintained current-state documents.

## Design governance

`docs/design/**` is manually governed source of truth. Coding and planning work
must not silently edit it or invent new product semantics. If implementation
finds a semantic gap, stop that implementation slice and record a Design Gap
with failure evidence for manual governance. An AI coding agent may apply only the exact
landing package of a proposal the user/manual governor has already accepted;
the proposal hash, decision record and consistency review must remain auditable.

## Current product constraints

These are constraints for the current Linux single-user release target:

- Runtime schema is 61 (`v3.1.0`; `arbor_release_lineage` `v1.0.0` Schema 59 is the public upgrade baseline). Pre-release development schemas (1–58) are historical artifacts outside public user auto-migration commitments; post-`v1.0.0` upgrades (`59 → 60 → 61`) create consistent SQLite + `.blobs` backups before migration and abort non-destructively on failure.
- Workspaces execute on the Dual-LLM Semantic-CPU kernel (`Planner` + `WarmMain`) with durable `cpu_warm_sessions` state, content-addressed `.blobs` registers, Two-Tier Dreaming Memory consolidation, and structured Parent-controlled `merge_child` integration.
- A qualified Linux release defaults process execution to `NativeOsSupportedOnly`
  (including bounded internal Linux sandbox auto-self-heal on startup with fail-closed blocking when qualification fails)
  and initializes each new Workspace with its bounded `WorkspaceWrite × Enabled`
  baseline and default `Ask` permission mode; `Disabled` is reserved for explicit stop/rollback or an unavailable
  qualified environment. No ordinary production composition may claim a Native
  OS `Supported` tuple without the required qualification evidence.
- Workspaces unify long-lived responsibility, dual-axis permission ceiling (`Sandbox Ceiling × Plan/Ask/Bypass`), and isolated execution root (`ProjectRootDirect` for Root, `IsolatedGitWorktree` / `IsolatedSnapshotCopy` for Child). Temporary subagents (`spawn_agent`) are strictly read-only. Workspace grants
  persist across tasks and restarts. A Parent may allocate only within its own
  current ceiling; a user revocation remains in force until the user reverses
  it.
- Independent verification and the OS-enforced External Independent Verifier Delivery Gate (`changeset_digest` dedup, bounded auto-rework) use the accepted temporary-copy design (`${ARBOR_DATA_DIR}/verification-runs`) with read-only tools + test `shell` only (never source-write tools). `AcceptWorkOutcome` atomically completes the `Work` in a single transaction (Human-only for Root Work, Parent-accepted with changeset scope guard for Child Work).
- The first-run model setup surface accepts a real provider configuration across the 3 supported native protocol families (`openai-responses`, `anthropic-messages`, `gemini-generate-content`; legacy `openai-chat-completions` fails closed),
  checks the connection, saves it locally and reloads into the workbench.
  Missing or failed model configuration must not start a task.
- The Web UI uses Tailwind utilities, project-owned shadcn-style primitives
  and Radix primitives. Keep Arbor tokens, reset and reduced-motion support;
  do not reintroduce CSS Modules or hand-written modal focus traps.
- Fake and test-echo providers, test-only environments and harnesses are for
  tests. They must not be used to claim real-provider or release behavior.

## Runtime environment and recovery rules

- Treat the database, `XDG_DATA_HOME`-derived authority/state root, project
  root and provider configuration as one runtime context. A launcher must set
  or validate all of them together; setting only `ARBOR_DB` is insufficient and
  can make persisted workspace/provider state disagree with the authority
  loaded by the daemon.
- Resolve workspace-scoped authority from the same context that created the
  database. Do not silently fall back to the host user's default authority
  directory when an explicit database or project context is in use.
- Validate provider version, capability and authority bindings at the
  boundary before executing a tool. A mismatch is an environment-blocking
  condition, not an ordinary tool failure and not permission to use a fake,
  stale or unqualified provider.
- When a provider or sandbox is unavailable, terminate only the current action
  and recoverable step, persist the typed failure and user-visible Attention,
  and preserve the existing Work/Execution identity. Do not automatically
  create a replacement Execution, re-probe indefinitely or retry in a loop.
- Scheduler readmission must consult durable environment-blocking facts as
  well as settlement status. A Work that is blocked by an unavailable provider
  must remain blocked across ticks and restarts until the user repairs the
  environment and explicitly retries it.
- If observed runtime behavior conflicts with the frozen recovery contract,
  trace the full path from launcher and composition root through scheduler,
  runtime, persistence and projections before changing code. Do not fix only
  the visible error or add a readmission gate while leaving an incorrect
  settlement path in place.
- Real acceptance must use a fresh isolated database and a coherent runtime
  context, and must exercise the actual daemon/provider boundary. Never reuse
  a polluted acceptance database, rely on a stale build artifact, or infer
  release behavior from a unit test alone.
- Record the exact commit, runtime context and command for verification. A
  green check is evidence only for the code and environment that actually ran;
  targeted, fake-provider or test-only results must not be expanded into a
  full release claim.

## Package and architecture rules

The package graph is a directed acyclic graph enforced by
`tests/architecture/**`. Package boundaries represent real dependency or
replacement boundaries; do not create one package per object and do not merge
replaceable adapters merely to reduce the directory count.

Allowed direct internal dependencies are:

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

Additional rules:

- `domain` has no infrastructure imports and uses `R = never` for domain
  transitions.
- Runtime packages depend on ports, never concrete adapters. Adapters never
  depend on application or runtime packages.
- Application commands own canonical semantic mutation. Projections never
  decide authority.
- `Effect<A, E, R>` keeps success semantics, narrow typed failures and exact
  capabilities visible. Do not introduce a global service locator, broad
  `Error` algebra or catch-all error handling.
- Do not deep-import another package. Export public package contracts through
  its `index.ts` and declare the dependency in `package.json`.
- Do not reintroduce legacy names as new-write semantic authority. Legacy
  codecs and records are read-only compatibility, audit or fail-closed paths.
- Keep transport code under `apps/*/src/transport`; packages, adapters and
  tests must not acquire transport responsibilities.
- Keep verification input copying and cleanup in the sandbox adapter; the app
  only prepares the binding and composes the service.

## Development and verification rules

- Work from observable user behavior and the frozen contract. For a behavior
  change, write the failing requirement test before implementation.
- Run the narrowest relevant checks while iterating, then run the complete
  release gate before claiming completion:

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

- The CI source of truth is the repository workflow. PR quality checks and
  CodeQL run on GitHub-hosted Linux. Environment-specific qualification may
  use an authorized isolated Linux runner when required, but every result
  must be attached to the exact commit and recorded as reproducible evidence.
- Missing tooling or dependencies are not completion evidence. Install the
  required tool in the authorized workspace and continue. Report actual test
  failures, security findings and unresolved product decisions separately.
- Do not claim coverage, release qualification or real-provider behavior from
  a fake provider, an internal API call, a test-only environment, a stale
  `dist`, or a historical result.
- Preserve unrelated user changes. Never use `git reset`, `git clean`, forced
  checkout or broad generated-file replacement to make a test pass.
- Keep changes small enough that one agent can review the behavior and its
  evidence. Before parallel work, define ownership by files or package and
  merge only after the same checks pass on the resulting tree.
- Develop on a branch and deliver changes through a pull request. Do not push
  directly to the protected default branch or merge around required CI checks.
  Every PR must run the health snapshot, security audit and relevant tests on
  the GitHub-hosted Linux runner; fix failures before merge.

## Core vocabulary

```text
Workspace   long-lived responsible identity, not a folder/session/process
Work        phase outcome requirement: Open, Completed or Cancelled
Execution   recoverable execution episode; one active main execution per Workspace
Agent       runtime execution role, not a persisted long-term entity
Verification PASS != Parent Acceptance != Work Completed
```

When a package or feature appears to violate these rules, first update the
architecture/current-state analysis with concrete evidence. Do not hide the
problem by renaming a package, adding a barrel export, weakening a test, or
turning a missing capability into a mock.
