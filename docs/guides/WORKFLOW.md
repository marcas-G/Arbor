# Daily Workflow Guide (Workspaces, Permission Modes & Independent Verification)

This guide walks through a complete end-to-end daily workflow in Arbor: partitioning work across Workspaces, switching between `Plan` / `Ask` / `Bypass` permission modes, and accepting changes through independent verification and Diff review.

---

## 1. Core Concepts at a Glance

- **Project**: Bound to a real project directory on the host machine (for example, a local Git repository).
- **Workspace**: A long-lived, isolated responsible identity rather than a disposable chat session. It persists its permission ceiling, approval mode, decisions, and work history across tasks and restarts.
  - **Root Workspace**: Connected directly to the project root (`ProjectRootDirect`), suited for top-level planning, task partitioning, and final acceptance.
  - **Child Workspace**: Runs in an isolated execution root (`IsolatedGitWorktree` for Git repositories, `IsolatedSnapshotCopy` for non-Git directories), preventing workspaces from polluting each other's files.
  - **Read-Only Subagent (`spawn_agent`)**: Used for temporary parallel research or codebase exploration; strictly read-only and never persisted as a Workspace.
- **Work**: A single acceptable phase outcome (`Open` / `Completed` / `Cancelled`).
- **Verification & Acceptance**: Verification `PASS` ≠ `Work` `Completed`. Changes require explicit acceptance via `AcceptWorkOutcome` (Root Work is human-accepted only; Child Work is Parent-accepted with a changeset responsibility-scope guard).

---

## 2. End-to-End Example: Partitioning, Building & Accepting a Feature

### Step 1: Start the Daemon and Open the Workbench

```bash
arbor open
# Or run from source:
node scripts/cli/start-user.mjs open
```

If no real model provider is configured yet, the browser opens the first-run model setup wizard automatically (see [`PROVIDERS.md`](PROVIDERS.md)). If the Linux sandbox environment has not been initialized yet, run:

```bash
arbor sandbox check
arbor sandbox setup
```

### Step 2: Bind a Project and Establish the Root Workspace Boundary

1. In the workbench header's project switcher, select **New Project** and bind a host repository directory.
2. On a qualified Linux host, Arbor automatically initializes each new Project / Workspace with its bounded `WorkspaceWrite × Enabled` sandbox baseline and default **`Ask`** permission mode. (The v4.0 design changes the network default to the proxy-controlled `Restricted` mode; see [`NETWORK_REQUIREMENTS.md`](NETWORK_REQUIREMENTS.md).)
3. Describe the goal in the Root Workspace conversation (for example: *"Refactor auth token refresh logic and add regression tests, split into parallel protocol-layer and UI-layer tasks"*).

### Step 3: Choose the Right Permission Mode (`Plan` / `Ask` / `Bypass`)

Each Workspace switches its approval mode independently. A **Child Workspace's effective ceiling can never exceed its Parent's current ceiling**, and a user revocation remains in force until the user explicitly reverses it—a Parent cannot override or re-grant a revoked Child capability.

| Mode | Permitted Agent Behavior | Recommended Use |
|---|---|---|
| **`Plan`** | Read-only tools (`read`, `list`, `glob`, `grep`, `fetch`, etc.) and planning discussion only; file writes and mutating `shell` commands are blocked | Exploring unfamiliar codebases, reviewing refactor plans, assessing risk |
| **`Ask`** *(default)* | Proceeds autonomously with routine reads/writes inside the Workspace sandbox boundary; pauses with an inline approval card for high-risk commands, outbound write side effects, or boundary escalations (supports *"Remember for this Workspace"*) | Day-to-day feature work and supervised parallel delegation |
| **`Bypass`** | Autonomous execution without routine approval prompts within the OS sandbox hard boundary (still constrained by `bwrap` + seccomp physical isolation, and still pauses on `OutcomeUnknown` for human confirmation) | Well-scoped Child Workspaces running in isolated git worktrees reviewed via final Diff |

> **Safety Boundary Note:** Regardless of mode, Arbor executes commands inside the Linux OS sandbox (`NativeOsSupportedOnly`) and never offers an unsandboxed bare-metal execution mode. If any `shell` command is interrupted and enters `OutcomeUnknown`, the runtime never replays it silently—it suspends execution and raises a user-visible **Attention** item so you decide the next step.

### Step 4: Partition Child Workspaces and Intervene When Needed

1. The Root Workspace delegates independent subtasks to one or more Child Workspaces. Each Child edits code and runs tests inside its own `git worktree` or snapshot copy without file conflicts.
2. Whenever a task needs a decision or encounters a blocker, the top **Attention** view surfaces it in one place:
   - **Approval Requests**: Approve or reject directly from the Workspace's inline approval card, either once or remembered for that Workspace.
   - **Steer**: When a Workspace drifts off course, send a natural-language steering instruction directly in that Workspace without resetting the session or losing context.
   - **Stop & Retry**: Stop an active `Execution` at any time. After fixing an environment or dependency issue, explicitly retry on the same `Work`, preserving full history and the audit trail.

### Step 5: Independent Verification and Atomic Diff Acceptance

1. Once a Child or Root Workspace submits its result, Arbor creates an **isolated temporary copy** under `${ARBOR_DATA_DIR}/verification-runs` (including approved uncommitted changes) and runs an independent verifier.
2. The independent verifier has **read-only inspection tools and test `shell` only** (never source-write tools), so it cannot mutate Workspace files. When verification finishes, the temporary copy is cleaned up while verification evidence is preserved durably.
3. Open the Workspace's **Diff / Acceptance** view to inspect the change summary, per-file diff, and independent verification output:
   - If verification fails or changes miss the mark, steer the Workspace to iterate or re-run verification.
   - When satisfied, click **Accept**—Arbor executes `AcceptWorkOutcome` in a single transaction to atomically complete the `Work` and apply the changeset.

---

## 3. Daily CLI Quick Reference

```bash
arbor open                 # Start the background daemon and open the Web workbench
arbor start / stop         # Start or stop the background daemon manually
arbor doctor               # Inspect build artifacts, data directory, model config, and Linux sandbox status
arbor models list          # List configured model deployments
arbor models test          # Run a live connectivity check against the active model
arbor backup --to <dir>    # Create a consistent offline backup while stopped (see BACKUP_RESTORE.md)
```
