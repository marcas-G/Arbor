import {
  isWorkspacePermissionMode,
  isWorkspacePermissionRuleKind,
  isWorkspacePermissionRuleMatchMode,
  type NormalizedWorkspacePermissionRule,
  normalizeWorkspacePermissionRule,
  type Principal,
  type ProjectId,
  type WorkspaceId,
  type WorkspacePermissionMode,
  type WorkspacePermissionModeRecord,
  type WorkspacePermissionRuleKind,
  type WorkspacePermissionRuleMatchMode,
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
  readonly rule_kind: string;
  readonly match_mode: string;
  readonly target_pattern: string;
  readonly tool_name: string;
  readonly command_pattern: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly created_by: string;
  readonly revoked_at: string | null;
  readonly revoked_by: string | null;
}

const RULE_SELECT_COLUMNS = `rule_id, workspace_id, project_id, rule_kind,
  match_mode, target_pattern, tool_name, command_pattern, expires_at,
  created_at, created_by, revoked_at, revoked_by`;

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

const decodeRuleRow = (row: RuleRow): NormalizedWorkspacePermissionRule => {
  const ruleKind: WorkspacePermissionRuleKind = isWorkspacePermissionRuleKind(
    row.rule_kind,
  )
    ? row.rule_kind
    : row.tool_name === "shell" && row.command_pattern !== null
      ? "Command"
      : row.tool_name === "network:domain"
        ? "Domain"
        : "Tool";
  const matchMode: WorkspacePermissionRuleMatchMode =
    isWorkspacePermissionRuleMatchMode(row.match_mode)
      ? row.match_mode
      : "Exact";
  return {
    ruleId: row.rule_id,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    ruleKind,
    matchMode,
    targetPattern: row.target_pattern,
    toolName: row.tool_name,
    commandPattern: row.command_pattern,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    createdBy: row.created_by as Principal,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by as Principal | null,
  };
};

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
          const includeExpired = options?.includeExpired === true;
          const asOf = options?.asOf ?? new Date().toISOString();
          const clauses = ["workspace_id = ?"];
          const params: unknown[] = [workspaceId];
          if (!includeRevoked) {
            clauses.push("revoked_at IS NULL");
          }
          if (!includeExpired) {
            clauses.push("(expires_at IS NULL OR expires_at > ?)");
            params.push(asOf);
          }
          if (options?.ruleKind !== undefined) {
            clauses.push("rule_kind = ?");
            params.push(options.ruleKind);
          }
          const rows = yield* sql
            .unsafe<RuleRow>(
              `SELECT ${RULE_SELECT_COLUMNS}
                 FROM workspace_permission_rules
                WHERE ${clauses.join(" AND ")}
                ORDER BY created_at, rule_id`,
              params,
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
              `SELECT ${RULE_SELECT_COLUMNS}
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

      putRule: (rawRule) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rule = normalizeWorkspacePermissionRule(rawRule);
          const existing = yield* sql
            .unsafe<RuleRow>(
              `SELECT ${RULE_SELECT_COLUMNS}
                 FROM workspace_permission_rules
                WHERE workspace_id = ? AND rule_kind = ?
                  AND match_mode = ? AND target_pattern = ?
                  AND revoked_at IS NULL
                LIMIT 1`,
              [
                rule.workspaceId,
                rule.ruleKind,
                rule.matchMode,
                rule.targetPattern,
              ],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure("WorkspacePermissionStore", "put-rule-check"),
              ),
            );
          if (existing[0] !== undefined) {
            const current = decodeRuleRow(existing[0]);
            const shouldWidenExpiry =
              current.expiresAt !== null &&
              (rule.expiresAt === null || rule.expiresAt > current.expiresAt);
            if (!shouldWidenExpiry) {
              return current;
            }
            yield* sql
              .unsafe(
                `UPDATE workspace_permission_rules
                    SET expires_at = ?
                  WHERE rule_id = ?`,
                [rule.expiresAt, current.ruleId],
              )
              .pipe(
                Effect.mapError(
                  repositoryFailure(
                    "WorkspacePermissionStore",
                    "put-rule-refresh-expiry",
                  ),
                ),
              );
            return { ...current, expiresAt: rule.expiresAt };
          }
          yield* sql
            .unsafe(
              `INSERT INTO workspace_permission_rules (
                 rule_id, workspace_id, project_id, rule_kind, match_mode,
                 target_pattern, tool_name, command_pattern, expires_at,
                 created_at, created_by, revoked_at, revoked_by
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                rule.ruleId,
                rule.workspaceId,
                rule.projectId,
                rule.ruleKind,
                rule.matchMode,
                rule.targetPattern,
                rule.toolName,
                rule.commandPattern,
                rule.expiresAt,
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
              `SELECT ${RULE_SELECT_COLUMNS}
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

      revokeRulesByKind: ({ workspaceId, ruleKind, revokedAt, revokedBy }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const revoked = yield* sql
            .unsafe<{ readonly rule_id: string }>(
              `UPDATE workspace_permission_rules
                  SET revoked_at = ?, revoked_by = ?
                WHERE workspace_id = ? AND rule_kind = ? AND revoked_at IS NULL
                RETURNING rule_id`,
              [revokedAt, revokedBy, workspaceId, ruleKind],
            )
            .pipe(
              Effect.mapError(
                repositoryFailure(
                  "WorkspacePermissionStore",
                  "revoke-rules-by-kind",
                ),
              ),
            );
          return revoked.length;
        }),
    });
  }),
);
