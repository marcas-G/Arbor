import type {
  AgentAction,
  AgentActionError,
  AgentActionHandler,
  AgentActionOutcome,
  AgentLoopQualificationProbe,
} from "@arbor/agent-runtime";
import type {
  CommandGatewayService,
  CommandHandlerRegistryService,
} from "@arbor/application";
import {
  type CommandId as CommandIdType,
  type Execution,
  workEpisode,
} from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import type {
  AssignWorkBindingFailureCode,
  AssignWorkTargetBinding,
  AssignWorkTargetBindingRepositoryService,
  ClockService,
  CommandStoreService,
  ControlApprovalStoreError,
  ControlApprovalStoreService,
  DomainEventJournalError,
  DomainEventJournalService,
  PermissionGrantRepositoryError,
  PermissionGrantRepositoryService,
  RecoveryAttentionFactStoreService,
  TransactionOperationalFailure,
  TransactionPortService,
  WorkRepositoryError,
  WorkRepositoryService,
  WorkspacePlacementPortService,
  WorkspaceRepositoryError,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option } from "effect";
import {
  actionOperationalFailure,
  findPriorCommandReceipt,
  type PriorCommittedCommandReceipt,
} from "../command-receipts.js";

/** E09: the AssignWork receipt-binding validator keeps its narrow typed
 * failures (the ports repository/store/journal reads it performs plus the
 * transaction channel) while composing inside the assignWorkHandler; the
 * handler folds exactly once at the AgentActionHandler boundary it owns. */
export type AssignWorkReceiptBindingError =
  | WorkspaceRepositoryError
  | WorkRepositoryError
  | PermissionGrantRepositoryError
  | ControlApprovalStoreError
  | DomainEventJournalError
  | TransactionOperationalFailure;

export const validateAssignWorkReceiptBinding = (input: {
  readonly binding: AssignWorkTargetBinding;
  readonly prior: PriorCommittedCommandReceipt;
  readonly action: Extract<AgentAction, { readonly _tag: "AssignWork" }>;
  readonly execution: import("@arbor/domain").Execution;
  readonly invocation: import("@arbor/model-context").ToolInvocation;
  readonly logicalActionId: string;
  readonly workspaces: WorkspaceRepositoryService;
  readonly works: WorkRepositoryService;
  readonly tx: TransactionPortService;
  readonly journal: DomainEventJournalService;
  readonly grants: Pick<PermissionGrantRepositoryService, "findById">;
  readonly approvals: Pick<ControlApprovalStoreService, "findById">;
}): Effect.Effect<
  AssignWorkBindingFailureCode | null,
  AssignWorkReceiptBindingError
> =>
  Effect.gen(function* () {
    const { binding, prior, action, execution, invocation } = input;
    const receipt = prior;
    if (
      binding.schemaVersion !== 1 ||
      binding.targetRefEncodingVersion !== 1 ||
      binding.targetLifecycleAtCommit !== "Active"
    ) {
      return "MalformedBinding";
    }
    if (
      binding.commandId !== receipt.commandId ||
      binding.projectId !== execution.projectId ||
      receipt.projectId !== execution.projectId ||
      binding.executionId !== execution.executionId
    ) {
      return "ReceiptMismatch";
    }
    if (
      binding.parentWorkspaceId !== execution.workspaceId ||
      binding.targetWorkspaceRef !== action.targetWorkspaceRef ||
      binding.targetWorkspaceRef === undefined ||
      binding.targetWorkspaceRef === "current"
    ) {
      return "RefMismatch";
    }
    if (
      binding.providerTurnId !== invocation.providerTurnId ||
      binding.logicalActionId !== input.logicalActionId ||
      binding.callRef !== invocation.callRef
    ) {
      return "SourceActionMismatch";
    }
    const actionDigest = sha256Hex(
      JSON.stringify({
        stableActionId: "core.control.assign-work",
        action,
      }),
    );
    if (
      binding.authority.actionDigest !== actionDigest ||
      binding.authority.targetRef !== binding.targetWorkspaceRef
    ) {
      return "AuthorityMismatch";
    }
    const receiptResult = receipt.resolution.result;
    if (
      typeof receiptResult !== "object" ||
      receiptResult === null ||
      !("workId" in receiptResult) ||
      receiptResult.workId !== binding.workId ||
      !("workspaceId" in receiptResult) ||
      receiptResult.workspaceId !== binding.targetWorkspaceId ||
      !("lifecycle" in receiptResult) ||
      receiptResult.lifecycle !== "Open" ||
      !("revision" in receiptResult) ||
      receiptResult.revision !== 0
    ) {
      return "ReceiptMismatch";
    }
    const parent = yield* input.tx.transact(
      input.workspaces.findById(binding.parentWorkspaceId),
    );
    const target = yield* input.tx.transact(
      input.workspaces.findById(binding.targetWorkspaceId),
    );
    const parentWork = yield* input.tx.transact(
      input.works.findById(binding.parentWorkId),
    );
    const work = yield* input.tx.transact(input.works.findById(binding.workId));
    if (
      Option.isNone(parent) ||
      Option.isNone(target) ||
      parent.value.projectId !== binding.projectId ||
      target.value.projectId !== binding.projectId ||
      target.value.parentWorkspaceId !== binding.parentWorkspaceId
    ) {
      return "ForeignTarget";
    }
    if (
      Option.isNone(parentWork) ||
      parentWork.value.projectId !== binding.projectId ||
      parentWork.value.workspaceId !== binding.parentWorkspaceId ||
      binding.parentWorkId !== workEpisode(execution)?.workId
    ) {
      return "PlacementMismatch";
    }
    const expectedProvenance = {
      predecessorWorkId: binding.parentWorkId,
      reason: action.reason,
    };
    if (
      binding.predecessorWorkId !== binding.parentWorkId ||
      binding.workProvenanceJson !== JSON.stringify(expectedProvenance)
    ) {
      return "ProvenanceMismatch";
    }
    if (
      Option.isNone(work) ||
      work.value.projectId !== binding.projectId ||
      work.value.workspaceId !== binding.targetWorkspaceId ||
      work.value.objective !== action.objective ||
      work.value.why !== action.why ||
      JSON.stringify(work.value.constraints) !==
        JSON.stringify(action.constraints) ||
      work.value.completionExpectation !== action.completionExpectation ||
      JSON.stringify(work.value.verificationMission) !==
        JSON.stringify(action.verificationMission) ||
      JSON.stringify(work.value.provenance) !== binding.workProvenanceJson
    ) {
      return "WorkMismatch";
    }
    if (binding.authority._tag === "PermissionGrant") {
      const grant = yield* input.tx.transact(
        input.grants.findById(binding.authority.permissionGrantId),
      );
      if (
        Option.isNone(grant) ||
        grant.value.revision !== binding.authority.permissionGrantRevision ||
        grant.value.capability !== binding.authority.capability ||
        grant.value.target !== binding.authority.targetRef ||
        grant.value.validFrom !== binding.authority.validFrom ||
        (grant.value.expiresAt ?? null) !== binding.authority.expiresAt ||
        (binding.authority.subjectKind === "WorkspaceAgent" &&
          (grant.value.subject?._tag !== "WorkspaceAgent" ||
            grant.value.subject.workspaceId !==
              binding.authority.subjectRef)) ||
        (binding.authority.subjectKind === "Execution" &&
          (grant.value.subject?._tag !== "Execution" ||
            grant.value.subject.executionId !== binding.authority.subjectRef))
      ) {
        return "AuthorityMismatch";
      }
    } else {
      const approval = yield* input.tx.transact(
        input.approvals.findById(binding.authority.approvalId),
      );
      if (
        Option.isNone(approval) ||
        approval.value.bindingProven !== true ||
        approval.value.state !== "Consumed" ||
        approval.value.revision !== binding.authority.approvalRevision + 1 ||
        approval.value.consumedBy !== binding.commandId ||
        approval.value.projectId !== binding.authority.projectId ||
        approval.value.workspaceId !== binding.authority.workspaceId ||
        approval.value.executionId !== binding.authority.executionId ||
        approval.value.stableActionId !== binding.authority.stableActionId ||
        approval.value.actionDigest !== binding.authority.actionDigest ||
        approval.value.targetRef !== binding.authority.targetRef ||
        approval.value.controlBasisDigest !==
          binding.authority.controlBasisDigest ||
        approval.value.expiresAt !== binding.authority.expiresAt
      ) {
        return "AuthorityMismatch";
      }
    }
    const events = yield* input.tx.transact(
      Effect.gen(function* () {
        const last = yield* input.journal.lastSequence(binding.projectId);
        return last === 0
          ? []
          : yield* input.journal.readAfter(binding.projectId, 0, last);
      }),
    );
    const workAssigned = events.filter((event) => {
      if (
        event.eventType !== "WorkAssigned" ||
        event.causedByCommandId !== binding.commandId ||
        event.aggregateRef !== binding.targetWorkspaceId
      ) {
        return false;
      }
      const payload =
        typeof event.payload === "object" && event.payload !== null
          ? (event.payload as Record<string, unknown>)
          : {};
      return (
        payload.workId === binding.workId &&
        payload.workspaceId === binding.targetWorkspaceId &&
        payload.projectId === binding.projectId &&
        payload.objective === action.objective
      );
    });
    if (workAssigned.length !== 1) return "EventMismatch";
    return null;
  });

export interface AssignWorkBindingReplayDependencies {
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
  readonly bindingAttentionQualificationProbe?: (event: {
    readonly boundary: "AH10AfterAssignWorkBindingAttentionCommit";
    readonly executionId: string;
    readonly logicalActionId: string;
    readonly committedCommandId: string;
  }) => Promise<void>;
  readonly assignWorkAuthorizedBeforeCommandProbe?: AgentLoopQualificationProbe;
}

const recordAssignWorkBindingBlocked = (
  dependencies: AssignWorkBindingReplayDependencies,
  execution: Execution,
  logicalActionId: string,
  committedCommandId: CommandIdType,
  failureCode: AssignWorkBindingFailureCode,
): Effect.Effect<never, AgentActionError> =>
  Effect.gen(function* () {
    if (dependencies.bindingAttention === undefined) {
      return yield* Effect.fail<AgentActionError>(
        actionOperationalFailure("AssignWork.bindingAttentionStore")(
          "P9 AssignWork binding failure store is unavailable",
        ),
      );
    }
    yield* dependencies.tx.transact(
      dependencies.bindingAttention.recordAssignWorkBindingFailure({
        projectId: execution.projectId,
        executionId: execution.executionId,
        targetWorkspaceId: execution.workspaceId,
        logicalActionId,
        committedCommandId,
        failureCode,
        firstDetectedAt: yield* dependencies.clock.now(),
      }),
    );
    if (dependencies.bindingAttentionQualificationProbe !== undefined) {
      yield* Effect.promise(
        () =>
          dependencies.bindingAttentionQualificationProbe?.({
            boundary: "AH10AfterAssignWorkBindingAttentionCommit",
            executionId: execution.executionId,
            logicalActionId,
            committedCommandId,
          }) ?? Promise.resolve(),
      );
    }
    return yield* Effect.fail<AgentActionError>({
      _tag: "AgentActionRecoveryBlocked",
      executionId: execution.executionId,
      logicalActionId,
    });
  }).pipe(Effect.mapError(actionOperationalFailure("AssignWork")));

export const handleAssignWorkBindingReplay = (
  dependencies: AssignWorkBindingReplayDependencies,
  action: Extract<AgentAction, { readonly _tag: "AssignWork" }>,
  invocation: ToolInvocation,
  execution: Execution,
  context: Parameters<AgentActionHandler["handle"]>[0]["context"],
  logicalActionId: string | undefined,
  occurrence: string,
): Effect.Effect<AgentActionOutcome, AgentActionError> =>
  Effect.gen(function* () {
    if (context._tag !== "ExecutionOrigin" || logicalActionId === undefined) {
      return yield* Effect.fail(
        actionOperationalFailure("AssignWork.receiptFirst")(
          "receipt-first recovery omitted its pinned execution action",
        ),
      );
    }
    const block = (
      committedCommandId: CommandIdType,
      failureCode: AssignWorkBindingFailureCode,
    ) =>
      recordAssignWorkBindingBlocked(
        dependencies,
        execution,
        logicalActionId,
        committedCommandId,
        failureCode,
      );
    const prior = yield* findPriorCommandReceipt({
      context,
      namespace: "assign-work-command",
      occurrence,
      commandReceipts: dependencies.commandReceipts,
      tx: dependencies.tx,
      projectId: execution.projectId,
      commandType: "AssignWork",
      commandHandlerRegistry: dependencies.commandHandlerRegistry,
      onCommittedDecodeFailure: (commandId) =>
        block(commandId, "ReceiptMismatch"),
      operation: "AssignWork.priorReceipt",
      lookupOperation: "AssignWork.receiptLookup",
      identityErrorMessage: "prior Command receipt belongs to another Project",
    });
    if (prior._tag !== "Committed") {
      return yield* Effect.fail(
        actionOperationalFailure("AssignWork.receiptFirst")(
          "authorizer observed a prior Committed receipt which receipt-first lookup could not reproduce",
        ),
      );
    }
    if (
      dependencies.bindings === undefined ||
      dependencies.works === undefined ||
      dependencies.grants === undefined ||
      dependencies.approvals === undefined ||
      dependencies.journal === undefined
    ) {
      return yield* Effect.fail(
        actionOperationalFailure("AssignWork.bindingRecovery")(
          "proof-complete AssignWork binding recovery dependencies are unavailable",
        ),
      );
    }
    const rows = yield* dependencies.tx
      .transact(
        dependencies.bindings.findByExecutionAndAction(
          execution.executionId,
          logicalActionId,
        ),
      )
      .pipe(
        Effect.catchTag("PersistenceCorruption", () =>
          Effect.succeed(
            null as unknown as ReadonlyArray<AssignWorkTargetBinding>,
          ),
        ),
      );
    if (rows === null)
      return yield* block(prior.receipt.commandId, "MalformedBinding");
    if (rows.length > 1)
      return yield* block(prior.receipt.commandId, "DuplicateBinding");
    const binding = rows[0];
    if (binding === undefined)
      return yield* block(prior.receipt.commandId, "LegacyUnbound");
    if (binding.commandId !== prior.receipt.commandId) {
      return yield* block(prior.receipt.commandId, "SourceActionMismatch");
    }
    const exact = yield* dependencies.tx
      .transact(dependencies.bindings.findByCommandId(prior.receipt.commandId))
      .pipe(
        Effect.catchTag("PersistenceCorruption", () =>
          Effect.succeed(Option.none<AssignWorkTargetBinding>()),
        ),
      );
    if (Option.isNone(exact))
      return yield* block(prior.receipt.commandId, "MalformedBinding");
    const validation = yield* validateAssignWorkReceiptBinding({
      binding,
      prior: prior.receipt,
      action,
      execution,
      invocation,
      logicalActionId,
      workspaces: dependencies.workspaces,
      works: dependencies.works,
      tx: dependencies.tx,
      journal: dependencies.journal,
      grants: dependencies.grants,
      approvals: dependencies.approvals,
    });
    if (validation !== null)
      return yield* block(prior.receipt.commandId, validation);
    return {
      _tag: "Observation" as const,
      source: "Runtime" as const,
      observation: {
        text: `WorkAssigned(${binding.workId}, ${binding.targetWorkspaceId})`,
        truncated: false,
      },
    };
  }).pipe(Effect.mapError(actionOperationalFailure("AssignWork")));
