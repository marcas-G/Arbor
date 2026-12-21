import {
  type ApprovalKind,
  type ExecutionId,
  isApprovalKind,
  normalizeRememberedDomain,
  type Principal,
  type ProjectId,
  type WorkspaceId,
} from "@arbor/domain";
import {
  ActionApprovalStore,
  InboxProjectionStore,
  TransactionScope,
  type UnifiedActionApprovalRecord,
  type UnifiedActionApprovalRouteKind,
  type UnifiedActionApprovalState,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  persistenceCorruption,
  repositoryFailure,
} from "./repository-error.js";

interface UnifiedApprovalRow {
  readonly approval_id: string;
  readonly route_kind: string;
  readonly approval_kind: string;
  readonly project_id: string | null;
  readonly workspace_id: string | null;
  readonly execution_id: string | null;
  readonly stable_action_id: string;
  readonly action_version: string;
  readonly arguments_json: string;
  readonly target_ref: string;
  readonly target_domain: string | null;
  readonly target_metadata_json: string | null;
  readonly state: string;
  readonly revision: number;
  readonly requested_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly decision_reason: string | null;
  readonly binding_proven: number;
  readonly logical_action_id: string | null;
  readonly tool_invocation_id: string | null;
}

const SELECT_COLUMNS = `approval_id, route_kind, approval_kind, project_id,
  workspace_id, execution_id, stable_action_id, action_version, arguments_json,
  target_ref, target_domain, target_metadata_json, state, revision,
  requested_at, expires_at, decided_at, decided_by, decision_reason,
  binding_proven, logical_action_id, tool_invocation_id`;

const isRouteKind = (value: string): value is UnifiedActionApprovalRouteKind =>
  value === "Control" || value === "Executable" || value === "Domain";

const isState = (value: string): value is UnifiedActionApprovalState =>
  value === "Pending" ||
  value === "Approved" ||
  value === "Rejected" ||
  value === "Consumed" ||
  value === "Expired" ||
  value === "Cancelled";

const decodeRow = (
  row: UnifiedApprovalRow,
  operation: string,
): Effect.Effect<
  UnifiedActionApprovalRecord,
  ReturnType<typeof persistenceCorruption<"ActionApprovalStore">>
> => {
  if (!isRouteKind(row.route_kind)) {
    return Effect.fail(
      persistenceCorruption(
        "ActionApprovalStore",
        operation,
        `invalid route_kind: ${row.route_kind}`,
      ),
    );
  }
  if (!isApprovalKind(row.approval_kind)) {
    return Effect.fail(
      persistenceCorruption(
        "ActionApprovalStore",
        operation,
        `invalid approval_kind: ${row.approval_kind}`,
      ),
    );
  }
  if (!isState(row.state)) {
    return Effect.fail(
      persistenceCorruption(
        "ActionApprovalStore",
        operation,
        `invalid state: ${row.state}`,
      ),
    );
  }
  return Effect.succeed({
    approvalId: row.approval_id,
    routeKind: row.route_kind,
    approvalKind: row.approval_kind as ApprovalKind,
    projectId: row.project_id as ProjectId | null,
    workspaceId: row.workspace_id as WorkspaceId | null,
    executionId: row.execution_id as ExecutionId | null,
    stableActionId: row.stable_action_id,
    actionVersion: row.action_version,
    argumentsJson: row.arguments_json,
    targetRef: row.target_ref,
    targetDomain: row.target_domain,
    targetMetadataJson: row.target_metadata_json,
    state: row.state,
    revision: Number(row.revision),
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by as Principal | null,
    decisionReason: row.decision_reason,
    bindingProven: Number(row.binding_proven) === 1,
    logicalActionId: row.logical_action_id,
    toolInvocationId: row.tool_invocation_id,
  });
};

const inboxKeyFor = (
  routeKind: UnifiedActionApprovalRouteKind,
  approvalId: string,
  revision: number,
): string => {
  const prefix =
    routeKind === "Executable"
      ? "eap"
      : routeKind === "Control"
        ? "cap"
        : "dap";
  return `${prefix}:${approvalId}:${revision}`;
};

export const ActionApprovalStoreLive = Layer.effect(
  ActionApprovalStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const inboxOption = yield* Effect.serviceOption(InboxProjectionStore);
    const fail = (operation: string) =>
      repositoryFailure("ActionApprovalStore", operation);

    return ActionApprovalStore.of({
      findById: (approvalId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `SELECT ${SELECT_COLUMNS}
                 FROM action_approvals
                WHERE approval_id = ?`,
              [approvalId],
            )
            .pipe(Effect.mapError(fail("find-by-id")));
          const row = rows[0];
          if (row === undefined) return Option.none();
          return Option.some(yield* decodeRow(row, "find-by-id"));
        }),

      putPendingDomain: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const domain = normalizeRememberedDomain(input.targetDomain);
          if (domain === null) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ActionApprovalStore",
                "put-pending-domain",
                `invalid canonical domain: ${input.targetDomain}`,
              ),
            );
          }

          const existing = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `SELECT ${SELECT_COLUMNS}
                 FROM action_approvals
                WHERE workspace_id = ? AND route_kind = 'Domain'
                  AND target_domain = ? AND state = 'Pending'
                LIMIT 1`,
              [input.workspaceId, domain],
            )
            .pipe(Effect.mapError(fail("put-pending-domain-find")));
          if (existing[0] !== undefined) {
            return yield* decodeRow(existing[0], "put-pending-domain-find");
          }

          const inserted = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `INSERT INTO action_approvals (
                 approval_id, route_kind, approval_kind,
                 project_id, workspace_id, execution_id,
                 subject_ref, stable_action_id, action_version,
                 side_effect_semantics, action_digest, arguments_json,
                 target_ref, target_resource_space_ids_json,
                 target_domain, target_metadata_json, control_basis_digest,
                 state, revision, requested_at, expires_at,
                 decided_at, decided_by, decision_reason,
                 consumed_at, consumed_by, binding_proven, source_state
               ) VALUES (
                 ?, 'Domain', 'Domain',
                 ?, ?, ?,
                 ?, 'network:domain', '1',
                 'NetworkEgress', ?, ?,
                 ?, '[]',
                 ?, ?, ?,
                 'Pending', 0, ?, ?,
                 NULL, NULL, NULL,
                 NULL, NULL, 1, NULL
               )
               ON CONFLICT DO NOTHING
               RETURNING ${SELECT_COLUMNS}`,
              [
                input.approvalId,
                input.projectId,
                input.workspaceId,
                input.executionId,
                `ws:${input.workspaceId}`,
                `domain:${input.workspaceId}:${domain}`,
                input.argumentsJson,
                domain,
                domain,
                input.targetMetadataJson ?? null,
                `domain-policy:${input.workspaceId}:${domain}`,
                input.requestedAt,
                input.expiresAt,
              ],
            )
            .pipe(Effect.mapError(fail("put-pending-domain-insert")));

          if (inserted[0] !== undefined) {
            const record = yield* decodeRow(
              inserted[0],
              "put-pending-domain-insert",
            );
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .admitUpsert({
                  recipientWorkspaceId: input.workspaceId,
                  entryKey: inboxKeyFor("Domain", record.approvalId, 0),
                  kind: "Governance",
                  summary: JSON.stringify({
                    kind: "DomainApproval",
                    approvalId: record.approvalId,
                    revision: 0,
                    targetDomain: domain,
                    expiresAt: record.expiresAt,
                  }),
                  correlationId: record.approvalId,
                  admittedAt: record.requestedAt,
                })
                .pipe(Effect.mapError(fail("put-pending-domain-inbox")));
            }
            return record;
          }

          const raced = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `SELECT ${SELECT_COLUMNS}
                 FROM action_approvals
                WHERE workspace_id = ? AND route_kind = 'Domain'
                  AND target_domain = ? AND state = 'Pending'
                LIMIT 1`,
              [input.workspaceId, domain],
            )
            .pipe(Effect.mapError(fail("put-pending-domain-race")));
          if (raced[0] === undefined) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ActionApprovalStore",
                "put-pending-domain",
                `domain approval conflict without pending row for ${domain}`,
              ),
            );
          }
          return yield* decodeRow(raced[0], "put-pending-domain-race");
        }),

      putPendingGitPush: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const existing = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `SELECT ${SELECT_COLUMNS}
                 FROM action_approvals
                WHERE workspace_id = ? AND route_kind = 'Control'
                  AND approval_kind = 'Command'
                  AND target_ref = ? AND state = 'Pending'
                  AND action_digest LIKE 'git-receive-pack:%'
                LIMIT 1`,
              [input.workspaceId, input.targetRepo],
            )
            .pipe(Effect.mapError(fail("put-pending-git-push-find")));
          if (existing[0] !== undefined) {
            return yield* decodeRow(existing[0], "put-pending-git-push-find");
          }

          const inserted = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `INSERT INTO action_approvals (
                 approval_id, route_kind, approval_kind,
                 project_id, workspace_id, execution_id,
                 subject_ref, stable_action_id, action_version,
                 side_effect_semantics, action_digest, arguments_json,
                 target_ref, target_resource_space_ids_json,
                 target_domain, target_metadata_json, control_basis_digest,
                 state, revision, requested_at, expires_at,
                 decided_at, decided_by, decision_reason,
                 consumed_at, consumed_by, binding_proven, source_state
               ) VALUES (
                 ?, 'Control', 'Command',
                 ?, ?, ?,
                 ?, 'shell', '3',
                 'NonIdempotent', ?, ?,
                 ?, '[]',
                 ?, ?, ?,
                 'Pending', 0, ?, ?,
                 NULL, NULL, NULL,
                 NULL, NULL, 1, NULL
               )
               ON CONFLICT DO NOTHING
               RETURNING ${SELECT_COLUMNS}`,
              [
                input.approvalId,
                input.projectId,
                input.workspaceId,
                input.executionId,
                `ws:${input.workspaceId}`,
                `git-receive-pack:${input.workspaceId}:${input.targetRepo}`,
                input.argumentsJson,
                input.targetRepo,
                input.host,
                input.targetMetadataJson ?? null,
                `git-push-policy:${input.workspaceId}:${input.targetRepo}:${input.approvalId}`,
                input.requestedAt,
                input.expiresAt,
              ],
            )
            .pipe(Effect.mapError(fail("put-pending-git-push-insert")));

          if (inserted[0] !== undefined) {
            const record = yield* decodeRow(
              inserted[0],
              "put-pending-git-push-insert",
            );
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .admitUpsert({
                  recipientWorkspaceId: input.workspaceId,
                  entryKey: inboxKeyFor("Control", record.approvalId, 0),
                  kind: "Governance",
                  summary: JSON.stringify({
                    action: "GitReceivePack",
                    targetRepo: input.targetRepo,
                    host: input.host,
                    repoPath: input.repoPath,
                    command: `git push ${input.targetRepo}`,
                  }),
                  correlationId: record.approvalId,
                  admittedAt: record.requestedAt,
                })
                .pipe(Effect.mapError(fail("put-pending-git-push-inbox")));
            }
            return record;
          }

          const raced = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `SELECT ${SELECT_COLUMNS}
                 FROM action_approvals
                WHERE workspace_id = ? AND route_kind = 'Control'
                  AND approval_kind = 'Command'
                  AND target_ref = ? AND state = 'Pending'
                  AND action_digest LIKE 'git-receive-pack:%'
                LIMIT 1`,
              [input.workspaceId, input.targetRepo],
            )
            .pipe(Effect.mapError(fail("put-pending-git-push-race")));
          if (raced[0] === undefined) {
            return yield* Effect.fail(
              persistenceCorruption(
                "ActionApprovalStore",
                "put-pending-git-push",
                `git push approval conflict without pending row for ${input.targetRepo}`,
              ),
            );
          }
          return yield* decodeRow(raced[0], "put-pending-git-push-race");
        }),

      decide: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const nextNonExpiredState =
            input.decision === "RejectWithFeedback" ? "Rejected" : "Approved";
          const changed = yield* sql
            .unsafe<UnifiedApprovalRow>(
              `UPDATE action_approvals
                  SET state = CASE WHEN expires_at <= ? THEN 'Expired' ELSE ? END,
                      revision = revision + 1,
                      decided_at = CASE WHEN expires_at <= ? THEN decided_at ELSE ? END,
                      decided_by = CASE WHEN expires_at <= ? THEN decided_by ELSE ? END,
                      decision_reason = CASE WHEN expires_at <= ? THEN decision_reason ELSE ? END
                WHERE approval_id = ?
                  AND revision = ?
                  AND state = 'Pending'
                  AND (route_kind != 'Executable' OR binding_proven = 1)
                RETURNING ${SELECT_COLUMNS}`,
              [
                input.decidedAt,
                nextNonExpiredState,
                input.decidedAt,
                input.decidedAt,
                input.decidedAt,
                input.decidedBy,
                input.decidedAt,
                input.reason,
                input.approvalId,
                input.expectedRevision,
              ],
            )
            .pipe(Effect.mapError(fail("decide-update")));
          const row = changed[0];
          if (row === undefined) return Option.none();
          const record = yield* decodeRow(row, "decide-update");

          if (record.workspaceId !== null) {
            const key = inboxKeyFor(
              record.routeKind,
              record.approvalId,
              input.expectedRevision,
            );
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .markConsumed(record.workspaceId, key)
                .pipe(Effect.mapError(fail("decide-inbox")));
            } else {
              yield* sql
                .unsafe(
                  `UPDATE inbox_entries
                      SET consumed_at = COALESCE(consumed_at, ?)
                    WHERE workspace_id = ? AND entry_key = ?`,
                  [input.decidedAt, record.workspaceId, key],
                )
                .pipe(Effect.mapError(fail("decide-inbox-sql")));
            }
          }

          return Option.some(record);
        }),

      cancelPendingDomainForWorkspace: ({
        workspaceId,
        cancelledAt,
        cancelledBy,
        cancellationReason,
      }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{
              readonly approval_id: string;
              readonly route_kind: string;
              readonly revision: number;
            }>(
              `UPDATE action_approvals
                  SET state = 'Cancelled',
                      revision = revision + 1,
                      cancelled_at = ?,
                      cancelled_by = ?,
                      cancellation_reason = ?
                WHERE workspace_id = ?
                  AND (route_kind = 'Domain' OR (route_kind = 'Control' AND action_digest LIKE 'git-receive-pack:%'))
                  AND state = 'Pending'
                RETURNING approval_id, route_kind, revision`,
              [cancelledAt, cancelledBy, cancellationReason, workspaceId],
            )
            .pipe(Effect.mapError(fail("cancel-pending-domain")));
          for (const item of rows) {
            const priorRevision = Number(item.revision) - 1;
            const routeKind = isRouteKind(item.route_kind)
              ? item.route_kind
              : "Domain";
            const key = inboxKeyFor(routeKind, item.approval_id, priorRevision);
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .markConsumed(workspaceId, key)
                .pipe(Effect.mapError(fail("cancel-pending-domain-inbox")));
            } else {
              yield* sql
                .unsafe(
                  `UPDATE inbox_entries
                      SET consumed_at = COALESCE(consumed_at, ?)
                    WHERE workspace_id = ? AND entry_key = ?`,
                  [cancelledAt, workspaceId, key],
                )
                .pipe(Effect.mapError(fail("cancel-pending-domain-inbox-sql")));
            }
          }
          return rows.length;
        }),

      cancelPendingDomainForExecution: ({
        executionId,
        cancelledAt,
        cancelledBy,
        cancellationReason,
      }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{
              readonly approval_id: string;
              readonly route_kind: string;
              readonly workspace_id: string | null;
              readonly revision: number;
            }>(
              `UPDATE action_approvals
                  SET state = 'Cancelled',
                      revision = revision + 1,
                      cancelled_at = ?,
                      cancelled_by = ?,
                      cancellation_reason = ?
                WHERE execution_id = ?
                  AND (route_kind = 'Domain' OR (route_kind = 'Control' AND action_digest LIKE 'git-receive-pack:%'))
                  AND state = 'Pending'
                RETURNING approval_id, route_kind, workspace_id, revision`,
              [cancelledAt, cancelledBy, cancellationReason, executionId],
            )
            .pipe(Effect.mapError(fail("cancel-pending-domain-execution")));
          for (const item of rows) {
            if (item.workspace_id === null) continue;
            const priorRevision = Number(item.revision) - 1;
            const routeKind = isRouteKind(item.route_kind)
              ? item.route_kind
              : "Domain";
            const key = inboxKeyFor(routeKind, item.approval_id, priorRevision);
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .markConsumed(item.workspace_id as WorkspaceId, key)
                .pipe(
                  Effect.mapError(fail("cancel-pending-domain-exec-inbox")),
                );
            } else {
              yield* sql
                .unsafe(
                  `UPDATE inbox_entries
                      SET consumed_at = COALESCE(consumed_at, ?)
                    WHERE workspace_id = ? AND entry_key = ?`,
                  [cancelledAt, item.workspace_id, key],
                )
                .pipe(
                  Effect.mapError(fail("cancel-pending-domain-exec-inbox-sql")),
                );
            }
          }
          return rows.length;
        }),

      expirePendingDomain: ({ approvalId, expectedRevision, expiredAt }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{
              readonly approval_id: string;
              readonly workspace_id: string | null;
            }>(
              `UPDATE action_approvals
                  SET state = 'Expired',
                      revision = revision + 1
                WHERE approval_id = ?
                  AND route_kind = 'Domain'
                  AND revision = ?
                  AND state = 'Pending'
                RETURNING approval_id, workspace_id`,
              [approvalId, expectedRevision],
            )
            .pipe(Effect.mapError(fail("expire-pending-domain")));
          const item = rows[0];
          if (item === undefined) return false;
          if (item.workspace_id !== null) {
            const key = inboxKeyFor(
              "Domain",
              item.approval_id,
              expectedRevision,
            );
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .markConsumed(item.workspace_id as WorkspaceId, key)
                .pipe(Effect.mapError(fail("expire-pending-domain-inbox")));
            } else {
              yield* sql
                .unsafe(
                  `UPDATE inbox_entries
                      SET consumed_at = COALESCE(consumed_at, ?)
                    WHERE workspace_id = ? AND entry_key = ?`,
                  [expiredAt, item.workspace_id, key],
                )
                .pipe(Effect.mapError(fail("expire-pending-domain-inbox-sql")));
            }
          }
          return true;
        }),

      expirePendingApproval: ({ approvalId, expectedRevision, expiredAt }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{
              readonly approval_id: string;
              readonly route_kind: string;
              readonly workspace_id: string | null;
            }>(
              `UPDATE action_approvals
                  SET state = 'Expired',
                      revision = revision + 1
                WHERE approval_id = ?
                  AND revision = ?
                  AND state = 'Pending'
                RETURNING approval_id, route_kind, workspace_id`,
              [approvalId, expectedRevision],
            )
            .pipe(Effect.mapError(fail("expire-pending-approval")));
          const item = rows[0];
          if (item === undefined) return false;
          if (item.workspace_id !== null) {
            const routeKind = isRouteKind(item.route_kind)
              ? item.route_kind
              : "Control";
            const key = inboxKeyFor(
              routeKind,
              item.approval_id,
              expectedRevision,
            );
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .markConsumed(item.workspace_id as WorkspaceId, key)
                .pipe(Effect.mapError(fail("expire-pending-approval-inbox")));
            } else {
              yield* sql
                .unsafe(
                  `UPDATE inbox_entries
                      SET consumed_at = COALESCE(consumed_at, ?)
                    WHERE workspace_id = ? AND entry_key = ?`,
                  [expiredAt, item.workspace_id, key],
                )
                .pipe(
                  Effect.mapError(fail("expire-pending-approval-inbox-sql")),
                );
            }
          }
          return true;
        }),

      cancelAllPendingDomain: ({
        cancelledAt,
        cancelledBy,
        cancellationReason,
      }) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* sql
            .unsafe<{
              readonly approval_id: string;
              readonly route_kind: string;
              readonly workspace_id: string | null;
              readonly revision: number;
            }>(
              `UPDATE action_approvals
                  SET state = 'Cancelled',
                      revision = revision + 1,
                      cancelled_at = ?,
                      cancelled_by = ?,
                      cancellation_reason = ?
                WHERE (route_kind = 'Domain' OR (route_kind = 'Control' AND action_digest LIKE 'git-receive-pack:%'))
                  AND state = 'Pending'
                RETURNING approval_id, route_kind, workspace_id, revision`,
              [cancelledAt, cancelledBy, cancellationReason],
            )
            .pipe(Effect.mapError(fail("cancel-all-pending-domain")));
          for (const item of rows) {
            if (item.workspace_id === null) continue;
            const priorRevision = Number(item.revision) - 1;
            const routeKind = isRouteKind(item.route_kind)
              ? item.route_kind
              : "Domain";
            const key = inboxKeyFor(routeKind, item.approval_id, priorRevision);
            if (Option.isSome(inboxOption)) {
              yield* inboxOption.value
                .markConsumed(item.workspace_id as WorkspaceId, key)
                .pipe(Effect.mapError(fail("cancel-all-pending-domain-inbox")));
            } else {
              yield* sql
                .unsafe(
                  `UPDATE inbox_entries
                      SET consumed_at = COALESCE(consumed_at, ?)
                    WHERE workspace_id = ? AND entry_key = ?`,
                  [cancelledAt, item.workspace_id, key],
                )
                .pipe(
                  Effect.mapError(fail("cancel-all-pending-domain-inbox-sql")),
                );
            }
          }
          return rows.length;
        }),
    });
  }),
);
