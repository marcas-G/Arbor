import type {
  AgentActionHandler,
  AgentLoopQualificationProbe,
} from "@arbor/agent-runtime";
import { CommandGateway, CommandHandlerRegistry } from "@arbor/application";
import {
  AcceptanceRepository,
  AgentLoopStepStore,
  AssignWorkTargetBindingRepository,
  BlobStorePort,
  Clock,
  CommandStore,
  ControlApprovalStore,
  CurrentSandboxAuthoritySnapshotPort,
  DecisionRequestStore,
  DeliverableRepository,
  DependencyRepository,
  DomainEventJournal,
  ExecutionScheduler,
  FormationFulfillmentStore,
  FormationProposalStore,
  IdGenerator,
  InboxProjectionStore,
  LocalPlanStore,
  MessageStore,
  OwnershipWriteService,
  PermissionGrantRepository,
  ProjectEnvironmentPort,
  ProjectRepository,
  ProviderTurnStore,
  RecoveryAttentionFactStore,
  SessionRepository,
  ToolInvocationStore,
  TransactionPort,
  VerificationRepository,
  WorkBlockerStore,
  WorkRepository,
  WorkspacePlacementPort,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { makeProductionChildBaselineSynchronizer } from "../sandbox/workspace-isolation-materializer.js";
import {
  type AnyProducerEvidenceRequest,
  hasAnyProducerEvidence,
} from "./any-producer-evidence.js";
import {
  type ClarificationStore,
  makeClarificationStore,
  makeInMemoryClarificationStore,
} from "./clarification-store.js";
import { askQuestionHandler } from "./control-actions/ask-question.js";
import {
  type AssignWorkBindingAttentionQualificationProbe,
  type AssignWorkDependencies,
  assignWorkHandler,
} from "./control-actions/assign-work.js";
import {
  type DeliverActionDependencies,
  type DeliverReplayQualificationProbe,
  deliverMessageGatewayHandler,
} from "./control-actions/delivery.js";
import {
  type DeclareDependencyDependencies,
  declareDependencyHandler,
  type ProduceDeliverableDependencies,
  produceDeliverableHandler,
} from "./control-actions/dependency-deliverable.js";
import {
  type SendMessageDependencies,
  sendMessageHandler,
} from "./control-actions/send-message.js";
import {
  type SpawnAgentActionDependencies,
  spawnAgentHandler,
} from "./control-actions/spawn-agent.js";
import {
  concludeVerificationHandler,
  recordVerificationEvidenceHandler,
  type VerificationActionDependencies,
  type VerificationWaitEligibilityDependencies,
  verificationWaitEligibilityHandler,
} from "./control-actions/verification.js";
import {
  cancelChildWorkHandler,
  guideChildHandler,
  reviewDeliveryHandler,
  type W2WActionDependencies,
} from "./control-actions/w2w.js";
import { escalateHandler } from "./control-actions/w2w-escalate.js";
import { mergeChildHandler } from "./control-actions/w2w-merge-child.js";
import {
  type AcceptResultDependencies,
  acceptResultHandler,
  type ClaimCompletionDependencies,
  claimCompletionHandler,
  type SelectCurrentWorkDependencies,
  selectCurrentWorkHandler,
  type UpdatePlanDependencies,
  updatePlanHandler,
} from "./control-actions/work-lifecycle.js";
import {
  type AllocateWorkspaceSandboxDependencies,
  allocateWorkspaceSandboxHandler,
  listWorkspacesHandler,
  type ProposeChildDependencies,
  proposeChildWorkspaceHandler,
  readWorkspaceHandler,
  type WorkspacePlacementDependencies,
} from "./control-actions/workspace.js";
import {
  type ResolveWorkBlockerActionDependencies,
  resolveWorkBlockerHandler,
} from "./resolve-work-blocker-action.js";

export {
  type AssignWorkBindingAttentionQualificationEvent,
  type AssignWorkBindingAttentionQualificationProbe,
  type AssignWorkDependencies,
  assignWorkHandler,
} from "./control-actions/assign-work.js";
export {
  type DeliverActionDependencies,
  type DeliverReplayQualificationEvent,
  type DeliverReplayQualificationProbe,
  deliverHandler,
  deliverMessageGatewayHandler,
} from "./control-actions/delivery.js";
export {
  type DeclareDependencyDependencies,
  type ProduceDeliverableDependencies,
  produceDeliverableHandler,
} from "./control-actions/dependency-deliverable.js";
export type { SendMessageDependencies } from "./control-actions/send-message.js";
export {
  type SpawnAgentActionDependencies,
  spawnAgentHandler,
} from "./control-actions/spawn-agent.js";
export type { VerificationActionDependencies } from "./control-actions/verification.js";
export {
  cancelChildWorkHandler,
  guideChildHandler,
  reviewDeliveryHandler,
  type W2WActionDependencies,
} from "./control-actions/w2w.js";
export { escalateHandler } from "./control-actions/w2w-escalate.js";
export {
  type MergeChildActionDependencies,
  mergeChildHandler,
} from "./control-actions/w2w-merge-child.js";
export {
  type AcceptResultDependencies,
  acceptResultHandler,
  type ClaimCompletionDependencies,
  type SelectCurrentWorkDependencies,
  selectCurrentWorkHandler,
  type UpdatePlanDependencies,
  updatePlanHandler,
} from "./control-actions/work-lifecycle.js";
export {
  type AllocateWorkspaceSandboxDependencies,
  allocateWorkspaceSandboxHandler,
  MAX_DIRECT_CHILDREN_PER_LEVEL,
  type ProposeChildDependencies,
  proposeChildWorkspaceHandler,
  type WorkspacePlacementDependencies,
} from "./control-actions/workspace.js";

export class SingleWorkspaceControlActionHandlers extends Context.Service<
  SingleWorkspaceControlActionHandlers,
  ReadonlyArray<AgentActionHandler>
>()("arbor/SingleWorkspaceControlActionHandlers") {}

export const makeSingleWorkspaceControlActionHandlers = (
  dependencies: SendMessageDependencies &
    AssignWorkDependencies &
    ClaimCompletionDependencies &
    ProposeChildDependencies &
    DeclareDependencyDependencies &
    ProduceDeliverableDependencies &
    Partial<Pick<UpdatePlanDependencies, "plans">> &
    Partial<Pick<SelectCurrentWorkDependencies, "decisions">> &
    Partial<WorkspacePlacementDependencies> &
    Partial<
      Pick<
        AllocateWorkspaceSandboxDependencies,
        "authorizations" | "currentAuthoritySnapshot"
      >
    > &
    Partial<Pick<AcceptResultDependencies, "acceptances">> &
    Partial<
      Pick<
        DeliverActionDependencies,
        | "deliverables"
        | "journal"
        | "ids"
        | "replayAttention"
        | "deliverReplayQualificationProbe"
      >
    > &
    Partial<
      Pick<
        VerificationActionDependencies,
        "verifications" | "sessions" | "toolInvocations"
      >
    > &
    Partial<{
      waitVerifications: VerificationWaitEligibilityDependencies["verifications"];
    }> &
    Partial<
      Pick<
        ResolveWorkBlockerActionDependencies,
        "blockers" | "loopSteps" | "providerTurns" | "ids" | "sessionWrites"
      >
    > &
    Partial<
      Pick<W2WActionDependencies, "scheduler" | "isolationSynchronizer">
    > &
    Partial<{
      w2wWaits: W2WActionDependencies["waits"];
      w2wInbox: W2WActionDependencies["inbox"];
      sql: SqlClient;
      clarificationStore: ClarificationStore;
      clarificationDataDir: string;
      runSubagentExecution: SpawnAgentActionDependencies["runSubagentExecution"];
      runPreClaimCompletionHook: ClaimCompletionDependencies["runPreClaimCompletionHook"];
    }>,
): ReadonlyArray<AgentActionHandler> => {
  const clarificationStore =
    dependencies.clarificationStore ??
    (dependencies.clarificationDataDir !== undefined
      ? makeClarificationStore(dependencies.clarificationDataDir)
      : makeInMemoryClarificationStore());
  const handlers: AgentActionHandler[] = [
    sendMessageHandler(dependencies),
    assignWorkHandler(dependencies),
    claimCompletionHandler(dependencies),
    proposeChildWorkspaceHandler(dependencies),
    declareDependencyHandler(dependencies),
    produceDeliverableHandler(dependencies),
    escalateHandler(dependencies),
    mergeChildHandler({
      workspaces: dependencies.workspaces,
      tx: dependencies.tx,
      blobs: dependencies.blobs,
      sql: dependencies.sql,
    }),
    askQuestionHandler({
      tx: dependencies.tx,
      inbox: dependencies.inbox as Partial<
        Pick<
          import("@arbor/ports").InboxProjectionStoreService,
          "currentSequence"
        >
      >,
      clarificationStore,
    }),
  ];
  if (dependencies.sessions !== undefined) {
    handlers.push(
      spawnAgentHandler({
        gateway: dependencies.gateway,
        clock: dependencies.clock,
        tx: dependencies.tx,
        workspaces: dependencies.workspaces,
        sessions: dependencies.sessions,
        inbox: dependencies.inbox as Partial<
          Pick<
            import("@arbor/ports").InboxProjectionStoreService,
            "admitUpsert" | "markConsumed"
          >
        >,
        ...(dependencies.runSubagentExecution === undefined
          ? {}
          : { runSubagentExecution: dependencies.runSubagentExecution }),
      }),
    );
  }
  if (
    dependencies.blockers !== undefined &&
    dependencies.loopSteps !== undefined &&
    dependencies.providerTurns !== undefined &&
    dependencies.sessions !== undefined &&
    dependencies.journal !== undefined &&
    dependencies.ids !== undefined &&
    dependencies.sessionWrites !== undefined
  ) {
    handlers.push(
      resolveWorkBlockerHandler({
        tx: dependencies.tx,
        blockers: dependencies.blockers,
        works: dependencies.works,
        loopSteps: dependencies.loopSteps,
        providerTurns: dependencies.providerTurns,
        sessionWrites: dependencies.sessionWrites,
        journal: dependencies.journal,
        clock: dependencies.clock,
        ids: dependencies.ids,
      }),
    );
  }
  if (dependencies.waitVerifications !== undefined) {
    handlers.push(
      verificationWaitEligibilityHandler({
        works: dependencies.works,
        workspaces: dependencies.workspaces,
        verifications: dependencies.waitVerifications,
        ...(dependencies.w2wInbox !== undefined
          ? { inbox: dependencies.w2wInbox }
          : "currentSequence" in dependencies.inbox
            ? {
                inbox: dependencies.inbox as Partial<
                  Pick<
                    import("@arbor/ports").InboxProjectionStoreService,
                    "currentSequence"
                  >
                >,
              }
            : {}),
        tx: dependencies.tx,
        blockedWaitEnabled: handlers.some(
          (handler) =>
            handler.action === "ResolveWorkBlocker" ||
            handler.action === "Escalate" ||
            handler.action === "GuideChild",
        ),
      }),
    );
  }
  const {
    plans,
    decisions,
    placement,
    deliverables,
    journal,
    ids,
    verifications,
    sessions,
    toolInvocations,
    loopSteps,
  } = dependencies;
  if (placement !== undefined) {
    handlers.push(
      listWorkspacesHandler({ placement }),
      readWorkspaceHandler({ placement }),
      acceptResultHandler({
        placement,
        gateway: dependencies.gateway,
        ...(dependencies.commandHandlerRegistry === undefined
          ? {}
          : { commandHandlerRegistry: dependencies.commandHandlerRegistry }),
        ...(dependencies.commandReceipts === undefined
          ? {}
          : { commandReceipts: dependencies.commandReceipts }),
        ...(dependencies.acceptances === undefined
          ? {}
          : { acceptances: dependencies.acceptances }),
        works: dependencies.works,
        workspaces: dependencies.workspaces,
        blobs: dependencies.blobs,
        tx: dependencies.tx,
        clock: dependencies.clock,
      }),
      guideChildHandler({
        placement,
        gateway: dependencies.gateway,
        ...(dependencies.commandHandlerRegistry === undefined
          ? {}
          : { commandHandlerRegistry: dependencies.commandHandlerRegistry }),
        ...(dependencies.commandReceipts === undefined
          ? {}
          : { commandReceipts: dependencies.commandReceipts }),
        works: dependencies.works,
        workspaces: dependencies.workspaces,
        blobs: dependencies.blobs,
        ...(dependencies.w2wWaits !== undefined
          ? { waits: dependencies.w2wWaits }
          : dependencies.waits !== undefined
            ? { waits: dependencies.waits }
            : {}),
        ...(dependencies.w2wInbox === undefined
          ? {}
          : { inbox: dependencies.w2wInbox }),
        ...(dependencies.scheduler === undefined
          ? {}
          : { scheduler: dependencies.scheduler }),
        isolationSynchronizer:
          dependencies.isolationSynchronizer ??
          makeProductionChildBaselineSynchronizer(),
        tx: dependencies.tx,
        clock: dependencies.clock,
      }),
      reviewDeliveryHandler({
        placement,
        gateway: dependencies.gateway,
        ...(dependencies.commandHandlerRegistry === undefined
          ? {}
          : { commandHandlerRegistry: dependencies.commandHandlerRegistry }),
        ...(dependencies.commandReceipts === undefined
          ? {}
          : { commandReceipts: dependencies.commandReceipts }),
        ...(dependencies.acceptances === undefined
          ? {}
          : { acceptances: dependencies.acceptances }),
        works: dependencies.works,
        workspaces: dependencies.workspaces,
        blobs: dependencies.blobs,
        ...(dependencies.w2wWaits !== undefined
          ? { waits: dependencies.w2wWaits }
          : dependencies.waits !== undefined
            ? { waits: dependencies.waits }
            : {}),
        ...(dependencies.w2wInbox === undefined
          ? {}
          : { inbox: dependencies.w2wInbox }),
        ...(dependencies.scheduler === undefined
          ? {}
          : { scheduler: dependencies.scheduler }),
        isolationSynchronizer:
          dependencies.isolationSynchronizer ??
          makeProductionChildBaselineSynchronizer(),
        tx: dependencies.tx,
        clock: dependencies.clock,
      }),
      cancelChildWorkHandler({
        placement,
        gateway: dependencies.gateway,
        ...(dependencies.commandHandlerRegistry === undefined
          ? {}
          : { commandHandlerRegistry: dependencies.commandHandlerRegistry }),
        ...(dependencies.commandReceipts === undefined
          ? {}
          : { commandReceipts: dependencies.commandReceipts }),
        works: dependencies.works,
        workspaces: dependencies.workspaces,
        blobs: dependencies.blobs,
        ...(dependencies.w2wWaits !== undefined
          ? { waits: dependencies.w2wWaits }
          : dependencies.waits !== undefined
            ? { waits: dependencies.waits }
            : {}),
        ...(dependencies.w2wInbox === undefined
          ? {}
          : { inbox: dependencies.w2wInbox }),
        ...(dependencies.scheduler === undefined
          ? {}
          : { scheduler: dependencies.scheduler }),
        isolationSynchronizer:
          dependencies.isolationSynchronizer ??
          makeProductionChildBaselineSynchronizer(),
        tx: dependencies.tx,
        clock: dependencies.clock,
      }),
    );
    if (
      dependencies.authorizations !== undefined &&
      dependencies.commandHandlerRegistry !== undefined &&
      dependencies.commandReceipts !== undefined
    )
      handlers.push(
        allocateWorkspaceSandboxHandler({
          gateway: dependencies.gateway,
          commandHandlerRegistry: dependencies.commandHandlerRegistry,
          commandReceipts: dependencies.commandReceipts,
          workspaces: dependencies.workspaces,
          authorizations: dependencies.authorizations,
          placement,
          ...(dependencies.currentAuthoritySnapshot === undefined
            ? {}
            : {
                currentAuthoritySnapshot: dependencies.currentAuthoritySnapshot,
              }),
          clock: dependencies.clock,
          tx: dependencies.tx,
        }),
      );
  }
  if (
    deliverables !== undefined &&
    journal !== undefined &&
    ids !== undefined
  ) {
    handlers.push(
      deliverMessageGatewayHandler({
        gateway: dependencies.gateway,
        ...(dependencies.commandHandlerRegistry === undefined
          ? {}
          : { commandHandlerRegistry: dependencies.commandHandlerRegistry }),
        ...(dependencies.commandReceipts === undefined
          ? {}
          : { commandReceipts: dependencies.commandReceipts }),
        deliverables,
        journal,
        ids,
        works: dependencies.works,
        workspaces: dependencies.workspaces,
        messages: dependencies.messages,
        inbox: dependencies.inbox,
        ...(dependencies.replayAttention === undefined
          ? {}
          : { replayAttention: dependencies.replayAttention }),
        ...(dependencies.deliverReplayQualificationProbe === undefined
          ? {}
          : {
              deliverReplayQualificationProbe:
                dependencies.deliverReplayQualificationProbe,
            }),
        clock: dependencies.clock,
        tx: dependencies.tx,
      }),
    );
  }
  if (plans !== undefined) {
    handlers.push(updatePlanHandler({ ...dependencies, plans }));
  }
  if (decisions !== undefined) {
    handlers.push(selectCurrentWorkHandler({ ...dependencies, decisions }));
  }
  if (
    verifications !== undefined &&
    sessions !== undefined &&
    toolInvocations !== undefined
  ) {
    const verificationDependencies: VerificationActionDependencies = {
      ...dependencies,
      verifications,
      sessions,
      toolInvocations,
      ...(loopSteps === undefined ? {} : { loopSteps }),
    };
    if (loopSteps !== undefined)
      handlers.push(
        recordVerificationEvidenceHandler(
          verificationDependencies as VerificationActionDependencies & {
            readonly loopSteps: NonNullable<
              VerificationActionDependencies["loopSteps"]
            >;
          },
        ),
      );
    handlers.push(concludeVerificationHandler(verificationDependencies));
  }
  return handlers;
};

export interface SingleWorkspaceControlActionQualificationProbes {
  readonly bindingAttention?: AssignWorkBindingAttentionQualificationProbe;
  readonly assignWorkAuthorizedBeforeCommand?: AgentLoopQualificationProbe;
  readonly deliverReplay?: DeliverReplayQualificationProbe;
  readonly clarificationDataDir?: string;
  readonly runSubagentExecution?: SpawnAgentActionDependencies["runSubagentExecution"];
  readonly runPreClaimCompletionHook?: ClaimCompletionDependencies["runPreClaimCompletionHook"];
}

const makeSingleWorkspaceControlActionHandlersLayer = (
  qualificationProbes: SingleWorkspaceControlActionQualificationProbes = {},
): Layer.Layer<
  SingleWorkspaceControlActionHandlers,
  never,
  | CommandGateway
  | CommandHandlerRegistry
  | CommandStore
  | DependencyRepository
  | AcceptanceRepository
  | BlobStorePort
  | Clock
  | FormationProposalStore
  | InboxProjectionStore
  | MessageStore
  | AgentLoopStepStore
  | TransactionPort
  | WorkRepository
  | LocalPlanStore
  | DecisionRequestStore
  | DeliverableRepository
  | DomainEventJournal
  | IdGenerator
  | WorkWaitStore
  | WorkspaceRepository
  | SessionRepository
  | ToolInvocationStore
  | VerificationRepository
> =>
  Layer.effect(
    SingleWorkspaceControlActionHandlers,
    Effect.gen(function* () {
      const gateway = yield* CommandGateway;
      const commandHandlerRegistry = yield* CommandHandlerRegistry;
      const commandReceipts = yield* CommandStore;
      const dependencyRecords = yield* DependencyRepository;
      const acceptances = yield* AcceptanceRepository;
      const blobs = yield* BlobStorePort;
      const clock = yield* Clock;
      const messages = yield* MessageStore;
      const tx = yield* TransactionPort;
      const works = yield* WorkRepository;
      const plans = yield* LocalPlanStore;
      const decisions = yield* DecisionRequestStore;
      const deliverables = yield* DeliverableRepository;
      const journal = yield* DomainEventJournal;
      const ids = yield* IdGenerator;
      const waits = yield* WorkWaitStore;
      const workspaces = yield* WorkspaceRepository;
      const proposals = yield* FormationProposalStore;
      const projects = yield* Effect.serviceOption(ProjectRepository);
      const fulfillments = yield* Effect.serviceOption(
        FormationFulfillmentStore,
      );
      const placement = yield* Effect.serviceOption(WorkspacePlacementPort);
      const workspaceAuthorizations = yield* Effect.serviceOption(
        WorkspaceSandboxAuthorizationStore,
      );
      const inbox = yield* InboxProjectionStore;
      const verifications = yield* VerificationRepository;
      const toolInvocations = yield* ToolInvocationStore;
      const loopSteps = yield* AgentLoopStepStore;
      const blockers = yield* Effect.serviceOption(WorkBlockerStore);
      const sessions = yield* SessionRepository;
      const providerTurns = yield* Effect.serviceOption(ProviderTurnStore);
      const assignWorkBindings = yield* Effect.serviceOption(
        AssignWorkTargetBindingRepository,
      );
      const bindingAttention = yield* Effect.serviceOption(
        RecoveryAttentionFactStore,
      );
      const permissionGrants = yield* Effect.serviceOption(
        PermissionGrantRepository,
      );
      const controlApprovals =
        yield* Effect.serviceOption(ControlApprovalStore);
      const currentAuthoritySnapshot = yield* Effect.serviceOption(
        CurrentSandboxAuthoritySnapshotPort,
      );
      const ownershipWrite = yield* Effect.serviceOption(OwnershipWriteService);
      const environment = yield* Effect.serviceOption(ProjectEnvironmentPort);
      const scheduler = yield* Effect.serviceOption(ExecutionScheduler);
      const sqlOpt = yield* Effect.serviceOption(SqlClient);
      return SingleWorkspaceControlActionHandlers.of(
        makeSingleWorkspaceControlActionHandlers({
          gateway,
          commandHandlerRegistry,
          commandReceipts,
          dependencyRecords,
          acceptances,
          blobs,
          clock,
          messages,
          tx,
          works,
          plans,
          decisions,
          deliverables,
          journal,
          ids,
          waits,
          workspaces,
          proposals,
          ...(Option.isSome(fulfillments)
            ? { fulfillments: fulfillments.value }
            : {}),
          ...(Option.isSome(projects) && Option.isSome(fulfillments)
            ? {
                anyProducerEvidence: (request: AnyProducerEvidenceRequest) =>
                  hasAnyProducerEvidence(
                    {
                      projects: projects.value,
                      workspaces,
                      listWorkspaceIdsByProject: (projectId) =>
                        workspaces.listWorkspaceIdsByProject(
                          projectId,
                        ) as Effect.Effect<
                          ReadonlyArray<import("@arbor/domain").WorkspaceId>,
                          unknown,
                          never
                        >,
                      works,
                      proposals,
                      fulfillments: fulfillments.value,
                      deliverables,
                      tx,
                    },
                    request,
                  ) as Effect.Effect<boolean, unknown, never>,
              }
            : {}),
          ...(Option.isSome(placement) ? { placement: placement.value } : {}),
          ...(Option.isSome(workspaceAuthorizations)
            ? { authorizations: workspaceAuthorizations.value }
            : {}),
          inbox,
          verifications,
          waitVerifications: verifications,
          sessions,
          sessionWrites: sessions,
          ...(Option.isSome(blockers) ? { blockers: blockers.value } : {}),
          toolInvocations,
          loopSteps,
          ...(Option.isSome(providerTurns)
            ? { providerTurns: providerTurns.value }
            : {}),
          ...(Option.isSome(assignWorkBindings)
            ? { bindings: assignWorkBindings.value }
            : {}),
          ...(Option.isSome(bindingAttention)
            ? { bindingAttention: bindingAttention.value }
            : {}),
          ...(Option.isSome(bindingAttention)
            ? { replayAttention: bindingAttention.value }
            : {}),
          ...(Option.isSome(permissionGrants)
            ? { grants: permissionGrants.value }
            : {}),
          ...(Option.isSome(controlApprovals)
            ? { approvals: controlApprovals.value }
            : {}),
          ...(Option.isSome(currentAuthoritySnapshot)
            ? { currentAuthoritySnapshot: currentAuthoritySnapshot.value }
            : {}),
          ...(Option.isSome(ownershipWrite)
            ? { ownershipWrite: ownershipWrite.value }
            : {}),
          ...(Option.isSome(environment)
            ? { environment: environment.value }
            : {}),
          ...(Option.isSome(scheduler) ? { scheduler: scheduler.value } : {}),
          w2wWaits: waits,
          w2wInbox: inbox,
          ...(Option.isSome(sqlOpt) ? { sql: sqlOpt.value } : {}),
          ...(qualificationProbes.bindingAttention === undefined
            ? {}
            : {
                bindingAttentionQualificationProbe:
                  qualificationProbes.bindingAttention,
              }),
          ...(qualificationProbes.assignWorkAuthorizedBeforeCommand ===
          undefined
            ? {}
            : {
                assignWorkAuthorizedBeforeCommandProbe:
                  qualificationProbes.assignWorkAuthorizedBeforeCommand,
              }),
          ...(qualificationProbes.deliverReplay === undefined
            ? {}
            : {
                deliverReplayQualificationProbe:
                  qualificationProbes.deliverReplay,
              }),
          ...(qualificationProbes.clarificationDataDir === undefined
            ? {}
            : {
                clarificationDataDir: qualificationProbes.clarificationDataDir,
              }),
          ...(qualificationProbes.runSubagentExecution === undefined
            ? {}
            : {
                runSubagentExecution: qualificationProbes.runSubagentExecution,
              }),
          ...(qualificationProbes.runPreClaimCompletionHook === undefined
            ? {}
            : {
                runPreClaimCompletionHook:
                  qualificationProbes.runPreClaimCompletionHook,
              }),
        }),
      );
    }),
  );

export const SingleWorkspaceControlActionHandlersLive =
  makeSingleWorkspaceControlActionHandlersLayer();

export const SingleWorkspaceControlActionHandlersWithBindingAttentionProbe = (
  probe: AssignWorkBindingAttentionQualificationProbe,
) =>
  makeSingleWorkspaceControlActionHandlersLayer({
    bindingAttention: probe,
  });

export const SingleWorkspaceControlActionHandlersWithQualificationProbes = (
  probes: SingleWorkspaceControlActionQualificationProbes,
) => makeSingleWorkspaceControlActionHandlersLayer(probes);
