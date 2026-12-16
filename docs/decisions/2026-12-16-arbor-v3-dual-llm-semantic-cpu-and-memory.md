# Decision Record — Arbor v3.0 Dual-LLM Semantic-CPU Execution Engine & Two-Tier Dreaming Memory

- **Date**: 2026-12-16
- **Status**: ACCEPTED_AND_APPLIED
- **Owner Authorization**: Project owner (`marcas-G`) explicitly approved the finalized Arbor v3.0 blueprint (`arbor-v3-semantic-cpu-plan.md`) on 2026-12-16 following a complete branch-by-branch `/grill-me` design review, and subsequently approved the **V3-D11 CPU-Architecture Execution & Cache Coherence Guardrails** amendment on 2026-12-16, authorizing update of the frozen design chain (`docs/design/**`, `docs/design/v3-baseline-manifest.json`) followed by staged PR delivery (Stage 1 → Stage 3).
- **Baseline Scope**:
  - `docs/design/00-problem-goals.md` (`v3.0`)
  - `docs/design/01-scenarios.md` (`v3.0`)
  - `docs/design/02-system-design.md` (`v3.0`)
  - `docs/design/03-detailed-implementation-design.md` (`v3.0`)
  - `docs/design/implementation/00-naming-conventions.md` (`v3.0`)
  - `docs/design/implementation/README.md` (`v3.0`)
  - `docs/design/implementation/domains/01-workspace-and-isolation.md` through `08-inter-workspace-protocol.md` (`v3.0`)
  - `docs/design/v3-baseline-manifest.json` (superseding `docs/design/v2-baseline-manifest.json`)
  - `scripts/governance/check-design-chain.mjs` & `scripts/governance/check-design-chain.test.mjs`

---

## Approved Architectural Decisions (V3-D1 – V3-D11)

### V3-D1. Single-Engine Direct Upgrade (No Dual-Mode Coexistence & No Plain-Chat Bypass)
- Arbor directly upgrades its single Workspace execution architecture to the **Arbor v3.0 Dual-LLM Semantic-CPU** model for both `ConversationResponseEpisode` and `WorkEpisode`, with **no** `classic_react | semantic_cpu` dual-mode toggle or dual-driver maintenance.
- There is no separate "plain chat" bypass track: all active Workspace inputs enter the unified Planner control loop (when no tool execution is required, Planner produces its direct response and settles; whenever code inspection, editing, or command execution is required, Planner dispatches semantic micro-instructions to Semantic Executor).
- `InboxEpisode` and `IndependentVerifier` remain isolated lightweight execution roles that never share Planner scratchpads or Workspace memory.

### V3-D2. Three-Layer Physical Separation (Planner LLM × Warm Semantic Executor LLM × Deterministic OS Kernel)
- **Layer 1 — Planner LLM (Pure Brain, Resident Warm Cache)**:
  - Never invokes low-level filesystem, `shell@3`, or MCP tools directly.
  - Operates on a clean, slow-growing context (system rules, read-only `WorkspaceKnowledgeView`, frozen `WorkingNotes` + `MEMORY.md` index, and compact structured Executor reports).
  - Synthesizes rolling 1-to-few-step semantic micro-instructions dispatched to Semantic Executor; owns `WorkingNotes` (`mem`, absorbing `update_plan` as reserved key `local_plan`), human communication (`ask_question` / direct reply), Workspace collaboration controls (retaining strong-schema native tool names `propose_workspace`, `guide_child`, `assign_work`, `review_delivery`, `cancel_child_work`, `allocate_workspace_sandbox`, `escalate`, plus new `wait_external`), and formal delivery (`claim_completion`).
- **Layer 2 — Semantic Executor LLM (Resident Warm Main Executor + Unified Controlled Modes)**:
  - **Resident Warm Main Executor**: Executes Planner micro-instructions via append-only continuation within a coherent working phase to maximize KV Prefix Cache hit rates (avoiding cold-start re-reads on consecutive steps). Invokes native strong-schema tools (`read`, `edit`, `write`, `shell`, `transform`, `assert`, MCP, etc.), resolves local syntax/test retries inside its own execution context, and returns only a compact structured report + change summary + `.blobs` handles to Planner.
  - **Clean Commit, Dirty-Step Pipeline Flush & Natural Watermark Reset (No Mechanical D19 Folding)**: Mechanical 0-LLM 1-line packet folding (`D19`) is explicitly omitted. Warm Main Executor preserves KV prefix continuity via **Clean Commit** on smooth steps and triggers localized **Dirty-Step Pipeline Flush** back to the pre-step checkpoint when a step spirals into noisy trial-and-error (see `V3-D11`). Full Executor reset occurs cleanly only when: (1) step-boundary context reaches ~65% capacity or an active step reaches the **75% mid-step natural watermark handoff** (Planner retains full global context, `WorkingNotes`, and `.blobs` handles so the fresh Executor resumes seamlessly), (2) Planner explicitly flags `reset_executor: true` when switching to an unrelated major phase, or (3) `frontier_epoch` advances on `ClearRootConversation` / `AcceptWorkOutcome` / `CancelWork`. Planner itself uses Arbor's native semantic checkpoint compaction only if ultra-long sessions ever approach budget.
  - **Unified Sub-Modes (Consolidating `spawn_agent` & `compute`)**:
    - *Parallel Read-Only Executor Mode* (supersedes standalone `spawn_agent` sidecar): handles concurrent independent read-only codebase investigations sharing a stable prefix (0 write tools, 0 `shell`, no `WorkingNotes` access, read-only access to Workspace long-term memory).
    - *Pure Extract Executor Mode* (supersedes standalone `compute` sidecar): 0-tool single-shot inference over existing `.blobs` / register operands to extract structured JSON or concise findings without polluting Planner or Main Executor history.
- **Layer 3 — Deterministic OS Kernel (100% Pure Code, 0 AI)**:
  - Enforces dual-axis permissions (`Plan`/`Ask`/`Bypass`, `linux-bwrap`, `HumanRevoked`), 4 KiB `.blobs` offloading + 5 pure `Previewer`s + SSA `RegisterSlot` (`$ref` / `{{ref}}` single-pass binding) + `cpu_blob_pins`, 6 streaming-safe 0-AI `transform` operators (`slice`/`grep`/`jq`/`diff`/`template`/`stats`), Layer-1 `assert`, SQLite Schema 60 WAL & two-phase crash recovery, two-tier memory + Dreaming scheduler, and isolated `IndependentVerifier`.

### V3-D3. In-Place Approval Pause/Resume & No Artificial Per-Step Turn Hard Cap
- When Semantic Executor hits an `Ask`-mode approval gate (e.g., high-risk/outbound `shell@3`), the active Warm Main Executor pauses in-place without discarding its KV cache; `ApproveOnce` / `ApproveAndRememberWorkspaceRule` resumes the Executor in-place at the exact paused instruction, while `RejectWithFeedback` terminates the current micro-instruction cleanly and returns the rejection reason to Planner for replanning.
- No artificial low per-step turn hard cap (e.g., 12 turns) is imposed on Executor progress. Runaway protection relies solely on non-destructive safety invariants: existing repeated identical-action loop detection, explicit user-configured FinOps budget caps, manual `StopExecution` / steering interruption, and the **75% mid-step natural context-watermark graceful handoff** (`V3-D11`).

### V3-D4. Two-Tier Memory Architecture & Isolated Storage (`${ARBOR_DATA_DIR}/workspace-memory/`)
- Evolves Arbor `v2.0` `§0` (which banned all long-term workspace notes in favor of `WorkspaceKnowledgeView` alone) into a disciplined two-tier architecture aligned with Anthropic's 2026 four-layer agent memory framework:
  - **Canonical Fact Layer (Unchanged)**: Read-only deterministic `WorkspaceKnowledgeView` remains the sole authoritative summary of accepted `Work` outcomes and workspace responsibility.
  - **Tier 1 — Session WorkingNotes (`mem`)**: Bounded scratchpad (`maxEntries = 32`, `maxChars = 16_000`, `BLOB_REF` counted at `<= 256` char preview with transactional `cpu_blob_pins`), frozen into Planner Seg 2 for KV cache hits, permitted in `Plan` mode (zero source writes), and archived/unpinned automatically whenever `frontier_epoch` advances (`ClearRootConversation`, `AcceptWorkOutcome`, `CancelWork`).
  - **Tier 2 — Workspace Long-Term Memory (`${ARBOR_DATA_DIR}/workspace-memory/<workspaceId>/`)**: Stored exclusively inside Arbor's data directory (never inside the user's Git repo, preventing dirty `git status` and worktree merge conflicts). Contains a concise `MEMORY.md` index (hard cap: 200 lines / 25 KiB) injected into Planner Seg 2 plus on-demand topic `.md` files. Live mid-task `memory_write` is retired to eliminate real-time memory rot; long-term memory is strictly `UNTRUSTED_DATA` (`A5 Soft`) and can never override permissions, hooks, or independent verification.

### V3-D5. Controlled Background Dreaming (Explicit Refinement of Invariant `#10`)
- Evolves Invariant `#10`: ordinary idle waiting (`SUSPENDED_WAIT_EXTERNAL`, `AwaitingApproval`, `OutcomeUnknownBlocked`, `HumanRevoked`) remains strictly **0 idle LLM calls / 0 polling**, while an explicit, user-toggleable **Background Dreaming** consolidation job is whitelisted under four mandatory guardrails:
  1. Target Workspace has been continuously idle for **>= 10 minutes**;
  2. New conversation/work transcript activity occurred since the previous Dreaming watermark;
  3. Maximum **2 automatic Dreaming runs per Workspace per day** (configurable);
  4. Strictly governed by user **FinOps budget caps** (skips automatically if cap reached), with a global/workspace toggle in Settings and an on-demand **"Consolidate Memory Now"** manual trigger.
- Dreaming reviews recent immutable transcripts and archived `WorkingNotes`, prunes stale or contradicted notes, deduplicates lessons, and updates `MEMORY.md` + topic `.md` files atomically.

### V3-D6. Optional Per-Role Model Routing
- Host settings support optional distinct model deployments for **`Planner`**, **`Executor`**, and **`Dreaming`** (alongside existing `Compaction` and `IndependentVerifier` roles). When only a single default deployment is configured, all roles seamlessly share that deployment with zero extra configuration.
- Production builds anchor strictly to Arbor's 3 active native protocol families (`@arbor/provider-openai-responses`, `@arbor/provider-anthropic` with 4-breakpoint cache allocator, `@arbor/provider-gemini`), retiring legacy `provider-openai` Chat Completions from active contracts.

### V3-D7. Safety, Full Fence `shell@3`, Lightweight Audit Provenance & Zero-Shared Verification
- **All `shell@3` invocations (including command-based `assert`)** are locked to `SIDE_EFFECT` + Full Fence `BARRIER` + `non_idempotent = 1`: never parallelized, strictly forbidden in `Plan` mode, and unconditionally enter `OutcomeUnknownBlocked` on crash/interrupt (zero silent auto-replay even in `Bypass` mode).
- **Lightweight Audit Provenance Mode**: Full `trustLevel` (`CONTROL | UNTRUSTED_DATA`), `sourceKind`, and monotonic OR `externalTainted` provenance are persisted across registers, `WorkingNotes`, `cpu_blob_pins`, and `cpu_irq_queue` for end-to-end auditability and privilege-escalation defense (`UNTRUSTED_DATA` never alters permissions or forges approvals). In `Ask` mode, approval prompting follows the established `shell-risk-classifier` and `workspace_permission_rules` without adding extra taint-only interruption modals.
- **Zero-Shared `IndependentVerifier`**: Runs in `${ARBOR_DATA_DIR}/verification-runs/<verId>/` with read-only tools + test `shell` only; never inherits Producer `WorkingNotes`, `cpu_registers`, or `workspace-memory/`, and never triggers Dreaming. `Fail` verdicts deliver structured evidence as a P1 `IRQ` into the owning Workspace for in-place rework.

### V3-D8. Silent Inter-Workspace Waiting (`wait_external`) & Frontier Epoch Revival Guard
- Native `wait_external` transitions an active Parent Workspace to `SUSPENDED_WAIT_EXTERNAL` (decoupled from the human Attention queue, zero red badge, zero idle LLM calls), waking deterministically on `Deliver`/`Escalate`/`Alert`/Settlement `Report` via `EnvelopeArrived`.
- Five-layer anti-ping-pong protection and `origin_frontier_epoch` stamping across `propose_workspace`/`guide_child`/`assign_work` prevent stale child reports from ghost-reviving a parent after `ClearRootConversation` or `Work` completion.
- Four optional advanced multi-core extensions discussed during review (cross-core shared Blob passing, sibling `BASE_ADVANCED` broadcast, global core concurrency pool, child-to-parent Dreaming rollup) are explicitly deferred out of `v3.0`.

### V3-D9. SQLite Schema 60 Real-Table Alignment & Backup Closure
- Schema **59 → Schema 60** (`arbor_release_lineage = v3.0.0`) aligns all foreign keys to live Schema 59 tables and primary keys (`workspaces(workspace_id)`, `executions(execution_id)`, `sessions(session_id)`, `works(work_id)`, `tool_invocations(invocation_id)`, `action_approvals(approval_id)`), extends `action_approvals` reusing existing `consumed_at`, adds `workspaces.current_frontier_epoch`, and introduces 8 kernel tables (`cpu_runs`, `cpu_packets` with `tool_call_refs_json`, `cpu_instruction_intents`, `cpu_registers`, `cpu_working_notes`, `cpu_blob_pins`, `cpu_irq_queue`, `workspace_dream_runs`).
- Pre-migration consistent auto-backup and `user-data-backup.ts` verification closure expand to include `workspace-memory/` alongside `arbor.db` and `.blobs/` (plus `cpu_blob_pins` GC protection).

### V3-D10. Pragmatic Web Workbench Integration
- Conversation cards clearly fold Planner micro-instructions and Executor steps with large-output previews and full `.blobs` inspection;
- Workspaces expose a collapsible **Memory** panel (read-only `WorkingNotes`, view/edit/delete long-term `MEMORY.md` & topic files, last Dreaming status, manual "Consolidate Now" action);
- Settings expose Dreaming toggle/guardrails and optional `Planner` / `Executor` / `Dreaming` model selectors;
- Workspace tree renders `SUSPENDED_WAIT_EXTERNAL` as a calm non-alert waiting indicator without raising human Attention badges.

### V3-D11. CPU-Architecture Execution & Cache Coherence Guardrails
Grounded in Context's 5+1 distinct identities mapped onto modern CPU microarchitecture (Frontend Planner × Resident Warm Backend Executor × Ring-0 OS Kernel), five engineering guardrails govern Warm Main Executor execution:
1. **Semantic-Chunk Micro-Instruction Granularity**: Planner dispatches self-contained small closed-loop objectives (e.g., locate bug, patch, and run targeted verification) rather than micromanaging single `read`/`edit` hops across layers, eliminating double-hop latency while streaming live Executor tool progress to the UI.
2. **Append-Only D-Cache File-Version Invalidation (Zero Prefix Mutation in Warm Period)**: The OS Kernel tracks `(path, contentHash)` observations for the Warm Main Executor. When a previously read file is mutated during an active warm window, historical prefix messages MUST NOT be mutated or deleted in-place (which would bust KV Prefix Cache from the edit point onward); instead, the kernel appends a compact trailing invalidation marker referencing the superseded version. Stale file reads are physically dropped only when a Pipeline Flush or full Executor reset occurs.
3. **Clean Commit vs Dirty-Step Pipeline Flush with 3-Part Commit Summary**:
   - Smooth steps append cleanly (`Clean Commit`) to keep KV Prefix Cache hot.
   - Localized **Dirty-Step Pipeline Flush** rolls Warm Main Executor back to the clean pre-step checkpoint `K` (preserving 100% KV cache hit on prior steps `1..K`) **only** when a step genuinely degrades into noisy trial-and-error: (a) `>= 6` tool calls with `>= 2` failed/error retries within the step, OR (b) step net context delta `>= 12K tokens` containing error/retry churn, OR (c) step terminates in failure or human `RejectWithFeedback`.
   - After rolling back to `K`, the kernel appends a compact 3-part Commit summary: (i) effective file mutations and updated content hashes, (ii) verified facts / test results + `.blobs` handles, and (iii) a 1–2 sentence **failed-path avoidance note** recording approaches tried and proven invalid so subsequent steps never repeat the same dead end. Full trial-and-error traces remain strictly in durable WAL for audit and offline Dreaming.
4. **75% Mid-Step Natural Watermark Graceful Handoff**: Preserving `V3-D3`'s zero artificial per-step turn hard cap, if an in-flight Warm Main Executor step reaches **75% of its context window**, it gracefully yields its completed changes and remaining checklist back to Planner; the kernel resets Warm Main Executor cleanly and Planner immediately dispatches the continuation chunk without hitting context overflow.
5. **Deterministic Structured Executor Report Gate (4 KiB Hard Cap)**: Executor-to-Planner handoff reports are enforced by OS Kernel code—not prompt compliance—using a fixed structured schema capped at **4 KiB** (overflow automatically offloaded to `.blobs` with handle references), protecting Planner context cleanliness and validated empirically on real configured models.
