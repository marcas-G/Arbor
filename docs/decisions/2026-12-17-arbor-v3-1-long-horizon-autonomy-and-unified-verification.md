# Decision Record — Arbor v3.1 Long-Horizon Autonomous Delivery, External Independent Verifier Delivery Gate & Semantic-CPU Resilience

- **Date**: 2026-12-17
- **Status**: ACCEPTED_AND_APPLIED
- **Owner Authorization**: Project owner (`marcas-G`) explicitly approved the Arbor v3.1 long-horizon autonomy architecture (`V3.1-D1` – `V3.1-D6`) on 2026-12-17 and confirmed **Scheme B** keeping Independent Verification strictly as an **external Independent Verifier Agent** outside Semantic-CPU (never a Planner-owned tool), governed by an **OS Delivery Gate** with automatic fail-to-rework loops, employer-controlled child granularity, and `changesetDigest` deduplication.
- **Supersedes Baseline Manifest Target**: Updates `docs/design/v3-baseline-manifest.json` from `v3.0` (`2026-12-16`) to `v3.1` (`2026-12-17`).
- **Baseline Scope**:
  - `docs/design/00-problem-goals.md` (`v3.1`)
  - `docs/design/01-scenarios.md` (`v3.1`)
  - `docs/design/02-system-design.md` (`v3.1`)
  - `docs/design/03-detailed-implementation-design.md` (`v3.1`)
  - `docs/design/implementation/domains/02-work-verification-acceptance.md` (`v3.1`)
  - `docs/design/implementation/domains/03-permissions-sandbox-network.md` (`v3.1`)
  - `docs/design/implementation/domains/04-conversation-context-runtime.md` (`v3.1`)
  - `docs/design/implementation/domains/05-tools-and-providers.md` (`v3.1`)
  - `docs/design/implementation/domains/06-persistence-recovery-ops.md` (`v3.1`)
  - `docs/design/implementation/domains/07-transport-and-web-surface.md` (`v3.1`)
  - `docs/design/implementation/domains/08-inter-workspace-protocol.md` (`v3.1`)
  - `docs/design/v3-baseline-manifest.json`

---

## Approved Architectural Decisions (`V3.1-D1` – `V3.1-D6`)

### V3.1-D1. Unified Long-Horizon Autonomous Delivery Engine (Closing the Track A / Track B Split)
- **Single User Surface Preserved**: Workspaces retain a single unified conversation flow (never reverting to split "Chat vs Current Work" UI tabs).
- **Root Goal-Directed Endurance**:
  - Pure Q&A / read-only Root turns (zero workspace file mutations) settle immediately on direct text output with zero verification overhead.
  - Engineering Root runs that dispatch tools or mutate workspace files gain full long-horizon endurance: bounded `TurnBudgetHandoff` auto-continuation past `MAX_TURNS = 96` (default up to 10 continuations = 960 Planner turns), compressible historical `dispatch_executor` turns inside the active run (preventing `ContextUnsatisfiable`), and true `wait_external` lease-releasing suspension (`SUSPENDED_WAIT_EXTERNAL`) woken deterministically by `CpuIrq` / `EnvelopeArrived`.
- **Child Delegation Unified onto Structured Verified Work (`WorkEpisode`)**:
  - Unverified conversational child dispatch (`initialPrompt` running as raw `ConversationResponseEpisode`) is retired as a separate untracked execution track.
  - Child creation (`propose_workspace`) and parent delegation bind child tasks onto structured `Work` (`WorkEpisode`) contracts (`initialPrompt` remains accepted for backward compatibility and is automatically wrapped into an initial structured `Work`), guaranteeing `GoalDirected` anti-stall behavior, structured `readyResults` diff review, and explicit parent control over whether a child must pass Independent Verification locally or be deferred to Parent integration verification (`requireVerification`, default `false`).

### V3.1-D2. External Independent Verifier Agent & OS Delivery Gate (Strict Separation of Duties, Auto-Rework & Zero Duplicate Verification)
- **Strict Separation of Duties (Semantic-CPU Stays 3 Execution Cores)**:
  - Implementing workspaces remain strictly 3-core Semantic-CPU engines (`WarmMain`, `ParallelReadOnly`, `PureExtract`) that write code and run fast local self-tests (`assert` / `shell`). **The implementing Planner has NO `verify` tool and can never invoke, skip, weaken, or impersonate Independent Verification.**
  - **Independent Verification stays an external Independent Verifier Agent outside the workspace's Semantic-CPU**, scheduled strictly by the **Arbor OS Kernel** on behalf of the employer (Human for Root, Direct Parent for Child) or explicitly triggered by a Human via UI (`HumanManual`).
- **Single Authoritative Engine**: The separate ad-hoc flat-JSON verification side-channel (`workspace-verify-agent.ts`, `workspace-verify-report-store.ts`, `workspace-verify-reports.json`) is permanently removed. All verifications — OS Delivery Gate (`DeliveryGate`), Work completion (`WorkCompletion`), and human on-demand re-check (`HumanManual` via `POST /api/v1/workspaces/:id/verify`) — execute through the same canonical SQLite `verifications` / `verification_executions` / `verification_evidence` tables and `${ARBOR_DATA_DIR}/verification-runs/<verId>/` isolated temp copy.
- **Autonomous Delivery Gate & Auto-Rework Loop**:
  - When a Root run completes with **0 file mutations** (pure Q&A / read-only inspection), the OS Delivery Gate settles immediately with **0 verification overhead**.
  - When a Root run attempts to finalize delivery with **mutated workspace files** and no matching canonical `Pass` for its current `changeset_digest`, the OS Delivery Gate automatically intercepts settlement and invokes the external `IndependentVerifier` (Phase 0 deterministic preflight first; if red, immediate 0-LLM `Fail`; otherwise isolated LLM verifier):
    - On **`Pass`**: attaches the unforgeable SQLite `verification_id` / `verification_verdict = 'Pass'` receipt and delivers to the Human;
    - On **`Fail`**: while `verification_rework_count < maxAutoReworkRounds` (default `2`, configurable), the OS Kernel automatically increments `verification_rework_count`, injects the structured objective failure report back into the implementing workspace as a high-priority rework turn, and resumes execution autonomously until re-verification passes or the rework cap is reached (delivering transparently with `Verification Failed` badge and evidence if still failing);
    - On **`Unknown`**: never impersonates `Pass`; delivers transparently with `Verification Unknown` badge and actionable environment/retry guidance.
- **Zero Duplicate Verification (`Employer Decides` + `changesetDigest` Deduplication)**:
  - **Employer-Controlled Child Granularity**: For Root → Human delivery, the OS Delivery Gate verifies mutated code by default. For Parent → Child delegation, the Parent employer decides per child via `requireVerification` (default `false` — small/fine-grained children run their own self-tests and merge into Parent for one unified integration verification; opt-in `true` for major or high-risk child modules requiring independent child `Pass` before merge).
  - **Content-Addressed Deduplication (`changesetDigest`)**: Every canonical `Verification` binds `(owner_workspace_id, changeset_digest)`. Checking delivery or merge eligibility against an unchanged snapshot that already holds a canonical `Pass` immediately reuses that authoritative `Pass` receipt (zero duplicate copy, zero duplicate test run, zero duplicate LLM tokens).

### V3.1-D3. Anti-Tamper Physical Laws & Objective Verdict Discipline
- **Kernel-Injected Authoritative Original Goal (Anti-Goal-Tampering)**: The OS Kernel deterministically loads the authoritative original Human request or Parent Work contract + exact real Diff from SQLite/workspace state and injects them directly into `IndependentVerifier`. The implementing workspace has zero channel to edit or narrow verification criteria.
- **Anti-Tamper & Objective Verdict Contract**: `IndependentVerifier` executes strictly inside `${ARBOR_DATA_DIR}/verification-runs/<verId>/` with read-only tools + test `shell` only (zero source-write tools, zero shared `WorkingNotes`/memory, never triggers Dreaming). Only **objective, falsifiable violations** (build/type/test failures, missing requested functionality, observable bugs/security flaws, deleted/weakened tests) may return `Fail`; stylistic opinions or unsolicited refactors are restricted to non-blocking `Pass` notes.
- **Unforgeable SQLite Delivery Badges**: Every delivery carries a deterministic, kernel-computed verification status derived from SQLite (`Verified Pass`, `Verification Failed`, `Verification Unknown`, or `Unverified` for 0-mutation Q&A) — preventing unverified code from ever impersonating verified delivery.

### V3.1-D4. Governance & Autonomy Boundary Alignment (Strict Intra-Workspace `Bypass` & Human L0→L1 Gate)
- **Strict Intra-Workspace `Bypass` Invariant**: `WorkspacePermissionMode = "Bypass"` governs execution strictly **inside a single Workspace's sandbox boundary**. **L0 → L1 `propose_workspace` formation remains strictly Human-approved (`RecordDecision(Approve)`) in ALL modes (`Plan`, `Ask`, and `Bypass`).**
- **Aligning `Ask` Implementation with `02-system-design.md` §3.1**:
  - Intra-workspace `fs:write` tools (`write`/`edit`/`multi_edit`/`patch`/`delete`/`move`) are auto-allowed within `ResponsibilityScope` in `Ask` mode across both `WorkEpisode` and `ConversationResponseEpisode` (eliminating non-rememberable per-edit approval modals).
  - Routine local read and `LocalBuildOrTest` `shell@3` commands inside the OS sandbox are auto-allowed in `Ask` mode; outbound writes (`git push`, package publish, remote upload, PR mutations), compound/multiline scripts, and high-risk/destructive commands remain strictly gated by human `ExecutableApproval`.
  - Routine intra-tree `assign_work` on already human-approved child workspaces is authorized intrinsically within parent `ResponsibilityScope` ceiling.
  - `merge_child` accepts opaque `wref_...` references (backward-compatible with `ws_...`), respects the child's verification requirement (checking `changeset_digest` canonical `Pass` when required, with explicit human override option), keeps git worktree `baseCommitSha` synchronized after `AcceptWorkOutcome`, prevents `InboxEpisode` from prematurely consuming `Deliver` envelopes without parent review, and surfaces merge conflict summaries to the parent for autonomous rework guidance.

### V3.1-D5. Semantic-CPU Long-Horizon Endurance, Transient Fault Resilience & Schema 61 Persistence
- **Transient Fault & Timeout Resilience**:
  - `ProviderRuntimeExecutionPolicy` upgrades to exponential backoff (`1s` base, `2x` jitter, `30s` max, up to `4` attempts) with safe pre-side-effect retries for connect/first-event/stream-idle timeouts and pre-commit stream drops.
  - `WorkReadmissionGateStore` separates transient provider/network failures (routed through `ProviderDeploymentBreaker` with bounded exponential cooldown retry) from terminal configuration/auth/request failures (fail-closed `ReadmissionHold`).
  - `WarmMain` catches `EProvider` and `ContextLimitExceeded` internally: `ContextLimitExceeded` triggers graceful watermark reset + `YIELDED_WATERMARK` handoff to Planner; transient `EProvider` returns a typed retryable Executor failure to Planner instead of throwing `ControlActionHandlerRejected` (eliminating Track A silent cancellation and Track B zero-backoff infinite loops).
- **Schema 61 Durable Warm Executor & Unified Verification Tables** (non-destructive upgrade from Schema 60 with automatic pre-migration backup):
  - `verifications`: nullable `work_id`, `trigger_kind` (`WorkCompletion | DeliveryGate | HumanManual`), `verification_tier` (`Fast | Standard`), `source_execution_id`, `changeset_digest`, and dual partial unique indexes (one Open per Work revision, one Open per Workspace for Workspace-scoped checks);
  - `cpu_warm_sessions`: durable persistence of `WarmExecutorSessionState` (messages, D-Cache, `warm_epoch`, `estimated_tokens`, `paused_approval_json`, monotonic `next_inner_tool_seq`) keyed by `(workspace_id, frontier_epoch)`, eliminating restart context loss and `ToolInvocationIdentityConflict`;
  - `conversation_response_jobs`: additive `verification_id`, `verification_verdict`, `baseline_changeset_digest`, `verification_rework_count`.
- **Data Plane, Context Hygiene & Dreaming Fixes**:
  - Close write-only `.blobs` offloading via `read_blob` + `blobId`/`$reg` hydration in `transform` and wired `dst`/`inputs`/`after` register binding in `dispatch_executor` (making `PureExtract` functional end-to-end);
  - Account for Seg 2 (`MEMORY.md` + `WorkingNotes`) and Seg 4 (`PENDING` IRQs) inside Planner `prepareTurn` token budgets; wire `CpuIrqStore.markConsumed()` (fixing the `handled_at` SQL bug) and `evaluateExternalWakeGuard`;
  - Fix Dreaming `frontier_epoch` query blindness after `AcceptWorkOutcome`/`CancelWork`, run scheduled Dreaming asynchronously without blocking `conversationTick`, and reconcile stale `RUNNING` dream rows on startup.

### V3.1-D6. Executor Toolchain, Live Background Process Streaming & Prompt Hygiene
- Wire `isWorkspaceNetworkEnabled` into `SemanticCpuExecutorBridge` (enabling `fetch`/`websearch` when workspace network is `Enabled`);
- Inject default `cwd: { mount: "workspace", path: "." }` in `assert(shell_command)`;
- Fix `WarmMain` `cacheWriteTokens` accounting, `MaxOutputTokens` validation when `toolCalls.length > 0`, `promptCacheKey` post-reset epoch ordering, ancestor `Plan`-mode resolution in `dispatch_executor`, and true concurrent execution + turn/watermark guards for `ParallelReadOnly`;
- Upgrade `background_process` with live incremental stdout/stderr tail streaming (`onOutputChunk`), tiered background command timeouts (15m wall / 10m CPU for explicit background tasks), and `P2` completion IRQ on exit;
- Remove dead/unreachable tool advertisements and resolve all Prompt-vs-Runtime contradictions across `prompt-assets.ts`, `promptPrograms/**`, and `turn-profile.ts`.
