# Arbor Implementation Naming Conventions

**Version:** 3.0
**Depends on:** `03-detailed-implementation-design.md` (v3.0)

## 1. Purpose

Names must identify both the owning domain boundary and the entity's exact lifecycle. Neither engineers nor agents should need chronological phase history (`P1`–`P17`, `AH*`, `F*`, `wave*`) to understand a production type, module, route, or UI label.

## 2. Canonical Domain Vocabulary

| Canonical Name | Meaning | Forbidden / Retired Aliases |
|---|---|---|
| `Project` | Top-level container bound to a canonical host directory | `ConversationOnly` project, bare folder |
| `Workspace` | Unified unit of long-lived responsibility, dual-axis permission ceiling, and isolated execution environment (`工作区` in `zh-CN`) | `Agent` entity, `分工` (noun), `责任` (UI label) |
| `WorkspaceIsolationRoot` | Physical execution root of a Workspace (`ProjectRootDirect \| IsolatedGitWorktree \| IsolatedSnapshotCopy`) | Shared-folder `OwnershipRegion` carve-out |
| `Work` | Phase outcome contract (`Open \| Completed \| Cancelled`, plus `SealedReadOnly` metadata) | `Task`, `Ticket`, `Accepted-but-Open` |
| `Execution` | Recoverable episode (`ConversationResponseEpisode \| WorkEpisode \| InboxEpisode \| ExecutionBoundAgentBinding`) | `Coordination` focus, persistent `AgentId` |
| `Planner` | Workspace-bound planning LLM generating rolling 1-to-few-step micro-instructions without direct filesystem/`shell` access | `classic_react`, dual-mode `ExecutionEngineMode` |
| `SemanticExecutor` | Workspace-bound execution LLM (`WarmMain` resident cache / `ParallelReadOnly` / `PureExtract`) running Planner micro-instructions | Standalone `Specialist`, fragmented `spawn_specialist`, ununified `compute`/`spawn_agent` sidecars |
| `RegisterSlot` | Session-scoped SSA slot (`INLINE \| BLOB_REF`, 4 KiB offload threshold) with `AuditProvenance` metadata | Unbounded inline raw tool dumps |
| `WorkingNotes` | Session-frontier scratchpad (`mem`, `A5 Soft`, max 32 entries / 16,000 chars, cleared on `frontier_epoch` advance) | Unbounded live `memory_write`, `MemoryId` |
| `WorkspaceLongTermMemory` | Data-dir Markdown memory (`${ARBOR_DATA_DIR}/workspace-memory/<wsId>/`: `MEMORY.md` index `<= 200 lines / 25 KiB` + topic `.md` files, maintained by Dreaming) | Repo-polluting live `.arbor/memory.json` writes |
| `DreamRun` | Controlled offline memory consolidation run bounded by 4 guardrails (10m idle, new activity, `<= 2/day`, FinOps cap) | Unbounded background polling |
| `IndependentVerifier` | Temporary execution-bound verifier running in an isolated copy with read-only tools + test `shell` and zero shared scratchpad/memory | `VerificationRuntime` |
| `ChangesetDeliverable` | Immutable Child Workspace output (`baseSnapshot → headSnapshot + changedPaths[]`) | Unbound tag-only deliverable |
| `WorkspaceKnowledgeView` | Deterministic read-only projection of workspace responsibility, decisions, and accepted outcomes | Free-form `Memory` aggregate, `MemoryId` |
| `WorkspacePermissionMode` | Axis-2 workspace approval tier (`Plan \| Ask \| Bypass`) | Per-episode manual `DecideSandboxPolicy` |
| `AgentLoop` | Complete runtime driver for one `Execution` | `AgentTurn` |
| `AgentLoopStep` | One durable recoverable loop iteration | `Turn`, `DecisionTurn`, `turnNo` |
| `ProviderTurn` | One logical model invocation (including pre-effect transient retries) | Generic `Turn` |
| `ToolInvocation` | One executable tool call routed through Tool Runtime | `Directive`, control action |
| `AgentAction` | Decoded control action routed to Application/settlement boundary | `Directive` |

## 3. Code & Transport Naming Rules

1. **No Phase or Ticket Prefixes in New Production Identifiers**: Do not name new modules, handlers, DTOs, or enum literals after historical waves, phases, or bug IDs (e.g., avoid `v1-wave2-handlers`, `F18VerificationSignalReconciliation`, `AH19*`). Existing historical SQLite columns or event decoders keep `Legacy*` read-only compatibility adapters only.
2. **Verb Conventions**:
   - `build*`: compose an application or Effect Layer graph;
   - `make*`: construct a local service or command handler from explicit dependencies;
   - `resolve*`: deterministically derive a value (`R = never` where pure);
   - `record*`: persist an already-established domain fact;
   - `execute*`: perform an effectful runtime or sandbox operation;
   - `decode*`: parse untrusted wire or model output without side effects.
3. **UI Presentation Rules**:
   - Never render raw internal enum strings, ticket codes, or bare UUIDs/prefixed machine IDs (`ws_*`, `wrk_*`, `exe_*`, `ver_*`) as primary titles; render localized `zh-CN` / `en` labels and collapse machine IDs into copyable badges or expandable technical details.
