import type {
  CanonicalAuthorityFacts,
  DecodedExternalCommandEnvelope,
  ParentUserGovernanceFacts,
} from "@arbor/application";
import type {
  ExecutionId,
  ProjectId,
  SandboxPolicyAuthoritySnapshotV2,
  VerificationId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { executionEpisode, makeProjectPolicy } from "@arbor/domain";
import {
  ActionApprovalStore,
  Clock,
  ExecutableApprovalStore,
  ExecutionRepository,
  type ExecutionRepositoryService,
  PermissionGrantRepository,
  ProjectRepository,
  RetryVerificationOriginRepository,
  TransactionPort,
  VerificationRepository,
  type VerificationRepositoryService,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { AuthorityInputs } from "./view-query-face.js";

export const payloadRecord = (payload: unknown): Record<string, unknown> =>
  typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)
    : {};

export const payloadString = (payload: unknown, key: string): string | null => {
  const value = payloadRecord(payload)[key];
  return typeof value === "string" ? value : null;
};

export type AuthorityInputsServices =
  | TransactionPort
  | ProjectRepository
  | WorkspaceRepository
  | ExecutionRepository
  | WorkRepository
  | VerificationRepository
  | PermissionGrantRepository
  | Clock;

const loadVerifierExecutionFactsInTx = (
  executions: ExecutionRepositoryService,
  verifications: VerificationRepositoryService,
  projectId: ProjectId,
  verificationId: VerificationId,
  ownerWorkspaceId: WorkspaceId | undefined,
  verificationExecutionIds: ReadonlyArray<ExecutionId>,
) =>
  Effect.forEach(verificationExecutionIds, (id) =>
    Effect.gen(function* () {
      const execution = yield* executions.findById(id);
      const bound = yield* verifications.findByExecutionId(id);
      return {
        executionId: id,
        projectId: Option.isSome(execution)
          ? execution.value.projectId
          : projectId,
        workspaceId: Option.isSome(execution)
          ? execution.value.workspaceId
          : (ownerWorkspaceId ?? ("" as WorkspaceId)),
        status: Option.isSome(execution)
          ? execution.value.state.status
          : ("Missing" as const),
        executionBound:
          Option.isSome(execution) &&
          execution.value.binding._tag === "ExecutionBoundAgentBinding",
        boundToVerification:
          Option.isSome(bound) && bound.value.verificationId === verificationId,
      };
    }),
  );

/** Fallible atomic-snapshot loader: reads all authority facts in a single
 * `tx.transact` boundary and preserves typed persistence errors. */
export const makeFallibleRepositoryInputsLoader = (
  governance: ParentUserGovernanceFacts,
  sandboxPolicyGrantIssuerConfigSnapshot?: SandboxPolicyAuthoritySnapshotV2,
): Effect.Effect<
  (
    envelope: DecodedExternalCommandEnvelope,
  ) => Effect.Effect<AuthorityInputs, unknown>,
  never,
  AuthorityInputsServices
> =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const executions = yield* ExecutionRepository;
    const works = yield* WorkRepository;
    const verifications = yield* VerificationRepository;
    const retryOrigins = yield* Effect.serviceOption(
      RetryVerificationOriginRepository,
    );
    const grants = yield* PermissionGrantRepository;
    const clock = yield* Clock;
    const executableApprovals = yield* Effect.serviceOption(
      ExecutableApprovalStore,
    );
    const actionApprovals = yield* Effect.serviceOption(ActionApprovalStore);

    return (envelope: DecodedExternalCommandEnvelope) =>
      tx.transact(
        Effect.gen(function* () {
          const projectId = envelope.projectId;
          const payload = envelope.payload;
          const approvalId = payloadString(payload, "approvalId");
          const executableApproval =
            approvalId === null || Option.isNone(executableApprovals)
              ? Option.none()
              : yield* executableApprovals.value.findById(approvalId);
          const unifiedApproval =
            approvalId === null ||
            envelope.commandType !== "ResolveApproval" ||
            Option.isNone(actionApprovals)
              ? Option.none()
              : yield* actionApprovals.value.findById(approvalId);
          const workspaceId = (payloadString(payload, "workspaceId") ??
            payloadString(payload, "targetWorkspaceId") ??
            payloadString(payload, "parentWorkspaceId") ??
            (envelope.commandType === "GrantPermission" &&
            payloadString(payload, "target")?.startsWith("ws_")
              ? payloadString(payload, "target")
              : null) ??
            (Option.isSome(unifiedApproval)
              ? unifiedApproval.value.workspaceId
              : null) ??
            (Option.isSome(executableApproval)
              ? executableApproval.value.workspaceId
              : null)) as WorkspaceId | null;
          const grantTargetsSandboxPolicy =
            envelope.commandType === "GrantPermission" &&
            payloadString(payload, "capability") === "DecideSandboxPolicy";
          const executionId = (payloadString(payload, "executionId") ??
            (grantTargetsSandboxPolicy
              ? payloadString(payload, "target")
              : null) ??
            (Option.isSome(unifiedApproval)
              ? unifiedApproval.value.executionId
              : null) ??
            (Option.isSome(executableApproval)
              ? executableApproval.value.executionId
              : null)) as ExecutionId | null;
          const workId = payloadString(payload, "workId") as WorkId | null;

          const workspace =
            workspaceId === null
              ? Option.none()
              : yield* workspaces.findById(workspaceId);
          const execution =
            executionId === null
              ? Option.none()
              : yield* executions.findById(executionId);
          const episodeRevision =
            executionId === null
              ? Option.none()
              : yield* executions.findEpisodeRevision(executionId);
          const work =
            workId === null ? Option.none() : yield* works.findById(workId);
          const verificationId = payloadString(
            payload,
            "verificationId",
          ) as VerificationId | null;
          const verification =
            verificationId === null ||
            envelope.commandType !== "RetryVerification"
              ? Option.none()
              : yield* verifications.findById(verificationId);
          const retryOrigin =
            envelope.commandType === "RetryVerification" &&
            Option.isSome(retryOrigins)
              ? yield* retryOrigins.value.findOrigin(envelope.commandId)
              : Option.none();
          const verifierExecutions =
            Option.isSome(verification) &&
            envelope.commandType === "RetryVerification"
              ? yield* loadVerifierExecutionFactsInTx(
                  executions,
                  verifications,
                  projectId,
                  verification.value.verificationId,
                  verification.value.ownerWorkspaceId,
                  verification.value.verificationExecutionIds,
                )
              : [];
          const project = yield* projects.findById(projectId);
          const activeGrants = yield* grants.activeGrants(projectId);
          const sandboxPolicyAuthorityNow =
            sandboxPolicyGrantIssuerConfigSnapshot !== undefined &&
            (grantTargetsSandboxPolicy ||
              String(envelope.commandType) === "DecideSandboxPolicy")
              ? yield* clock.now()
              : undefined;
          const requestedSandboxExecutionId =
            envelope.commandType === "DecideSandboxPolicy"
              ? (payloadString(payload, "executionId") as ExecutionId | null)
              : null;
          const resolverGrantCandidates =
            requestedSandboxExecutionId === null
              ? []
              : activeGrants.filter(
                  (grant) =>
                    grant.state === "Active" &&
                    grant.subject?._tag === "HumanPrincipal" &&
                    String(grant.subject.principal) ===
                      String(envelope.actor) &&
                    grant.capability === "DecideSandboxPolicy" &&
                    grant.target === requestedSandboxExecutionId,
                );
          const selectedResolverGrant =
            resolverGrantCandidates.length === 1
              ? resolverGrantCandidates[0]
              : undefined;
          const sandboxPolicyGrantIssuerProvenance =
            selectedResolverGrant !== undefined
              ? (Option.getOrUndefined(
                  yield* grants.findSandboxPolicyGrantIssuerProvenanceByGrantId(
                    selectedResolverGrant.permissionGrantId,
                  ),
                ) ?? undefined)
              : undefined;
          const exactEpisodeBinding = Option.isSome(execution)
            ? executionEpisode(execution.value)
            : undefined;

          const canonicalFacts: CanonicalAuthorityFacts = {
            projectId,
            ...(Option.isSome(project)
              ? { project: { rootWorkspaceId: project.value.rootWorkspaceId } }
              : {}),
            ...(Option.isSome(workspace)
              ? {
                  workspace: {
                    workspaceId: workspace.value.workspaceId,
                    projectId: workspace.value.projectId,
                    parentWorkspaceId: workspace.value.parentWorkspaceId,
                    lifecycle: workspace.value.lifecycle,
                    revision: workspace.value.revision,
                  },
                }
              : {}),
            ...(Option.isSome(execution)
              ? {
                  execution: {
                    executionId: execution.value.executionId,
                    projectId: execution.value.projectId,
                    workspaceId: execution.value.workspaceId,
                    status: execution.value.state.status,
                    ...(exactEpisodeBinding === undefined
                      ? {}
                      : { episodeBinding: exactEpisodeBinding }),
                    ...(Option.isSome(episodeRevision)
                      ? { episodeRevision: episodeRevision.value }
                      : {}),
                  },
                }
              : {}),
            ...(Option.isSome(work)
              ? {
                  work: {
                    workId: work.value.workId,
                    projectId: work.value.projectId,
                    workspaceId: work.value.workspaceId,
                    lifecycle: work.value.lifecycle,
                    revision: work.value.revision,
                  },
                }
              : {}),
            ...(Option.isSome(verification) &&
            verification.value.workId !== null
              ? {
                  retryVerification: {
                    verificationId: verification.value.verificationId,
                    workId: verification.value.workId,
                    targetWorkRevision: verification.value.targetWorkRevision,
                    state: verification.value.state.status,
                    ownerWorkspaceId:
                      verification.value.ownerWorkspaceId ??
                      ("" as WorkspaceId),
                    verifierExecutions,
                  },
                }
              : {}),
            ...(Option.isSome(retryOrigin)
              ? { retryVerificationOrigin: retryOrigin.value }
              : {}),
            ...(Option.isSome(executableApproval)
              ? {
                  executableApproval: {
                    approvalId: executableApproval.value.approvalId,
                    projectId: executableApproval.value.projectId,
                    workspaceId: executableApproval.value.workspaceId,
                    executionId: executableApproval.value.executionId,
                    state: executableApproval.value.state,
                    revision: executableApproval.value.revision,
                  },
                }
              : {}),
            ...(Option.isSome(unifiedApproval) &&
            unifiedApproval.value.projectId !== null &&
            unifiedApproval.value.workspaceId !== null
              ? {
                  approval: {
                    approvalId: unifiedApproval.value.approvalId,
                    routeKind: unifiedApproval.value.routeKind,
                    approvalKind: unifiedApproval.value.approvalKind,
                    projectId: unifiedApproval.value.projectId,
                    workspaceId: unifiedApproval.value.workspaceId,
                    executionId: unifiedApproval.value.executionId,
                    state: unifiedApproval.value.state,
                    revision: unifiedApproval.value.revision,
                  },
                }
              : {}),
          };
          return {
            canonicalFacts,
            grants: activeGrants,
            governance,
            ...(sandboxPolicyGrantIssuerConfigSnapshot === undefined
              ? {}
              : { sandboxPolicyGrantIssuerConfigSnapshot }),
            ...(sandboxPolicyAuthorityNow === undefined
              ? {}
              : { sandboxPolicyAuthorityNow }),
            ...(sandboxPolicyGrantIssuerProvenance === undefined
              ? {}
              : { sandboxPolicyGrantIssuerProvenance }),
            policy: Option.isSome(project)
              ? project.value.projectPolicy
              : makeProjectPolicy({}),
          };
        }),
      );
  });

/** The production facts loader: repository snapshots + the `PermissionGrant`
 * store's active-only read. Preserves `E = never` for advisory view queries. */
export const makeRepositoryInputsLoader = (
  governance: ParentUserGovernanceFacts,
  sandboxPolicyGrantIssuerConfigSnapshot?: SandboxPolicyAuthoritySnapshotV2,
): Effect.Effect<
  (
    envelope: DecodedExternalCommandEnvelope,
  ) => Effect.Effect<AuthorityInputs, never>,
  never,
  AuthorityInputsServices
> =>
  Effect.map(
    makeFallibleRepositoryInputsLoader(
      governance,
      sandboxPolicyGrantIssuerConfigSnapshot,
    ),
    (loadFallible) => (envelope) =>
      loadFallible(envelope).pipe(
        Effect.match({
          onFailure: () =>
            ({
              canonicalFacts: { projectId: envelope.projectId },
              grants: [],
              governance,
              ...(sandboxPolicyGrantIssuerConfigSnapshot === undefined
                ? {}
                : { sandboxPolicyGrantIssuerConfigSnapshot }),
              policy: makeProjectPolicy({}),
            }) satisfies AuthorityInputs,
          onSuccess: (inputs) => inputs,
        }),
      ),
  );
