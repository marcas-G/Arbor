# Domain Contract 04 — Unified Workspace Conversation, Turn Profiles & Token-Budget Context

**Version:** 2.0
**Owner:** `03-detailed-implementation-design.md` §4.1, §6.1
**Replaces historical fragments:** `MAC/01`, `P3/02..05`, `P3/08..09`, `P14/01..03`, `P17/01..07`

---

## 1. Unified Workspace Conversation Execution (Root + Child Workspaces)

1. **Single Unified Execution Surface Across Root and Child Workspaces**:
   - Both `Root` and `Child` Workspaces use the Single Unified Conversation Execution Model (`ConversationResponseEpisode` via `RootConversation` profile); there is **no user-facing split between Conversation and Current Work / `SteerWork`**.
   - `RootConversation` exposes the Workspace's visible executable tools admitted by its sandbox ceiling and current `permissionMode` (`Plan` / `Ask` / `Bypass`) — filtering network tools (`net:read` / `net:write` / `fetch` / `websearch`) when `!networkEnabled` — alongside organizational control tools (`assign_work`, `propose_workspace`, `guide_child`, `review_delivery`, `cancel_child_work`, `list_workspaces`, `read_workspace`, `allocate_workspace_sandbox`, `spawn_agent`, `ask_question`), plus `escalate` on `Child` Workspaces (`escalate` is filtered out when `isRootWorkspace === true`).
   - In `Plan` mode, `RootConversation` is strictly read-only (`ReadOnly` tools only; mutating tools and controls filtered out). In `Ask` mode (default), file edits, shell commands, network (when enabled), and MCP tools execute directly in the conversation turn and pause for inline `ExecutableApproval` when required, resuming in-place upon approval. In `Bypass` mode, execution proceeds directly within the workspace's OS sandbox ceiling.
   - `runConversationResponseTrigger` iterates over **all** idle workspaces with eligible conversation jobs in a single tick so `Root` and multiple `Child` Workspaces execute concurrently in their respective isolated environments; `CloseProject` cancels `conversation_response_jobs` across **all** workspaces in the project.
2. **Parent → Child Unified Delegation, Sender Provenance & Completion Reporting**:
   - Direct human chat input (`SubmitHumanMessage` via External HTTP/WS) is human-only and supported on **any `Active` Workspace (`Root` or `Child`) within an open `Project`** (`Retired` or foreign workspaces fail closed with `GovernanceOverrideDenied` / `AuthorityDenied`).
   - Internal `System` / `ExecutionOrigin` dispatch additionally allows a direct Parent Workspace (`principal = "workspace:<parentWorkspaceId>"`, verified against `targetWorkspaceId`'s parent) to submit directly into the Child Workspace's unified conversation stream via `FormationProposal.initialPrompt` (after `CreateChildWorkspace` + activation) or `guide_child` (after parent baseline sync when the Child has no `Open Work`). Legacy `initialWork` → `AssignWork` and `SteerWork` (when an `Open Work` exists) remain intact for backward compatibility.
   - `HumanConversationTurn` projections preserve sender provenance (`senderKind: "Human" | "ParentWorkspace"`, resolved `senderLabel`, and `humanPrincipal`); authenticated human users may stream SSE live progress for turns whose `human_principal` starts with `"workspace:"`.
   - `TreeViewNode.isExecuting` is projected directly from `Option.isSome(activeMainExecution)` before attention overlay so running conversation episodes remain visible even when `attention > 0` and `currentWork === null`.
   - When a parent-initiated Child `ConversationResponseEpisode` settles (`Answered` or `NeedsAttention`), the settlement sweep delivers an idempotent `SendMessage` (`kind: "Report"`, deterministic `messageId` / `commandId` derived from `job.messageId`) back to the direct Parent Workspace without triggering ping-pong loops.
3. **Workspace-Scoped Diff, Merge-to-Parent & On-Demand Verification (Zero `Open Work` Requirement)**:
   - Workspace Diff (`GET /api/v1/workspaces/:workspaceId/diff`, incorporating `isolationRoot.baseCommitSha` so committed-in-worktree changes appear), Merge-to-Parent (`POST /api/v1/workspaces/:workspaceId/merge-to-parent`, enforcing `ResponsibilityScope` unless `allowOutOfScope === true` and applying via `ChangesetMergePort`), and on-demand temporary-copy Verification (`GET`/`POST /api/v1/workspaces/:workspaceId/verify` under `${ARBOR_DATA_DIR}/verification-runs` without creating an `Open Work` or mutating the live workspace) operate directly at `Workspace` scope.
   - `Retired` Workspaces render read-only history with zero composer.

---

## 2. Token-Budget Context Compilation (Retiring the 64-Row Hard Cap)

1. **Full Fidelity Within Model Token Budget**:
   - Both `WorkEpisode` (`Primary Session`) and `RootConversation` compute available history token budget `B_history = modelContextLimit - reservedOutputTokens - systemAndToolSchemaTokens`.
   - All committed session entries and bounded tool observations since the latest valid Checkpoint are included in causal order while total tokens `<= B_history`.
   - **The legacy pre-compaction 64-row hard truncation without backfill is retired**, preventing premature loss of early repository investigation steps on modern large-context models.
2. **Causal Compaction Checkpoints**:
   - When accumulated session history exceeds `B_history` (or on provider context-overflow recovery), runtime generates a structured Checkpoint summarizing established facts, modified file paths, active constraints, and open blockers, anchored to the exact covered entry sequence, while retaining the recent active frontier verbatim.
3. **Deterministic `WorkspaceKnowledgeView`, Project Rules & Progressive Skills**:
   - Cross-Work continuity injects `WorkspaceKnowledgeView`, deterministically projected from canonical Workspace responsibility metadata, active governance decisions, active permission mode/rules, and summaries of accepted `Work` / `ChangesetDeliverable` records.
   - Target workspace instruction files (`AGENTS.md`, `CLAUDE.md`, and optional path-scoped `.arbor/rules/*.md`, capped at 32 KiB/file and 64 KiB aggregate), project memory entries (`.arbor/memory.json` / `.arbor/MEMORY.md` via `/learn`), and discovered `SkillRegistry` summaries (`~/.config/arbor/skills`, `${ARBOR_DATA_DIR}/skills`, `.arbor/skills`, `.claude/skills`) compile at `AuthorityRole = "A5"` (`Soft`), never overriding `A0`–`A3` runtime safety or permission boundaries.
   - Manual compaction (`CompactSessionContext` with `reason = "UserRequested"` and optional `focusHint`), step-level `/undo` checkpoints, conversation branching, and root conversation frontier reset (`ClearRootConversation`) preserve full canonical audit history while advancing `ContextEpochNumber`.
