# Domain Contract 02 — Work Lifecycle, Steering, Verification & Atomic Acceptance

**Version:** 3.1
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

## 3. In-Place Fault Recovery (`RetryWorkExecution`) & Transient Backoff

When an execution hits a transient provider/network failure (`RateLimited`, `ProviderUnavailable`, `TransportFailed`, `StreamInterrupted`, or pre-side-effect timeout), `WorkReadmissionGateStore` classifies it as **transient** and routes it through `ProviderDeploymentBreaker` + bounded exponential cooldown auto-retry rather than permanently halting a long-horizon Work. When an execution halts due to environment/sandbox unavailability or terminal Provider errors (auth/authorization/invalid request or exhausted retries), runtime records a durable `ReadmissionHold` on `(workId, workRevision)` so the scheduler never spins in an infinite retry loop.

Once the user repairs the environment or updates model credentials:
- Submitting **`RetryWorkExecution`** clears the `ReadmissionHold` and admits a fresh `WorkEpisode` **at the exact same `(workId, workRevision)`**;
- `SteerWork(r + 1)` is **never required** merely to recover from infrastructure or provider faults, preserving already completed deliverables and verifications.

---

## 4. External Independent Verifier Agent & OS Delivery Gate (Single Authoritative Engine)

The ad-hoc flat-JSON verification side-channel (`workspace-verify-agent` / `workspace-verify-reports.json`) is retired. All verification runs — OS Delivery Gate checks (`DeliveryGate`), `Work` completion verifications (`WorkCompletion`), and human UI on-demand re-checks (`HumanManual`) — execute through one external **Independent Verifier Agent** backed by SQLite `verifications` / `verification_executions` / `verification_evidence` and `${ARBOR_DATA_DIR}/verification-runs/<verificationId>/`:

1. **Strict Separation of Duties & Zero Duplicate Verification (`Employer Decides` + `changesetDigest`)**:
   - The implementing Workspace's Semantic-CPU remains strictly 3 execution cores (`WarmMain`, `ParallelReadOnly`, `PureExtract`) and **has NO `verify` tool** — it can neither invoke, skip, weaken, nor tamper with Independent Verification.
   - Verification is triggered strictly outside the implementing loop by the **OS Kernel on behalf of the employer** (Human for Root `DeliveryGate`, Direct Parent for Child `WorkCompletion`) or explicitly by a Human (`HumanManual`).
   - Supports both **Work-bound (`work_id IS NOT NULL`, `trigger_kind = 'WorkCompletion'`)** and **Workspace-scoped (`work_id IS NULL`, `trigger_kind IN ('DeliveryGate', 'HumanManual')`)** records without creating synthetic `Open Work` rows.
   - **Zero Duplicate Verification**:
     - Pure Q&A / 0-mutation runs skip verification with zero overhead.
     - For Parent → Child delegation, Parent controls per child via `requireVerification` (default `false` — fine-grained children defer independent verification to Parent integration; opt-in `true` for major/high-risk modules).
     - Every canonical `Verification` binds `(owner_workspace_id, changeset_digest)`. Checking delivery or merge eligibility against an unchanged snapshot that already holds a canonical `Pass` immediately reuses the authoritative `Pass` receipt (zero duplicate copy, zero duplicate test run, zero duplicate tokens).
2. **Kernel-Injected Authoritative Goal, Isolated Copy & Phase 0 Deterministic Preflight**:
   - The OS Kernel deterministically loads the original Human request or Parent Work contract + exact real Diff and injects them into `IndependentVerifier`.
   - Copies the target Workspace's admitted files into `${ARBOR_DATA_DIR}/verification-runs/<verificationId>/` (never `/tmp`; preparation errors fail closed and copies are always cleaned up via `Effect.ensuring`).
   - `Fast` tier runs Phase 0 deterministic preflight (`runProductionVerificationPreflight`, 0 LLM) only; `Standard` tier runs Phase 0 preflight first (immediate 0-LLM `Fail` on red build/tests) and invokes `IndependentVerifier` only when preflight passes or no preflight command exists.
3. **Strict Tool Confinement, Zero Shared Memory & Objective Verdict Discipline**:
   - `TurnProfile("Verifier")` exposes **only** `read@2`, `list@2`, `glob@1`, `grep@1`, and `shell@3` (bound to the temporary copy's `bwrap` sandbox) plus `record_verification_evidence` and `conclude_verification`. **`write@1`, `edit@1`, `patch@2`, `delete@1`, and `move@1` are strictly excluded.**
   - `IndependentVerifier` inherits **zero shared cognitive state** (no `WorkingNotes`, `cpu_registers`, or `workspace-memory/`, never triggers Dreaming).
   - Only **objective, falsifiable violations** (build/type/test failure, missing requested behavior, observable bug/security flaw, deleted/weakened tests) may conclude `Fail`; stylistic opinions remain non-blocking notes on `Pass`.
4. **Autonomous Auto-Rework Loop, Unforgeable Badges & Orphan Auto-Recovery**:
   - When a Root run attempts to finalize delivery with unverified workspace file mutations, the OS Delivery Gate automatically invokes the external Independent Verifier:
     - **`Pass`**: attaches the canonical `verification_id` / `verification_verdict = 'Pass'` and finalizes delivery to Human with an unforgeable `Verified Pass` badge.
     - **`Fail`**: while `verification_rework_count < maxAutoReworkRounds` (default `2`, configurable), the OS Kernel increments `verification_rework_count`, injects the structured objective failure report back into the implementing workspace as a high-priority rework feedback turn, and automatically resumes execution so the workspace fixes the issues and re-submits for re-verification. Once the auto-rework cap is exhausted, OS delivers transparently with a `Verification Failed` badge, structured evidence, and one-click manual rework handoff.
     - **`Unknown`**: never impersonates `Pass`; delivers transparently with a `Verification Unknown` badge and actionable retry guidance.
   - For Work-bound `claim_completion` flows (`requireVerification = true`), `Fail` enqueues a P1 `IRQ` into `cpu_irq_queue` for local rework inside the Child workspace (never disturbing Parent), `Pass` transitions to `AwaitingAcceptance` / Parent `Deliver`, and orphaned `Verification` runs auto-heal on startup up to `MAX_ORPHAN_VERIFICATION_RETRIES = 2`.

---

## 5. Atomic `AcceptWorkOutcome`

- **Root Workspace Work**: Only an authenticated local Human principal may submit `AcceptWorkOutcome`.
- **Child Workspace Work**: Submitted by the direct Parent Workspace (`review_delivery(Accept)`) or Human governor.
- **Single-Transaction Closure**: `AcceptWorkOutcome` validates `(workId, work.revision === targetWorkRevision, verification.verdict === "Pass")`, inserts the immutable `Acceptance` record, applies Child changeset integration when applicable, sets `work.lifecycle = "Completed"`, clears `workspace.currentWorkId`, advances `workspaces.current_frontier_epoch` (archiving prior `WorkingNotes`/`cpu_registers`, releasing prior `cpu_blob_pins`, and marking the Workspace eligible for subsequent guarded Dreaming), and appends `WorkOutcomeAccepted` + `WorkCompleted` **within the same SQLite transaction**.
