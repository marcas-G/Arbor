# Domain Contract 04 — Dual-LLM Semantic-CPU Runtime, Warm-Cache Context & Two-Tier Dreaming Memory

**Version:** 3.0
**Owner:** `03-detailed-implementation-design.md` §2.4, §4.1, §6.1
**Replaces historical fragments:** `MAC/01`, `P3/02..05`, `P3/08..09`, `P14/01..03`, `P17/01..07`

---

## 1. Single-Engine Dual-LLM Semantic-CPU Execution (`Root` + `Child` Workspaces)

1. **Unified Workspace Entry (Zero Dual-Mode, Zero Plain-Chat Bypass)**:
   - Both `Root` and `Child` Workspaces execute `ConversationResponseEpisode` and `WorkEpisode` on a **single upgraded Dual-LLM Semantic-CPU runtime** — there is no `classic_react | semantic_cpu` toggle and no special plain-chat bypass path.
   - Every eligible human or direct-parent (`senderKind: "ParentWorkspace"`) input enters the Workspace's **`Planner` control loop**. When no filesystem/command action is required, `Planner` replies directly and settles; whenever inspection, editing, testing, or extraction is required, `Planner` dispatches 1-to-few rolling semantic micro-instructions to **`SemanticExecutor`**.
   - `runConversationResponseTrigger` iterates over **all** idle workspaces with eligible jobs in a single tick so `Root` and multiple `Child` Workspaces execute concurrently in isolated environments; `CloseProject` cancels jobs across all workspaces in the project.
2. **Three-Layer Physical Separation**:
   - **Planner LLM (Pure Brain)**: Never calls filesystem, `shell@3`, or MCP tools directly. Holds global objectives, read-only `WorkspaceKnowledgeView`, frozen `WorkingNotes` + `MEMORY.md` index, and compact structured Executor reports. Owns `dispatch_executor`, `mem` (`WorkingNotes`, absorbing `update_plan` as `local_plan`), `workspace_memory_read`, strong-schema organizational control tools (`propose_workspace`, `guide_child`, `assign_work`, `review_delivery`, `cancel_child_work`, `list_workspaces`, `read_workspace`, `allocate_workspace_sandbox`, `ask_question`, `wait_external`, `claim_completion`, child-only `escalate`).
   - **Semantic Executor LLM (Resident Warm Hands + Unified Modes)**:
     - **`WarmMain` (Resident Warm Cache)**: Executes Planner micro-instructions via append-only continuation within a coherent working phase so consecutive coding/testing steps achieve high KV Prefix Cache hit rates without re-reading unchanged files. Invokes native strong-schema tools (`read`/`edit`/`write`/`shell`/`transform`/`assert`/MCP) with optional `$ref`/`{{ref}}` single-pass binding, absorbs local compile/test retries internally, and returns only a concise structured report + change summary + `.blobs` handles to Planner. **No artificial per-step turn hard cap** is enforced; runaway loops are guarded by existing identical-action loop detection, explicit user FinOps caps, and manual `StopExecution`.
     - **Three-Condition Natural Reset (No Mechanical D19 Folding)**: `WarmMain` never performs mechanical 1-line D19 folding. It resets cleanly only when: (1) its own context reaches ~65% capacity (Planner preserves global state, `WorkingNotes`, and `.blobs` handles for seamless continuation), (2) Planner explicitly passes `reset_executor: true` when pivoting to an unrelated major phase, or (3) `frontier_epoch` advances on `ClearRootConversation`, `AcceptWorkOutcome`, or `CancelWork`.
     - **`ParallelReadOnly` (Unifying `spawn_agent`)**: Spawned concurrently for independent read-only investigations sharing a stable prefix; zero write tools, zero `shell`, no `WorkingNotes` access, read-only `workspace_memory_read` permitted; output written to SSA registers with 4 KiB `.blobs` offload.
     - **`PureExtract` (Unifying `compute`)**: Zero-tool single-shot inference over existing register/`.blobs` operands with optional `responseSchemaJson` and 64 KiB default operand guard (`allow_large: true` permitted up to window cap).
   - **Deterministic OS Kernel (Pure Code)**: Enforces dual-axis permissions, `bwrap`, Full Fence `BARRIER` for `write`/`shell`/`SYS`, 4 KiB `.blobs` offloading + 5 pure deterministic `Previewer`s (`shell_output`, `json`, `diff`, `code_text`, `binary_media`, `<= 400` chars) + `cpu_blob_pins`, and 6 streaming-safe 0-AI `transform` operators (`slice`/`grep`/`jq`/`diff`/`template`/`stats`, 16 MiB / 5s / safe-regex bounds).
3. **Workspace-Scoped Diff, Merge-to-Parent & On-Demand Verification**:
   - Workspace Diff (`GET /api/v1/workspaces/:workspaceId/diff`), Merge-to-Parent (`POST /api/v1/workspaces/:workspaceId/merge-to-parent`), and on-demand temporary-copy Verification (`GET`/`POST /api/v1/workspaces/:workspaceId/verify`) continue to operate directly at `Workspace` scope without requiring an `Open Work`.

---

## 2. Four-Segment KV Prefix Cache & Two-Tier Dreaming Memory

1. **Planner Four-Segment KV Prefix Cache Layout**:
   - **Seg 1 (Stable Canonical)**: System/safety rules, Planner tool schemas, and read-only deterministic `WorkspaceKnowledgeView` (Anthropic breakpoints #1, #2).
   - **Seg 2 (Epoch-Frozen Soft Prefix, `cacheBreakpoint: true`, `AuthorityRole = A5`)**: Trusted repository rules (`AGENTS.md`, `CLAUDE.md`, `.arbor/rules/*.md`), discovered `SkillRegistry` summaries, **Workspace Long-Term Memory Index** (`${ARBOR_DATA_DIR}/workspace-memory/<wsId>/MEMORY.md`, capped at 200 lines / 25 KiB), and **Session `WorkingNotes` Base Snapshot** frozen for `ContextEpoch K` (Anthropic breakpoint #3).
   - **Seg 3 (Append-Only Frontier)**: Compact Planner–Executor reports and recent conversation turns (Anthropic breakpoint #4). Full history is retained within `B_history` (legacy 64-row hard truncation remains retired; mechanical D19 folding is not used); only when ultra-long Planner sessions approach `B_history` (or on `CompactSessionContext`) does native semantic Checkpoint Compaction advance `ContextEpochNumber` while preserving active `WorkingNotes` and pinned `.blobs`.
   - **Seg 4 (Turn-Dynamic Tail)**: Pending P0/P1/P2 IRQs (payloads `> 4 KiB` offloaded to `.blobs` as `t{turn}_irq{seq}.payload`) and budget/capacity warnings.
2. **Two-Tier Memory Architecture (Retiring Live Mid-Task `memory_write`)**:
   - **Tier 1 — Session `WorkingNotes` (`mem`)**: Bounded session-frontier scratchpad (`maxEntries = 32`, `maxChars = 16_000`; overwriting an existing key does not increment entry count; `BLOB_REF` passes zero-copy and counts `<= 256` char preview with transactional `cpu_blob_pins`). Allowed in `Plan` mode (zero source writes). Automatically archived and unpinned whenever `workspaces.current_frontier_epoch` advances (`ClearRootConversation`, `AcceptWorkOutcome`, `CancelWork`).
   - **Tier 2 — Workspace Long-Term Memory (`${ARBOR_DATA_DIR}/workspace-memory/<workspaceId>/`)**: Isolated inside Arbor's data directory (never polluting Git `git status` or causing child worktree merge conflicts). Consists of `MEMORY.md` (index hard-capped at 200 lines / 25 KiB) plus on-demand topic `.md` files readable via `workspace_memory_read`. Live mid-task `memory_write` is retired. Strictly tagged `UNTRUSTED_DATA` (`A5 Soft`) — never overrides permissions, hooks, or independent verification.
3. **Controlled Background Dreaming (Four Mandatory Guardrails)**:
   - Reviews recent immutable transcripts and archived `WorkingNotes` offline to prune stale/contradicted notes, deduplicate insights, and atomically rewrite `MEMORY.md` + topic `.md` files.
   - Automatic scheduling executes **only** when all four guardrails hold: (1) Workspace continuously idle `>= 10 minutes`; (2) new transcript/work activity since the last recorded `workspace_dream_runs` watermark; (3) `< 2` automatic Dreaming runs for that Workspace in the current calendar day (configurable); (4) within user FinOps budget caps and global/workspace Dreaming toggle enabled. Users may also invoke immediate consolidation manually via `TriggerWorkspaceDream`.
