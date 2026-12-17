# Domain Contract 06 — Single-Node SQLite Schema 61, Two-Phase Recovery & Release Ops

**Version:** 3.1
**Owner:** `03-detailed-implementation-design.md` §5.1, §7
**Replaces historical fragments:** `P1/03..06`, `P2/03..06`, `P4/06..07`, `P9/01..07`, `P12/03..06`, `P12/08`, `P12/14`

---

## 1. Single-Node SQLite Schema 61 & Unified Runtime Context

1. **Unified `${ARBOR_DATA_DIR}` Context**:
   - `arbor.db`, `.blobs/`, `workspace-memory/`, `sandbox-authority/`, `workspaces/`, `verification-runs/`, and `backups/` MUST derive from the same explicit runtime context (`0700` directory permissions; `0600` secret/db files). Production never uses `/tmp` for persistent blobs or verification copies, never writes long-term memory into user Git repositories, and never falls back silently to `~/.local/share` when an explicit context is set.
2. **Single-Writer Permit**:
   - Arbor runs as a single local daemon holding an exclusive writer permit verified via PID + Linux `/proc/<pid>/stat` start-time ticks.
3. **Public Schema Lineage & Schema 61 Alignment (`arbor_release_lineage`)**:
   - Schema **59** (`v1.0.0`) → **Schema 60** (`v3.0.0`) → **Schema 61** (`v3.1.0`) migrate non-destructively (each recorded in `arbor_release_lineage` with consistent pre-migration backup).
   - **Schema 60 Foundation** (strictly targeting live Schema 59 table & PK names): `workspaces.current_frontier_epoch`, `action_approvals` packet/audit columns, and the 8 kernel/consolidation tables (`cpu_runs`, `cpu_packets`, `cpu_instruction_intents`, `cpu_registers`, `cpu_working_notes`, `cpu_blob_pins`, `cpu_irq_queue`, `workspace_dream_runs`).
   - **Schema 61 Long-Horizon Autonomy & Unified Verification Additions**:
     1. `verifications` table rebuild supporting nullable `work_id TEXT NULL REFERENCES works(work_id)` alongside `trigger_kind TEXT NOT NULL DEFAULT 'WorkCompletion'` (`WorkCompletion | DeliveryGate | HumanManual`), `verification_tier TEXT NOT NULL DEFAULT 'Standard'` (`Fast | Standard`), `source_execution_id TEXT NULL`, `changeset_digest TEXT NULL`, dual partial unique indexes (`idx_verifications_one_open_work` on `(work_id, target_work_revision) WHERE work_id IS NOT NULL AND state = 'Open'` and `idx_verifications_one_open_workspace` on `(owner_workspace_id) WHERE work_id IS NULL AND state = 'Open'`), and content-addressed lookup index `idx_verifications_ws_changeset` on `(owner_workspace_id, changeset_digest, state, verdict)`;
     2. `cpu_warm_sessions`: keyed by `(workspace_id, frontier_epoch)`, durably persisting `WarmMainExecutor` state (`warm_epoch`, `estimated_tokens`, `messages_json`, `dcache_json`, `paused_approval_json`, monotonic `next_inner_tool_seq`, `updated_at`) so daemon restarts and `Ask`-mode approval pauses never lose warm context or collide on synthetic child `tool_invocations`;
     3. `conversation_response_jobs` additive columns: `verification_id TEXT NULL`, `verification_verdict TEXT NULL`, `baseline_changeset_digest TEXT NULL`, `verification_rework_count INTEGER NOT NULL DEFAULT 0`.

---

## 2. Two-Phase Crash Recovery, Global Tool-Pairing Closure & `OutcomeUnknown`

1. **Global Tool-Pairing Closure Invariant**:
   - Writing model `tool_use` calls to `Primary Session` and creating `cpu_packets(EXECUTING)` occur in the same `BEGIN IMMEDIATE` transaction.
   - `cpu_instruction_intents(INTENT_DISPATCHED)` is committed strictly **before** spawning `bwrap` or sending outbound MCP requests.
   - Whenever an `Execution` exits or releases the main lock (`ReadmissionHold`, `StopExecution`, `CancelWork`, `HumanRevoked`, approval re-check failure, or `ResolveOutcomeUnknownAction`), runtime atomically commits `cpu_packets(REPORT_COMMITTED)` and appends paired `PortableToolResult` entries for every `tool_call_ref` in `tool_call_refs_json`, guaranteeing zero orphan-call HTTP 400 errors.
2. **Phase 1 — Startup Exclusive Recovery Sweep (0 LLM)**:
   - `AWAITING_APPROVAL`: preserved as `SUSPENDED_APPROVAL` (never misclassified as `OutcomeUnknown`);
   - `INTENT_PENDING` (not yet spawned): re-validates policy and resumes cleanly;
   - `INTENT_DISPATCHED` with `non_idempotent = 1` (all `shell@3` and outbound MCP): transitions idempotently to `OUTCOME_UNKNOWN` → `OutcomeUnknownBlocked` with durable human `Attention` (subsequent restarts are idempotent with zero duplicate alerts and zero auto-replay even in `Bypass`);
   - Orphan `IndependentVerifier`: cleans stale `verification-runs/<verId>` and re-queues automatically up to `MAX_ORPHAN_VERIFICATION_RETRIES = 2`.
3. **Phase 2 — Human Disposition (`ResolveOutcomeUnknownAction`)**:
   - `MarkCompleted`: writes WAL closure `DONE_RESOLVED_COMPLETED`, skips subsequent barrier stages, inserts deterministic `outputUnavailable: true` slot if `dst` declared, closes `REPORT_COMMITTED` + paired `tool_result`s, and resumes on the same `WorkRevision`;
   - `Abandon`: writes `DONE_INDETERMINATE_ABANDONED`, skips subsequent stages, closes `REPORT_COMMITTED`, and returns failure context to Planner;
   - `ReExecute`: closes `attempt = 1` (`DONE_SUPERSEDED_REEXECUTE`) and creates `attempt = 2` (`INTENT_PENDING`, fresh `:a2` `ToolInvocationId`) with explicit human provenance.
4. **Fail-Closed Historical Sealing (`SealedReadOnly`)**:
   - Corrupt historical `Work` rows remain fail-closed (`work/sealed-read-only`) and expose `CreateReplacementWork` (`replacedSealedWorkId`).

---

## 3. Pre-Migration Auto-Backup, Upgrade & Packaging

1. **Automatic Consistent Backup Before Migration**:
   - Detecting Schema 59 (`v1.0.0`) or any lower public lineage before DDL runs `PRAGMA wal_checkpoint(TRUNCATE)` and copies `arbor.db`, `.blobs/`, `workspace-memory/`, and directory bindings into `${ARBOR_DATA_DIR}/backups/auto-<timestamp>-from-v<old>/` with per-file SHA-256 verification (`user-data-backup.ts` validates `cpu_registers`, `cpu_working_notes`, `cpu_irq_queue`, `cpu_blob_pins`, and `workspace-memory/` closure).
   - Retention keeps the **5 most recent auto-backups within 30 days** (FIFO); manual backups (`arbor backup --to`) are never auto-pruned.
   - Any migration or integrity failure aborts non-destructively without mutating the original database.
2. **Linux Self-Contained Release Deliverables**:
   - Ships self-contained `Linux x64` and `Linux arm64` `tar.gz` archives with zero test/fake leakage, zero background telemetry, zero silent auto-update, and bilingual (`zh-CN` / `en`) CLI diagnostics.
