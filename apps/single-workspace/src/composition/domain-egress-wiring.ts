import { resolveCurrentWorkspaceSandboxAuthorization } from "@arbor/application";
import {
  ExecutionId,
  evaluateControlledNetworkDomain,
  type NetworkPolicyV1,
  ProjectId,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type {
  ActionApprovalStoreService,
  TransactionPortService,
  WorkspacePermissionStoreService,
  WorkspaceRepositoryService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect } from "effect";
import type { SqlClient as SqlClientService } from "effect/unstable/sql/SqlClient";
import {
  createDomainEgressCoordinator,
  type DomainEgressAuthorizationOutcome,
  type DomainEgressCoordinator,
} from "../transport/domain-egress-coordinator.js";
import {
  createGitReceivePackCoordinator,
  type GitReceivePackAuthorizationOutcome,
  type GitReceivePackCoordinator,
} from "../transport/git-receive-pack-coordinator.js";

export interface DomainEgressRuntimeWiring {
  readonly bindCoordinator: (deps: {
    readonly tx: TransactionPortService;
    readonly actionApprovals: Pick<
      ActionApprovalStoreService,
      | "findById"
      | "putPendingDomain"
      | "putPendingGitPush"
      | "expirePendingDomain"
      | "expirePendingApproval"
      | "cancelAllPendingDomain"
    >;
    readonly workspacePermissions: Pick<
      WorkspacePermissionStoreService,
      "getMode" | "listRules"
    >;
    readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
    readonly authorizations?: WorkspaceSandboxAuthorizationStoreService;
    readonly sql?: SqlClientService;
  }) => DomainEgressCoordinator;
  readonly authorizeProxyConnect: (input: {
    readonly executionId?: ExecutionId | undefined;
    readonly networkPolicy: NetworkPolicyV1;
    readonly isVerificationCopy?: boolean | undefined;
    readonly hostname: string;
    readonly port: 443;
    readonly signal: AbortSignal;
    readonly sql?: SqlClientService | undefined;
  }) => Promise<DomainEgressAuthorizationOutcome>;
  readonly authorizeGitReceivePack: (input: {
    readonly executionId?: ExecutionId | undefined;
    readonly isVerificationCopy?: boolean | undefined;
    readonly host: string;
    readonly repoPath: string;
    readonly targetRepo: string;
    readonly phase: "refs" | "pack";
    readonly signal: AbortSignal;
    readonly sql?: SqlClientService | undefined;
  }) => Promise<GitReceivePackAuthorizationOutcome>;
  readonly authorizeFetchDomain: (input: {
    readonly projectId: string;
    readonly workspaceId: string;
    readonly executionId: string;
    readonly url: URL;
    readonly signal: AbortSignal;
  }) => Promise<DomainEgressAuthorizationOutcome>;
  readonly authorizeWorkspaceDomain: (input: {
    readonly workspaceId: string;
    readonly hostname: string;
    readonly port: number;
    readonly networkPolicy: NetworkPolicyV1;
    readonly signal: AbortSignal;
  }) => Promise<DomainEgressAuthorizationOutcome>;
  readonly notifyResolved: (approvalId: string) => void;
  readonly close: () => Promise<void>;
}

const resolveExecutionProjectAndWorkspace = async (
  sql: SqlClientService | undefined,
  executionId: ExecutionId | undefined,
): Promise<{
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
} | null> => {
  if (sql === undefined || executionId === undefined) return null;
  try {
    const rows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{
          readonly project_id: string;
          readonly workspace_id: string;
        }>(
          "SELECT project_id, workspace_id FROM executions WHERE execution_id = ? LIMIT 1",
          [String(executionId)],
        ),
      ),
    );
    const row = rows[0];
    if (
      typeof row?.project_id !== "string" ||
      typeof row?.workspace_id !== "string"
    ) {
      return null;
    }
    return {
      projectId: parse(ProjectId)(row.project_id),
      workspaceId: parse(WorkspaceId)(row.workspace_id),
    };
  } catch {
    return null;
  }
};

const isVerifierExecution = async (
  sql: SqlClientService | undefined,
  executionId: string,
): Promise<boolean> => {
  if (sql === undefined) return false;
  try {
    const rows = await Effect.runPromise(
      withSerializedSqliteRead(
        sql,
        sql.unsafe<{ readonly n: number }>(
          "SELECT COUNT(*) AS n FROM verifications WHERE execution_id = ? LIMIT 1",
          [executionId],
        ),
      ),
    );
    return Number(rows[0]?.n ?? 0) > 0;
  } catch {
    return false;
  }
};

/**
 * Shared composition bridge so `network-proxy-broker-v2`, `fetch@1`, and
 * `ResolveApproval` share one live `DomainEgressCoordinator` without coupling
 * layer initialization order.
 */
export const createDomainEgressRuntimeWiring =
  (): DomainEgressRuntimeWiring => {
    let coordinator: DomainEgressCoordinator | undefined;
    let gitPushCoordinator: GitReceivePackCoordinator | undefined;
    let boundTx: TransactionPortService | undefined;
    let boundWorkspaces:
      | Pick<WorkspaceRepositoryService, "findById">
      | undefined;
    let boundAuthorizations:
      | WorkspaceSandboxAuthorizationStoreService
      | undefined;
    let boundSql: SqlClientService | undefined;

    return {
      bindCoordinator: (deps) => {
        boundTx = deps.tx;
        boundWorkspaces = deps.workspaces;
        boundAuthorizations = deps.authorizations;
        boundSql = deps.sql;
        coordinator ??= createDomainEgressCoordinator({
          tx: deps.tx,
          actionApprovals: deps.actionApprovals,
          workspacePermissions: deps.workspacePermissions,
        });
        gitPushCoordinator ??= createGitReceivePackCoordinator({
          tx: deps.tx,
          actionApprovals: deps.actionApprovals,
          workspacePermissions: deps.workspacePermissions,
        });
        return coordinator;
      },

      authorizeProxyConnect: async (input) => {
        const identity =
          coordinator === undefined
            ? null
            : await resolveExecutionProjectAndWorkspace(
                input.sql ?? boundSql,
                input.executionId,
              );
        if (coordinator === undefined || identity === null) {
          const decision = evaluateControlledNetworkDomain({
            hostname: input.hostname,
            networkMode: input.networkPolicy.mode,
            ledgerDestinations: input.networkPolicy.destinations,
            rememberedDomains: [],
            permissionMode: "Ask",
            isVerificationCopy: true,
          });
          return decision._tag === "Allow"
            ? { allowed: true, source: decision.source }
            : { allowed: false, reason: "sandbox/network-denied" };
        }
        return coordinator.authorize({
          projectId: identity.projectId,
          workspaceId: identity.workspaceId,
          executionId: input.executionId ?? null,
          hostname: input.hostname,
          port: input.port,
          initiator: "sandbox-proxy",
          networkPolicy: input.networkPolicy,
          isVerificationCopy: input.isVerificationCopy,
          signal: input.signal,
        });
      },

      authorizeGitReceivePack: async (input) => {
        if (input.isVerificationCopy === true) {
          return {
            allowed: false,
            reason: "sandbox/git-push-denied-in-verification",
          };
        }
        const identity =
          gitPushCoordinator === undefined
            ? null
            : await resolveExecutionProjectAndWorkspace(
                input.sql ?? boundSql,
                input.executionId,
              );
        if (gitPushCoordinator === undefined || identity === null) {
          return {
            allowed: false,
            reason: "sandbox/git-push-approval-unavailable",
          };
        }
        return gitPushCoordinator.authorize({
          projectId: identity.projectId,
          workspaceId: identity.workspaceId,
          executionId: input.executionId ?? null,
          host: input.host,
          repoPath: input.repoPath,
          targetRepo: input.targetRepo,
          phase: input.phase,
          isVerificationCopy: input.isVerificationCopy,
          signal: input.signal,
        });
      },

      authorizeFetchDomain: async (input) => {
        if (
          coordinator === undefined ||
          boundTx === undefined ||
          boundWorkspaces === undefined ||
          boundAuthorizations === undefined
        ) {
          // Legacy test compositions without WorkspaceSandboxAuthorizationStore
          // keep prior public-URL SSRF checks only.
          return { allowed: true, source: "HostNetworkEnabled" };
        }
        const projectId = parse(ProjectId)(input.projectId);
        const workspaceId = parse(WorkspaceId)(input.workspaceId);
        const executionId = parse(ExecutionId)(input.executionId);
        const now = new Date().toISOString();
        const tx = boundTx;
        const workspaces = boundWorkspaces;
        const authorizations = boundAuthorizations;
        const resolved = await Effect.runPromise(
          tx.transact(
            resolveCurrentWorkspaceSandboxAuthorization(
              { workspaces, authorizations },
              { projectId, workspaceId, now },
            ),
          ),
        ).catch(() => null);
        if (resolved === null || resolved._tag !== "Authorized") {
          return { allowed: false, reason: "sandbox/network-denied" };
        }
        const networkPolicy = resolved.authorization.networkPolicy;
        if (networkPolicy.mode === "Disabled") {
          return { allowed: false, reason: "sandbox/network-denied" };
        }
        if (
          networkPolicy.mode === "Restricted" &&
          input.url.protocol !== "https:"
        ) {
          return { allowed: false, reason: "sandbox/https-required" };
        }
        const verificationCopy = await isVerifierExecution(
          boundSql,
          input.executionId,
        );
        const port =
          input.url.port.length > 0
            ? Number.parseInt(input.url.port, 10)
            : input.url.protocol === "https:"
              ? 443
              : 80;
        return coordinator.authorize({
          projectId,
          workspaceId,
          executionId,
          hostname: input.url.hostname,
          port,
          initiator: "fetch",
          networkPolicy,
          isVerificationCopy: verificationCopy,
          signal: input.signal,
        });
      },

      authorizeWorkspaceDomain: async (input) => {
        if (input.networkPolicy.mode === "Disabled") {
          return { allowed: false, reason: "sandbox/network-denied" };
        }
        if (input.networkPolicy.mode === "Enabled") {
          return { allowed: true, source: "HostNetworkEnabled" };
        }
        if (
          coordinator === undefined ||
          boundTx === undefined ||
          boundWorkspaces === undefined
        ) {
          const decision = evaluateControlledNetworkDomain({
            hostname: input.hostname,
            networkMode: input.networkPolicy.mode,
            ledgerDestinations: input.networkPolicy.destinations,
            rememberedDomains: [],
            permissionMode: "Ask",
            isVerificationCopy: true,
          });
          return decision._tag === "Allow"
            ? { allowed: true, source: decision.source }
            : { allowed: false, reason: "sandbox/network-denied" };
        }
        const wsId = parse(WorkspaceId)(input.workspaceId);
        const wsOpt = await Effect.runPromise(
          boundTx.transact(boundWorkspaces.findById(wsId)),
        ).catch(() => null);
        if (wsOpt === null || wsOpt._tag !== "Some") {
          const decision = evaluateControlledNetworkDomain({
            hostname: input.hostname,
            networkMode: input.networkPolicy.mode,
            ledgerDestinations: input.networkPolicy.destinations,
            rememberedDomains: [],
            permissionMode: "Ask",
            isVerificationCopy: true,
          });
          return decision._tag === "Allow"
            ? { allowed: true, source: decision.source }
            : { allowed: false, reason: "sandbox/network-denied" };
        }
        return coordinator.authorize({
          projectId: wsOpt.value.projectId,
          workspaceId: wsId,
          executionId: null,
          hostname: input.hostname,
          port: input.port,
          initiator: "sandbox-proxy",
          networkPolicy: input.networkPolicy,
          isVerificationCopy: false,
          signal: input.signal,
        });
      },

      notifyResolved: (approvalId) => {
        coordinator?.notifyResolved(approvalId);
        gitPushCoordinator?.notifyResolved(approvalId);
      },

      close: async () => {
        await gitPushCoordinator?.close();
        await coordinator?.close();
      },
    };
  };
