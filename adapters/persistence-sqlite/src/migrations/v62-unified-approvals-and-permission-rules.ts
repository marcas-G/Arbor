import type { MigrationFile } from "../migrate.js";

/**
 * Schema 62 (v4.0 V4-S1 — Issue #431):
 * 1. Extends `workspace_permission_rules` with `rule_kind` ('Command'|'Domain'|'Tool'),
 *    `match_mode` ('Exact'|'Prefix'), `target_pattern`, and optional `expires_at`
 *    (backfilling existing Schema 58-61 rows non-destructively and enforcing
 *    Exact-only matching for Domain and Tool rules).
 * 2. Extends `action_approvals` with `approval_kind` ('Command'|'Domain'|'Tool'|'Scope'|'Formation'),
 *    `target_domain`, `target_metadata_json`, widens `route_kind` to include `'Domain'`,
 *    preserves all V38 + V60 columns, inbound foreign keys (`assign_work_target_bindings`,
 *    `cpu_instruction_intents`) and all 4 existing indexes, and adds a partial unique index
 *    coalescing concurrent pending Domain approvals per (workspace_id, target_domain).
 */
export const V62_UNIFIED_APPROVALS_AND_PERMISSION_RULES_MIGRATION: MigrationFile =
  {
    id: 62,
    name: "v62_unified_approvals_and_permission_rules",
    requiresUserVersion: 61,
    foreignKeysOff: true,
    sql: `
CREATE TABLE workspace_permission_rules_v62 (
  rule_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  rule_kind TEXT NOT NULL CHECK (rule_kind IN ('Command', 'Domain', 'Tool')),
  match_mode TEXT NOT NULL CHECK (match_mode IN ('Exact', 'Prefix')),
  target_pattern TEXT NOT NULL CHECK (length(trim(target_pattern)) > 0),
  tool_name TEXT NOT NULL,
  command_pattern TEXT,
  expires_at TEXT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  CHECK (rule_kind = 'Command' OR match_mode = 'Exact'),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES workspaces(workspace_id, project_id) ON DELETE RESTRICT
);

INSERT INTO workspace_permission_rules_v62 (
  rule_id, workspace_id, project_id,
  rule_kind, match_mode, target_pattern,
  tool_name, command_pattern, expires_at,
  created_at, created_by, revoked_at, revoked_by
)
SELECT
  rule_id,
  workspace_id,
  project_id,
  CASE
    WHEN tool_name = 'shell' AND command_pattern IS NOT NULL THEN 'Command'
    WHEN tool_name = 'network:domain' THEN 'Domain'
    ELSE 'Tool'
  END AS rule_kind,
  CASE
    WHEN tool_name = 'shell' AND command_pattern IS NOT NULL AND command_pattern LIKE '% *' THEN 'Prefix'
    ELSE 'Exact'
  END AS match_mode,
  CASE
    WHEN tool_name = 'shell' AND command_pattern IS NOT NULL THEN command_pattern
    WHEN tool_name = 'network:domain' AND command_pattern IS NOT NULL THEN command_pattern
    WHEN command_pattern IS NOT NULL AND length(trim(command_pattern)) > 0 AND tool_name NOT LIKE 'mcp__%' THEN command_pattern
    ELSE tool_name
  END AS target_pattern,
  tool_name,
  command_pattern,
  NULL AS expires_at,
  created_at,
  created_by,
  revoked_at,
  revoked_by
FROM workspace_permission_rules;

DROP TABLE workspace_permission_rules;
ALTER TABLE workspace_permission_rules_v62 RENAME TO workspace_permission_rules;

CREATE INDEX idx_workspace_permission_rules_workspace
  ON workspace_permission_rules(workspace_id, revoked_at);
CREATE INDEX idx_workspace_permission_rules_workspace_kind
  ON workspace_permission_rules(workspace_id, rule_kind, revoked_at, expires_at);

CREATE TABLE action_approvals_v62 (
  approval_id TEXT PRIMARY KEY,
  route_kind TEXT NOT NULL CHECK (route_kind IN ('Control', 'Executable', 'Domain')),
  approval_kind TEXT NOT NULL DEFAULT 'Command' CHECK (approval_kind IN ('Command', 'Domain', 'Tool', 'Scope', 'Formation')),
  project_id TEXT,
  workspace_id TEXT,
  execution_id TEXT,
  subject_ref TEXT NOT NULL,
  stable_action_id TEXT NOT NULL,
  action_version TEXT NOT NULL,
  side_effect_semantics TEXT NOT NULL,
  action_digest TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  target_resource_space_ids_json TEXT NOT NULL DEFAULT '[]',
  target_domain TEXT NULL,
  target_metadata_json TEXT NULL CHECK (target_metadata_json IS NULL OR json_valid(target_metadata_json)),
  control_basis_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('Pending', 'Approved', 'Rejected', 'Consumed', 'Expired', 'Cancelled')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  decision_reason TEXT,
  consumed_at TEXT,
  consumed_by TEXT,
  binding_proven INTEGER NOT NULL CHECK (binding_proven IN (0, 1)),
  source_state TEXT,
  logical_step_no INTEGER,
  repair_attempt INTEGER,
  action_index INTEGER,
  logical_action_id TEXT,
  call_ref TEXT,
  tool_invocation_id TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT,
  cancellation_reason TEXT,
  cpu_packet_id TEXT NULL,
  cpu_instruction_index INTEGER NULL,
  args_canonical_sha256 TEXT NULL,
  source_audit_refs_json TEXT NULL,
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK (state NOT IN ('Approved', 'Rejected', 'Consumed') OR (decided_at IS NOT NULL AND decided_by IS NOT NULL)),
  CHECK (state != 'Pending' OR (decided_at IS NULL AND decided_by IS NULL AND decision_reason IS NULL AND consumed_at IS NULL AND consumed_by IS NULL AND cancelled_at IS NULL AND cancelled_by IS NULL AND cancellation_reason IS NULL)),
  CHECK ((consumed_at IS NULL) = (consumed_by IS NULL)),
  CHECK ((state = 'Consumed') = (consumed_at IS NOT NULL)),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL)),
  CHECK ((cancelled_at IS NULL) = (cancellation_reason IS NULL)),
  CHECK (state != 'Cancelled' OR (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancellation_reason IS NOT NULL)),
  CHECK (state = 'Cancelled' OR cancelled_at IS NULL),
  CHECK (route_kind != 'Executable' OR binding_proven != 0 OR (state IN ('Expired', 'Consumed') AND logical_step_no IS NULL AND repair_attempt IS NULL AND action_index IS NULL AND logical_action_id IS NULL AND call_ref IS NULL AND tool_invocation_id IS NULL)),
  CHECK (route_kind != 'Executable' OR binding_proven != 1 OR (project_id IS NOT NULL AND workspace_id IS NOT NULL AND execution_id IS NOT NULL AND logical_step_no IS NOT NULL AND logical_step_no >= 0 AND repair_attempt IS NOT NULL AND repair_attempt >= 0 AND action_index IS NOT NULL AND action_index >= 0 AND logical_action_id IS NOT NULL AND call_ref IS NOT NULL AND tool_invocation_id IS NOT NULL)),
  CHECK (route_kind != 'Control' OR (logical_step_no IS NULL AND repair_attempt IS NULL AND action_index IS NULL AND logical_action_id IS NULL AND call_ref IS NULL AND tool_invocation_id IS NULL)),
  CHECK (route_kind != 'Domain' OR (approval_kind = 'Domain' AND project_id IS NOT NULL AND workspace_id IS NOT NULL AND target_domain IS NOT NULL AND length(trim(target_domain)) > 0 AND logical_step_no IS NULL AND repair_attempt IS NULL AND action_index IS NULL AND logical_action_id IS NULL AND call_ref IS NULL AND tool_invocation_id IS NULL))
);

INSERT INTO action_approvals_v62 (
  approval_id, route_kind, approval_kind,
  project_id, workspace_id, execution_id,
  subject_ref, stable_action_id, action_version, side_effect_semantics,
  action_digest, arguments_json, target_ref, target_resource_space_ids_json,
  target_domain, target_metadata_json, control_basis_digest,
  state, revision, requested_at, expires_at,
  decided_at, decided_by, decision_reason, consumed_at, consumed_by,
  binding_proven, source_state, logical_step_no, repair_attempt,
  action_index, logical_action_id, call_ref, tool_invocation_id,
  cancelled_at, cancelled_by, cancellation_reason,
  cpu_packet_id, cpu_instruction_index, args_canonical_sha256, source_audit_refs_json
)
SELECT
  approval_id,
  route_kind,
  CASE
    WHEN route_kind = 'Executable' AND stable_action_id = 'shell' THEN 'Command'
    WHEN route_kind = 'Executable' THEN 'Tool'
    WHEN route_kind = 'Control' AND (stable_action_id = 'core.control.propose-workspace' OR stable_action_id LIKE '%formation%') THEN 'Formation'
    WHEN route_kind = 'Control' AND (stable_action_id IN ('core.control.accept-result', 'core.control.merge-child', 'core.control.review-delivery') OR stable_action_id LIKE '%scope%') THEN 'Scope'
    ELSE 'Tool'
  END AS approval_kind,
  project_id,
  workspace_id,
  execution_id,
  subject_ref,
  stable_action_id,
  action_version,
  side_effect_semantics,
  action_digest,
  arguments_json,
  target_ref,
  target_resource_space_ids_json,
  NULL AS target_domain,
  NULL AS target_metadata_json,
  control_basis_digest,
  state,
  revision,
  requested_at,
  expires_at,
  decided_at,
  decided_by,
  decision_reason,
  consumed_at,
  consumed_by,
  binding_proven,
  source_state,
  logical_step_no,
  repair_attempt,
  action_index,
  logical_action_id,
  call_ref,
  tool_invocation_id,
  cancelled_at,
  cancelled_by,
  cancellation_reason,
  cpu_packet_id,
  cpu_instruction_index,
  args_canonical_sha256,
  source_audit_refs_json
FROM action_approvals;

DROP TABLE action_approvals;
ALTER TABLE action_approvals_v62 RENAME TO action_approvals;

CREATE UNIQUE INDEX action_approvals_control_exact_action
  ON action_approvals(execution_id, action_digest, control_basis_digest)
  WHERE route_kind = 'Control' AND execution_id IS NOT NULL;
CREATE UNIQUE INDEX action_approvals_executable_logical_action
  ON action_approvals(execution_id, logical_step_no, repair_attempt, action_index, logical_action_id)
  WHERE route_kind = 'Executable' AND binding_proven = 1;
CREATE UNIQUE INDEX action_approvals_id_project
  ON action_approvals(approval_id, project_id);
CREATE INDEX action_approvals_pending
  ON action_approvals(workspace_id, state, requested_at);
CREATE UNIQUE INDEX action_approvals_domain_pending_unique
  ON action_approvals(workspace_id, target_domain)
  WHERE route_kind = 'Domain' AND state = 'Pending';
`,
  };
