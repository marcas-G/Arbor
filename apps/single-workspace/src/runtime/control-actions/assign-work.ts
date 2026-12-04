import type {
  AgentAction,
  AgentActionError,
  AgentActionHandler,
  AgentActionOutcome,
  AgentLoopQualificationProbe,
} from "@arbor/agent-runtime";
import {
  type AssignWorkPayload,
  type AssignWorkResult,
  type CommandGatewayService,
  type CommandHandlerRegistryService,
  newUuid7,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  type CommandId as CommandIdType,
  type Execution,
  executionEpisode,
  formatW2WProtocolError,
  parse,
  WorkId,
  WorkRevision,
  type WorkspaceId,
  workEpisode,
} from "@arbor/domain";
import {
  type AssignWorkApprovalCommandEvidence,
  type AssignWorkCommandEvidence,
  type AssignWorkInboxChildEvidence,
  type AssignWorkTargetBindingRepositoryService,
  type ClockService,
  type CommandStoreService,
  type ControlApprovalStoreService,
  type DomainEventJournalService,
  type PermissionGrantRepositoryService,
  type RecoveryAttentionFactStoreService,
  sha256Hex,
  type TransactionPortService,
  type WorkRepositoryService,
  type WorkspacePlacementPortService,
  type WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { handleAssignWorkBindingReplay } from "./assign-work/receipt-binding.js";
import {
  actionError,
  actionOperationalFailure,
  findPriorCommandReceipt,
  generationScopedCommandId,
} from "./command-receipts.js";

export interface AssignWorkBindingAttentionQualificationEvent {
  readonly boundary: "AH10AfterAssignWorkBindingAttentionCommit";
  readonly executionId: string;
  readonly logicalActionId: string;
  readonly committedCommandId: string;
}

export type AssignWorkBindingAttentionQualificationProbe = (
  event: AssignWorkBindingAttentionQualificationEvent,
) => Promise<void>;

export interface AssignWorkDependencies {
  readonly gateway: CommandGatewayService;
  readonly commandHandlerRegistry?: CommandHandlerRegistryService;
  readonly commandReceipts?: Pick<CommandStoreService, "findResolution">;
  readonly workspaces: WorkspaceRepositoryService;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
  readonly placement?: WorkspacePlacementPortService;
  readonly bindings?: Pick<
    AssignWorkTargetBindingRepositoryService,
    "findByCommandId" | "findByExecutionAndAction"
  >;
  readonly bindingAttention?: Pick<
    RecoveryAttentionFactStoreService,
    "recordAssignWorkBindingFailure"
  >;
  readonly works?: WorkRepositoryService;
  readonly grants?: Pick<PermissionGrantRepositoryService, "findById">;
  readonly approvals?: Pick<ControlApprovalStoreService, "findById">;
  readonly journal?: DomainEventJournalService;
  readonly bindingAttentionQualificationProbe?: AssignWorkBindingAttentionQualificationProbe;
  readonly assignWorkAuthorizedBeforeCommandProbe?: AgentLoopQualificationProbe;
}

type AssignWorkAction = Extract<AgentAction, { readonly _tag: "AssignWork" }>;
type AssignWorkContext = Parameters<AgentActionHandler["handle"]>[0]["context"];
type AssignWorkHandleInput = Parameters<AgentActionHandler["handle"]>[0];

type AssignWorkApprovalId = NonNullable<
  AssignWorkHandleInput["assignWorkCommandReplay"]
>["approvalId"];

const assignWorkObservation = (
  text: string,
  approvalConsumption?: {
    readonly approvalId: AssignWorkApprovalId;
    readonly commandId: CommandIdType;
    readonly consumedRevision: number;
  },
): AgentActionOutcome => ({
  _tag: "Observation",
  source: "Runtime",
  observation: { text, truncated: false },
  ...(approvalConsumption === undefined ? {} : { approvalConsumption }),
});

const handleAssignWorkCommandReplay = (
  dependencies: AssignWorkDependencies,
  action: AssignWorkAction,
  execution: Execution,
  context: AssignWorkContext,
  logicalActionId: string | undefined,
  occurrence: string,
  targetWorkspaceId: WorkspaceId,
  payload: AssignWorkPayload,
  assignWorkEvidence: AssignWorkHandleInput["assignWorkEvidence"],
  assignWorkCommandReplay: NonNullable<
    AssignWorkHandleInput["assignWorkCommandReplay"]
  >,
): Effect.Effect<AgentActionOutcome, AgentActionError> =>
  Effect.gen(function* () {
    const journal = dependencies.journal;
    const blockReplay = () =>
      Effect.fail<AgentActionError>({
        _tag: "AgentActionRecoveryBlocked",
        executionId: execution.executionId,
        logicalActionId: logicalActionId ?? assignWorkCommandReplay.commandId,
      });
    if (
      context._tag !== "ExecutionOrigin" ||
      logicalActionId === undefined ||
      assignWorkEvidence?._tag !== "ActionApproval" ||
      assignWorkCommandReplay.approvalId !== assignWorkEvidence.approvalId ||
      assignWorkCommandReplay.approvalRevision !==
        assignWorkEvidence.approvalRevision ||
      assignWorkCommandReplay.consumedRevision !==
        assignWorkCommandReplay.approvalRevision + 1 ||
      targetWorkspaceId !== execution.workspaceId ||
      dependencies.commandReceipts === undefined ||
      dependencies.commandHandlerRegistry === undefined ||
      dependencies.works === undefined ||
      dependencies.approvals === undefined ||
      journal === undefined
    ) {
      return yield* blockReplay();
    }
    const prior = yield* findPriorCommandReceipt({
      context,
      namespace: "assign-work-command",
      occurrence,
      commandReceipts: dependencies.commandReceipts,
      tx: dependencies.tx,
      projectId: execution.projectId,
      commandType: "AssignWork",
      commandHandlerRegistry: dependencies.commandHandlerRegistry,
      operation: "AssignWork.currentWorkspaceReceiptReplay",
      lookupOperation: "AssignWork.receiptLookup",
      identityErrorMessage:
        "prior current-Workspace AssignWork receipt belongs to another Project",
    });
    if (
      prior._tag !== "Committed" ||
      prior.receipt.commandId !== assignWorkCommandReplay.commandId ||
      prior.receipt.semanticRequestFingerprint !==
        semanticRequestFingerprint({
          commandType: "AssignWork",
          projectId: execution.projectId,
          actor: context.principal as never,
          schemaVersion: "1",
          payload,
        })
    ) {
      return yield* blockReplay();
    }
    const result = prior.receipt.resolution.result;
    if (
      typeof result !== "object" ||
      result === null ||
      !("workId" in result) ||
      result.workId !== payload.workId ||
      !("workspaceId" in result) ||
      result.workspaceId !== execution.workspaceId
    ) {
      return yield* blockReplay();
    }
    const approval = yield* dependencies.tx.transact(
      dependencies.approvals.findById(assignWorkCommandReplay.approvalId),
    );
    const authority = assignWorkEvidence;
    if (
      Option.isNone(approval) ||
      approval.value.state !== "Consumed" ||
      approval.value.bindingProven !== true ||
      approval.value.revision !== assignWorkCommandReplay.consumedRevision ||
      approval.value.consumedBy !== assignWorkCommandReplay.commandId ||
      approval.value.projectId !== execution.projectId ||
      approval.value.workspaceId !== execution.workspaceId ||
      approval.value.executionId !== execution.executionId ||
      approval.value.stableActionId !== authority.stableActionId ||
      approval.value.actionDigest !== authority.actionDigest ||
      approval.value.targetRef !== execution.workspaceId ||
      approval.value.controlBasisDigest !== authority.controlBasisDigest ||
      approval.value.expiresAt !== authority.expiresAt ||
      authority.actionDigest !==
        sha256Hex(
          JSON.stringify({
            stableActionId: "core.control.assign-work",
            action,
          }),
        )
    ) {
      return yield* blockReplay();
    }
    const work = yield* dependencies.tx.transact(
      dependencies.works.findById(result.workId as WorkId),
    );
    if (
      Option.isNone(work) ||
      work.value.projectId !== execution.projectId ||
      work.value.workspaceId !== execution.workspaceId ||
      work.value.objective !== action.objective ||
      work.value.why !== action.why ||
      JSON.stringify(work.value.constraints) !==
        JSON.stringify(action.constraints) ||
      work.value.completionExpectation !== action.completionExpectation ||
      JSON.stringify(work.value.verificationMission) !==
        JSON.stringify(action.verificationMission) ||
      work.value.provenance.reason !== action.reason ||
      work.value.provenance.predecessorWorkId !==
        (workEpisode(execution)?.workId ?? null)
    ) {
      return yield* blockReplay();
    }
    const assignedEvents = yield* scanWorkAssignedEvents(
      journal,
      dependencies.tx,
      execution.projectId,
      assignWorkCommandReplay.commandId,
    );
    if (
      !isExactAssignedEvent(
        assignedEvents,
        execution,
        result.workId,
        action.objective,
      )
    ) {
      return yield* blockReplay();
    }
    return assignWorkObservation(
      `WorkAssigned(${result.workId}, ${execution.workspaceId})`,
      {
        approvalId: approval.value.approvalId,
        commandId: assignWorkCommandReplay.commandId,
        consumedRevision: approval.value.revision,
      },
    );
  }).pipe(Effect.mapError(actionOperationalFailure("AssignWork")));

const scanWorkAssignedEvents = (
  journal: DomainEventJournalService,
  tx: TransactionPortService,
  projectId: Execution["projectId"],
  commandId: CommandIdType,
) =>
  tx.transact(
    Effect.gen(function* () {
      const matches = [];
      let cursor = 0;
      for (;;) {
        const batch = yield* journal.readAfter(projectId, cursor, 512);
        for (const event of batch) {
          if (
            event.eventType === "WorkAssigned" &&
            event.causedByCommandId === commandId
          ) {
            matches.push(event);
          }
        }
        if (batch.length < 512) break;
        const last = batch[batch.length - 1];
        if (last === undefined || Number(last.sequence) <= cursor) {
          return yield* Effect.fail(
            actionOperationalFailure(
              "AssignWork.currentWorkspaceReceiptReplay",
            )("WorkAssigned journal scan did not advance"),
          );
        }
        cursor = Number(last.sequence);
      }
      return matches;
    }),
  );

const isExactAssignedEvent = (
  events: ReadonlyArray<import("@arbor/domain").DomainEvent<unknown>>,
  execution: Execution,
  workId: unknown,
  objective: string,
): boolean => {
  const ev = events[0];
  if (
    events.length !== 1 ||
    ev?.aggregateRef !== execution.workspaceId ||
    typeof ev.payload !== "object" ||
    ev.payload === null
  ) {
    return false;
  }
  const p = ev.payload as Record<string, unknown>;
  return (
    p.workId === workId &&
    p.workspaceId === execution.workspaceId &&
    p.projectId === execution.projectId &&
    p.objective === objective
  );
};
/** DID v1.26 VDC-5: model authors bounded Work semantics and the readable
 * provenance reason. Runtime binds target, identities, revisions,
 * predecessor and authority. */
export const assignWorkHandler = (
  dependencies: AssignWorkDependencies,
): AgentActionHandler => ({
  action: "AssignWork",
  handle: ({
    action,
    invocation,
    execution,
    context,
    logicalActionId,
    assignWorkEvidence,
    assignWorkReplay,
    assignWorkCommandReplay,
  }) =>
    Effect.gen(function* () {
      if (action._tag !== "AssignWork") {
        return yield* Effect.fail(
          actionOperationalFailure("AssignWork.dispatch")(
            "AssignWork handler received a different AgentAction",
          ),
        );
      }
      const episode = executionEpisode(execution);
      if (
        episode?._tag === "ConversationResponseEpisode" &&
        action.targetWorkspaceId !== undefined &&
        action.targetWorkspaceId !== execution.workspaceId
      ) {
        return yield* Effect.fail(
          actionError(
            "Root conversation can assign Work only to its current Workspace",
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      }
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      if (assignWorkReplay === true) {
        return yield* handleAssignWorkBindingReplay(
          dependencies,
          action,
          invocation,
          execution,
          context,
          logicalActionId,
          occurrence,
        );
      }
      if (
        action.targetWorkspaceId !== undefined &&
        action.targetWorkspaceId !== execution.workspaceId
      ) {
        return yield* Effect.fail(
          actionError(
            "AssignWork direct-child targets must use a resolved opaque targetWorkspaceRef",
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      }
      let resolvedChild:
        | import("@arbor/ports").ResolvedChildPlacementRef
        | undefined;
      let targetWorkspaceId = action.targetWorkspaceId ?? execution.workspaceId;
      if (action.targetWorkspaceRef !== undefined) {
        if (action.targetWorkspaceRef === "current") {
          targetWorkspaceId = execution.workspaceId;
        } else {
          if (dependencies.placement === undefined) {
            return yield* Effect.fail(
              actionError(
                "Workspace placement resolver is unavailable",
                "action/tool-unavailable",
                "WaitForStateChange",
              ),
            );
          }
          const resolved = yield* dependencies.placement.resolveChildRef(
            execution.workspaceId,
            action.targetWorkspaceRef,
          );
          if (Option.isNone(resolved)) {
            return yield* Effect.fail(
              actionError(
                "targetWorkspaceRef is stale, foreign, retired, or not a direct child",
                "action/target-unavailable",
                "RetryWithChangedInput",
              ),
            );
          }
          resolvedChild = resolved.value;
          targetWorkspaceId = resolved.value.targetWorkspaceId;
        }
      }
      const target = yield* dependencies.tx.transact(
        dependencies.workspaces.findById(targetWorkspaceId),
      );
      if (Option.isNone(target)) {
        return yield* Effect.fail(
          actionError("AssignWork target Workspace is missing"),
        );
      }
      const structurallyAuthorized =
        targetWorkspaceId === execution.workspaceId ||
        target.value.parentWorkspaceId === execution.workspaceId;
      if (
        !structurallyAuthorized ||
        target.value.projectId !== execution.projectId ||
        target.value.lifecycle !== "Active"
      ) {
        return yield* Effect.fail(
          actionError(
            "AssignWork target must be the current Workspace or its active direct child",
            "action/target-unavailable",
          ),
        );
      }
      const payload: AssignWorkPayload = {
        workId: parse(WorkId)(`wrk_${newUuid7("assign-work", occurrence)}`),
        workspaceId: targetWorkspaceId,
        expectedWorkspaceRevision: target.value.revision,
        objective: action.objective,
        why: action.why,
        constraints: action.constraints,
        completionExpectation: action.completionExpectation,
        verificationMission: action.verificationMission,
        provenance: {
          predecessorWorkId: workEpisode(execution)?.workId ?? null,
          reason: action.reason,
        },
        revision: parse(WorkRevision)(0),
      };
      if (assignWorkCommandReplay !== undefined) {
        return yield* handleAssignWorkCommandReplay(
          dependencies,
          action,
          execution,
          context,
          logicalActionId,
          occurrence,
          targetWorkspaceId,
          payload,
          assignWorkEvidence,
          assignWorkCommandReplay,
        );
      }
      if (context._tag === "ExecutionOrigin" && context.fencingGeneration > 0) {
        const prior = yield* findPriorCommandReceipt({
          context,
          namespace: "assign-work-command",
          occurrence,
          commandReceipts: dependencies.commandReceipts,
          commandType: "AssignWork",
          commandHandlerRegistry: dependencies.commandHandlerRegistry,
          tx: dependencies.tx,
          projectId: execution.projectId,
          operation: "AssignWork.priorReceipt",
          lookupOperation: "AssignWork.receiptLookup",
          identityErrorMessage:
            "prior Command receipt belongs to another Project",
        });
        if (prior._tag === "Committed") {
          const result = prior.receipt.resolution.result;
          if (
            typeof result !== "object" ||
            result === null ||
            !("workId" in result) ||
            result.workId !== payload.workId ||
            !("workspaceId" in result) ||
            result.workspaceId !== targetWorkspaceId
          ) {
            return yield* Effect.fail(
              actionOperationalFailure("AssignWork.priorReceipt")(
                "prior Committed result does not match the pinned action",
              ),
            );
          }
          return assignWorkObservation(
            `WorkAssigned(${payload.workId}, ${targetWorkspaceId})`,
          );
        }
        if (prior._tag === "TerminalRejected") {
          return yield* Effect.fail(
            actionError(
              "earlier command was terminally rejected",
              "action/canonical-rejected",
              "WaitForStateChange",
            ),
          );
        }
      }
      const commandId = generationScopedCommandId(
        "assign-work-command",
        occurrence,
        context,
      );
      let commandEvidence: AssignWorkCommandEvidence | undefined;
      let inboxChildEvidence: AssignWorkInboxChildEvidence | undefined;
      let approvalCommandEvidence:
        | AssignWorkApprovalCommandEvidence
        | undefined;
      if (resolvedChild !== undefined) {
        if (
          action.targetWorkspaceRef === undefined ||
          assignWorkEvidence === undefined ||
          logicalActionId === undefined
        ) {
          return yield* Effect.fail(
            actionError(
              formatW2WProtocolError({
                code: "AuthorityBindingFailed",
                reason:
                  "Direct-child AssignWork failed runtime action authorization binding (targetWorkspaceRef, control approval, or action identity missing).",
                allowedNextActions: [
                  "assign_work (with active direct-child targetWorkspaceRef)",
                  "list_workspaces",
                ],
                doNotMutate: ["allocate_workspace_sandbox"],
              }),
              "action/canonical-rejected",
              "WaitForStateChange",
            ),
          );
        }
        if (
          episode?._tag === "InboxEpisode" ||
          episode?._tag === "ConversationResponseEpisode"
        ) {
          inboxChildEvidence = {
            commandId,
            projectId: execution.projectId,
            executionId: execution.executionId,
            providerTurnId: invocation.providerTurnId,
            logicalActionId,
            callRef: invocation.callRef,
            parentWorkspaceId: execution.workspaceId,
            inboxEntryKey:
              episode._tag === "InboxEpisode"
                ? episode.entryKey
                : `conv:${episode.messageId}`,
            targetWorkspaceRef: action.targetWorkspaceRef,
            target: resolvedChild,
            authority: assignWorkEvidence,
            action: {
              _tag: "AssignWork",
              targetWorkspaceRef: action.targetWorkspaceRef,
              objective: action.objective,
              why: action.why,
              constraints: action.constraints,
              completionExpectation: action.completionExpectation,
              verificationMission: action.verificationMission,
              reason: action.reason,
            },
          };
        } else {
          if (payload.provenance.predecessorWorkId === null) {
            return yield* Effect.fail(
              actionError(
                formatW2WProtocolError({
                  code: "MissingParentWork",
                  reason:
                    "Direct-child AssignWork outside InboxEpisode/RootConversation requires an active Parent WorkEpisode (workId).",
                  allowedNextActions: ["list_workspaces", "read_workspace"],
                  doNotMutate: ["allocate_workspace_sandbox"],
                }),
                "action/canonical-rejected",
                "WaitForStateChange",
              ),
            );
          }
          commandEvidence = {
            commandId,
            projectId: execution.projectId,
            executionId: execution.executionId,
            providerTurnId: invocation.providerTurnId,
            logicalActionId,
            callRef: invocation.callRef,
            parentWorkspaceId: execution.workspaceId,
            parentWorkId: payload.provenance.predecessorWorkId,
            targetWorkspaceRef: action.targetWorkspaceRef,
            target: resolvedChild,
            authority: assignWorkEvidence,
            action: {
              _tag: "AssignWork",
              targetWorkspaceRef: action.targetWorkspaceRef,
              objective: action.objective,
              why: action.why,
              constraints: action.constraints,
              completionExpectation: action.completionExpectation,
              verificationMission: action.verificationMission,
              reason: action.reason,
            },
          };
        }
      } else if (
        assignWorkEvidence?._tag === "ActionApproval" &&
        context._tag === "ExecutionOrigin" &&
        logicalActionId !== undefined
      ) {
        approvalCommandEvidence = {
          commandId,
          projectId: execution.projectId,
          executionId: execution.executionId,
          providerTurnId: invocation.providerTurnId,
          logicalActionId,
          callRef: invocation.callRef,
          workspaceId: execution.workspaceId,
          authority: assignWorkEvidence,
          action,
        };
      }
      if (
        assignWorkEvidence?._tag === "ActionApproval" &&
        (context._tag !== "ExecutionOrigin" || logicalActionId === undefined)
      ) {
        return yield* Effect.fail(
          actionOperationalFailure("AssignWork.approvalEvidence")(
            "approved AssignWork requires the pinned Runtime action identity",
          ),
        );
      }
      if (
        commandEvidence !== undefined &&
        dependencies.assignWorkAuthorizedBeforeCommandProbe !== undefined
      ) {
        yield* Effect.promise(
          () =>
            dependencies.assignWorkAuthorizedBeforeCommandProbe?.({
              boundary: "AH10AfterAssignWorkAuthorizedBeforeCommandSubmission",
              providerTurnId: String(invocation.providerTurnId),
              executionId: String(execution.executionId),
              logicalActionId: commandEvidence?.logicalActionId,
              callRef: commandEvidence?.callRef,
              actionIndex: invocation.outputPosition,
            }) ?? Promise.resolve(),
        );
      }
      const receipt = yield* dependencies.gateway.execute<
        AssignWorkPayload,
        AssignWorkResult
      >(
        {
          commandType: "AssignWork",
          commandId,
          projectId: execution.projectId,
          actor: context.principal as never,
          issuedAt: yield* dependencies.clock.now(),
          payload,
          ...(commandEvidence === undefined
            ? {}
            : { assignWorkEvidence: commandEvidence }),
          ...(inboxChildEvidence === undefined
            ? {}
            : { assignWorkInboxChildEvidence: inboxChildEvidence }),
          ...(approvalCommandEvidence === undefined
            ? {}
            : { assignWorkApprovalEvidence: approvalCommandEvidence }),
        },
        context,
        {
          _tag: "AssignWorkAuthority",
          principal: context.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "AssignWork",
            projectId: execution.projectId,
            actor: context.principal as never,
            schemaVersion: "1",
            payload,
          }),
          projectId: execution.projectId,
          targetWorkspaceId,
        },
      );
      if (
        receipt.commandId !== commandId ||
        receipt.resolution._tag !== "Committed"
      ) {
        return yield* Effect.fail(
          actionError(
            receipt.resolution._tag === "TerminalRejected"
              ? JSON.stringify(receipt.resolution.error)
              : "AssignWork failed operationally",
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      }
      const approvalAuthority =
        commandEvidence?.authority._tag === "ActionApproval"
          ? commandEvidence.authority
          : inboxChildEvidence?.authority._tag === "ActionApproval"
            ? inboxChildEvidence.authority
            : approvalCommandEvidence?.authority;
      return assignWorkObservation(
        `WorkAssigned(${receipt.resolution.result.workId}, ${targetWorkspaceId})`,
        approvalAuthority === undefined
          ? undefined
          : {
              approvalId: approvalAuthority.approvalId,
              commandId,
              consumedRevision: approvalAuthority.approvalRevision + 1,
            },
      );
    }).pipe(Effect.mapError(actionOperationalFailure("AssignWork"))),
});
