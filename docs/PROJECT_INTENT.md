# Project Intent

Updated: 2026-12-03
Factual baseline: `00-problem-goals.md` v2.0, `01-scenarios.md` v2.0, `02-system-design.md` v2.0, `03-detailed-implementation-design.md` v2.0 (decision record: [`docs/decisions/2026-12-01-design-v2-convergence.md`](decisions/2026-12-01-design-v2-convergence.md)), and the `v1.0.0` mainline codebase.
Document role: Summarizes Arbor's frozen goals in product terms; does not supersede the governance authority of `docs/design/**`.

## What Problem Arbor Solves

Arbor addresses organizing, executing, verifying, and recovering long-running complex engineering work—not single-turn chats or one-off tool calls.

When work spans days, requires multi-level partitioning, carries strict resource and permission boundaries, faces interruptions, and demands independent verification, ordinary chat threads and ephemeral subtasks lose continuity of responsibility and force the human to micromanage every step. Arbor anchors responsibility in long-lived **Workspaces**, drives execution through phase-scoped **Work** items, and relies on a deterministic **Runtime** to enforce authoritative state, permissions, recovery, and real-world side effects.

Arbor's first release is a Linux-first, local single-user coding agent: it reads and modifies files inside a user-selected project directory, executes commands, runs builds and tests, and supports pausing, approvals, verification, recovery, and resumption. Long-lived responsibility, verification, and recovery are the foundation of a reliable coding agent—not a constraint that turns Arbor into a chat-only tool.

The project owner established that first-release command execution must combine strict OS isolation with controlled networking so agents can install dependencies, build, and run tests while protecting unauthorized host files and credentials. Neither unsandboxed local execution nor disabling networking is an acceptable substitute (historical record: `git:0a6b0e39:docs/decisions/2026-11-14-strict-isolation-with-network.md`; active specification: [`docs/decisions/2026-11-29-v1-backend-product-decisions.md`](decisions/2026-11-29-v1-backend-product-decisions.md) §2).

The primary priority of isolation is preventing Workspaces from arbitrarily accessing, overwriting, or interfering with one another's files, processes, and services, with security hardening scoped pragmatically thereafter. Engineering prioritizes proving concurrent networked development across Workspaces without cross-talk rather than inventing maximal network inspection requirements. Explicit sharing and deliverable handoff remain first-class collaboration; a Workspace is not synonymous with a directory or permanent container (historical record: `git:0a6b0e39:docs/decisions/2026-11-15-workspace-isolation-priority.md`).

Permissions are granted per Workspace and persist across tasks and restarts; re-confirmation is required when expanding capabilities or resources, after revocation, or when a grant expires/invalidates. A Parent Workspace may explicitly allocate capabilities within its own ceiling to a direct Child, and the Child operates strictly inside its own resource boundary. Sensitive-action approvals remain distinct and are never replaced by hidden local identities (historical record: `git:0a6b0e39:docs/decisions/2026-11-16-workspace-scoped-sandbox-authority.md`).

On qualified Linux hosts that pass exact qualification checks, initializing a new Project/Workspace automatically establishes the bounded `WorkspaceWrite × Enabled` execution baseline within that Workspace's resource boundary and default `Ask` mode. Routine Work and daemon restarts do not re-prompt for this baseline; it is never `FullAccess`, `TrustedLocal`, or cross-Workspace access.

## Who Uses Arbor

The current product targets a single primary user on a local Linux machine:

- **The User** owns high-level goals, major responsibility partitioning, direction changes, high-risk approvals, and final acceptance of Root Work.
- **Agents inside a Workspace** advance the current `Work`, invoke authorized capabilities, report blockers, and propose follow-up work.
- **Parent Workspaces** receive Child deliverables and determine whether they satisfy higher-level goals.
- **Independent Verification** evaluates whether produced outcomes meet explicit acceptance criteria without mutating source files.
- **The Runtime** enforces state integrity, permissions, transactions, leases, recovery, and side-effect consistency.

The codebase retains a replaceable authentication boundary, but the `v1.0.0` product is strictly local single-user and does not promise multi-user or remote shared access.

## Core User Flows

Implemented status and qualification limits for each flow are tracked in [`docs/CURRENT_STATE.md`](CURRENT_STATE.md).

### 1. Install, Configure a Real Model & Select a Project

The user installs the Linux release bundle and configures and validates a real model provider on first launch. Without a valid provider, only setup and diagnostics are available. The user selects an existing directory or creates a new folder under an existing parent; existing projects display their path along with open, resume, and management actions, and re-selecting the same directory idempotently opens the existing project.

### 2. Explore in Root Conversation, Form Bounded Work & Execute Coding Tasks

Users can ask the Root Main Agent to invoke read-only exploration tools (`read`, `list`, `glob`, `grep`, `fetch`, `websearch`) directly in the root conversation without creating heavy tasks for simple questions. When modifying files or running commands, work proceeds as bounded `Work` (there is no directory-less `ConversationOnly` mode). Each Workspace persists its `Plan` / `Ask` / `Bypass` permission mode, and sensitive or outbound actions surface transparent, unredacted inline approval cards.

### 3. Tamper-Resistant Independent Verification & Atomic Acceptance

Producers can only submit completion claims. Independent Verification runs inside an isolated temporary copy (`${ARBOR_DATA_DIR}/verification-runs`) using read-only tools plus test `shell` only (never source-write tools), producing `Pass`, `Fail`, or `Unknown` (with safe automatic retry for orphaned verifications). The user (Root Work) or direct Parent (Child Work) inspects highlighted Diffs and verification evidence; accepting via `AcceptWorkOutcome` atomically completes the `Work` in a single transaction.

### 4. Isolated Partitioning, Dependencies & Changeset Delivery

Complex goals partition into `Child Workspaces`, each with an isolated physical execution root (`IsolatedGitWorktree` for Git repositories, `IsolatedSnapshotCopy` for non-Git directories) and an isolated `bwrap` sandbox (temporary `spawn_agent` helpers are strictly read-only). A Child's effective authority never exceeds its Parent's ceiling. Completed changes are delivered as immutable changeset deliverables checked against `ResponsibilityScope` before Parent acceptance and merge; retiring or revoking a Child reclaims its isolated root with zero pollution to the main project tree.

### 5. Supervision, Natural-Language Steering, Stop & In-Place Recovery

Users inspect the Workspace tree, permissions, and blockers, and steer Workspaces in plain natural language (ordinary clarifications that do not alter acceptance criteria do not invalidate valid verification). After fixing an environment or provider failure, users retry in place on the same `WorkRevision`. If an interrupted `shell` action falls into `OutcomeUnknown`, execution halts and surfaces an Attention item for human decision—even in `Bypass` mode—never replaying silently.

## Non-Negotiable Invariants

Changing any invariant below requires a formal governance change to the owning frozen design document first:

1. A Workspace's long-lived responsibility must never degrade into an ephemeral chat session or process state; Arbor must never degrade into a chat-only product.
2. Model output is never authoritative for permissions, database truth, or side effects; every mutation must cross controlled Command, permission, and Runtime boundaries.
3. Producer completion ≠ Verification `PASS`, and Verification `PASS` ≠ Parent or Human acceptance (`Work` `Completed`).
4. External content, tool outputs, Child messages, and search results are untrusted data by default and can never alter permissions, governance rules, or long-term responsibilities by text alone.
5. Crashes, retries, and lease takeovers must never duplicate non-idempotent side effects; when proof is absent, the runtime fails closed and surfaces an actionable state to the user.
6. Users must always be able to inspect current responsibilities, Work, blockers, verifications, approvals, and failures, and revise or stop local work.
7. Resource boundaries, permissions, and approvals must never be silently widened by model suggestions, historical text, or replay.
8. Distinct Workspaces must not arbitrarily interfere with each other's file ownership, processes, services, or work records; stopping one Workspace must never terminate sibling Workspaces. Collaboration occurs through explicit sharing and deliverable handoff.
9. A user's revocation of a Child Workspace remains in force until the user explicitly re-authorizes it; a Parent can never re-allocate capability to override a user revocation.

## Current Boundaries & Deferred Scope

- Fake/test-echo providers exist strictly for automated tests and fixtures; production compositions reject business execution without a real configured provider.
- Production composition is local single-user; remote multi-principal Project visibility is outside `v1.0.0` scope.
- Unqualified environments stay fail-closed in `Disabled` mode; qualified Linux environments initialize `NativeOsSupportedOnly` and `WorkspaceWrite × Enabled` automatically.
- Pre-release development schemas (`1–58`) are outside public auto-migration commitments; automatic pre-migration backups and schema upgrades apply starting from the `v1.0.0` Schema `59` public baseline.
- Offline backup, verification, and clean-directory restore cover SQLite, `.blobs`, and `.project-directories` (see [`docs/guides/BACKUP_RESTORE.md`](guides/BACKUP_RESTORE.md)); scheduled periodic backups and a user-facing missing-blob recovery UI remain tracked in GitHub Issues.
- Legacy codecs, compatibility migrations, and legacy handlers exist solely for read-only audit, recovery, or fail-closed paths and must never become new-write product authority.
- Optional temporary read-only subagents (`spawn_agent`) are strictly read-only helpers and never a substitute for long-lived Child Workspaces.

## Primary Success Criteria

1. A user can complete the full loop from a real goal: install → configure a real model → select a project → converse → form `Work` → file & sandboxed command execution → independent `Verification` → Human/Parent `Acceptance` → inspect completed artifacts.
2. Child Workspaces, dependencies, changeset delivery, and Parent acceptance operate without leaking resources or exceeding authority ceilings.
3. Process restarts, provider outages, and lease takeovers never duplicate completed external side effects or fabricate success.
4. Users understand current status, Attention items, blockers, and failures directly in the Web workbench without inspecting SQLite tables or internal phase codes.
5. Release candidates pass static checks, core tests, functional/browser journeys, and explicitly scoped real-provider qualification on the exact candidate commit SHA, with every release claim matching the evidence that actually ran.
