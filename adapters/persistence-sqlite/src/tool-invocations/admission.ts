import type { ExecutionId } from "@arbor/domain";
import {
  invocationAuthoritySourceRevisionOf,
  type ToolInvocationStoreService,
  TransactionScope,
} from "@arbor/ports";
import { Effect } from "effect";
import { persistenceCorruption } from "../repository-error.js";
import {
  type ApprovalRow,
  type InvocationRow,
  requireExecutionFence,
  type ToolInvocationSqlContext,
  toRecord,
} from "./shared.js";

export const createAdmissionOperation = (
  ctx: ToolInvocationSqlContext,
): ToolInvocationStoreService["admitEffect"] => {
  const { sql, run, hasUnifiedLedger, checkFenceAndStop } = ctx;

  return (invocationId, currentAuthority, now, executionFence) =>
    Effect.gen(function* () {
      yield* TransactionScope;
      yield* requireExecutionFence(executionFence, "admit-effect");
      const rows = yield* run(
        sql.unsafe<InvocationRow>(
          "SELECT * FROM tool_invocations WHERE invocation_id = ?",
          [invocationId],
        ),
      );
      const row = rows[0];
      if (row === undefined) {
        return yield* Effect.fail(
          persistenceCorruption(
            "ToolInvocationStore",
            "admit-effect",
            "cannot admit an effect without a durable ToolInvocation intent",
          ),
        );
      }
      const gate = yield* checkFenceAndStop(
        row.execution_id as ExecutionId,
        executionFence,
        now,
      );
      if (gate === "ExecutionStopping") {
        return { _tag: "ExecutionStopping" } as const;
      }
      const record = toRecord(row);
      const alreadyAdmitted = record.effectAdmissionState === "MayHaveStarted";
      if (record.settlement !== null) {
        return yield* Effect.fail(
          persistenceCorruption(
            "ToolInvocationStore",
            "admit-effect",
            "terminal ToolInvocation cannot enter effect admission",
          ),
        );
      }
      if (record.effectAdmissionState !== "NotAdmitted" && !alreadyAdmitted) {
        return yield* Effect.fail(
          persistenceCorruption(
            "ToolInvocationStore",
            "admit-effect",
            "LegacyUnknown invocation cannot enter effect admission",
          ),
        );
      }
      if (
        executionFence !== undefined &&
        currentAuthority.sourceRevision === undefined
      ) {
        return {
          _tag: "Denied",
          reasonCode: "InvocationAuthorityDenied",
        } as const;
      }
      const authorityMatches =
        currentAuthority.executionId === record.executionId &&
        currentAuthority.workspaceId === record.workspaceId &&
        currentAuthority.toolName === record.toolName &&
        currentAuthority.toolVersion === record.toolVersion &&
        currentAuthority.expiresAt > now &&
        record.resolvedRegions.every((region) =>
          currentAuthority.resourceSpaceIds.includes(region.resourceSpaceId),
        );
      if (!authorityMatches) {
        return {
          _tag: "Denied",
          reasonCode: "InvocationAuthorityDenied",
        } as const;
      }
      if (currentAuthority.workspaceSandboxSources !== undefined) {
        const sources = currentAuthority.workspaceSandboxSources;
        if (
          !sources.some((source) => source.workspaceId === record.workspaceId)
        ) {
          return {
            _tag: "Denied",
            reasonCode: "InvocationAuthorityDenied",
          } as const;
        }
        // Heads are immutable. Reading the current head and its scope in
        // this admission transaction closes revocation/reparenting races
        // after resolver and process-policy materialization have returned.
        for (const source of sources) {
          const sourceRows = yield* run(
            sql.unsafe<{
              readonly parent_workspace_id: string | null;
              readonly lifecycle: string;
              readonly resource_boundary_revision: number;
              readonly workspace_policy_revision: number;
              readonly authorization_revision: number | null;
            }>(
              `SELECT w.parent_workspace_id, w.lifecycle,
              w.resource_boundary_revision, w.workspace_policy_revision,
              (SELECT MAX(a.authorization_revision) FROM workspace_sandbox_authorizations a
                WHERE a.project_id = w.project_id AND a.workspace_id = w.workspace_id) AS authorization_revision
              FROM workspaces w WHERE w.workspace_id = ?
                AND w.project_id = (SELECT project_id FROM workspaces WHERE workspace_id = ?)`,
              [source.workspaceId, record.workspaceId],
            ),
          );
          const current = sourceRows[0];
          if (
            current === undefined ||
            current.parent_workspace_id !== source.parentWorkspaceId ||
            current.lifecycle !== source.lifecycle ||
            Number(current.resource_boundary_revision) !==
              source.resourceBoundaryRevision ||
            Number(current.workspace_policy_revision) !==
              source.workspacePolicyRevision ||
            (current.authorization_revision === null
              ? null
              : Number(current.authorization_revision)) !==
              source.authorizationRevision
          ) {
            return {
              _tag: "Denied",
              reasonCode: "InvocationAuthorityDenied",
            } as const;
          }
        }
      }
      if (currentAuthority.sourceRevision !== undefined) {
        const workspaceRows = yield* run(
          sql.unsafe<{
            readonly project_id: string;
            readonly workspace_policy_revision: number;
          }>(
            `SELECT project_id, workspace_policy_revision
               FROM workspaces WHERE workspace_id = ?`,
            [record.workspaceId],
          ),
        );
        const workspace = workspaceRows[0];
        if (workspace === undefined) {
          return {
            _tag: "Denied",
            reasonCode: "InvocationAuthorityDenied",
          } as const;
        }
        const grantRows = yield* run(
          sql.unsafe<{
            readonly permission_grant_id: string;
            readonly revision: number | null;
          }>(
            `SELECT permission_grant_id, revision
               FROM permission_grants
              WHERE project_id = ? AND state = 'Active'
              ORDER BY permission_grant_id`,
            [workspace.project_id],
          ),
        );
        const verifierRows = yield* run(
          sql.unsafe<{ readonly verification_id: string }>(
            `SELECT v.verification_id
               FROM verification_executions ve
               JOIN verifications v
                 ON v.verification_id = ve.verification_id
              WHERE ve.execution_id = ?
              ORDER BY ve.bound_at, v.verification_id
              LIMIT 1`,
            [record.executionId],
          ),
        );
        const currentSourceRevision = invocationAuthoritySourceRevisionOf({
          workspacePolicyRevision: Number(workspace.workspace_policy_revision),
          activeGrants: grantRows.map((grant) => ({
            permissionGrantId: grant.permission_grant_id,
            revision: grant.revision === null ? null : Number(grant.revision),
          })),
          verifierId: verifierRows[0]?.verification_id ?? null,
        });
        if (currentSourceRevision !== currentAuthority.sourceRevision) {
          return {
            _tag: "Denied",
            reasonCode: "InvocationAuthorityDenied",
          } as const;
        }
      }
      if (record.approvalId !== null) {
        const unified = yield* hasUnifiedLedger;
        const approvalRows = yield* run(
          sql.unsafe<ApprovalRow>(
            unified
              ? `SELECT approval_id, stable_action_id AS tool_name,
                        action_version AS tool_version, action_digest,
                        target_resource_space_ids_json,
                        control_basis_digest, expires_at, consumed_by
                   FROM action_approvals
                  WHERE approval_id = ? AND route_kind = 'Executable'`
              : "SELECT * FROM invocation_approvals WHERE approval_id = ?",
            [record.approvalId],
          ),
        );
        const approval = approvalRows[0];
        if (approval === undefined) {
          return {
            _tag: "Denied",
            reasonCode: "ApprovalNoLongerAuthorized",
          } as const;
        }
        if (approval.consumed_by !== invocationId) {
          return {
            _tag: "Denied",
            reasonCode: "ApprovalNoLongerAuthorized",
          } as const;
        }
        if (approval.expires_at <= now) {
          return {
            _tag: "Denied",
            reasonCode: "ApprovalNoLongerAuthorized",
          } as const;
        }
        if (
          approval.tool_name !== record.toolName ||
          approval.tool_version !== record.toolVersion ||
          approval.control_basis_digest !== currentAuthority.controlBasisDigest
        ) {
          return {
            _tag: "Denied",
            reasonCode: "ApprovalNoLongerAuthorized",
          } as const;
        }
      }
      // A retry/reconciliation admission must revalidate current authority,
      // resource coverage and approval even when the invocation's original
      // effect marker is already MayHaveStarted.
      if (alreadyAdmitted) return { _tag: "Admitted" } as const;
      const updated = yield* run(
        sql.unsafe(
          `UPDATE tool_invocations
              SET effect_admission_state = 'MayHaveStarted'
            WHERE invocation_id = ? AND settled_at IS NULL
              AND effect_admission_state = 'NotAdmitted'
            RETURNING invocation_id`,
          [invocationId],
        ),
      );
      return updated.length > 0
        ? ({ _tag: "Admitted" } as const)
        : yield* Effect.fail(
            persistenceCorruption(
              "ToolInvocationStore",
              "admit-effect",
              "effect-admission compare-and-set did not apply",
            ),
          );
    });
};
