import type { AgentActionHandler } from "@arbor/agent-runtime";
import {
  type AcceptWorkOutcomePayload,
  type AcceptWorkOutcomeResult,
  type CancelWorkPayload,
  type CancelWorkResult,
  type ChildWorkspaceBaselineSynchronizer,
  type CommandGatewayService,
  type CommandHandlerRegistryService,
  deliverWakeSignal,
  newUuid7,
  type SteerWorkPayload,
  type SteerWorkResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  AcceptanceId,
  formatW2WProtocolError,
  incrementOrdinal,
  parse,
  Revision,
  retireWorkspace,
  type Work,
  type WorkId,
  type Workspace,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  AcceptanceRepositoryService,
  BlobStorePortService,
  ClockService,
  CommandStoreService,
  ExecutionSchedulerService,
  InboxProjectionStoreService,
  TransactionPortService,
  WorkRepositoryService,
  WorkspacePlacementPortService,
  WorkspaceRepositoryService,
  WorkWaitStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { buildChildChangesetForAcceptance } from "../../sandbox/workspace-isolation-materializer.js";
import { dispatchGuideChildToUnifiedConversation } from "../w2w-guide-conversation.js";
import {
  actionError,
  actionOperationalFailure,
  findPriorCommandReceipt,
  generationScopedCommandId,
} from "./command-receipts.js";

export interface W2WActionDependencies {
  readonly gateway: CommandGatewayService;
  readonly commandHandlerRegistry?: CommandHandlerRegistryService;
  readonly commandReceipts?: Pick<CommandStoreService, "findResolution">;
  readonly placement: WorkspacePlacementPortService;
  readonly works: Pick<WorkRepositoryService, "findById" | "listByWorkspace">;
  readonly workspaces: Pick<
    WorkspaceRepositoryService,
    "findById" | "retireIfRevision" | "hasOpenWork" | "countActiveChildren"
  >;
  readonly acceptances?: Pick<
    AcceptanceRepositoryService,
    "findByWorkRevision"
  >;
  readonly blobs: Pick<BlobStorePortService, "put">;
  readonly waits?: Pick<WorkWaitStoreService, "findByWork" | "clear">;
  readonly inbox?: Pick<InboxProjectionStoreService, "listUnconsumed"> &
    Partial<Pick<InboxProjectionStoreService, "currentSequence">>;
  readonly scheduler?: Pick<ExecutionSchedulerService, "reevaluate">;
  readonly isolationSynchronizer?: ChildWorkspaceBaselineSynchronizer;
  readonly enableUnifiedChildConversation?: boolean;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
}

const ignoreBestEffortFailure = <A, E>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<void> =>
  Effect.match(effect, {
    onFailure: () => undefined,
    onSuccess: () => undefined,
  });

const resolveTargetChildOpenWork = (
  dependencies: Pick<
    W2WActionDependencies,
    "placement" | "workspaces" | "works" | "tx"
  >,
  parentWorkspaceId: WorkspaceId,
  targetWorkspaceRef: string,
  requestedWorkId: WorkId | undefined,
  actionLabel: string,
  allowNoOpenWork: boolean = false,
): Effect.Effect<
  {
    readonly childWorkspace: Workspace;
    readonly childWorkspaceId: WorkspaceId;
    readonly targetWork: Work | null;
  },
  unknown
> =>
  Effect.gen(function* () {
    const resolved = yield* dependencies.placement.resolveChildRef(
      parentWorkspaceId,
      targetWorkspaceRef,
    );
    if (Option.isNone(resolved)) {
      return yield* Effect.fail(
        actionError(
          formatW2WProtocolError({
            code: "NotDirectParentChildEdge",
            reason:
              "targetWorkspaceRef is stale, foreign, retired, or not an active direct Child.",
            allowedNextActions: ["list_workspaces", "read_workspace"],
            doNotMutate: ["allocate_workspace_sandbox"],
          }),
          "action/target-unavailable",
          "RetryWithChangedInput",
        ),
      );
    }
    const childWorkspaceId = resolved.value.targetWorkspaceId;
    return yield* dependencies.tx.transact(
      Effect.gen(function* () {
        const childOpt =
          yield* dependencies.workspaces.findById(childWorkspaceId);
        if (
          Option.isNone(childOpt) ||
          childOpt.value.parentWorkspaceId !== parentWorkspaceId ||
          childOpt.value.lifecycle !== "Active"
        ) {
          return yield* Effect.fail(
            actionError(
              formatW2WProtocolError({
                code: "NotDirectParentChildEdge",
                reason:
                  "Target child Workspace is missing, inactive, or not owned by this Parent.",
                allowedNextActions: ["list_workspaces", "read_workspace"],
                doNotMutate: ["allocate_workspace_sandbox"],
              }),
              "action/target-unavailable",
            ),
          );
        }
        const childWorkspace = childOpt.value;
        if (requestedWorkId !== undefined) {
          const found = yield* dependencies.works.findById(requestedWorkId);
          if (
            Option.isNone(found) ||
            found.value.workspaceId !== childWorkspaceId ||
            found.value.lifecycle !== "Open"
          ) {
            return yield* Effect.fail(
              actionError(
                formatW2WProtocolError({
                  code: "TargetWorkNotFound",
                  reason: `${actionLabel}: requested workId is missing, belongs to another Workspace, or is not Open.`,
                  allowedNextActions: ["read_workspace", "assign_work"],
                  doNotMutate: ["allocate_workspace_sandbox"],
                }),
                "action/target-unavailable",
                "RetryWithChangedInput",
              ),
            );
          }
          return { childWorkspace, childWorkspaceId, targetWork: found.value };
        }
        if (childWorkspace.currentWorkId !== null) {
          const current = yield* dependencies.works.findById(
            childWorkspace.currentWorkId,
          );
          if (Option.isSome(current) && current.value.lifecycle === "Open") {
            return {
              childWorkspace,
              childWorkspaceId,
              targetWork: current.value,
            };
          }
        }
        const openWorks = yield* dependencies.works.listByWorkspace(
          childWorkspaceId,
          "Open",
        );
        if (openWorks.length === 1 && openWorks[0] !== undefined) {
          return { childWorkspace, childWorkspaceId, targetWork: openWorks[0] };
        }
        if (openWorks.length === 0 && allowNoOpenWork) {
          return { childWorkspace, childWorkspaceId, targetWork: null };
        }
        return yield* Effect.fail(
          actionError(
            formatW2WProtocolError({
              code: "TargetWorkNotFound",
              reason:
                openWorks.length === 0
                  ? `${actionLabel}: child Workspace has no Open Work.`
                  : `${actionLabel}: child Workspace has multiple Open Works; specify workId explicitly.`,
              allowedNextActions:
                openWorks.length === 0
                  ? ["assign_work", "read_workspace"]
                  : ["read_workspace", actionLabel],
              doNotMutate: ["allocate_workspace_sandbox"],
            }),
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      }),
    );
  });

const wakeChildAfterParentGuidance = (
  dependencies: W2WActionDependencies,
  childWorkspaceId: WorkspaceId,
  workId: WorkId,
): Effect.Effect<void> =>
  ignoreBestEffortFailure(
    Effect.gen(function* () {
      const inboxSequence =
        dependencies.inbox?.currentSequence === undefined
          ? undefined
          : yield* dependencies.tx.transact(
              dependencies.inbox.currentSequence(childWorkspaceId),
            );
      if (
        dependencies.scheduler !== undefined &&
        dependencies.waits !== undefined
      ) {
        yield* deliverWakeSignal(
          {
            workspaceId: childWorkspaceId,
            reason: "InputArrived",
            detail: {
              workId,
              ...(inboxSequence === undefined ? {} : { inboxSequence }),
            },
          },
          {
            tx: dependencies.tx,
            waits: dependencies.waits,
            works: dependencies.works,
            scheduler: dependencies.scheduler,
            ...(dependencies.inbox === undefined
              ? {}
              : { inbox: dependencies.inbox }),
          },
        );
      } else if (dependencies.waits !== undefined) {
        yield* dependencies.tx.transact(dependencies.waits.clear(workId));
      }
    }),
  );

export const guideChildHandler = (
  dependencies: W2WActionDependencies,
): AgentActionHandler => ({
  action: "GuideChild",
  handle: ({ action, invocation, execution, context }) =>
    Effect.gen(function* () {
      if (action._tag !== "GuideChild") {
        return yield* Effect.fail(
          actionOperationalFailure("GuideChild.dispatch")(
            "GuideChild handler received a different AgentAction",
          ),
        );
      }
      const unifiedConversationWired =
        dependencies.enableUnifiedChildConversation !== false &&
        (dependencies.commandHandlerRegistry === undefined ||
          Option.isSome(
            dependencies.commandHandlerRegistry.lookup("SubmitHumanMessage"),
          ));
      const { childWorkspace, childWorkspaceId, targetWork } =
        yield* resolveTargetChildOpenWork(
          dependencies,
          execution.workspaceId,
          action.targetWorkspaceRef,
          action.workId,
          "guide_child",
          unifiedConversationWired,
        );
      if (targetWork === null) {
        return yield* dispatchGuideChildToUnifiedConversation({
          childWorkspace,
          guidance: action.guidance,
          invocation,
          execution,
          context,
          gateway: dependencies.gateway,
          workspaces: dependencies.workspaces,
          ...(dependencies.isolationSynchronizer === undefined
            ? {}
            : { isolationSynchronizer: dependencies.isolationSynchronizer }),
          clock: dependencies.clock,
          tx: dependencies.tx,
        });
      }
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const commandId = generationScopedCommandId(
        "guide-child-command",
        occurrence,
        context,
      );
      const payload: SteerWorkPayload = {
        workId: targetWork.workId,
        workspaceId: childWorkspaceId,
        expectedWorkRevision: targetWork.revision,
        provenance: {
          source: "ParentWorkspace",
          parentWorkspaceId: execution.workspaceId,
        },
        steer: {
          severity: "Normal",
          operation:
            action.mode === "ContractAmendment"
              ? {
                  kind: "ContractAmendment",
                  amendment: {
                    objective: action.objective ?? targetWork.objective,
                    why: action.why ?? targetWork.why,
                    constraints: action.constraints ?? targetWork.constraints,
                    completionExpectation:
                      action.completionExpectation ??
                      targetWork.completionExpectation,
                    verificationMission:
                      action.verificationMission ??
                      targetWork.verificationMission,
                  },
                }
              : {
                  kind: "DirectionGuidance",
                  guidance: action.guidance,
                },
        },
      };
      const actor = context.principal as never;
      const receipt = yield* dependencies.gateway.execute<
        SteerWorkPayload,
        SteerWorkResult
      >(
        {
          commandType: "SteerWork",
          commandId,
          projectId: execution.projectId,
          actor,
          issuedAt: yield* dependencies.clock.now(),
          payload,
        },
        context,
        {
          _tag: "SteerWorkAuthority",
          principal: context.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SteerWork",
            projectId: execution.projectId,
            actor,
            schemaVersion: "2",
            payload,
          }),
          projectId: execution.projectId,
          targetWorkspaceId: childWorkspaceId,
          workId: targetWork.workId,
        },
      );
      if (receipt.resolution._tag !== "Committed") {
        return yield* Effect.fail(
          actionError(
            receipt.resolution._tag === "TerminalRejected"
              ? JSON.stringify(receipt.resolution.error)
              : "GuideChild SteerWork failed operationally",
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      }
      yield* wakeChildAfterParentGuidance(
        dependencies,
        childWorkspaceId,
        targetWork.workId,
      );
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: `WorkGuided(${targetWork.workId}, ${childWorkspaceId}, mode=${action.mode}, rev=${receipt.resolution.result.toRevision})`,
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("GuideChild"))),
});

export const reviewDeliveryHandler = (
  dependencies: W2WActionDependencies,
): AgentActionHandler => ({
  action: "ReviewDelivery",
  handle: ({ action, invocation, execution, context }) =>
    Effect.gen(function* () {
      if (action._tag !== "ReviewDelivery") {
        return yield* Effect.fail(
          actionOperationalFailure("ReviewDelivery.dispatch")(
            "ReviewDelivery handler received a different AgentAction",
          ),
        );
      }
      const resolved = yield* dependencies.placement.resolveResultRef(
        execution.workspaceId,
        action.resultRef,
      );
      if (Option.isNone(resolved)) {
        return yield* Effect.fail(
          actionError(
            formatW2WProtocolError({
              code: "ResultNotDeliverReady",
              reason:
                "resultRef is stale, already accepted, non-PASS, foreign, or not from an active direct child.",
              allowedNextActions: ["list_workspaces", "read_workspace"],
              doNotMutate: ["allocate_workspace_sandbox"],
            }),
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      }
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const actor = context.principal as never;
      if (action.decision === "Accept") {
        const acceptanceId = parse(AcceptanceId)(
          `acc_${newUuid7("review-delivery-accept", occurrence)}`,
        );
        if (
          context._tag === "ExecutionOrigin" &&
          context.fencingGeneration > 0
        ) {
          const prior = yield* findPriorCommandReceipt({
            context,
            namespace: "review-delivery-accept-command",
            occurrence,
            commandReceipts: dependencies.commandReceipts,
            commandType: "AcceptWorkOutcome",
            commandHandlerRegistry: dependencies.commandHandlerRegistry,
            tx: dependencies.tx,
            projectId: execution.projectId,
            operation: "ReviewDelivery.priorReceipt",
            lookupOperation: "ReviewDelivery.receiptLookup",
          });
          if (prior._tag === "Committed") {
            return {
              _tag: "Observation" as const,
              source: "Runtime" as const,
              observation: {
                text: `WorkOutcomeAccepted(${resolved.value.workId}, ${resolved.value.verificationId})`,
                truncated: false,
              },
            };
          }
          if (prior._tag === "TerminalRejected") {
            return yield* Effect.fail(
              actionError(
                "earlier ReviewDelivery Accept command was terminally rejected",
                "action/canonical-rejected",
                "WaitForStateChange",
              ),
            );
          }
        }
        const changeset = yield* buildChildChangesetForAcceptance({
          childWorkspaceId: resolved.value.childWorkspaceId,
          tx: dependencies.tx,
          workspaces: dependencies.workspaces,
          blobs: dependencies.blobs,
        });
        const payload: AcceptWorkOutcomePayload = {
          acceptanceId,
          workId: resolved.value.workId,
          targetWorkRevision: resolved.value.workRevision,
          verificationId: resolved.value.verificationId,
          ...(changeset === undefined ? {} : { changeset }),
          ...(action.allowOutOfScopeIntegration === undefined
            ? {}
            : {
                allowOutOfScopeIntegration: action.allowOutOfScopeIntegration,
              }),
        };
        const commandId = generationScopedCommandId(
          "review-delivery-accept-command",
          occurrence,
          context,
        );
        const receipt = yield* dependencies.gateway.execute<
          AcceptWorkOutcomePayload,
          AcceptWorkOutcomeResult
        >(
          {
            commandType: "AcceptWorkOutcome",
            commandId,
            projectId: execution.projectId,
            actor,
            issuedAt: yield* dependencies.clock.now(),
            payload,
          },
          context,
          {
            _tag: "AcceptanceAuthority",
            principal: context.principal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "AcceptWorkOutcome",
              projectId: execution.projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId: execution.projectId,
            targetWorkspaceId: execution.workspaceId,
            workId: resolved.value.workId,
            verificationId: resolved.value.verificationId,
          },
        );
        if (receipt.resolution._tag !== "Committed") {
          const message =
            receipt.resolution._tag === "TerminalRejected"
              ? JSON.stringify(receipt.resolution.error)
              : "ReviewDelivery Accept failed operationally";
          return yield* Effect.fail(
            actionError(
              message,
              "action/canonical-rejected",
              "RetryWithChangedInput",
            ),
          );
        }
        return {
          _tag: "Observation" as const,
          source: "Runtime" as const,
          observation: {
            text: `WorkOutcomeAccepted(${resolved.value.workId}, ${resolved.value.verificationId})`,
            truncated: false,
          },
        };
      }

      const childWorkOpt = yield* dependencies.tx.transact(
        dependencies.works.findById(resolved.value.workId),
      );
      if (Option.isNone(childWorkOpt)) {
        return yield* Effect.fail(
          actionError(
            formatW2WProtocolError({
              code: "TargetWorkNotFound",
              reason: "Target child work was not found for rework.",
              allowedNextActions: ["list_workspaces", "read_workspace"],
            }),
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      }
      const childWork = childWorkOpt.value;
      const reworkFeedback =
        action.feedback ?? "Review rejected; fix gaps and re-verify.";
      const commandId = generationScopedCommandId(
        "review-delivery-rework-command",
        occurrence,
        context,
      );
      const payload: SteerWorkPayload = {
        workId: resolved.value.workId,
        workspaceId: resolved.value.childWorkspaceId,
        expectedWorkRevision: resolved.value.workRevision,
        provenance: {
          source: "ParentWorkspace",
          parentWorkspaceId: execution.workspaceId,
        },
        steer: {
          severity: "Normal",
          operation: {
            kind: "ContractAmendment",
            amendment: {
              objective: childWork.objective,
              why: childWork.why,
              constraints: [
                ...childWork.constraints,
                `[Parent Rework Feedback] ${reworkFeedback}`,
              ],
              completionExpectation: childWork.completionExpectation,
              verificationMission: childWork.verificationMission,
            },
          },
        },
      };
      const receipt = yield* dependencies.gateway.execute<
        SteerWorkPayload,
        SteerWorkResult
      >(
        {
          commandType: "SteerWork",
          commandId,
          projectId: execution.projectId,
          actor,
          issuedAt: yield* dependencies.clock.now(),
          payload,
        },
        context,
        {
          _tag: "SteerWorkAuthority",
          principal: context.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SteerWork",
            projectId: execution.projectId,
            actor,
            schemaVersion: "2",
            payload,
          }),
          projectId: execution.projectId,
          targetWorkspaceId: resolved.value.childWorkspaceId,
          workId: resolved.value.workId,
        },
      );
      if (receipt.resolution._tag !== "Committed") {
        return yield* Effect.fail(
          actionError(
            receipt.resolution._tag === "TerminalRejected"
              ? JSON.stringify(receipt.resolution.error)
              : "ReviewDelivery Rework failed operationally",
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      }
      if (dependencies.waits !== undefined) {
        yield* ignoreBestEffortFailure(
          dependencies.tx.transact(
            dependencies.waits.clear(resolved.value.workId),
          ),
        );
      }
      yield* wakeChildAfterParentGuidance(
        dependencies,
        resolved.value.childWorkspaceId,
        resolved.value.workId,
      );
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: `DeliveryReworkRequested(${resolved.value.workId}, ${resolved.value.childWorkspaceId})`,
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("ReviewDelivery"))),
});

export const cancelChildWorkHandler = (
  dependencies: W2WActionDependencies,
): AgentActionHandler => ({
  action: "CancelChildWork",
  handle: ({ action, invocation, execution, context }) =>
    Effect.gen(function* () {
      if (action._tag !== "CancelChildWork") {
        return yield* Effect.fail(
          actionOperationalFailure("CancelChildWork.dispatch")(
            "CancelChildWork handler received a different AgentAction",
          ),
        );
      }
      const { childWorkspaceId, targetWork } =
        yield* resolveTargetChildOpenWork(
          dependencies,
          execution.workspaceId,
          action.targetWorkspaceRef,
          action.workId,
          "cancel_child_work",
        );
      if (targetWork === null) {
        return yield* Effect.fail(
          actionError("cancel_child_work requires an Open Work"),
        );
      }
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const commandId = generationScopedCommandId(
        "cancel-child-work-command",
        occurrence,
        context,
      );
      const payload: CancelWorkPayload = {
        workId: targetWork.workId,
        workspaceId: childWorkspaceId,
        expectedWorkRevision: targetWork.revision,
        reason: action.reason,
        provenance: {
          source: "ParentWorkspace",
          parentWorkspaceId: execution.workspaceId,
        },
      };
      const actor = context.principal as never;
      const receipt = yield* dependencies.gateway.execute<
        CancelWorkPayload,
        CancelWorkResult
      >(
        {
          commandType: "CancelWork",
          commandId,
          projectId: execution.projectId,
          actor,
          issuedAt: yield* dependencies.clock.now(),
          payload,
        },
        context,
        {
          _tag: "CancelWorkAuthority",
          principal: context.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "CancelWork",
            projectId: execution.projectId,
            actor,
            schemaVersion: "1",
            payload,
          }),
          projectId: execution.projectId,
          targetWorkspaceId: childWorkspaceId,
          workId: targetWork.workId,
        },
      );
      if (receipt.resolution._tag !== "Committed") {
        return yield* Effect.fail(
          actionError(
            receipt.resolution._tag === "TerminalRejected"
              ? JSON.stringify(receipt.resolution.error)
              : "CancelWork failed operationally",
            "action/canonical-rejected",
            "WaitForStateChange",
          ),
        );
      }
      let retired = false;
      if (action.retireWorkspace === true) {
        retired = yield* Effect.match(
          dependencies.tx.transact(
            Effect.gen(function* () {
              const childOpt =
                yield* dependencies.workspaces.findById(childWorkspaceId);
              if (Option.isNone(childOpt)) return false;
              const hasOpenWork =
                yield* dependencies.workspaces.hasOpenWork(childWorkspaceId);
              const activeChildren =
                yield* dependencies.workspaces.countActiveChildren(
                  childWorkspaceId,
                );
              const candidate = retireWorkspace(childOpt.value, {
                authorized: true,
                expectedRevision: childOpt.value.revision,
                isRoot: childOpt.value.parentWorkspaceId === null,
                hasActiveMainExecution: false,
                hasOpenWork,
                hasActiveChildWorkspace: activeChildren > 0,
                hasActiveResourceOwnershipClaim: false,
                incomingDependencies: [],
              });
              if (!candidate.ok) return false;
              yield* dependencies.workspaces.retireIfRevision(
                childWorkspaceId,
                childOpt.value.revision,
                incrementOrdinal(Revision)(childOpt.value.revision),
              );
              return true;
            }),
          ),
          { onFailure: () => false, onSuccess: (value) => value },
        );
      }
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: `ChildWorkCancelled(${targetWork.workId}, ${childWorkspaceId}${retired ? ", retired=true" : ""})`,
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("CancelChildWork"))),
});
