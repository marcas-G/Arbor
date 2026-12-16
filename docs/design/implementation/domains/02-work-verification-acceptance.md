# Domain Contract 02 — Work Lifecycle, Steering, Verification & Atomic Acceptance

**Version:** 3.0
**Owner:** `03-detailed-implementation-design.md` §2.3–2.4, §3.1, §4.1
**Replaces historical fragments:** `MAC/02..04`, `P2/05`, `P6/04`, `P8/01..06`

---

## 1. Work Lifecycle & Deterministic Scheduling

1. **Closed Lifecycle**: `Work` has exactly three lifecycle states: `Open | Completed | Cancelled` (plus optional immutable `SealedWorkMetadata` for corrupt historical records). There is **no `Accepted-but-Open` state**.
2. **Deterministic Queue Selection**: When a `Workspace` has no active main `Execution` and no `ReadmissionHold`, the scheduler selects the next runnable `Open Work` deterministically by `(priority DESC, createdAt ASC, workId ASC)` once its declared `Dependency` set is satisfied. No LLM `DecisionEpisode` is spawned merely to choose among queued `Work` items.

---

## 2. Natural-Language Steering & Revision Semantics (`SteerWork`)

`SteerWork` accepts direct natural-language input from an authorized Human or Parent Workspace without requiring a manual 5-field full-contract form:

1. **`DirectionGuidance` (Method / Context Hint — Non-Invalidating)**:
   - Supplies implementation hints, debugging clues, or priority notes that **do not alter completion criteria or hard constraints**.
   - Appends a durable guidance entry to the Workspace `Inbox` / `Session` **without incrementing `WorkRevision`**, preserving all in-flight or passed `Verification` and `Deliverable` records for the current revision.
2. **`ContractAmendment` (Goal / Constraint / Criteria Update)**:
   - Triggered when natural-language input (structured by the command/assistant) modifies required outcomes, constraints, or verification criteria.
   - Atomically updates the `Work` contract snapshot and increments `WorkRevision` (`r -> r + 1`). Prior `Verification` results remain auditable under revision `r` and cannot satisfy `AcceptWorkOutcome` for `r + 1`.
3. **Urgency Handling**:
   - `Normal`: absorbed at the next safe `AgentLoopStep` boundary;
   - `Critical`: immediately triggers safe `StopExecution` quiescence on the active `WorkEpisode` before applying the guidance/amendment.

---

## 3. In-Place Fault Recovery (`RetryWorkExecution`)

When an execution halts due to environment/sandbox unavailability or terminal Provider errors (network outage, HTTP 429 exhaustion, quota/credential failure), runtime records a durable `ReadmissionHold` on `(workId, workRevision)` so the scheduler never spins in an infinite retry loop.

Once the user repairs the environment or updates model credentials:
- Submitting **`RetryWorkExecution`** clears the `ReadmissionHold` and admits a fresh `WorkEpisode` **at the exact same `(workId, workRevision)`**;
- `SteerWork(r + 1)` is **never required** merely to recover from infrastructure or provider faults, preserving already completed deliverables and verifications.

---

## 4. Tamper-Proof Tiered Verification

1. **Isolated Verification Copy**:
   - `StartVerification` copies the target Workspace's admitted files (excluding `.git/worktrees`, build temp sockets, and active child runtime folders) into `${ARBOR_DATA_DIR}/verification-runs/<verificationId>/` (never `/tmp`; preparation errors fail closed with explicit diagnostics and are never swallowed).
   - Temporary copy is always cleaned up via `Effect.ensuring` when verification concludes, fails, or cancels, while structured verification logs and blobs remain persisted.
2. **Strict Tool Confinement & Zero Shared Memory**:
   - `TurnProfile("Verifier")` exposes **only** `read@2`, `list@2`, `glob@1`, `grep@1`, and `shell@3` (bound to the temporary copy's `bwrap` sandbox) plus `record_verification_evidence` and `conclude_verification`.
   - **`write@1`, `edit@1`, `patch@2`, `delete@1`, and `move@1` are strictly excluded**, preventing a Verifier from mutating source or test files to fabricate a `Pass`.
   - `IndependentVerifier` runs with **zero shared cognitive state**: it never inherits Producer `WorkingNotes`, `cpu_registers`, or `${ARBOR_DATA_DIR}/workspace-memory/<wsId>/` long-term memory, and never triggers background Dreaming. Producer-side `assert` checks belong exclusively to Layer-1 self-checking and never replace `IndependentVerifier`.
3. **Verification Tiers**:
   - `Standard` (default): Independent `Verifier` episode checks requirements, runs test/build commands in the isolated copy, probes edge cases, and emits `Pass | Fail | Unknown`.
   - `FastCheck`: Deterministic command + diff verification profile usable for low-risk documentation/config edits when configured.
4. **Verdict Routing & Orphan Auto-Recovery**:
   - `Pass`: transitions `Work` projection to `AwaitingAcceptance` (and delivers upward `Deliver` to Parent for Child Work);
   - `Fail`: enqueues structured failure evidence as a **P1 `IRQ`** into the owning Workspace's `cpu_irq_queue` (payloads `> 4 KiB` offloaded to `.blobs` with handle `t{turn}_irq{seq}.payload`) to wake in-place rework on the same `WorkRevision` without disturbing Parent or Human;
   - `Unknown`: halts automatic progression and emits an explicit `ActionRequired` `Attention` to Parent (for Child Work) or Human (for Root Work);
   - **Orphan Self-Healing**: If a running `Verification` is orphaned by a daemon crash/restart, startup recovery automatically cleans its stale `verification-runs/<verId>` directory and re-queues a fresh verification run (up to `MAX_ORPHAN_VERIFICATION_RETRIES = 2` before escalating to human `Attention`).

---

## 5. Atomic `AcceptWorkOutcome`

- **Root Workspace Work**: Only an authenticated local Human principal may submit `AcceptWorkOutcome`.
- **Child Workspace Work**: Submitted by the direct Parent Workspace (`review_delivery(Accept)`) or Human governor.
- **Single-Transaction Closure**: `AcceptWorkOutcome` validates `(workId, work.revision === targetWorkRevision, verification.verdict === "Pass")`, inserts the immutable `Acceptance` record, applies Child changeset integration when applicable, sets `work.lifecycle = "Completed"`, clears `workspace.currentWorkId`, advances `workspaces.current_frontier_epoch` (archiving prior `WorkingNotes`/`cpu_registers`, releasing prior `cpu_blob_pins`, and marking the Workspace eligible for subsequent guarded Dreaming), and appends `WorkOutcomeAccepted` + `WorkCompleted` **within the same SQLite transaction**.
