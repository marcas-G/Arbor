import type { MigrationFile } from "../migrate.js";

/**
 * Schema 61 (Arbor v3.1.0): Long-horizon autonomous delivery, unified
 * single-engine Verification (nullable `work_id` + `trigger_kind` +
 * `verification_tier` + `changeset_digest` content-addressed dedup), durable
 * `cpu_warm_sessions` persistence (preserving WarmMain context, `pausedApproval`,
 * and monotonic `next_inner_tool_seq` across restarts), and Root delivery
 * verification columns on `conversation_response_jobs`.
 */
export const V61_LONG_HORIZON_AUTONOMY_MIGRATION = {
  id: 61,
  name: "v3_1_long_horizon_autonomy_and_unified_verification",
  requiresUserVersion: 60,
  foreignKeysOff: true,
  sql: `CREATE TABLE verifications_v61 (
  verification_id            TEXT PRIMARY KEY,
  project_id                 TEXT NOT NULL REFERENCES projects(project_id),
  work_id                    TEXT NULL REFERENCES works(work_id),
  target_work_revision       INTEGER NOT NULL DEFAULT 0,
  owner_workspace_id         TEXT NOT NULL,
  mission_snapshot           TEXT NOT NULL,
  target_deliverables        TEXT NOT NULL,
  target_artifact_versions   TEXT NOT NULL,
  target_environment_revision TEXT,
  environment_snapshot_ref   TEXT,
  verification_execution_ids TEXT NOT NULL,
  state                      TEXT NOT NULL CHECK (state IN ('Open','Concluded')),
  verdict                    TEXT CHECK (verdict IS NULL OR verdict IN ('Pass','Fail','Unknown')),
  conclusion_reason          TEXT CHECK (conclusion_reason IS NULL OR conclusion_reason = 'Orphaned'),
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  summary_ref                TEXT,
  criteria_results           TEXT CHECK (criteria_results IS NULL OR json_valid(criteria_results)),
  snapshot_status            TEXT NOT NULL DEFAULT 'Pending'
    CHECK (snapshot_status IN ('Pending','Available','NotApplicableOrphaned','UnavailableLegacy')),
  trigger_kind               TEXT NOT NULL DEFAULT 'WorkCompletion'
    CHECK (trigger_kind IN ('WorkCompletion','DeliveryGate','HumanManual')),
  verification_tier          TEXT NOT NULL DEFAULT 'Standard'
    CHECK (verification_tier IN ('Fast','Standard')),
  source_execution_id        TEXT NULL,
  changeset_digest           TEXT NULL,
  CHECK ((state = 'Open') = (verdict IS NULL))
);

INSERT INTO verifications_v61 (
  verification_id,
  project_id,
  work_id,
  target_work_revision,
  owner_workspace_id,
  mission_snapshot,
  target_deliverables,
  target_artifact_versions,
  target_environment_revision,
  environment_snapshot_ref,
  verification_execution_ids,
  state,
  verdict,
  conclusion_reason,
  created_at,
  updated_at,
  summary_ref,
  criteria_results,
  snapshot_status,
  trigger_kind,
  verification_tier,
  source_execution_id,
  changeset_digest
)
SELECT
  verification_id,
  project_id,
  work_id,
  target_work_revision,
  owner_workspace_id,
  mission_snapshot,
  target_deliverables,
  target_artifact_versions,
  target_environment_revision,
  environment_snapshot_ref,
  verification_execution_ids,
  state,
  verdict,
  conclusion_reason,
  created_at,
  updated_at,
  summary_ref,
  criteria_results,
  snapshot_status,
  'WorkCompletion',
  'Standard',
  NULL,
  NULL
FROM verifications;

DROP TABLE verifications;
ALTER TABLE verifications_v61 RENAME TO verifications;

CREATE UNIQUE INDEX idx_verifications_one_open
  ON verifications(work_id, target_work_revision)
  WHERE work_id IS NOT NULL AND state = 'Open';

CREATE UNIQUE INDEX idx_verifications_one_open_workspace
  ON verifications(owner_workspace_id)
  WHERE work_id IS NULL AND state = 'Open';

CREATE INDEX idx_verifications_ws_changeset
  ON verifications(owner_workspace_id, changeset_digest, state, verdict);

CREATE TRIGGER verifications_conclusion_summary_update
BEFORE UPDATE OF state, summary_ref ON verifications
WHEN NEW.state = 'Concluded'
  AND (NEW.summary_ref IS NULL OR length(trim(NEW.summary_ref)) = 0)
BEGIN
  SELECT RAISE(ABORT, 'concluded verification requires summary_ref');
END;

CREATE TRIGGER verifications_conclusion_summary_insert
BEFORE INSERT ON verifications
WHEN NEW.state = 'Concluded'
  AND (NEW.summary_ref IS NULL OR length(trim(NEW.summary_ref)) = 0)
BEGIN
  SELECT RAISE(ABORT, 'concluded verification requires summary_ref');
END;

CREATE TRIGGER verifications_snapshot_shape_insert
BEFORE INSERT ON verifications
WHEN NOT (
  (NEW.snapshot_status = 'Pending' AND NEW.state = 'Open'
    AND NEW.criteria_results IS NULL AND NEW.verdict IS NULL
    AND NEW.conclusion_reason IS NULL AND NEW.summary_ref IS NULL)
  OR
  (NEW.snapshot_status = 'Available' AND NEW.state = 'Concluded'
    AND NEW.criteria_results IS NOT NULL AND json_valid(NEW.criteria_results)
    AND json_type(NEW.criteria_results) = 'array'
    AND NEW.verdict IN ('Pass','Fail','Unknown')
    AND NEW.conclusion_reason IS NULL AND NEW.summary_ref IS NOT NULL)
  OR
  (NEW.snapshot_status = 'NotApplicableOrphaned' AND NEW.state = 'Concluded'
    AND NEW.verdict = 'Unknown' AND NEW.conclusion_reason = 'Orphaned'
    AND NEW.criteria_results = '[]' AND NEW.summary_ref IS NOT NULL)
  OR
  (NEW.snapshot_status = 'UnavailableLegacy' AND NEW.state = 'Concluded'
    AND NEW.criteria_results IS NULL AND NEW.verdict IN ('Pass','Fail','Unknown'))
)
BEGIN SELECT RAISE(ABORT, 'verification_snapshot_shape_invalid'); END;

CREATE TRIGGER verifications_snapshot_shape_update
BEFORE UPDATE ON verifications
WHEN NOT (
  (NEW.snapshot_status = 'Pending' AND NEW.state = 'Open'
    AND NEW.criteria_results IS NULL AND NEW.verdict IS NULL
    AND NEW.conclusion_reason IS NULL AND NEW.summary_ref IS NULL)
  OR
  (NEW.snapshot_status = 'Available' AND NEW.state = 'Concluded'
    AND NEW.criteria_results IS NOT NULL AND json_valid(NEW.criteria_results)
    AND json_type(NEW.criteria_results) = 'array'
    AND NEW.verdict IN ('Pass','Fail','Unknown')
    AND NEW.conclusion_reason IS NULL AND NEW.summary_ref IS NOT NULL)
  OR
  (NEW.snapshot_status = 'NotApplicableOrphaned' AND NEW.state = 'Concluded'
    AND NEW.verdict = 'Unknown' AND NEW.conclusion_reason = 'Orphaned'
    AND NEW.criteria_results = '[]' AND NEW.summary_ref IS NOT NULL)
  OR
  (NEW.snapshot_status = 'UnavailableLegacy' AND NEW.state = 'Concluded'
    AND NEW.criteria_results IS NULL AND NEW.verdict IN ('Pass','Fail','Unknown'))
)
BEGIN SELECT RAISE(ABORT, 'verification_snapshot_shape_invalid'); END;

CREATE TABLE cpu_warm_sessions (
  workspace_id         TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  frontier_epoch       INTEGER NOT NULL CHECK (frontier_epoch >= 0),
  warm_epoch           INTEGER NOT NULL DEFAULT 0 CHECK (warm_epoch >= 0),
  step_count           INTEGER NOT NULL DEFAULT 0 CHECK (step_count >= 0),
  estimated_tokens     INTEGER NOT NULL DEFAULT 0 CHECK (estimated_tokens >= 0),
  messages_json        TEXT NOT NULL CHECK (json_valid(messages_json)),
  dcache_json          TEXT NOT NULL CHECK (json_valid(dcache_json)),
  paused_approval_json TEXT NULL CHECK (paused_approval_json IS NULL OR json_valid(paused_approval_json)),
  next_inner_tool_seq  INTEGER NOT NULL DEFAULT 0 CHECK (next_inner_tool_seq >= 0),
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (workspace_id, frontier_epoch)
);

CREATE INDEX idx_cpu_warm_sessions_updated
  ON cpu_warm_sessions(workspace_id, updated_at);

ALTER TABLE conversation_response_jobs ADD COLUMN verification_id TEXT NULL;
ALTER TABLE conversation_response_jobs ADD COLUMN verification_verdict TEXT NULL
  CHECK (verification_verdict IS NULL OR verification_verdict IN ('Pass','Fail','Unknown'));
ALTER TABLE conversation_response_jobs ADD COLUMN baseline_changeset_digest TEXT NULL;
ALTER TABLE conversation_response_jobs ADD COLUMN verification_rework_count INTEGER NOT NULL DEFAULT 0
  CHECK (verification_rework_count >= 0);`,
} satisfies MigrationFile & { readonly requiresUserVersion: 60 };
