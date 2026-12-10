# Domain Contract 04 — Root Conversation, Turn Profiles & Token-Budget Context

**Version:** 2.0
**Owner:** `03-detailed-implementation-design.md` §4.1, §6.1
**Replaces historical fragments:** `MAC/01`, `P3/02..05`, `P3/08..09`, `P14/01..03`, `P17/01..07`

---

## 1. Unified Workspace Conversation Execution

1. **Unified Entry Experience**:
   - `RootConversation` (`ConversationResponseEpisode` on any `Active` Workspace) exposes the Workspace's visible executable tools admitted by its sandbox ceiling and current `permissionMode` (`Plan` / `Ask` / `Bypass`) — filtering network tools (`net:read` / `net:write` / `fetch` / `websearch`) when `!networkEnabled` — alongside organizational control tools (`assign_work`, `propose_workspace`, `guide_child`, `review_delivery`, `cancel_child_work`, `list_workspaces`, `read_workspace`, `allocate_workspace_sandbox`, `spawn_agent`, `ask_question`).
   - In `Plan` mode, `RootConversation` is strictly read-only (`ReadOnly` tools only; mutating tools and controls filtered out). In `Ask` mode (default), file edits, shell commands, network (when enabled), and MCP tools execute directly in the conversation turn and pause for inline `ExecutableApproval` when required, resuming in-place upon approval. In `Bypass` mode, execution proceeds directly within the workspace's OS sandbox ceiling.
   - `assign_work` / `Work` is scoped to **Parent -> Child Workspace delegation and cross-workspace delivery/acceptance**; single-workspace exploration, file edits, shell commands, and checks run directly in the conversation turn without self-assigning a separate `Work`.
2. **Active Workspace Conversation & Unified Composer Steering**:
   - Direct human chat input (`SubmitHumanMessage`) is supported on **any `Active` Workspace (`Root` or `Child`) within an open `Project`** (`Retired` or foreign workspaces fail closed with `GovernanceOverrideDenied` / `AuthorityDenied`). Each Workspace's `ConversationResponseEpisode` operates strictly within its own isolated filesystem root and dual-axis permission ceiling.
   - Active Workspaces present one unified conversational composer: when no `Open Work` is active, submitting dispatches `SubmitHumanMessage`; when an `Open Work` is active, submitting from the same composer dispatches natural-language `SteerWork` (`DirectionGuidance`, `Normal` or `Critical`), while `Retired` Workspaces render read-only history with zero composer.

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
