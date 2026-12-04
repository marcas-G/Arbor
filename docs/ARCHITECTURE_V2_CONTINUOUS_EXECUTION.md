# Arbor v2 Continuous Execution Architecture

> Status: Implemented across Phases 1–3 on `v2/continuous-execution` (alongside the Schema 59 `v1.0.0` baseline).
> Frozen design documents under `docs/design/**` remain unchanged and hash-verified by `scripts/governance/check-design-chain.mjs`.

---

## 1. Overview

Arbor's v2 Continuous Execution refactoring replaces fragmented conversational vs. goal-directed execution paths and heavy multi-table recovery machinery with a unified, continuous, fail-closed execution model delivered across three incremental phases:

1. **Phase 1 — Anti-Stall Nudges, Bounded Auto-Continuation & Safe Diagnostics** (`#232`):
   - Prevents `GoalDirected` Work runs from stalling prematurely on plain assistant text when work remains open by injecting a bounded `work_nudge`.
   - Adds `TurnBudgetHandoff` settlement and bounded automatic continuation in `consumeWorkspaceWake` (capped by `maxAutoContinuations`).
   - Sanitizes and passes redacted `safeDiagnostic` strings from provider attempts through to projection views and the Web conversation surface.
2. **Phase 2 — Unified Workspace Run Lifecycle & Attention Projection** (`#233`):
   - Unifies `Conversational` and `GoalDirected` runs under `WorkspaceRunPolicy` (`packages/application/src/workspace-run-policy.ts`, `packages/execution-runtime/src/workspace-run-policy.ts`), supporting mid-run promotion when a conversational turn invokes a work-initiation tool.
   - Projects `NeedsAttention` conversation failures into the unified Attention queue with actionable Retry / Cancel controls in the Web workbench.
3. **Phase 3 — 5-Table Lean Event Log Storage, Single-Rule Crash Recovery & Schema 59 → v2 Migrator**:
   - Introduces the `V2RunStore` port contract (`packages/ports/src/v2-run-store.ts`) and a strictly 5-table SQLite adapter (`adapters/persistence-sqlite/src/v2-run-store.ts`).
   - Implements single-rule fail-closed startup crash recovery (`packages/execution-runtime/src/v2-crash-recovery.ts`).
   - Provides a non-destructive, transactional Schema 59 → v2 migrator (`adapters/persistence-sqlite/src/v2-migrator.ts`).

---

## 2. Lean 5-Table Event Log Schema (`V2_LEAN_SCHEMA_DDL`)

All v2 runtime state is persisted in strictly 5 core SQLite tables:

| Table | Role |
|---|---|
| `arbor_v2_workspaces` | Long-lived Workspace identity, parent link, lifecycle (`Active`/`Retired`), and `current_work_id`. |
| `arbor_v2_works` | Durable Work objective and lifecycle (`Open`/`Completed`/`Cancelled`) scoped to a Workspace. |
| `arbor_v2_runs` | Unified run record (`Conversational` or `GoalDirected`), status (`running`/`waiting`/`needs_attention`/`completed`/`cancelled`), and bounded step/continuation counters (`step_count`, `continuation_count`, `max_steps`, `max_continuations`). |
| `arbor_v2_events` | Append-only, strictly ordered (`seq INTEGER PRIMARY KEY`) event log per run (`human_message`, `assistant_message`, `tool_started`, `tool_finished`, `work_nudge`, `compaction`, `handoff`, `error`, `verification`, `attention_raised`, `attention_resolved`) with `side_effect`, `tool_call_id`, `payload_json`, and `safe_diagnostic`. |
| `arbor_v2_attentions` | Unified attention queue (`UnknownEffect`, `ProviderUnavailable`, `TurnBudgetExhausted`, `ApprovalRequired`, `EnvironmentBlocked`) with `open`/`resolved`/`dismissed` lifecycle and redacted `safe_diagnostic`. |

---

## 3. Single-Rule Crash Recovery (`v2-crash-recovery.ts`)

On daemon startup, `recoverV2RunsOnStartup()` scans all `running` runs via `V2RunStore.listRunningRuns()` and applies a single deterministic rule to each run's append-only event log:

```text
For each running run:
  Find any `tool_started` event with no matching `tool_finished` (by `toolCallId`):
  ├─ If any unmatched `tool_started` has `sideEffect === true`:
  │    FAIL CLOSED:
  │      1. Transition run status -> `needs_attention`
  │      2. Raise open `V2AttentionRecord` (`kind: "UnknownEffect"`,
  │         `reason: "UnsettledSideEffectToolOnCrash"`)
  │      3. Append `attention_raised` event
  │      -> Never silently replay or duplicate a side-effect tool.
  └─ Otherwise (clean turn boundary or only read-only tools in flight):
       RETURN `{ action: "ResumeFromTail", runId, workspaceId, resumeAfterSeq }`
```

When a human operator resolves an open attention via `resolveV2AttentionAndResume()`:

- `resolution: "resolved"` → marks the attention `resolved`, appends `attention_resolved`, and transitions the run back to `running`.
- `resolution: "dismissed"` → marks the attention `dismissed`, appends `attention_resolved`, and transitions the run to `cancelled`.

---

## 4. Non-Destructive Schema 59 → v2 Migrator (`v2-migrator.ts`)

`migrateV1ToV2Database({ sourceDbPath, targetDbPath, now })` opens the existing Schema 59 SQLite database **read-only** and writes into a fresh v2 SQLite database inside a single `BEGIN IMMEDIATE ... COMMIT` transaction:

- Migrates `workspaces` → `arbor_v2_workspaces` and `works` → `arbor_v2_works`.
- Migrates `human_messages` + `conversation_response_jobs` → `arbor_v2_runs` + `arbor_v2_events` (`human_message`, `assistant_message` for answered jobs, and `attention_raised` + open `arbor_v2_attentions` for `NeedsAttention` jobs).
- Extracts upstream failure diagnostics from `provider_turns` / `provider_attempts` (`transport_metadata_json.safeDiagnostic` / `provider_error_kind`) and redacts credentials (`Bearer`, `sk-`, `AIza`, `api_key`/`token`/`secret`/`password`/`authorization`) before writing `safe_diagnostic`.
- Migrates `attention_projection_rows` → open `arbor_v2_attentions` with redacted diagnostics.
- Returns a typed `V1ToV2MigrationReport` (`workspacesMigrated`, `worksMigrated`, `runsMigrated`, `eventsMigrated`, `attentionsMigrated`).
