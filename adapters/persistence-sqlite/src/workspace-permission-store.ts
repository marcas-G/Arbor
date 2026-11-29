import {
  isWorkspacePermissionMode,
  type Principal,
  type ProjectId,
  type WorkspaceId,
  type WorkspacePermissionMode,
  type WorkspacePermissionModeRecord,
  type WorkspacePermissionRule,
} from "@arbor/domain";
import {
  TransactionScope,
  WorkspacePermissionStore,
  type WorkspacePermissionStoreError,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  persistenceCorruption,
  repositoryFailure,
} from "./repository-error.js";

interface ModeRow {
  readonly workspace_id: string;
  readonly project_id: string;
  readonly mode: string;
  readonly human_locked: number;
  readonly revision: number;
  readonly updated_at: string;
  readonly updated_by: string;
  readonly reason: string | null;
}

interface RuleRow {
  readonly rule_id: string;
  readonly workspace_id: string;
  readonly project_id: string;
  readonly tool_name: string;
  readonly command_pattern: string | null;
  readonly created_at: string;
  readonly created_by: string;
  readonly revoked_at: string | null;
  readonly revoked_by: string | null;
}

const decodeModeRow = (
  row: ModeRow,
  operation: string,
): Effect.Effect<
  WorkspacePermissionModeRecord,
  WorkspacePermissionStoreError
> => {
  if (!isWorkspacePermissionMode(row.mode)) {
    return Effect.fail(
      persistenceCorruption(
        "WorkspacePermissionStore",
        operation,
        `invalid workspace permission mode: ${row.mode}`,
      ),
    );
  }
  return Effect.succeed({
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    mode: row.mode as WorkspacePermissionMode,
    humanLocked: Number(row.human_locked) === 1,
    revision: Number(row.revision),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by as Principal,
    reason: row.reason,
  });
};

const decodeRuleRow = (row: RuleRow): WorkspacePermissionRule => ({
  ruleId: row.rule_id,
  workspaceId: row.workspace_id as WorkspaceId,
  projectId: row.project_id as ProjectId,
  toolName: row.tool_name,
  commandPattern: row.command_pattern,
  createdAt: row.created_at,
  createdBy: row.created_by as Principal,
  revokedAt: row.revoked_at,
  revokedBy: row.revoked_by as Principal | null,
});

export const WorkspacePermissionStoreLive = Layer.effect(
  WorkspacePermissionStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;

    return WorkspacePermissionStore.of({
      getMode: (workspaceId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<ModeRow>(
              `SELECT workspace_id, project_id, mode, human_locked, revision,
                      updated_at, updated_by, reason
                 FROM workspace_permission_modes
                WHERE workspace_id = ?`,
              [workspaceId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "get-mode"),
              ),
            );
          const row = rows[0];
          if (row === undefined) return Option.none();
          return Option.some(yield* decodeModeRow(row, "get-mode"));
        }),

      listModesByProject: (projectId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<ModeRow>(
              `SELECT workspace_id, project_id, mode, human_locked, revision,
                      updated_at, updated_by, reason
                 FROM workspace_permission_modes
                WHERE project_id = ?
                ORDER BY workspace_id`,
              [projectId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "list-modes"),
              ),
            );
          return yield* Effect.forEach(rows, (row) =>
            decodeModeRow(row, "list-modes"),
          );
        }),

      setMode: ({ record, expectedRevision }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const existing = yield* sql
            .unsafe<ModeRow>(
              `SELECT workspace_id, project_id, mode, human_locked, revision,
                      updated_at, updated_by, reason
                 FROM workspace_permission_modes
                WHERE workspace_id = ?`,
              [record.workspaceId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "set-mode-read"),
              ),
            );
          const current = existing[0];
          if (current === undefined) {
            if (expectedRevision !== 0) {
              return Option.none();
            }
            const nextRevision = 1;
            const nextRecord: WorkspacePermissionModeRecord = {
              ...record,
              revision: nextRevision,
            };
            yield* sql
              .unsafe(
                `INSERT INTO workspace_permission_modes (
                   workspace_id, project_id, mode, human_locked, revision,
                   updated_at, updated_by, reason
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  nextRecord.workspaceId,
                  nextRecord.projectId,
                  nextRecord.mode,
                  nextRecord.humanLocked ? 1 : 0,
                  nextRecord.revision,
                  nextRecord.updatedAt,
                  nextRecord.updatedBy,
                  nextRecord.reason,
                ],
              )
              .pipe(
                Effect.mapError(
                  repositoryFailure(
                    "WorkspacePermissionStore",
                    "set-mode-insert",
                  ),
                ),
              );
            return Option.some(nextRecord);
          }
          if (Number(current.revision) !== expectedRevision) {
            return Option.none();
          }
          const nextRevision = expectedRevision + 1;
          const nextRecord: WorkspacePermissionModeRecord = {
            ...record,
            revision: nextRevision,
          };
          yield* sql
            .unsafe(
              `UPDATE workspace_permission_modes
                  SET mode = ?, human_locked = ?, revision = ?,
                      updated_at = ?, updated_by = ?, reason = ?
                WHERE workspace_id = ? AND revision = ?`,
              [
                nextRecord.mode,
                nextRecord.humanLocked ? 1 : 0,
                nextRecord.revision,
                nextRecord.updatedAt,
                nextRecord.updatedBy,
                nextRecord.reason,
                nextRecord.workspaceId,
                expectedRevision,
              ],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "WorkspacePermissionStore",
                  "set-mode-update",
                ),
              ),
            );
          return Option.some(nextRecord);
        }),

      listRules: (workspaceId, options) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const includeRevoked = options?.includeRevoked === true;
          const rows = yield* sql
            .unsafe<RuleRow>(
              includeRevoked
                ? `SELECT rule_id, workspace_id, project_id, tool_name,
                          command_pattern, created_at, created_by, revoked_at,
                          revoked_by
                     FROM workspace_permission_rules
                    WHERE workspace_id = ?
                    ORDER BY created_at, rule_id`
                : `SELECT rule_id, workspace_id, project_id, tool_name,
                          command_pattern, created_at, created_by, revoked_at,
                          revoked_by
                     FROM workspace_permission_rules
                    WHERE workspace_id = ? AND revoked_at IS NULL
                    ORDER BY created_at, rule_id`,
              [workspaceId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "list-rules"),
              ),
            );
          return rows.map(decodeRuleRow);
        }),

      findRuleById: (ruleId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<RuleRow>(
              `SELECT rule_id, workspace_id, project_id, tool_name,
                      command_pattern, created_at, created_by, revoked_at,
                      revoked_by
                 FROM workspace_permission_rules
                WHERE rule_id = ?`,
              [ruleId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "find-rule"),
              ),
            );
          const row = rows[0];
          return row === undefined
            ? Option.none()
            : Option.some(decodeRuleRow(row));
        }),

      putRule: (rule) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const existing = yield* sql
            .unsafe<RuleRow>(
              `SELECT rule_id, workspace_id, project_id, tool_name,
                      command_pattern, created_at, created_by, revoked_at,
                      revoked_by
                 FROM workspace_permission_rules
                WHERE workspace_id = ? AND tool_name = ?
                  AND ((command_pattern IS NULL AND ? IS NULL)
                    OR command_pattern = ?)
                  AND revoked_at IS NULL
                LIMIT 1`,
              [
                rule.workspaceId,
                rule.toolName,
                rule.commandPattern,
                rule.commandPattern,
              ],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "put-rule-check"),
              ),
            );
          if (existing[0] !== undefined) {
            return decodeRuleRow(existing[0]);
          }
          yield* sql
            .unsafe(
              `INSERT INTO workspace_permission_rules (
                 rule_id, workspace_id, project_id, tool_name, command_pattern,
                 created_at, created_by, revoked_at, revoked_by
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                rule.ruleId,
                rule.workspaceId,
                rule.projectId,
                rule.toolName,
                rule.commandPattern,
                rule.createdAt,
                rule.createdBy,
                rule.revokedAt,
                rule.revokedBy,
              ],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "WorkspacePermissionStore",
                  "put-rule-insert",
                ),
              ),
            );
          return rule;
        }),

      revokeRule: ({ ruleId, workspaceId, revokedAt, revokedBy }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const existing = yield* sql
            .unsafe<RuleRow>(
              `SELECT rule_id, workspace_id, project_id, tool_name,
                      command_pattern, created_at, created_by, revoked_at,
                      revoked_by
                 FROM workspace_permission_rules
                WHERE rule_id = ? AND workspace_id = ?`,
              [ruleId, workspaceId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "WorkspacePermissionStore",
                  "revoke-rule-find",
                ),
              ),
            );
          const row = existing[0];
          if (row === undefined) return Option.none();
          if (row.revoked_at !== null) {
            return Option.some(decodeRuleRow(row));
          }
          yield* sql
            .unsafe(
              `UPDATE workspace_permission_rules
                  SET revoked_at = ?, revoked_by = ?
                WHERE rule_id = ? AND workspace_id = ? AND revoked_at IS NULL`,
              [revokedAt, revokedBy, ruleId, workspaceId],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "WorkspacePermissionStore",
                  "revoke-rule-update",
                ),
              ),
            );
          return Option.some({
            ...decodeRuleRow(row),
            revokedAt,
            revokedBy,
          });
        }),
    });
  }),
);
