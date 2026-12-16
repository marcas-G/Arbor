# Domain Contract 06 — Single-Node SQLite Schema 60, Two-Phase Recovery & Release Ops

**Version:** 3.0
**Owner:** `03-detailed-implementation-design.md` §5.1, §7
**Replaces historical fragments:** `P1/03..06`, `P2/03..06`, `P4/06..07`, `P9/01..07`, `P12/03..06`, `P12/08`, `P12/14`

---

## 1. Single-Node SQLite Schema 60 & Unified Runtime Context

1. **Unified `${ARBOR_DATA_DIR}` Context**:
   - `arbor.db`, `.blobs/`, `workspace-memory/`, `sandbox-authority/`, `workspaces/`, `verification-runs/`, and `backups/` MUST derive from the same explicit runtime context (`0700` directory permissions; `0600` secret/db files). Production never uses `/tmp` for persistent blobs or verification copies, never writes long-term memory into user Git repositories, and never falls back silently to `~/.local/share` when an explicit context is set.
2. **Single-Writer Permit**:
   - Arbor runs as a single local daemon holding an exclusive writer permit verified via PID + Linux `/proc/<pid>/stat` start-time ticks.
3. **Public Schema Lineage & Schema 60 Alignment (`arbor_release_lineage`)**:
   - Schema **59** (`v1.0.0`) is the public upgrade baseline; Arbor `v3.0.0` migrates non-destructively to **Schema 60** (recorded in `arbor_release_lineage`).
   - All foreign keys strictly target live Schema 59 table and primary key names (`workspaces(workspace_id)`, `executions(execution_id)`, `sessions(session_id)`, `works(work_id)`, `tool_invocations(tool_invocation_id)`, `action_approvals(approval_id)`):
     - **Existing Table Extensions**:
       - `workspaces`: adds `current_frontier_epoch INTEGER NOT NULL DEFAULT 0`;
       - `action_approvals` (reusing existing `consumed_at`): adds `cpu_packet_id TEXT NULL`, `cpu_instruction_index INTEGER NULL`, `args_canonical_sha256 TEXT NULL`, `source_audit_refs_json TEXT NULL`.
     - **8 New Kernel & Consolidation Tables (all ACID inside Arbor `TransactionPort`)**:
       1. `cpu_runs`: 1:1 with active Dual-LLM Semantic-CPU `executions(execution_id)`, tracking Planner & WarmMainExecutor session bindings, `frontier_epoch`, `context_epoch_number`, `turn_seq`, `next_packet_seq`, `status` (`RUNNING | SUSPENDED_APPROVAL | SUSPENDED_WAIT_HUMAN | SUSPENDED_WAIT_EXTERNAL | BLOCKED_OUTCOME_UNKNOWN | BLOCKED_ENV_PROVIDER | BLOCKED_BUDGET | COMPLETED | FAILED`), `wait_target_kind`, and `wait_watch_workspaces_json`;
       2. `cpu_packets`: micro-instruction packet records storing `tool_call_refs_json` (ordered native `tool_use_id` array for exact Scheme-A multi-tool pairing), status (`EXECUTING | SUSPENDED_APPROVAL | BLOCKED_OUTCOME_UNKNOWN | REPORT_COMMITTED`), and committed `report_json`;
       3. `cpu_instruction_intents`: append-only instruction WAL (`attempt` incremented on `ReExecute` with deterministic `callRef = "${base}:i${idx}:a${attempt}"`, `non_idempotent`, `tool_invocation_id`, `approval_id`, `command_id`, terminal closure statuses);
       4. `cpu_registers`: `Primary Session`-scoped SSA registers (`t{turn}_p{n}.name` / `t{turn}_irq{seq}.payload`) with `frontier_epoch`, `value_mode` (`INLINE | BLOB_REF`), and audit provenance (`trust_level`, `source_kind`, `external_tainted`, `origin_tag`);
       5. `cpu_working_notes`: session-frontier `WorkingNotes` (`A5 Soft`, `trust_level = 'UNTRUSTED_DATA'`, `char_count`, `materialized_at_context_epoch`);
       6. `cpu_blob_pins`: active strong-reference pin table (`WORKING_NOTE | REGISTER_SLOT | IRQ_PAYLOAD | APPROVAL_EVIDENCE`) protecting `.blobs` files from GC until `pinCount === 0` and unreferenced by canonical tables;
       7. `cpu_irq_queue`: durable priority interrupt queue (`0 | 1 | 2`, `UNIQUE(workspace_id, dedup_key)`, `origin_frontier_epoch`, 4 KiB `.blobs` offload);
       8. `workspace_dream_runs`: Dreaming consolidation ledger tracking `workspace_id`, `last_covered_seq`, `trigger_kind` (`AUTO | MANUAL`), `status`, `daily_bucket`, and `finished_at` to enforce the 4 mandatory guardrails cleanly across restarts.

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
