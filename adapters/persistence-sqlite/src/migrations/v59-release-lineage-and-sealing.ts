import type { MigrationFile } from "../migrate.js";

/**
 * Schema 59: v1.0.0 release lineage marker, immutable Work read-only sealing
 * records, and immutable legacy Project directory-rebind audit ledger.
 */
export const V59_RELEASE_LINEAGE_AND_SEALING_MIGRATION = {
  id: 59,
  name: "v1_release_lineage_and_sealing",
  requiresUserVersion: 58,
  sql: `CREATE TABLE arbor_release_lineage (
  lineage_id INTEGER PRIMARY KEY CHECK (lineage_id = 1),
  release_version TEXT NOT NULL,
  baseline_schema_version INTEGER NOT NULL CHECK (baseline_schema_version >= 59),
  established_at TEXT NOT NULL,
  source_classification TEXT NOT NULL CHECK (source_classification IN ('FreshV1Install', 'PublicUpgrade'))
);

CREATE TABLE work_sealing_records (
  work_id TEXT PRIMARY KEY REFERENCES works(work_id) ON DELETE RESTRICT,
  sealed_read_only INTEGER NOT NULL DEFAULT 1 CHECK (sealed_read_only = 1),
  reason_code TEXT NOT NULL CHECK (reason_code IN (
    'WorkIntegrityCorrupted',
    'OriginEvidenceMissing',
    'ProjectDirectoryUnbound',
    'SchemaUpgradeIncompatible'
  )),
  sealed_at TEXT NOT NULL,
  audit_summary TEXT NOT NULL CHECK (length(trim(audit_summary)) > 0),
  replaced_by_work_id TEXT REFERENCES works(work_id) ON DELETE RESTRICT,
  CHECK (replaced_by_work_id IS NULL OR replaced_by_work_id <> work_id)
);

CREATE TRIGGER work_sealing_records_no_delete
BEFORE DELETE ON work_sealing_records
BEGIN
  SELECT RAISE(ABORT, 'work_sealing_records are immutable');
END;

CREATE TRIGGER work_sealing_records_immutable_update
BEFORE UPDATE ON work_sealing_records
WHEN NOT (
  NEW.work_id IS OLD.work_id AND
  NEW.sealed_read_only IS OLD.sealed_read_only AND
  NEW.reason_code IS OLD.reason_code AND
  NEW.sealed_at IS OLD.sealed_at AND
  NEW.audit_summary IS OLD.audit_summary AND
  (
    NEW.replaced_by_work_id IS OLD.replaced_by_work_id OR
    (
      OLD.replaced_by_work_id IS NULL AND
      NEW.replaced_by_work_id IS NOT NULL
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'work_sealing_records are immutable');
END;

CREATE TABLE project_directory_rebind_audit (
  audit_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE RESTRICT,
  previous_resource_source_json TEXT NOT NULL CHECK (json_valid(previous_resource_source_json)),
  new_resource_source_json TEXT NOT NULL CHECK (json_valid(new_resource_source_json)),
  new_directory_path TEXT NOT NULL CHECK (length(trim(new_directory_path)) > 0),
  rebound_revision INTEGER NOT NULL CHECK (rebound_revision >= 1),
  rebound_at TEXT NOT NULL,
  audit_summary TEXT NOT NULL CHECK (length(trim(audit_summary)) > 0)
);

CREATE INDEX project_directory_rebind_audit_by_project
  ON project_directory_rebind_audit (project_id, rebound_revision);

CREATE TRIGGER project_directory_rebind_audit_no_update
BEFORE UPDATE ON project_directory_rebind_audit
BEGIN
  SELECT RAISE(ABORT, 'project_directory_rebind_audit is immutable');
END;

CREATE TRIGGER project_directory_rebind_audit_no_delete
BEFORE DELETE ON project_directory_rebind_audit
BEGIN
  SELECT RAISE(ABORT, 'project_directory_rebind_audit is immutable');
END;`,
} satisfies MigrationFile & { readonly requiresUserVersion: 58 };
