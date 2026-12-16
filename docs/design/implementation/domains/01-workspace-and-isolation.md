# Domain Contract 01 — Workspace Lifecycle & Physical Environment Isolation

**Version:** 3.0
**Owner:** `03-detailed-implementation-design.md` §2.2, §3.1
**Replaces historical fragments:** `P1/01`, `P6/01..03`, `P7/01..06`, `P11/01..13`, `P15-project-management/*`

---

## 1. Project Host Directory Binding

1. **Mandatory Canonical Directory**:
   - `CreateProject` requires a host-verified directory reference resolved via `fs.realpath` on the Arbor host.
   - `ConversationOnly` (empty `ResourceBoundary`) is retired for all new projects.
   - Selecting an already bound canonical host path returns/opens the existing active `Project` idempotently instead of creating duplicate `Project` rows.
2. **Legacy Unknown Rebinding (`RebindProjectDirectory`)**:
   - Historical projects whose initial directory provenance is `LegacyUnknown` remain strictly read-only (`project/directory-rebind-required` on any mutating work or tool admission).
   - `RebindProjectDirectory` validates the selected host directory, appends a new `ResourceBoundary` revision for the `Project` and its `Root Workspace`, and preserves prior historical `Work` rows as immutable read-only audit records.

---

## 2. Three-in-One Workspace Isolation (`IsolationRoot`)

Every `Workspace` unifies **long-lived responsibility**, **dual-axis permission ceiling**, and **isolated filesystem/sandbox execution**:

1. **`Root Workspace` (`ProjectRootDirect`)**:
   - Mounts the bound host project directory directly as `/workspace` inside its Linux `bwrap` container.
2. **`Child Workspace` (`IsolatedGitWorktree | IsolatedSnapshotCopy`)**:
   - **No Shared Writable Tree**: Active Parent and Child Workspaces (or sibling Child Workspaces) NEVER mount the same writable host directory. The historical S3 `OwnershipRegion = allow minus exclusions` prefix-antichain carve-out lock is retired.
   - **Git-backed Projects (`IsolatedGitWorktree`)**: `CreateChildWorkspace` materializes a managed worktree at `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/tree` on dedicated branch `arbor/<workspaceId>` pinned to Parent's current `HEAD` (plus uncommitted tracked/admitted snapshot patch if applicable).
   - **Non-Git Projects (`IsolatedSnapshotCopy`)**: `CreateChildWorkspace` materializes an isolated directory copy at `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/tree` (rejecting out-of-tree symlinks and host `S_IFSOCK` nodes) and records `baseSnapshotDigest`.
   - **Multi-level Recursion**: A Child Workspace may create deeper Child Workspaces (`depth <= MAX_WORKSPACE_DEPTH`, default `4`), each materialized in its own `${ARBOR_DATA_DIR}/workspaces/<grandchildId>/tree` forked from its immediate Parent's isolated tree and bounded by its immediate Parent's effective permission ceiling.
3. **Parallel Read-Only Executor Mode (Superseding Standalone `spawn_agent` Sidecar)**:
   - Executes within the caller Workspace's snapshot mounted strictly read-only (`--ro-bind`), with zero `fs:write`, zero `shell:exec`, and zero `WorkingNotes` mutation (read-only access to `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/` permitted).

---

## 3. Changeset Deliverable, Scope Guard & Parent Integration

1. **Changeset Capture (`ProduceChangesetDeliverable`)**:
   - After a Child Workspace's `Work` passes Independent Verification, runtime computes the immutable diff between `baseCommitSha`/`baseSnapshotDigest` and the Child isolated root's current state:
     - `changedPaths`: normalized workspace-relative paths added, modified, deleted, or renamed;
     - `diffBlobRef`: unified diff stored in `${ARBOR_DATA_DIR}/.blobs`;
     - `withinResponsibilityScope: boolean`: `true` iff every path in `changedPaths` matches Child's `ResponsibilityScope.allowedWriteGlobs`.
2. **Scope Guard & Integration (`AcceptWorkOutcome` / `accept_result`)**:
   - If `withinResponsibilityScope === false` (e.g., Child modified root `package.json` or shared configs outside its assigned module path), integration requires explicit governance confirmation (`allowOutOfScopeIntegration: true` under Parent/Human ceiling).
   - Applying the accepted changeset into Parent's workspace root runs atomically (three-way git merge/apply or snapshot hash check). If Parent's files diverged incompatibly, the command returns typed `ChangesetMergeConflict` without corrupting Parent's tree, allowing Parent to either resolve or instruct Child to rebase onto Parent's new baseline.
3. **Clean Retirement & Revocation (`RetireChildWorkspace`)**:
   - Stopping and retiring (or discarding after rejection/revocation) a Child Workspace waits for its systemd sandbox unit to terminate, removes `${ARBOR_DATA_DIR}/workspaces/<workspaceId>/` (and prunes the `git worktree` registration), archives or cleans `${ARBOR_DATA_DIR}/workspace-memory/<workspaceId>/` and releases all `cpu_blob_pins` owned by `workspaceId`, leaving Parent's project directory 100% untouched.

---

## 4. Boundary Snapshot Checks (Replacing P11 Background Drift Storms)

Arbor does not run background file-watcher impact storms or auto-spawn unsolicited `Work` when the developer edits files in an external IDE. Instead, lightweight snapshot/HEAD checks run at three deterministic boundaries:
1. Before resuming a paused `WorkEpisode`;
2. At `StartVerification` input capture;
3. At `Child → Parent` changeset merge.
If external edits conflict with in-flight changes, runtime surfaces a clear reconciliation prompt rather than silently overwriting user edits.
