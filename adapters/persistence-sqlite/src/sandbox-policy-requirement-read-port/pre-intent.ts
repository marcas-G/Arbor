import {
  decodeCanonicalExecutionEpisodeBinding,
  type ExecutionId,
  encodeExecutionEpisodeBinding,
  isIsoTimestamp,
  type ProjectId,
  ProviderTurnId,
  parse,
  Sha256,
  type WorkspaceId,
} from "@arbor/domain";
import {
  type SandboxPolicyPreIntentRequirementV1,
  type SandboxPolicyRequirementReadPortService,
  sha256Hex,
  type ToolObservationEvidenceStoreError,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  persistenceCorruption,
  repositoryFailure,
} from "../repository-error.js";
import { withSerializedSqliteRead } from "../transaction.js";

export const REPOSITORY = "ToolObservationEvidenceStore" as const;
export const OPERATION = "sandbox-policy-requirement-read";

export type SqlRunner = <A>(
  effect: Effect.Effect<A, SqlError>,
) => Effect.Effect<A, ToolObservationEvidenceStoreError>;

export const failCorrupt = (reason: string) =>
  Effect.fail<ToolObservationEvidenceStoreError>(
    persistenceCorruption(REPOSITORY, OPERATION, reason),
  );

export const findPreIntentRequirementImpl = (
  sql: SqlClient,
  run: SqlRunner,
  readOpenVerifierProjection: () => Effect.Effect<
    string,
    ToolObservationEvidenceStoreError
  >,
  input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly executionId: ExecutionId;
  },
) =>
  withSerializedSqliteRead(
    sql,
    Effect.gen(function* () {
      const verifierProjection = yield* readOpenVerifierProjection();
      interface PreIntentRow {
        readonly project_id: string;
        readonly workspace_id: string;
        readonly execution_id: string;
        readonly episode_revision: number;
        readonly episode_json: string | null;
        readonly provider_turn_id: string;
        readonly logical_step_no: number;
        readonly repair_attempt: number;
        readonly next_action_index: number;
        readonly action_index: number;
        readonly logical_action_id: string;
        readonly call_ref: string;
        readonly action_route_kind: string;
        readonly action_kind: string;
        readonly input_hash: string;
        readonly action_state: string;
        readonly action_revision: number;
        readonly approval_id: string | null;
        readonly approval_route_kind: string | null;
        readonly approval_action_index: number | null;
        readonly approval_logical_action_id: string | null;
        readonly approval_call_ref: string | null;
        readonly approval_state: string | null;
        readonly approval_revision: number | null;
        readonly approval_expires_at: string | null;
        readonly approval_consumed_by: string | null;
        readonly approval_tool_invocation_id: string | null;
        readonly approval_tool_name: string | null;
        readonly approval_tool_version: string | null;
        readonly approval_arguments_json: string | null;
        readonly approval_binding_proven: number | null;
        readonly matching_approval_count: number;
        readonly invocation_exists: number;
        readonly is_open_verifier_execution: number;
      }
      const approvalJoinCondition = (alias: string) => `(
        (
          a.route_kind = 'Executable'
          AND a.action_kind = 'shell'
          AND ${alias}.action_index = a.action_index
          AND ${alias}.logical_action_id = a.logical_action_id
          AND ${alias}.call_ref = a.call_ref
        )
        OR (
          a.route_kind = 'Control'
          AND a.action_kind = 'dispatch_executor'
          AND ${alias}.stable_action_id = 'shell'
          AND ${alias}.action_index >= 1000
          AND (${alias}.action_index / 1000) - 1 = a.action_index
          AND instr(${alias}.logical_action_id, ':ex:') > 1
          AND substr(${alias}.logical_action_id, 1, instr(${alias}.logical_action_id, ':ex:') - 1) = a.logical_action_id
          AND instr(${alias}.call_ref, ':ex:') > 1
          AND substr(${alias}.call_ref, 1, instr(${alias}.call_ref, ':ex:') - 1) = a.call_ref
        )
      )`;
      const rows = yield* run(
        sql.unsafe<PreIntentRow>(
          `SELECT e.project_id, e.workspace_id, e.execution_id,
                e.episode_revision, es.episode_json,
                s.provider_turn_id, s.logical_step_no,
                s.repair_attempt, s.next_action_index,
                a.action_index, a.logical_action_id, a.call_ref,
                a.route_kind AS action_route_kind,
                a.action_kind, a.input_hash, a.state AS action_state,
                a.revision AS action_revision,
                aa.approval_id, aa.route_kind AS approval_route_kind,
                aa.action_index AS approval_action_index,
                aa.logical_action_id AS approval_logical_action_id,
                aa.call_ref AS approval_call_ref,
                aa.state AS approval_state, aa.revision AS approval_revision,
                aa.expires_at AS approval_expires_at,
                aa.consumed_by AS approval_consumed_by,
                aa.tool_invocation_id AS approval_tool_invocation_id,
                aa.stable_action_id AS approval_tool_name,
                aa.action_version AS approval_tool_version,
                aa.arguments_json AS approval_arguments_json,
                aa.binding_proven AS approval_binding_proven,
                (SELECT COUNT(*) FROM action_approvals ax
                  WHERE ax.route_kind = 'Executable'
                    AND ax.execution_id = e.execution_id
                    AND ax.logical_step_no = s.logical_step_no
                    AND ax.repair_attempt = s.repair_attempt
                    AND ${approvalJoinCondition("ax")}) AS matching_approval_count,
                CASE WHEN aa.tool_invocation_id IS NOT NULL AND EXISTS(
                  SELECT 1 FROM tool_invocations ti
                   WHERE ti.invocation_id = aa.tool_invocation_id
                ) THEN 1 ELSE 0 END AS invocation_exists,
                ${verifierProjection}
           FROM executions e
           JOIN agent_execution_state es ON es.execution_id = e.execution_id
           JOIN agent_loop_steps s ON s.execution_id = e.execution_id
           JOIN agent_loop_step_actions a
             ON a.execution_id = s.execution_id
            AND a.logical_step_no = s.logical_step_no
            AND a.repair_attempt = s.repair_attempt
            AND a.action_index = s.next_action_index
           LEFT JOIN action_approvals aa
             ON aa.route_kind = 'Executable'
            AND aa.execution_id = e.execution_id
            AND aa.project_id = e.project_id
            AND aa.workspace_id = e.workspace_id
            AND aa.logical_step_no = a.logical_step_no
            AND aa.repair_attempt = a.repair_attempt
            AND ${approvalJoinCondition("aa")}
          WHERE e.execution_id = ? AND e.project_id = ?
            AND e.workspace_id = ? AND e.settled_at IS NULL
            AND e.stop_requested_at IS NULL
            AND s.state = 'ActionsInProgress'
            AND a.state = 'Pending'
            AND (
              (a.route_kind = 'Executable' AND a.action_kind = 'shell')
              OR (a.route_kind = 'Control' AND a.action_kind = 'dispatch_executor')
            )
          ORDER BY aa.approval_id`,
          [input.executionId, input.projectId, input.workspaceId],
        ),
      );
      if (rows.length === 0) return Option.none();
      if (rows.length !== 1) {
        return yield* failCorrupt(
          "multiple or ambiguous active pre-intent P3 actions were found",
        );
      }
      const row = rows[0];
      if (row === undefined)
        return yield* failCorrupt("source row disappeared");
      if (row.matching_approval_count > 1) {
        return yield* failCorrupt(
          "duplicate P4 approval rows match the current P3 action",
        );
      }
      if (row.matching_approval_count === 0) return Option.none();
      if (row.approval_id === null) return Option.none();
      if (
        row.approval_state !== "Pending" ||
        row.approval_consumed_by !== null
      ) {
        return Option.none();
      }
      const isWarmExecutorParent =
        row.action_route_kind === "Control" &&
        row.action_kind === "dispatch_executor";
      if (
        row.approval_route_kind !== "Executable" ||
        row.approval_binding_proven !== 1 ||
        row.approval_revision === null ||
        !Number.isSafeInteger(row.approval_revision) ||
        row.approval_revision < 0 ||
        row.approval_action_index === null ||
        row.approval_logical_action_id === null ||
        row.approval_call_ref === null ||
        row.approval_tool_invocation_id === null ||
        row.approval_tool_name !== "shell" ||
        (!isWarmExecutorParent && row.approval_tool_name !== row.action_kind) ||
        row.approval_tool_version === null ||
        row.approval_tool_version.length === 0 ||
        row.approval_arguments_json === null ||
        (!isWarmExecutorParent &&
          sha256Hex(row.approval_arguments_json) !== row.input_hash) ||
        row.invocation_exists !== 0
      ) {
        return yield* failCorrupt(
          "pre-intent P4 approval does not prove the exact Pending P3 action",
        );
      }
      const episodeBinding =
        row.episode_json === null
          ? undefined
          : decodeCanonicalExecutionEpisodeBinding(row.episode_json);
      if (
        episodeBinding === undefined &&
        row.is_open_verifier_execution === 1
      ) {
        return Option.none();
      }
      let providerTurnId: ProviderTurnId;
      let inputHash: Sha256;
      try {
        providerTurnId = parse(ProviderTurnId)(row.provider_turn_id);
        inputHash = parse(Sha256)(
          isWarmExecutorParent
            ? sha256Hex(row.approval_arguments_json)
            : row.input_hash,
        );
      } catch {
        return yield* failCorrupt(
          "pre-intent P3 source contains malformed ProviderTurn or input hash",
        );
      }
      if (
        episodeBinding === undefined ||
        row.project_id !== input.projectId ||
        row.workspace_id !== input.workspaceId ||
        row.execution_id !== input.executionId ||
        !Number.isSafeInteger(row.episode_revision) ||
        row.episode_revision < 0 ||
        !Number.isSafeInteger(row.logical_step_no) ||
        row.logical_step_no < 0 ||
        !Number.isSafeInteger(row.repair_attempt) ||
        row.repair_attempt < 0 ||
        !Number.isSafeInteger(row.next_action_index) ||
        row.next_action_index < 0 ||
        row.action_index !== row.next_action_index ||
        !Number.isSafeInteger(row.action_revision) ||
        row.action_revision < 0 ||
        row.action_state !== "Pending" ||
        (!isWarmExecutorParent &&
          (row.action_route_kind !== "Executable" ||
            row.action_kind !== "shell")) ||
        row.approval_expires_at === null ||
        !isIsoTimestamp(row.approval_expires_at)
      ) {
        return yield* failCorrupt(
          "pre-intent P3/P4 identity or revision is malformed or inconsistent",
        );
      }
      return Option.some({
        _tag: "SandboxPolicyPreIntentRequirementV1" as const,
        version: 1 as const,
        projectId: row.project_id as ProjectId,
        workspaceId: row.workspace_id as WorkspaceId,
        executionId: row.execution_id as ExecutionId,
        episodeBinding,
        expectedEpisodeRevision: row.episode_revision,
        providerTurnId,
        logicalStepNo: row.logical_step_no,
        repairAttempt: row.repair_attempt,
        logicalActionId: row.approval_logical_action_id,
        actionIndex: row.approval_action_index,
        callRef: row.approval_call_ref,
        actionRevision: row.action_revision,
        inputHash,
        toolName: row.approval_tool_name,
        toolVersion: row.approval_tool_version,
        approvalId: row.approval_id,
        approvalState: "Pending" as const,
        approvalRevision: row.approval_revision,
        approvalConsumedBy: null,
        approvalExpiresAt: row.approval_expires_at,
      } satisfies SandboxPolicyPreIntentRequirementV1);
    }),
  ).pipe(
    Effect.catchTag("TransactionOperationalFailure", (cause) =>
      Effect.fail(repositoryFailure(REPOSITORY, OPERATION)(cause)),
    ),
  );

export const comparePreIntentSourceImpl =
  (
    sql: SqlClient,
    run: SqlRunner,
  ): SandboxPolicyRequirementReadPortService["comparePreIntentSource"] =>
  ({ expected, trustedNow }) =>
    withSerializedSqliteRead(
      sql,
      Effect.gen(function* () {
        interface ActionSourceRow {
          readonly project_id: string;
          readonly workspace_id: string;
          readonly episode_revision: number;
          readonly episode_json: string | null;
          readonly action_index: number;
          readonly logical_action_id: string;
          readonly call_ref: string;
          readonly route_kind: string;
          readonly action_kind: string;
          readonly input_hash: string;
          readonly state: string;
          readonly revision: number;
          readonly step_provider_turn_id: string;
          readonly step_logical_step_no: number;
          readonly step_repair_attempt: number;
          readonly step_state: string;
          readonly next_action_index: number;
          readonly settled_at: string | null;
          readonly stop_requested_at: string | null;
        }
        const exLogicalIdx = expected.logicalActionId.indexOf(":ex:");
        const exCallIdx = expected.callRef.indexOf(":ex:");
        const isWarmExecutorChild =
          expected.actionIndex >= 1000 && exLogicalIdx > 0 && exCallIdx > 0;
        const stepActionIndex = isWarmExecutorChild
          ? Math.floor(expected.actionIndex / 1000) - 1
          : expected.actionIndex;
        const stepLogicalActionId = isWarmExecutorChild
          ? expected.logicalActionId.slice(0, exLogicalIdx)
          : expected.logicalActionId;
        const stepCallRef = isWarmExecutorChild
          ? expected.callRef.slice(0, exCallIdx)
          : expected.callRef;
        const actionRows = yield* run(
          sql.unsafe<ActionSourceRow>(
            `SELECT e.project_id, e.workspace_id, e.episode_revision,
                  es.episode_json,
                  a.action_index, a.logical_action_id, a.call_ref,
                  a.route_kind, a.action_kind, a.input_hash,
                  a.state, a.revision,
                  s.provider_turn_id AS step_provider_turn_id,
                  s.logical_step_no AS step_logical_step_no,
                  s.repair_attempt AS step_repair_attempt,
                  s.state AS step_state,
                  s.next_action_index,
                  e.settled_at, e.stop_requested_at
             FROM executions e
             JOIN agent_execution_state es
               ON es.execution_id = e.execution_id
             JOIN agent_loop_steps s
               ON s.execution_id = e.execution_id
              AND s.logical_step_no = ? AND s.repair_attempt = ?
             JOIN agent_loop_step_actions a
               ON a.execution_id = s.execution_id
              AND a.logical_step_no = s.logical_step_no
              AND a.repair_attempt = s.repair_attempt
              AND a.action_index = ?
            WHERE e.execution_id = ?`,
            [
              expected.logicalStepNo,
              expected.repairAttempt,
              stepActionIndex,
              expected.executionId,
            ],
          ),
        );
        if (actionRows.length === 0) return "ActionRevision";
        if (actionRows.length !== 1) {
          return yield* failCorrupt(
            "duplicate P3 Action rows match the pre-intent source proof",
          );
        }
        const action = actionRows[0];
        if (action === undefined) {
          return yield* failCorrupt("P3 Action source row disappeared");
        }
        const episodeBinding =
          action.episode_json === null
            ? undefined
            : decodeCanonicalExecutionEpisodeBinding(action.episode_json);
        if (episodeBinding === undefined) {
          return yield* failCorrupt(
            "P3 Action source has a malformed EpisodeBinding",
          );
        }
        const actionRouteAndKindMatch = isWarmExecutorChild
          ? action.route_kind === "Control" &&
            action.action_kind === "dispatch_executor"
          : action.route_kind === "Executable" &&
            action.action_kind === expected.toolName &&
            action.input_hash === expected.inputHash;
        if (
          action.project_id !== expected.projectId ||
          action.workspace_id !== expected.workspaceId ||
          action.episode_revision !== expected.expectedEpisodeRevision ||
          encodeExecutionEpisodeBinding(episodeBinding) !==
            encodeExecutionEpisodeBinding(expected.episodeBinding) ||
          action.action_index !== stepActionIndex ||
          action.logical_action_id !== stepLogicalActionId ||
          action.call_ref !== stepCallRef ||
          !actionRouteAndKindMatch ||
          action.revision !== expected.actionRevision ||
          action.state !== "Pending" ||
          action.step_provider_turn_id !== expected.providerTurnId ||
          action.step_logical_step_no !== expected.logicalStepNo ||
          action.step_repair_attempt !== expected.repairAttempt ||
          action.step_state !== "ActionsInProgress" ||
          action.next_action_index !== stepActionIndex ||
          action.settled_at !== null ||
          action.stop_requested_at !== null
        ) {
          return "ActionRevision";
        }

        interface ApprovalSourceRow {
          readonly approval_id: string;
          readonly route_kind: string;
          readonly project_id: string | null;
          readonly workspace_id: string | null;
          readonly execution_id: string | null;
          readonly logical_step_no: number | null;
          readonly repair_attempt: number | null;
          readonly action_index: number | null;
          readonly logical_action_id: string | null;
          readonly call_ref: string | null;
          readonly tool_invocation_id: string | null;
          readonly stable_action_id: string;
          readonly action_version: string;
          readonly arguments_json: string;
          readonly state: string;
          readonly revision: number;
          readonly expires_at: string;
          readonly consumed_by: string | null;
          readonly binding_proven: number;
          readonly invocation_exists: number;
        }
        const approvalRows = yield* run(
          sql.unsafe<ApprovalSourceRow>(
            `SELECT aa.approval_id, aa.route_kind, aa.project_id,
                  aa.workspace_id, aa.execution_id, aa.logical_step_no,
                  aa.repair_attempt, aa.action_index,
                  aa.logical_action_id, aa.call_ref,
                  aa.tool_invocation_id, aa.stable_action_id,
                  aa.action_version, aa.arguments_json, aa.state, aa.revision,
                  aa.expires_at, aa.consumed_by, aa.binding_proven,
                  CASE WHEN aa.tool_invocation_id IS NOT NULL AND EXISTS(
                    SELECT 1 FROM tool_invocations ti
                     WHERE ti.invocation_id = aa.tool_invocation_id
                  ) THEN 1 ELSE 0 END AS invocation_exists
             FROM action_approvals aa
            WHERE aa.approval_id = ?`,
            [expected.approvalId],
          ),
        );
        if (approvalRows.length === 0) return "ExecutableApprovalRevision";
        if (approvalRows.length !== 1) {
          return yield* failCorrupt(
            "duplicate P4 Executable approval ids match the pre-intent source proof",
          );
        }
        const approval = approvalRows[0];
        if (approval === undefined) {
          return yield* failCorrupt("P4 approval source row disappeared");
        }
        if (
          approval.binding_proven !== 1 ||
          approval.tool_invocation_id === null ||
          !isIsoTimestamp(approval.expires_at)
        ) {
          return yield* failCorrupt(
            "P4 approval source is malformed or has an unexpected P4 intent",
          );
        }
        if (
          approval.route_kind !== "Executable" ||
          approval.project_id !== expected.projectId ||
          approval.workspace_id !== expected.workspaceId ||
          approval.execution_id !== expected.executionId ||
          approval.logical_step_no !== expected.logicalStepNo ||
          approval.repair_attempt !== expected.repairAttempt ||
          approval.action_index !== expected.actionIndex ||
          approval.logical_action_id !== expected.logicalActionId ||
          approval.call_ref !== expected.callRef ||
          approval.stable_action_id !== expected.toolName ||
          approval.action_version !== expected.toolVersion ||
          sha256Hex(approval.arguments_json) !== expected.inputHash ||
          approval.state !== expected.approvalState ||
          approval.revision !== expected.approvalRevision ||
          approval.consumed_by !== expected.approvalConsumedBy ||
          approval.expires_at !== expected.approvalExpiresAt ||
          !isIsoTimestamp(trustedNow) ||
          Date.parse(approval.expires_at) <= Date.parse(trustedNow)
        ) {
          return "ExecutableApprovalRevision";
        }
        if (approval.invocation_exists !== 0) {
          return yield* failCorrupt(
            "an intent exists while its exact Executable approval remains Pending",
          );
        }
        return undefined;
      }),
    ).pipe(
      Effect.catchTag("TransactionOperationalFailure", (cause) =>
        Effect.fail(repositoryFailure(REPOSITORY, OPERATION)(cause)),
      ),
    );
