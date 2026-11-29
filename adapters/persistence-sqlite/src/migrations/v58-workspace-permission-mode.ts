import type { MigrationFile } from "../migrate.js";

export const V58_WORKSPACE_PERMISSION_MODE_MIGRATION = {
  id: 58,
  name: "workspace_permission_mode",
  requiresUserVersion: 57,
  offlineOnly: true,
  sql: `
CREATE TABLE workspace_permission_modes (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('Plan','Ask','Bypass')),
  human_locked INTEGER NOT NULL DEFAULT 0 CHECK (human_locked IN (0,1)),
  revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 1),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  reason TEXT,
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES workspaces(workspace_id, project_id) ON DELETE RESTRICT
);
CREATE INDEX idx_workspace_permission_modes_project
  ON workspace_permission_modes(project_id);

CREATE TABLE workspace_permission_rules (
  rule_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  command_pattern TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES workspaces(workspace_id, project_id) ON DELETE RESTRICT
);
CREATE INDEX idx_workspace_permission_rules_workspace
  ON workspace_permission_rules(workspace_id, revoked_at);

CREATE TABLE outcome_unknown_dispositions (
  disposition_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('MarkCompleted','Abandon','ReExecute')),
  note TEXT,
  decided_at TEXT NOT NULL,
  decided_by TEXT NOT NULL,
  command_id TEXT NOT NULL,
  UNIQUE (execution_id, action_id),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES workspaces(workspace_id, project_id) ON DELETE RESTRICT,
  FOREIGN KEY (work_id)
    REFERENCES works(work_id) ON DELETE RESTRICT,
  FOREIGN KEY (execution_id, project_id, workspace_id)
    REFERENCES executions(execution_id, project_id, workspace_id) ON DELETE RESTRICT
);
CREATE INDEX idx_outcome_unknown_dispositions_project_execution
  ON outcome_unknown_dispositions(project_id, execution_id);
CREATE INDEX idx_outcome_unknown_dispositions_work
  ON outcome_unknown_dispositions(work_id);

CREATE TEMP TABLE v58_permission_foreign_key_check (valid INTEGER NOT NULL CHECK (valid = 1));
INSERT INTO v58_permission_foreign_key_check
SELECT CASE WHEN EXISTS (SELECT 1 FROM pragma_foreign_key_check) THEN 0 ELSE 1 END;
DROP TABLE v58_permission_foreign_key_check;
`,
} satisfies MigrationFile & { readonly requiresUserVersion: 57 };
