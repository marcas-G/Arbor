import {
  type ChildWorkspaceBaselineSynchronizer,
  type CommandHandler,
  CommandHandlerRegistry,
  type DecideSandboxPolicyPreparation,
  eraseCommandHandler,
  makeAcceptWorkOutcomeHandler,
  makeBindWorkspaceSandboxPolicyHandler,
  makeCancelConversationResponseHandler,
  makeCancelWorkHandler,
  makeCompleteWorkHandler,
  makeConcludeVerificationHandler,
  makeCriticalSteerCommandHandler,
  makeDecideSandboxPolicyHandler,
  makeDeclareDependencyHandler,
  makeDeliverMessageHandler,
  makeGrantPermissionHandler,
  makeProduceDeliverableHandler,
  makeProjectGovernanceCommandHandlers,
  makeRecordDecisionHandler,
  makeRecordVerificationEvidenceHandler,
  makeResolveControlApprovalHandler,
  makeResolveExecutableApprovalHandler,
  makeResumeConversationResponseHandler,
  makeRetireChildWorkspaceHandler,
  makeRetryVerificationHandler,
  makeRevokePermissionHandler,
  makeSatisfyDependencyHandler,
  makeSelectCurrentWorkHandler,
  makeSendMessageHandler,
  makeStartVerificationHandler,
  makeStartWorkspaceVerificationHandler,
  makeSteerWorkHandler,
  makeSubmitHumanMessageHandler,
  makeWorkspaceSandboxAuthorizationHandlers,
  makeWorkspaceWorkCommandHandlers,
  type ParentUserGovernanceFacts,
  type WorkspaceIsolationCleaner,
  type WorkspaceIsolationMaterializer,
} from "@arbor/application";
import type {
  ProjectId,
  SandboxPolicyAuthoritySnapshotV2,
} from "@arbor/domain";
import { makeExecutionLifecycleCommandHandlers } from "@arbor/execution-runtime";
import {
  repositoryFailure,
  withSerializedSqliteRead,
} from "@arbor/persistence-sqlite";
import {
  AcceptanceRepository,
  type AcceptanceRepositoryService,
  ActionApprovalStore,
  AgentLoopStepStore,
  AssignWorkTargetBindingRepository,
  type AssignWorkTargetBindingRepositoryService,
  BlobStorePort,
  Clock,
  ControlApprovalStore,
  type ControlApprovalStoreService,
  ConversationAttemptStore,
  ConversationResponseJobStore,
  type ConversationResponseJobStoreService,
  CpuIrqStore,
  CpuRunStore,
  DeliverableRepository,
  DependencyRepository,
  type DependencyRepositoryService,
  DomainEventJournal,
  EnvironmentRevisionStore,
  EvidenceRepository,
  ExecutableApprovalStore,
  ExecutionRepository,
  FormationFulfillmentStore,
  FormationProposalStore,
  type FormationProposalStoreService,
  HumanMessageStore,
  type HumanMessageStoreService,
  InboxProjectionStore,
  type InboxProjectionStoreService,
  MessageStore,
  type MessageStoreService,
  OutcomeUnknownDispositionStore,
  PermissionGrantRepository,
  type PermissionGrantRepositoryService,
  ProjectRepository,
  type ProjectRepositoryError,
  ProjectResourceProfilePort,
  ProviderTurnStore,
  ResourceOwnershipRepository,
  RetryVerificationOriginRepository,
  SandboxPolicyDecisionStore,
  SchedulerTimerStore,
  SessionRepository,
  ToolDefinitionStore,
  type UnifiedActionApprovalRecord,
  VerificationRepository,
  type VerificationRepositoryService,
  WorkBlockerStore,
  WorkContractRevisionRepository,
  WorkReadmissionGateStore,
  WorkRepository,
  WorkspaceLongTermMemoryPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkspaceSandboxAuthorizationInitializationPort,
  WorkspaceSandboxAuthorizationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { buildRecoveryAndPermissionCommandHandlers } from "./registry-recovery-handlers.js";
import {
  executableApprovalStoreUnavailable,
  outcomeUnknownDispositionStoreUnavailable,
  workspacePermissionStoreUnavailable,
} from "./registry-stubs.js";
import { SemanticCpuWarmRegistry } from "./runtime/semantic-cpu-bridge-port.js";
import { makeWorkspaceFrontierAdvancer } from "./runtime/semantic-cpu-role-routing.js";
import {
  computeChildChangesetForWorkspace,
  makeProductionChangesetMergePort,
} from "./sandbox/workspace-isolation-materializer.js";

/**
 * The slice's command handler registry: P1 commands (CreateProject /
 * CreateChildWorkspace / AssignWork) + P2 runtime commands (AdmitExecution /
 * StopExecution / SettleExecution) + SelectCurrentWork (P5) + the frozen
 * Human-actionable governance set (P13 `02` §2: RecordDecision / SteerWork /
 * AcceptWorkOutcome / GrantPermission / RevokePermission — handlers are the
 * frozen P6/P8/P12 implementations; only the composition wiring is new).
 * No new command semantics (P5 `01` / P13 `01`).
 */
export const makeSingleWorkspaceCommandHandlerRegistryLive = (
  governance: ParentUserGovernanceFacts = {
    authenticatedHumans: [],
    directParentOf: [],
  },
  sandboxPolicyGrantIssuerConfigSnapshot?: SandboxPolicyAuthoritySnapshotV2,
  sandboxPolicyDecisionPreparation?: DecideSandboxPolicyPreparation,
  workspaceIsolation?: {
    readonly dataDir: string;
    readonly isolationMaterializer: WorkspaceIsolationMaterializer;
    readonly isolationCleaner?: WorkspaceIsolationCleaner;
    readonly isolationSynchronizer?: ChildWorkspaceBaselineSynchronizer;
  },
  onApprovalResolved?: (record: UnifiedActionApprovalRecord) => void,
): Layer.Layer<
  CommandHandlerRegistry,
  never,
  | ProjectRepository
  | WorkspaceRepository
  | SessionRepository
  | WorkRepository
  | DependencyRepository
  | DeliverableRepository
  | EnvironmentRevisionStore
  | EvidenceRepository
  | ExecutionRepository
  | WorkWaitStore
  | WorkReadmissionGateStore
  | WorkContractRevisionRepository
  | FormationProposalStore
  | InboxProjectionStore
  | MessageStore
  | VerificationRepository
  | AcceptanceRepository
  | PermissionGrantRepository
  | SandboxPolicyDecisionStore
  | ResourceOwnershipRepository
  | HumanMessageStore
  | ConversationResponseJobStore
  | SqlClient
> =>
  Layer.effect(
    CommandHandlerRegistry,
    Effect.gen(function* () {
      const projects = yield* ProjectRepository;
      const workspaces = yield* WorkspaceRepository;
      const resourceOwnership = yield* ResourceOwnershipRepository;
      const sessions = yield* SessionRepository;
      const activations = yield* Effect.serviceOption(
        WorkspaceResourceActivationStore,
      );
      const projectResourceProfiles = yield* Effect.serviceOption(
        ProjectResourceProfilePort,
      );
      const works = yield* WorkRepository;
      const workContractRevisions = yield* WorkContractRevisionRepository;
      const clock = yield* Effect.serviceOption(Clock);
      const toolDefinitions = yield* Effect.serviceOption(ToolDefinitionStore);
      const executions = yield* ExecutionRepository;
      const executableApprovalsService = yield* Effect.serviceOption(
        ExecutableApprovalStore,
      );
      const actionApprovalsService =
        yield* Effect.serviceOption(ActionApprovalStore);
      const executableApprovals = Option.getOrElse(
        executableApprovalsService,
        () => executableApprovalStoreUnavailable,
      );
      const workWaits = yield* WorkWaitStore;
      const schedulerTimers = yield* Effect.serviceOption(SchedulerTimerStore);
      // E06: the durable environment-blocking fact source is required for
      // Work-bound admission recheck, not an optional lookup.
      const readmissionGate = yield* WorkReadmissionGateStore;
      const blockers = yield* Effect.serviceOption(WorkBlockerStore);
      const loopSteps = yield* Effect.serviceOption(AgentLoopStepStore);
      const providerTurns = yield* Effect.serviceOption(ProviderTurnStore);
      const proposals = yield* FormationProposalStore;
      const fulfillments = yield* Effect.serviceOption(
        FormationFulfillmentStore,
      );
      const inbox = yield* InboxProjectionStore;
      const messages = yield* MessageStore;
      const verifications = yield* VerificationRepository;
      const retryOriginsOption = yield* Effect.serviceOption(
        RetryVerificationOriginRepository,
      );
      const retryOrigins = Option.getOrElse(retryOriginsOption, () => ({
        insertOrigin: () =>
          Effect.die(new Error("RetryVerificationOriginRepositoryUnavailable")),
      }));
      const acceptances = yield* AcceptanceRepository;
      const grants = yield* PermissionGrantRepository;
      const sandboxPolicyDecisions = yield* SandboxPolicyDecisionStore;
      const workspaceAuthorizations = yield* Effect.serviceOption(
        WorkspaceSandboxAuthorizationStore,
      );
      const workspacePermissionsService = yield* Effect.serviceOption(
        WorkspacePermissionStore,
      );
      const workspacePermissions = Option.getOrElse(
        workspacePermissionsService,
        () => workspacePermissionStoreUnavailable,
      );
      const outcomeUnknownDispositionsService = yield* Effect.serviceOption(
        OutcomeUnknownDispositionStore,
      );
      const outcomeUnknownDispositions = Option.getOrElse(
        outcomeUnknownDispositionsService,
        () => outcomeUnknownDispositionStoreUnavailable,
      );
      const workspaceAuthorizationInitialization = yield* Effect.serviceOption(
        WorkspaceSandboxAuthorizationInitializationPort,
      );
      const assignWorkBindings = yield* Effect.serviceOption(
        AssignWorkTargetBindingRepository,
      );
      const humanMessages = yield* HumanMessageStore;
      const responseJobs = yield* ConversationResponseJobStore;
      const conversationAttempts = yield* Effect.serviceOption(
        ConversationAttemptStore,
      );
      const controlApprovals =
        yield* Effect.serviceOption(ControlApprovalStore);
      const dependencyStore = yield* DependencyRepository;
      const deliverables = yield* DeliverableRepository;
      const journal = yield* Effect.serviceOption(DomainEventJournal);
      const environmentRevisions = yield* EnvironmentRevisionStore;
      const evidence = yield* EvidenceRepository;
      const sql = yield* SqlClient;
      const blobStoreOption = yield* Effect.serviceOption(BlobStorePort);
      const blobs = Option.getOrElse(blobStoreOption, () => ({
        put: () =>
          Effect.fail({
            _tag: "BlobStoreError" as const,
            cause: "BlobStorePortUnavailable",
          }),
        get: () =>
          Effect.fail({
            _tag: "BlobStoreError" as const,
            cause: "BlobStorePortUnavailable",
          }),
      }));
      const verifierDeliverables = {
        ...deliverables,
        listArtifacts: (deliverableId: import("@arbor/domain").DeliverableId) =>
          withSerializedSqliteRead(
            sql,
            sql.unsafe<{ readonly role: string; readonly artifact_id: string }>(
              "SELECT role, artifact_id FROM deliverable_artifacts WHERE deliverable_id = ?",
              [deliverableId],
            ),
          ).pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                role: row.role,
                artifactId: row.artifact_id as never,
              })),
            ),
            Effect.mapError(
              repositoryFailure("DeliverableRepository", "list-artifacts"),
            ),
          ),
      };
      const verifierStart = {
        works,
        verifications,
        environmentRevisions,
        deliverables: verifierDeliverables,
      };
      const verifierConclude = {
        verifications,
        evidence,
        works,
        ...(Option.isSome(journal) ? { journal: journal.value } : {}),
      };
      const longTermMemory = yield* Effect.serviceOption(
        WorkspaceLongTermMemoryPort,
      );
      const warmRegistryOpt = yield* Effect.serviceOption(
        SemanticCpuWarmRegistry,
      );
      const cpuRunsOpt = yield* Effect.serviceOption(CpuRunStore);
      const cpuIrqsOpt = yield* Effect.serviceOption(CpuIrqStore);
      const irqDeps = {
        ...(Option.isSome(cpuRunsOpt) ? { cpuRuns: cpuRunsOpt.value } : {}),
        ...(Option.isSome(cpuIrqsOpt) ? { cpuIrqs: cpuIrqsOpt.value } : {}),
      };
      const advanceFrontier = yield* makeWorkspaceFrontierAdvancer(
        Option.isSome(warmRegistryOpt) ? warmRegistryOpt.value : undefined,
      );
      const onWorkspaceFrontierAdvance = (
        workspaceId: import("@arbor/domain").WorkspaceId,
      ) => advanceFrontier(workspaceId).pipe(Effect.asVoid);
      const executionLifecycleHandlers = makeExecutionLifecycleCommandHandlers({
        projects,
        workspaces,
        sessions,
        executions,
        workWaits,
        ...(Option.isSome(schedulerTimers)
          ? { schedulerTimers: schedulerTimers.value }
          : {}),
        works,
        inbox,
        ...(Option.isSome(blockers) ? { blockers: blockers.value } : {}),
        ...(Option.isSome(loopSteps) && Option.isSome(providerTurns)
          ? {
              blockedEvidence: {
                loopSteps: loopSteps.value,
                providerTurns: providerTurns.value,
              },
            }
          : {}),
        readmissionGate,
        executableApprovals,
        ...(Option.isSome(conversationAttempts)
          ? {
              conversationResponse: {
                jobs: responseJobs,
                attempts: conversationAttempts.value,
              },
            }
          : {}),
      });
      const stopHandler = executionLifecycleHandlers.find(
        (candidate) => candidate.commandType === "StopExecution",
      );
      if (stopHandler === undefined) {
        return yield* Effect.die(new Error("P2 StopExecution handler missing"));
      }
      const steerHandler = makeSteerWorkHandler({
        works,
        workspaces,
        executions,
        revisions: workContractRevisions,
        inbox: inbox as Pick<
          InboxProjectionStoreService,
          "admitUpsert" | "admitUpsertSequenced"
        >,
        ...(Option.isSome(blockers) ? { blockers: blockers.value } : {}),
        ...(workspaceIsolation?.isolationSynchronizer === undefined
          ? {}
          : {
              isolationSynchronizer: workspaceIsolation.isolationSynchronizer,
            }),
      });
      const criticalSteerHandler = makeCriticalSteerCommandHandler({
        steerHandler,
        stopHandler: stopHandler as never,
        executions,
      }) as unknown as CommandHandler<unknown, unknown>;
      const handlers: ReadonlyArray<CommandHandler<unknown, unknown>> = [
        ...(Option.isSome(workspaceAuthorizations) &&
        sandboxPolicyDecisionPreparation !== undefined
          ? [
              ...makeWorkspaceSandboxAuthorizationHandlers({
                workspaces,
                executions,
                authorizations: workspaceAuthorizations.value,
                ...(Option.isSome(workspacePermissionsService)
                  ? { workspacePermissions: workspacePermissionsService.value }
                  : {}),
                ...(Option.isSome(actionApprovalsService)
                  ? { actionApprovals: actionApprovalsService.value }
                  : {}),
                clock: Option.getOrElse(clock, () => ({
                  now: () => Effect.succeed(new Date().toISOString()),
                })),
              }),
              eraseCommandHandler(
                makeBindWorkspaceSandboxPolicyHandler({
                  workspaces,
                  executions,
                  authorizations: workspaceAuthorizations.value,
                  decisions: sandboxPolicyDecisions,
                  preparation: sandboxPolicyDecisionPreparation,
                  clock: Option.getOrElse(clock, () => ({
                    now: () => Effect.succeed(new Date().toISOString()),
                  })),
                }),
              ),
            ]
          : []),
        ...makeWorkspaceWorkCommandHandlers({
          ...(Option.isSome(clock) ? { clock: clock.value } : {}),
          projects,
          workspaces,
          sessions,
          ...(Option.isSome(activations)
            ? { activations: activations.value }
            : {}),
          works,
          workContractRevisions,
          resourceOwnership,
          ...(Option.isSome(projectResourceProfiles)
            ? { projectResourceProfiles: projectResourceProfiles.value }
            : {}),
          executions,
          ...(Option.isSome(assignWorkBindings)
            ? {
                bindings: assignWorkBindings.value as Pick<
                  AssignWorkTargetBindingRepositoryService,
                  "insert"
                >,
              }
            : {}),
          grants,
          ...(Option.isSome(controlApprovals)
            ? { approvals: controlApprovals.value }
            : {}),
          ...(Option.isSome(workspaceAuthorizationInitialization)
            ? {
                workspaceAuthorizationInitialization:
                  workspaceAuthorizationInitialization.value,
              }
            : {}),
          ...(Option.isSome(workspaceAuthorizations)
            ? { workspaceAuthorizations: workspaceAuthorizations.value }
            : {}),
          ...(Option.isSome(workspacePermissionsService)
            ? { workspacePermissions: workspacePermissionsService.value }
            : {}),
          ...(Option.isSome(activations)
            ? { activations: activations.value }
            : {}),
          ...(workspaceIsolation === undefined ? {} : workspaceIsolation),
        }),
        ...makeProjectGovernanceCommandHandlers({
          projects,
          workspaces,
          executions,
          responseJobs,
          inbox,
          executableApprovals,
        }),
        eraseCommandHandler(
          makeRetireChildWorkspaceHandler({
            workspaces,
            executions,
            dependencies: dependencyStore,
            works,
            resourceOwnership,
            ...(workspaceIsolation?.dataDir === undefined
              ? {}
              : { dataDir: workspaceIsolation.dataDir }),
            ...(workspaceIsolation?.isolationCleaner === undefined
              ? {}
              : { isolationCleaner: workspaceIsolation.isolationCleaner }),
            ...(Option.isSome(longTermMemory)
              ? { longTermMemory: longTermMemory.value }
              : {}),
          }),
        ),
        makeSelectCurrentWorkHandler({
          workspaces,
          works,
          executions,
        }) as unknown as CommandHandler<unknown, unknown>,
        ...executionLifecycleHandlers,
        makeSendMessageHandler({
          workspaces,
          messages: messages as Pick<
            MessageStoreService,
            "append" | "closeCorrelation" | "isCorrelationClosed"
          >,
          inbox: inbox as Pick<
            InboxProjectionStoreService,
            "admitUpsert" | "admitUpsertSequenced"
          >,
          ...irqDeps,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeDeliverMessageHandler({
          deliverables,
          works,
          workspaces,
          messages: messages as Pick<
            MessageStoreService,
            "append" | "closeCorrelation" | "isCorrelationClosed"
          >,
          inbox: inbox as Pick<
            InboxProjectionStoreService,
            "admitUpsert" | "admitUpsertSequenced"
          >,
          ...irqDeps,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeDeclareDependencyHandler({
          works,
          workspaces,
          dependencies: dependencyStore as Pick<
            DependencyRepositoryService,
            "insert"
          >,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeProduceDeliverableHandler({
          works,
          deliverables,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeSatisfyDependencyHandler({
          dependencies: dependencyStore,
          deliverables,
          works,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeRecordDecisionHandler({
          proposals: proposals as Pick<
            FormationProposalStoreService,
            "findById" | "decideIfPendingRevision"
          >,
          inbox: inbox as Pick<
            InboxProjectionStoreService,
            "admitUpsert" | "markConsumed"
          >,
          ...(Option.isSome(fulfillments)
            ? { fulfillments: fulfillments.value }
            : {}),
          workspaces,
          resourceOwnership,
          originatingWorkspaceOf: (record) => record.parentWorkspaceId,
        }) as unknown as CommandHandler<unknown, unknown>,
        ...(Option.isSome(controlApprovals)
          ? [
              eraseCommandHandler(
                makeResolveControlApprovalHandler({
                  approvals: controlApprovals.value as Pick<
                    ControlApprovalStoreService,
                    "findById" | "decide"
                  >,
                  inbox: inbox as Pick<
                    InboxProjectionStoreService,
                    "markConsumed"
                  >,
                  executions,
                  ...(Option.isSome(workspacePermissionsService)
                    ? {
                        workspacePermissions: workspacePermissionsService.value,
                      }
                    : {}),
                }),
              ),
            ]
          : []),
        makeResolveExecutableApprovalHandler({
          approvals: executableApprovals,
          executions,
          ...(Option.isSome(workspacePermissionsService)
            ? { workspacePermissions: workspacePermissionsService.value }
            : {}),
          now: Option.isSome(clock)
            ? clock.value.now
            : () => Effect.sync(() => new Date().toISOString()),
          ...(Option.isSome(toolDefinitions)
            ? { toolDefinitions: toolDefinitions.value }
            : {}),
        }) as unknown as CommandHandler<unknown, unknown>,
        criticalSteerHandler,
        makeCancelWorkHandler({
          works,
          workspaces,
          executions,
          waits: workWaits,
          ...(Option.isSome(blockers) ? { blockers: blockers.value } : {}),
          onWorkspaceFrontierAdvance,
        }) as unknown as CommandHandler<unknown, unknown>,
        eraseCommandHandler(
          makeAcceptWorkOutcomeHandler({
            works,
            workspaces,
            verifications: verifications as Pick<
              VerificationRepositoryService,
              "findById"
            >,
            acceptances: acceptances as Pick<
              AcceptanceRepositoryService,
              "insert" | "findByWorkRevision"
            >,
            changesetMerge: makeProductionChangesetMergePort({
              workspaces,
              sql,
            }),
            onWorkspaceFrontierAdvance,
            buildChildChangeset: ({ childWorkspaceId }) =>
              Effect.gen(function* () {
                const childWs = yield* workspaces.findById(childWorkspaceId);
                if (Option.isNone(childWs)) return undefined;
                return yield* computeChildChangesetForWorkspace({
                  childWorkspace: childWs.value,
                  blobs: Option.isSome(blobStoreOption)
                    ? blobStoreOption.value
                    : undefined,
                });
              }),
          }),
        ),
        makeCompleteWorkHandler({
          works,
          workspaces,
          verifications,
          acceptances,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeStartVerificationHandler({
          ...verifierStart,
          workContractRevisions,
        }) as unknown as CommandHandler<unknown, unknown>,
        eraseCommandHandler(
          makeStartWorkspaceVerificationHandler({
            workspaces,
            verifications,
            environmentRevisions,
          }),
        ),
        makeRecordVerificationEvidenceHandler({
          verifications,
          evidence,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeConcludeVerificationHandler(
          verifierConclude,
        ) as unknown as CommandHandler<unknown, unknown>,
        makeRetryVerificationHandler({
          works,
          verifications,
          executions,
          projects,
          workspaces,
          origins: retryOrigins,
          ...(Option.isSome(journal) ? { journal: journal.value } : {}),
          clock: Option.getOrElse(clock, () => ({
            now: () => Effect.succeed(new Date().toISOString()),
          })),
          blobs,
          governance,
          start: verifierStart,
          conclude: verifierConclude,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeGrantPermissionHandler({
          grants: grants as PermissionGrantRepositoryService,
          executions,
          workspaces,
          ...(Option.isSome(clock) ? { clock: clock.value } : {}),
          ...(sandboxPolicyGrantIssuerConfigSnapshot === undefined
            ? {}
            : { sandboxPolicyGrantIssuerConfigSnapshot }),
        }) as unknown as CommandHandler<unknown, unknown>,
        makeDecideSandboxPolicyHandler({
          grants: grants as PermissionGrantRepositoryService,
          executions,
          decisions: sandboxPolicyDecisions,
          preparation: sandboxPolicyDecisionPreparation ?? {
            prepare: () =>
              Effect.fail({
                _tag: "TransactionOperationalFailure",
                cause: "sandbox policy decision preparation is unavailable",
              }),
            currentPreconditions: () =>
              Effect.die(
                new Error("sandbox policy preconditions are unavailable"),
              ),
            preIntentSourceStaleField: () => Effect.succeed(undefined),
          },
          clock: Option.getOrElse(clock, () => ({
            now: () => Effect.succeed(new Date().toISOString()),
          })),
        }) as unknown as CommandHandler<unknown, unknown>,
        makeRevokePermissionHandler({
          grants: grants as PermissionGrantRepositoryService,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeSubmitHumanMessageHandler({
          messages: humanMessages as Pick<
            HumanMessageStoreService,
            "insertPending" | "findById"
          >,
          responseJobs: responseJobs as Pick<
            ConversationResponseJobStoreService,
            "insert"
          >,
          inbox: inbox as Pick<InboxProjectionStoreService, "admitUpsert">,
          rootWorkspaceOf: (projectId: ProjectId) =>
            projects.findById(projectId).pipe(
              Effect.flatMap((found) =>
                Option.isSome(found)
                  ? Effect.succeed(found.value.rootWorkspaceId)
                  : Effect.fail<ProjectRepositoryError>({
                      _tag: "PersistenceCorruption",
                      repository: "ProjectRepository",
                      operation: "findById",
                      reason: "project missing while resolving root workspace",
                    }),
              ),
            ),
          isProjectActiveWorkspace: (projectId, workspaceId) =>
            Effect.all([
              projects.findById(projectId),
              workspaces.findById(workspaceId),
            ]).pipe(
              Effect.map(
                ([foundProject, foundWorkspace]) =>
                  Option.isSome(foundProject) &&
                  foundProject.value.lifecycle === "Open" &&
                  Option.isSome(foundWorkspace) &&
                  foundWorkspace.value.projectId === projectId &&
                  foundWorkspace.value.lifecycle === "Active",
              ),
            ),
          isDirectChildOf: (projectId, parentWorkspaceId, targetWorkspaceId) =>
            Effect.all([
              workspaces.findById(parentWorkspaceId),
              workspaces.findById(targetWorkspaceId),
            ]).pipe(
              Effect.map(
                ([parentWs, childWs]) =>
                  Option.isSome(parentWs) &&
                  parentWs.value.projectId === projectId &&
                  parentWs.value.lifecycle === "Active" &&
                  Option.isSome(childWs) &&
                  childWs.value.projectId === projectId &&
                  childWs.value.lifecycle === "Active" &&
                  childWs.value.parentWorkspaceId === parentWorkspaceId,
              ),
            ),
        }) as unknown as CommandHandler<unknown, unknown>,
        makeResumeConversationResponseHandler({
          jobs: responseJobs,
        }) as unknown as CommandHandler<unknown, unknown>,
        makeCancelConversationResponseHandler({
          jobs: responseJobs,
          inbox,
        }) as unknown as CommandHandler<unknown, unknown>,
        ...buildRecoveryAndPermissionCommandHandlers({
          works,
          workspaces,
          executions,
          readmissionGate,
          workspacePermissions,
          ...(Option.isSome(workspaceAuthorizations)
            ? { workspaceAuthorizations: workspaceAuthorizations.value }
            : {}),
          ...(Option.isSome(actionApprovalsService)
            ? { actionApprovals: actionApprovalsService.value }
            : {}),
          ...(onApprovalResolved === undefined ? {} : { onApprovalResolved }),
          ...(Option.isSome(toolDefinitions)
            ? { toolDefinitions: toolDefinitions.value }
            : {}),
          outcomeUnknownDispositions,
          workWaits,
          ...(Option.isSome(blockers) ? { blockers: blockers.value } : {}),
          clock: Option.getOrElse(clock, () => ({
            now: () => Effect.succeed(new Date().toISOString()),
          })),
        }),
      ];
      return CommandHandlerRegistry.of({
        lookup: (commandType) => {
          const handler = handlers.find(
            (candidate) => candidate.commandType === commandType,
          );
          return handler === undefined ? Option.none() : Option.some(handler);
        },
      });
    }),
  );
