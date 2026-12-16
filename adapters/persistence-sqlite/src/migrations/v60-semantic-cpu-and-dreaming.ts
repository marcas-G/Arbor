import type { MigrationFile } from "../migrate.js";

/**
 * Schema 60 (Arbor v3.0.0): Dual-LLM Semantic-CPU kernel tables, frontier epoch
 * tracking, action_approvals packet/audit extensions, Blob pin reference table,
 * durable priority IRQ queue, and guarded background Dreaming consolidation log.
 *
 * All foreign keys strictly match live Schema 59 table & primary key names:
 * workspaces(workspace_id), executions(execution_id), sessions(session_id),
 * works(work_id), tool_invocations(invocation_id), action_approvals(approval_id).
 */
export const V60_SEMANTIC_CPU_AND_DREAMING_MIGRATION = {
  id: 60,
  name: "v3_semantic_cpu_and_dreaming",
  requiresUserVersion: 59,
  sql: `ALTER TABLE workspaces
  ADD COLUMN current_frontier_epoch INTEGER NOT NULL DEFAULT 0 CHECK (current_frontier_epoch >= 0);

ALTER TABLE action_approvals ADD COLUMN cpu_packet_id TEXT NULL;
ALTER TABLE action_approvals ADD COLUMN cpu_instruction_index INTEGER NULL;
ALTER TABLE action_approvals ADD COLUMN args_canonical_sha256 TEXT NULL;
ALTER TABLE action_approvals ADD COLUMN source_audit_refs_json TEXT NULL;

CREATE TABLE cpu_runs (
  execution_id               TEXT PRIMARY KEY REFERENCES executions(execution_id) ON DELETE RESTRICT,
  workspace_id               TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  session_id                 TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
  work_id                    TEXT NULL REFERENCES works(work_id) ON DELETE RESTRICT,
  work_revision              INTEGER NULL,
  frontier_epoch             INTEGER NOT NULL CHECK (frontier_epoch >= 0),
  context_epoch_number       INTEGER NOT NULL CHECK (context_epoch_number >= 0),
  turn_seq                   INTEGER NOT NULL CHECK (turn_seq >= 0),
  next_packet_seq            INTEGER NOT NULL DEFAULT 1 CHECK (next_packet_seq >= 1),
  warm_executor_session_id   TEXT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
  warm_executor_epoch        INTEGER NOT NULL DEFAULT 0 CHECK (warm_executor_epoch >= 0),
  status                     TEXT NOT NULL CHECK (status IN (
                               'RUNNING',
                               'SUSPENDED_APPROVAL',
                               'SUSPENDED_WAIT_HUMAN',
                               'SUSPENDED_WAIT_EXTERNAL',
                               'BLOCKED_OUTCOME_UNKNOWN',
                               'BLOCKED_ENV_PROVIDER',
                               'BLOCKED_BUDGET',
                               'COMPLETED',
                               'FAILED'
                             )),
  consecutive_format_errors  INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_format_errors >= 0),
  budget_spec_json           TEXT NULL,
  budget_usage_json          TEXT NOT NULL,
  suspended_packet_id        TEXT NULL,
  suspended_instr_index      INTEGER NULL,
  wait_target_kind           TEXT NULL CHECK (wait_target_kind IN (
                               'HUMAN', 'EXTERNAL', 'APPROVAL', 'OUTCOME_UNKNOWN', 'ENV_PROVIDER', 'BUDGET'
                             )),
  wait_correlation_id        TEXT NULL,
  wait_watch_workspaces_json TEXT NULL,
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL
);

CREATE INDEX idx_cpu_runs_ws_status ON cpu_runs(workspace_id, status);
CREATE INDEX idx_cpu_runs_session_turn ON cpu_runs(session_id, turn_seq);

CREATE TABLE cpu_packets (
  execution_id        TEXT NOT NULL REFERENCES cpu_runs(execution_id) ON DELETE RESTRICT,
  packet_id           TEXT NOT NULL,
  packet_seq          INTEGER NOT NULL CHECK (packet_seq >= 1),
  provider_turn_id    TEXT NOT NULL,
  tool_call_refs_json TEXT NOT NULL CHECK (json_valid(tool_call_refs_json)),
  packet_json         TEXT NOT NULL CHECK (json_valid(packet_json)),
  decode_plan_json    TEXT NOT NULL CHECK (json_valid(decode_plan_json)),
  status              TEXT NOT NULL CHECK (status IN (
                        'EXECUTING',
                        'SUSPENDED_APPROVAL',
                        'BLOCKED_OUTCOME_UNKNOWN',
                        'REPORT_COMMITTED'
                      )),
  report_json         TEXT NULL,
  created_at          TEXT NOT NULL,
  committed_at        TEXT NULL,
  PRIMARY KEY (execution_id, packet_id)
);

CREATE INDEX idx_cpu_packets_open ON cpu_packets(execution_id, status)
  WHERE status != 'REPORT_COMMITTED';

CREATE TABLE cpu_instruction_intents (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  execution_id          TEXT NOT NULL,
  packet_id             TEXT NOT NULL,
  instruction_index     INTEGER NOT NULL CHECK (instruction_index >= 0),
  attempt               INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  opcode                TEXT NOT NULL CHECK (opcode IN ('CALL','TRANSFORM','COMPUTE','MEM','ASSERT','SYS')),
  target_name           TEXT NOT NULL,
  effect_class          TEXT NOT NULL CHECK (effect_class IN ('READ_ONLY','IDEMPOTENT','SIDE_EFFECT')),
  non_idempotent        INTEGER NOT NULL CHECK (non_idempotent IN (0, 1)),
  args_canonical_sha256 TEXT NOT NULL,
  args_summary_json     TEXT NOT NULL,
  status                TEXT NOT NULL CHECK (status IN (
                          'INTENT_PENDING',
                          'AWAITING_APPROVAL',
                          'INTENT_DISPATCHED',
                          'OUTCOME_UNKNOWN',
                          'DONE_OK',
                          'DONE_FAIL',
                          'DONE_ERR',
                          'DONE_TRAP',
                          'DONE_SKIPPED',
                          'DONE_RESOLVED_COMPLETED',
                          'DONE_INDETERMINATE_ABANDONED',
                          'DONE_SUPERSEDED_REEXECUTE',
                          'DONE_REJECTED_BY_HUMAN',
                          'DONE_INTERRUPTED_LOCAL_FS'
                        )),
  tool_invocation_id    TEXT NULL REFERENCES tool_invocations(invocation_id) ON DELETE RESTRICT,
  approval_id           TEXT NULL REFERENCES action_approvals(approval_id) ON DELETE RESTRICT,
  command_id            TEXT NULL,
  result_reg_ref        TEXT NULL,
  failure_json          TEXT NULL,
  resolved_by_principal TEXT NULL,
  resolved_at           TEXT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  FOREIGN KEY (execution_id, packet_id) REFERENCES cpu_packets(execution_id, packet_id) ON DELETE RESTRICT,
  UNIQUE (execution_id, packet_id, instruction_index, attempt)
);

CREATE INDEX idx_cpu_intents_unfinished ON cpu_instruction_intents(execution_id, status)
  WHERE status IN ('INTENT_PENDING', 'AWAITING_APPROVAL', 'INTENT_DISPATCHED', 'OUTCOME_UNKNOWN');

CREATE TABLE cpu_registers (
  session_id       TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
  reg_ref          TEXT NOT NULL,
  frontier_epoch   INTEGER NOT NULL CHECK (frontier_epoch >= 0),
  execution_id     TEXT NOT NULL REFERENCES cpu_runs(execution_id) ON DELETE RESTRICT,
  packet_id        TEXT NULL,
  source_op        TEXT NOT NULL,
  flag             TEXT NOT NULL CHECK (flag IN ('OK','FAIL','ERR','TRAP')),
  kind             TEXT NOT NULL,
  size_bytes       INTEGER NOT NULL CHECK (size_bytes >= 0),
  trust_level      TEXT NOT NULL CHECK (trust_level IN ('CONTROL','UNTRUSTED_DATA')),
  source_kind      TEXT NOT NULL,
  external_tainted INTEGER NOT NULL DEFAULT 0 CHECK (external_tainted IN (0, 1)),
  origin_tag       TEXT NULL,
  value_mode       TEXT NOT NULL CHECK (value_mode IN ('INLINE','BLOB_REF')),
  inline_json      TEXT NULL,
  blob_id          TEXT NULL,
  preview_text     TEXT NULL,
  archived_at      TEXT NULL,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (session_id, reg_ref),
  CHECK (
    (value_mode = 'INLINE' AND inline_json IS NOT NULL AND blob_id IS NULL) OR
    (value_mode = 'BLOB_REF' AND blob_id IS NOT NULL AND preview_text IS NOT NULL)
  )
);

CREATE INDEX idx_cpu_registers_frontier ON cpu_registers(session_id, frontier_epoch)
  WHERE archived_at IS NULL;

CREATE TABLE cpu_working_notes (
  session_id                    TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE RESTRICT,
  workspace_id                  TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  frontier_epoch                INTEGER NOT NULL CHECK (frontier_epoch >= 0),
  note_key                      TEXT NOT NULL,
  version                       INTEGER NOT NULL CHECK (version >= 1),
  status                        TEXT NOT NULL CHECK (status IN ('ACTIVE','INVALIDATED','ARCHIVED')),
  value_mode                    TEXT NOT NULL CHECK (value_mode IN ('INLINE','BLOB_REF')),
  inline_json                   TEXT NULL,
  blob_id                       TEXT NULL,
  preview_text                  TEXT NULL,
  char_count                    INTEGER NOT NULL CHECK (char_count >= 0),
  trust_level                   TEXT NOT NULL DEFAULT 'UNTRUSTED_DATA' CHECK (trust_level = 'UNTRUSTED_DATA'),
  source_kind                   TEXT NOT NULL DEFAULT 'MODEL_DERIVED',
  external_tainted              INTEGER NOT NULL DEFAULT 0 CHECK (external_tainted IN (0, 1)),
  source_reg_ref                TEXT NULL,
  invalidate_reason             TEXT NULL,
  materialized_at_context_epoch INTEGER NOT NULL DEFAULT -1,
  updated_at                    TEXT NOT NULL,
  PRIMARY KEY (session_id, frontier_epoch, note_key),
  CHECK (
    (value_mode = 'INLINE' AND inline_json IS NOT NULL AND blob_id IS NULL) OR
    (value_mode = 'BLOB_REF' AND blob_id IS NOT NULL AND preview_text IS NOT NULL)
  )
);

CREATE TABLE cpu_blob_pins (
  blob_id          TEXT NOT NULL,
  owner_kind       TEXT NOT NULL CHECK (owner_kind IN ('WORKING_NOTE','REGISTER_SLOT','IRQ_PAYLOAD','APPROVAL_EVIDENCE')),
  owner_id         TEXT NOT NULL,
  workspace_id     TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  frontier_epoch   INTEGER NOT NULL CHECK (frontier_epoch >= 0),
  trust_level      TEXT NOT NULL CHECK (trust_level IN ('CONTROL','UNTRUSTED_DATA')),
  external_tainted INTEGER NOT NULL DEFAULT 0 CHECK (external_tainted IN (0, 1)),
  created_at       TEXT NOT NULL,
  PRIMARY KEY (blob_id, owner_kind, owner_id)
);

CREATE INDEX idx_cpu_blob_pins_blob ON cpu_blob_pins(blob_id);
CREATE INDEX idx_cpu_blob_pins_ws   ON cpu_blob_pins(workspace_id, frontier_epoch, owner_kind);

CREATE TABLE cpu_irq_queue (
  irq_id                TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  execution_id          TEXT NULL REFERENCES cpu_runs(execution_id) ON DELETE RESTRICT,
  origin_frontier_epoch INTEGER NOT NULL CHECK (origin_frontier_epoch >= 0),
  priority              INTEGER NOT NULL CHECK (priority IN (0, 1, 2)),
  source_kind           TEXT NOT NULL,
  trust_level           TEXT NOT NULL CHECK (trust_level IN ('CONTROL','UNTRUSTED_DATA')),
  external_tainted      INTEGER NOT NULL DEFAULT 0 CHECK (external_tainted IN (0, 1)),
  dedup_key             TEXT NOT NULL,
  payload_mode          TEXT NOT NULL CHECK (payload_mode IN ('INLINE','BLOB_REF')),
  inline_json           TEXT NULL,
  blob_id               TEXT NULL,
  preview_text          TEXT NULL,
  payload_reg_ref       TEXT NULL,
  status                TEXT NOT NULL CHECK (status IN ('PENDING','CONSUMED','CANCELLED')),
  created_at            TEXT NOT NULL,
  consumed_at           TEXT NULL,
  UNIQUE (workspace_id, dedup_key),
  CHECK (
    (payload_mode = 'INLINE' AND inline_json IS NOT NULL AND blob_id IS NULL) OR
    (payload_mode = 'BLOB_REF' AND blob_id IS NOT NULL AND preview_text IS NOT NULL)
  )
);

CREATE INDEX idx_cpu_irq_pending ON cpu_irq_queue(workspace_id, status, priority, created_at)
  WHERE status = 'PENDING';

CREATE TABLE workspace_dream_runs (
  dream_run_id        TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  trigger_kind        TEXT NOT NULL CHECK (trigger_kind IN ('AUTO', 'MANUAL')),
  status              TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED')),
  daily_bucket        TEXT NOT NULL,
  covered_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (covered_through_seq >= 0),
  summary_text        TEXT NULL,
  error_detail        TEXT NULL,
  started_at          TEXT NOT NULL,
  finished_at         TEXT NULL
);

CREATE INDEX idx_workspace_dream_runs_ws_day
  ON workspace_dream_runs(workspace_id, trigger_kind, daily_bucket, status);`,
} satisfies MigrationFile & { readonly requiresUserVersion: 59 };
