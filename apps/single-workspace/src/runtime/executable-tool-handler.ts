import type { ParentUserGovernanceFacts } from "@arbor/application";
import {
  AuthorityResolverPort,
  loadWorkspaceSandboxAuthorizationSnapshot,
  workspaceSandboxAuthorizationCapabilities,
} from "@arbor/application";
import {
  type ExecutionId,
  type ProjectId,
  resolveWorkspaceSandboxAuthorization,
  type WorkspaceId,
} from "@arbor/domain";
import {
  BlobStorePort,
  Clock,
  CurrentSandboxAuthoritySnapshotPort,
  EnvironmentResolverPort,
  ExecutableApprovalStore,
  ExecutionRepository,
  PermissionGrantRepository,
  ResourceOwnershipRepository,
  SandboxPolicyCandidateBoundaryReadPort,
  SandboxPolicyDecisionStore,
  ToolCatalogPort,
  ToolInvocationStore,
  ToolRuntimePort,
  TransactionPort,
  type TrustedHostConfigurationSourceService,
  VerificationRepository,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorkspaceSandboxPolicyBindingPort,
  WorktreeStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import {
  materializeCurrentSandboxProcessPolicy,
  materializeIndependentVerificationProcessPolicy,
} from "../sandbox/sandbox-process-policy-materializer.js";
import {
  makeVerificationCommandEnvironmentPreparation,
  VerificationCommandEnvironmentError,
} from "../sandbox/verification-command-environment.js";
import {
  makeVerificationCopyLeaseCache,
  type VerificationCopyLeaseCache,
} from "../sandbox/verification-copy-cache.js";
import {
  ensureVerificationRuntimeParentDirectory,
  persistIndependentVerificationPreparationFailure,
  resolveVerificationRuntimeDirectory,
} from "../sandbox/verification-runtime-directory.js";
import {
  ExecutableToolHandler,
  makeExecutableToolHandler,
} from "./executable-tool-handler/handler.js";
import type { ExecutableToolHandlerQualificationProbe } from "./executable-tool-handler/outcome.js";

export {
  ExecutableToolHandler,
  makeExecutableToolHandler,
} from "./executable-tool-handler/handler.js";
export {
  type ExecutableToolHandlerQualificationProbe,
  toExecutableOutcome,
} from "./executable-tool-handler/outcome.js";

export const ExecutableToolHandlerLive = (
  governance: ParentUserGovernanceFacts = {
    authenticatedHumans: [],
    directParentOf: [],
  },
  qualificationProbe?: ExecutableToolHandlerQualificationProbe,
  sandboxAuthoritySource?: TrustedHostConfigurationSourceService,
  verificationRuntimeDirectory?: string,
  verificationCopyCache?: VerificationCopyLeaseCache,
): Layer.Layer<
  ExecutableToolHandler,
  never,
  | ToolRuntimePort
  | Clock
  | ToolCatalogPort
  | ToolInvocationStore
  | ExecutableApprovalStore
  | TransactionPort
  | AuthorityResolverPort
  | PermissionGrantRepository
  | WorkspaceRepository
  | SandboxPolicyDecisionStore
  | ExecutionRepository
  | ResourceOwnershipRepository
  | WorktreeStore
  | EnvironmentResolverPort
  | WorkRepository
  | VerificationRepository
  | BlobStorePort
  | CurrentSandboxAuthoritySnapshotPort
  | SandboxPolicyCandidateBoundaryReadPort
  | WorkspaceSandboxAuthorizationStore
> =>
  Layer.effect(
    ExecutableToolHandler,
    Effect.gen(function* () {
      const tools = yield* ToolRuntimePort;
      const clock = yield* Clock;
      const catalog = yield* ToolCatalogPort;
      const invocations = yield* ToolInvocationStore;
      const approvals = yield* ExecutableApprovalStore;
      const tx = yield* TransactionPort;
      const authorityResolver = yield* AuthorityResolverPort;
      const grants = yield* PermissionGrantRepository;
      const workspaces = yield* WorkspaceRepository;
      const executions = yield* ExecutionRepository;
      const decisions = yield* SandboxPolicyDecisionStore;
      const authorizations = yield* WorkspaceSandboxAuthorizationStore;
      const workspacePolicyBinding = yield* Effect.serviceOption(
        WorkspaceSandboxPolicyBindingPort,
      );
      const ownership = yield* ResourceOwnershipRepository;
      const worktrees = yield* WorktreeStore;
      const environmentResolver = yield* EnvironmentResolverPort;
      const works = yield* WorkRepository;
      const verifications = yield* VerificationRepository;
      const blobs = yield* BlobStorePort;
      const currentHost = yield* CurrentSandboxAuthoritySnapshotPort;
      const boundary = yield* SandboxPolicyCandidateBoundaryReadPort;
      const copyCache =
        verificationCopyCache ?? makeVerificationCopyLeaseCache();
      if (verificationCopyCache === undefined) {
        yield* Effect.addFinalizer(() => copyCache.disposeAll());
      }
      const materialize = (input: {
        readonly projectId: ProjectId;
        readonly workspaceId: WorkspaceId;
        readonly executionId: ExecutionId;
        readonly now: string;
      }) =>
        Effect.provide(
          materializeCurrentSandboxProcessPolicy({
            ...input,
            source: sandboxAuthoritySource,
          }),
          Layer.mergeAll(
            Layer.succeed(TransactionPort, tx),
            Layer.succeed(WorkspaceRepository, workspaces),
            Layer.succeed(ExecutionRepository, executions),
            Layer.succeed(SandboxPolicyDecisionStore, decisions),
            Layer.succeed(WorkspaceSandboxAuthorizationStore, authorizations),
            Layer.succeed(ResourceOwnershipRepository, ownership),
            Layer.succeed(WorktreeStore, worktrees),
            Layer.succeed(EnvironmentResolverPort, environmentResolver),
          ),
        );
      const prepareIndependent = (input: {
        readonly executionId: ExecutionId;
        readonly now: string;
      }) => {
        const runtimeDirectory =
          verificationRuntimeDirectory ?? resolveVerificationRuntimeDirectory();
        const ensureParent = Effect.try({
          try: () => ensureVerificationRuntimeParentDirectory(runtimeDirectory),
          catch: () =>
            new VerificationCommandEnvironmentError("PreparationFailed"),
        });
        const preparation = makeVerificationCommandEnvironmentPreparation({
          transaction: tx,
          clock,
          executions,
          works,
          verifications,
          workspaces,
          authorizations,
          boundary,
          currentHost,
          blobs,
          runtimeDirectory,
        });
        return copyCache
          .acquire({
            executionId: input.executionId,
            now: input.now,
            prepareFresh: () =>
              ensureParent.pipe(
                Effect.flatMap(() =>
                  preparation.prepareUnmanaged(input.executionId),
                ),
              ),
          })
          .pipe(
            Effect.flatMap(({ prepared }) =>
              materializeIndependentVerificationProcessPolicy({
                prepared,
                now: input.now,
                blobs,
              }).pipe(
                Effect.flatMap((materialized) =>
                  materialized === undefined
                    ? copyCache
                        .release(input.executionId)
                        .pipe(
                          Effect.flatMap(() =>
                            Effect.fail(
                              new VerificationCommandEnvironmentError(
                                "PreparationFailed",
                              ),
                            ),
                          ),
                        )
                    : Effect.succeed({
                        ...materialized,
                        // Reused across verification shell calls; disposed on settlement/shutdown.
                        dispose: Effect.void,
                      }),
                ),
                Effect.tapError(() => copyCache.release(input.executionId)),
              ),
            ),
            Effect.tapError((cause) =>
              persistIndependentVerificationPreparationFailure(blobs, {
                executionId: input.executionId,
                failureCode: cause.code,
                recordedAt: input.now,
              }),
            ),
            Effect.orDie,
          );
      };
      return ExecutableToolHandler.of(
        makeExecutableToolHandler(
          tools,
          clock,
          catalog,
          (id) => tx.transact(invocations.findById(id)),
          {
            store: approvals,
            transaction: tx,
            resolveCandidate: (input) =>
              Effect.gen(function* () {
                const snapshot = yield* tx.transact(
                  Effect.gen(function* () {
                    const workspace = yield* workspaces.findById(
                      input.binding.workspaceId,
                    );
                    const activeGrants = yield* grants.activeGrants(
                      input.binding.projectId,
                    );
                    const workspaceSandbox =
                      yield* loadWorkspaceSandboxAuthorizationSnapshot(
                        { workspaces, authorizations },
                        input.binding.projectId,
                        input.binding.workspaceId,
                      );
                    return { workspace, activeGrants, workspaceSandbox };
                  }),
                );
                if (Option.isNone(snapshot.workspace)) {
                  return yield* Effect.fail({
                    _tag: "ExecutableApprovalAuthorityResolutionFailed",
                    reason:
                      "workspace disappeared before P12 approval resolution",
                  });
                }
                const resolvedCeiling = resolveWorkspaceSandboxAuthorization({
                  ...snapshot.workspaceSandbox,
                  projectId: input.binding.projectId,
                  workspaceId: input.binding.workspaceId,
                  now: input.requestedAt,
                });
                const baseCapabilities =
                  workspaceSandboxAuthorizationCapabilities(resolvedCeiling);
                const workspaceAuthorizationCapabilities =
                  baseCapabilities === undefined
                    ? undefined
                    : resolvedCeiling._tag === "Authorized" &&
                        resolvedCeiling.authorization.profile ===
                          "WorkspaceWrite" &&
                        input.requestedCapabilities.includes("mcp:write")
                      ? [...baseCapabilities, "mcp:write"]
                      : baseCapabilities;
                const candidate = yield* authorityResolver.resolveApproval({
                  principal: input.authority.principal,
                  projectId: input.binding.projectId,
                  workspaceId: input.binding.workspaceId,
                  executionId: input.binding.executionId,
                  intent: {
                    toolName: input.binding.toolName,
                    toolVersion: input.binding.toolVersion,
                    argumentsJson: input.binding.argumentsJson,
                    actionDigest: input.binding.actionDigest,
                    sideEffectSemantics: input.binding.sideEffectSemantics,
                    requestedCapabilities: input.requestedCapabilities,
                    resolvedRegions: input.binding.targetResourceSpaceIds,
                  },
                  controlBasisDigest: input.binding.controlBasisDigest,
                  grants: snapshot.activeGrants,
                  ...(workspaceAuthorizationCapabilities === undefined
                    ? {}
                    : {
                        workspaceAuthorizationCapabilities,
                      }),
                  governance,
                  policy: snapshot.workspace.value.workspacePolicy,
                  delegationDepth: input.delegationDepth,
                  ...(input.executionRole === undefined
                    ? {}
                    : { executionRole: input.executionRole }),
                  now: input.requestedAt,
                  approvalIdentity: {
                    logicalStepNo: input.binding.logicalStepNo,
                    repairAttempt: input.binding.repairAttempt,
                    actionIndex: input.binding.actionIndex,
                    logicalActionId: input.binding.logicalActionId,
                    callRef: input.binding.callRef,
                    toolInvocationId: input.binding.toolInvocationId,
                  },
                });
                return {
                  approvalId: candidate.approvalId,
                  expiresAt: candidate.expiresAt,
                };
              }),
          },
          qualificationProbe,
          materialize,
          (executionId) =>
            tx.transact(verifications.findByExecutionId(executionId)),
          prepareIndependent,
          Option.isSome(workspacePolicyBinding)
            ? workspacePolicyBinding.value.ensureForExecution
            : undefined,
        ),
      );
    }),
  );
