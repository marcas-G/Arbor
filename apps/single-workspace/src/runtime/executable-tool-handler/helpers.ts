import type {
  ExecutableInvocationHandler,
  ExecutableInvocationOutcome,
} from "@arbor/agent-runtime";
import { issueExecutableApproval } from "@arbor/application";
import {
  type ExecutionId,
  type ProjectId,
  ProviderTurnId,
  parse,
  type ToolInvocationId,
  type Verification,
  type WorkspaceId,
} from "@arbor/domain";
import {
  type CanonicalToolObservation,
  deriveLegacyToolInvocationId,
  deriveToolInvocationId,
  type ExecutableApprovalBinding,
  type ExecutableApprovalRecord,
  type ExecutableApprovalStoreService,
  executableApprovalBindingMatches,
  type InvocationAuthority,
  type SandboxProcessPolicyResolution,
  sha256Hex,
  type ToolExecutionContext,
  type ToolIntent,
  type ToolInvocationRecord,
  type TransactionPortService,
} from "@arbor/ports";
import { bounded } from "@arbor/tool-runtime";
import { Effect, Option } from "effect";
import {
  type executeToolRuntimeWithPreparationGuard,
  formatToolRuntimeOutcomeForProbe,
} from "../../sandbox/verification-runtime-directory.js";
import type { ExecutableToolHandlerQualificationProbe } from "./outcome.js";

export type HandleInput = Parameters<ExecutableInvocationHandler["handle"]>[0];

export interface ExecutableApprovalDependencies {
  readonly store: ExecutableApprovalStoreService;
  readonly transaction: TransactionPortService;
  readonly resolveCandidate: (input: {
    readonly binding: ExecutableApprovalBinding;
    readonly authority: InvocationAuthority;
    readonly requestedAt: string;
    readonly requestedCapabilities: ReadonlyArray<string>;
    readonly delegationDepth: number;
    readonly executionRole?: "Verifier" | "ReadOnlySubagent";
  }) => Effect.Effect<
    { readonly approvalId: string; readonly expiresAt: string },
    unknown
  >;
}

export type LegacyInvocationLookup = (
  id: ToolInvocationId,
) => Effect.Effect<Option.Option<ToolInvocationRecord>, unknown>;

export type VerificationFinder = (
  executionId: ExecutionId,
) => Effect.Effect<Option.Option<Verification>, unknown>;

export type SandboxPolicyMaterializer = (input: {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId;
  readonly now: string;
}) => Effect.Effect<SandboxProcessPolicyResolution | undefined>;

export type IndependentVerificationPolicyPreparer = (input: {
  readonly executionId: ExecutionId;
  readonly now: string;
}) => Effect.Effect<SandboxProcessPolicyResolution | undefined>;

export const resolveExactRecoveryBindingIdentity = (
  input: Pick<
    HandleInput,
    | "recoveryBindingIdentity"
    | "action"
    | "providerTurnId"
    | "execution"
    | "invocation"
  >,
) =>
  input.recoveryBindingIdentity ??
  (input.action !== undefined && input.providerTurnId !== undefined
    ? {
        executionId: input.execution.executionId,
        providerTurnId: parse(ProviderTurnId)(input.providerTurnId),
        logicalStepNo: input.action.logicalStepNo,
        repairAttempt: input.action.repairAttempt,
        logicalActionId: input.action.logicalActionId,
        actionIndex: input.action.actionIndex,
        callRef: input.invocation.callRef,
      }
    : undefined);

export const resolveExecutionFence = (
  context: HandleInput["context"],
  executionId: ExecutionId,
) =>
  context._tag === "ExecutionOrigin" &&
  context.workerId !== undefined &&
  context.workerIncarnationId !== undefined
    ? {
        executionId,
        workerId: context.workerId,
        workerIncarnationId: context.workerIncarnationId,
        fencingGeneration: context.fencingGeneration,
      }
    : undefined;

export const resolveInvocationId = (
  execution: HandleInput["execution"],
  invocation: HandleInput["invocation"],
  legacyLookup: LegacyInvocationLookup | undefined,
) =>
  Effect.gen(function* () {
    const derivedId = deriveToolInvocationId(
      execution.executionId,
      invocation.callRef,
    );
    if (legacyLookup === undefined) return derivedId;
    const oldId = deriveLegacyToolInvocationId(invocation.callRef);
    const old = yield* legacyLookup(oldId).pipe(
      Effect.mapError((cause) => ({
        _tag: "AgentActionOperationalFailure" as const,
        operation: "LegacyToolInvocationLookup",
        cause,
      })),
    );
    if (
      Option.isSome(old) &&
      old.value.executionId === execution.executionId &&
      old.value.workspaceId === execution.workspaceId &&
      old.value.toolName === invocation.toolName &&
      old.value.argumentsJson === invocation.argumentsJson
    ) {
      return oldId;
    }
    return derivedId;
  });

export const lookupCurrentApproval = (
  executionId: ExecutionId,
  action: HandleInput["action"],
  approvalDependencies: ExecutableApprovalDependencies | undefined,
) =>
  Effect.gen(function* () {
    if (action === undefined || approvalDependencies === undefined) {
      return undefined;
    }
    const existing = yield* approvalDependencies.transaction
      .transact(
        approvalDependencies.store.findByActionKey({
          executionId,
          logicalStepNo: action.logicalStepNo,
          repairAttempt: action.repairAttempt,
          actionIndex: action.actionIndex,
          logicalActionId: action.logicalActionId,
        }),
      )
      .pipe(
        Effect.mapError((cause) => ({
          _tag: "AgentActionOperationalFailure" as const,
          operation: "ExecutableApprovalReplayLookup",
          cause,
        })),
      );
    return Option.isSome(existing) ? existing.value : undefined;
  });

const matchesExactRecoveryRecord = (
  record: ToolInvocationRecord,
  invocationId: ToolInvocationId,
  input: Pick<HandleInput, "execution" | "invocation" | "providerTurnId">,
  action: NonNullable<HandleInput["action"]>,
  exactIdentity: NonNullable<
    ReturnType<typeof resolveExactRecoveryBindingIdentity>
  >,
  currentApproval: ExecutableApprovalRecord | undefined,
): boolean => {
  const exactApproval =
    currentApproval !== undefined &&
    currentApproval.state === "Consumed" &&
    currentApproval.consumedBy === invocationId &&
    record.approvalId === currentApproval.approvalId;
  const exactNativeNoEffectReplay =
    record.settlement?._tag === "Denied" &&
    (record.settlement.reasonCode === "ProcessExecutionDisabled" ||
      record.settlement.reasonCode === "NativeOsTupleUnavailable") &&
    record.settledAt !== null;
  const settlementEligible =
    (record.settledAt === null && record.settlement === null) ||
    exactNativeNoEffectReplay;
  const identityMatches =
    exactIdentity.executionId === input.execution.executionId &&
    exactIdentity.providerTurnId === input.providerTurnId &&
    exactIdentity.logicalStepNo === action.logicalStepNo &&
    exactIdentity.repairAttempt === action.repairAttempt &&
    exactIdentity.logicalActionId === action.logicalActionId &&
    exactIdentity.actionIndex === action.actionIndex &&
    exactIdentity.callRef === input.invocation.callRef;
  return (
    record.invocationId === invocationId &&
    record.executionId === input.execution.executionId &&
    record.workspaceId === input.execution.workspaceId &&
    record.toolName === input.invocation.toolName &&
    record.argumentsJson === input.invocation.argumentsJson &&
    record.effectAdmissionState === "NotAdmitted" &&
    settlementEligible &&
    exactApproval &&
    identityMatches
  );
};

export const lookupRecoveryInvocationRecord = (params: {
  readonly matchingRefsCount: number;
  readonly invocationId: ToolInvocationId;
  readonly input: Pick<
    HandleInput,
    "execution" | "invocation" | "action" | "providerTurnId"
  >;
  readonly exactIdentity: ReturnType<
    typeof resolveExactRecoveryBindingIdentity
  >;
  readonly currentApproval: ExecutableApprovalRecord | undefined;
  readonly legacyLookup: LegacyInvocationLookup | undefined;
}) =>
  Effect.gen(function* () {
    const {
      matchingRefsCount,
      invocationId,
      input,
      exactIdentity,
      currentApproval,
      legacyLookup,
    } = params;
    if (
      matchingRefsCount !== 0 ||
      input.action === undefined ||
      exactIdentity === undefined ||
      legacyLookup === undefined
    ) {
      return undefined;
    }
    const existing = yield* legacyLookup(invocationId).pipe(
      Effect.mapError((cause) => ({
        _tag: "AgentActionOperationalFailure" as const,
        operation: "ExactNotAdmittedRecoveryLookup",
        cause,
      })),
    );
    if (Option.isNone(existing)) return undefined;
    return matchesExactRecoveryRecord(
      existing.value,
      invocationId,
      input,
      input.action,
      exactIdentity,
      currentApproval,
    )
      ? existing.value
      : undefined;
  });

export const resolveIndependentVerificationTarget = (params: {
  readonly toolName: string;
  readonly execution: HandleInput["execution"];
  readonly currentEpisode: ToolExecutionContext["executionEpisodeBinding"];
  readonly findVerification: VerificationFinder | undefined;
}) =>
  Effect.gen(function* () {
    const { toolName, execution, currentEpisode, findVerification } = params;
    if (toolName !== "shell" || currentEpisode !== undefined) {
      return undefined;
    }
    if (
      execution.binding._tag !== "ExecutionBoundAgentBinding" ||
      findVerification === undefined
    ) {
      return yield* Effect.fail({
        _tag: "AgentActionRejected" as const,
        code: "action/tool-unavailable" as const,
        safeMessage:
          "shell has no supported sandbox policy binding for this execution; no command ran. Use available read-only evidence and report unverified criteria as Unknown.",
        correction: "ChooseAlternative" as const,
      });
    }
    const verification = yield* findVerification(execution.executionId).pipe(
      Effect.mapError((cause) => ({
        _tag: "AgentActionOperationalFailure" as const,
        operation: "VerificationTargetLookup",
        cause,
      })),
    );
    if (
      Option.isNone(verification) ||
      verification.value.state.status !== "Open" ||
      verification.value.ownerWorkspaceId !== execution.workspaceId ||
      !verification.value.verificationExecutionIds.includes(
        execution.executionId,
      )
    ) {
      return yield* Effect.fail({
        _tag: "AgentActionRejected" as const,
        code: "action/tool-unavailable" as const,
        safeMessage:
          "verifier execution is not bound to an open Verification; no command ran",
        correction: "ChooseAlternative" as const,
      });
    }
    return {
      verificationId: verification.value.verificationId,
      workId: verification.value.workId,
      targetWorkRevision: verification.value.targetWorkRevision,
    };
  });

const buildSandboxPolicyResolver = (params: {
  readonly toolName: string;
  readonly execution: HandleInput["execution"];
  readonly independentVerificationTarget:
    | ToolExecutionContext["independentVerificationTarget"]
    | undefined;
  readonly prepareIndependentVerificationProcessPolicy:
    | IndependentVerificationPolicyPreparer
    | undefined;
  readonly materializeSandboxProcessPolicy:
    | SandboxPolicyMaterializer
    | undefined;
}) => {
  if (params.toolName !== "shell") return {};
  if (
    params.independentVerificationTarget !== undefined &&
    params.prepareIndependentVerificationProcessPolicy !== undefined
  ) {
    const prepare = params.prepareIndependentVerificationProcessPolicy;
    return {
      resolveSandboxProcessPolicy: ({ now }: { readonly now: string }) =>
        prepare({ executionId: params.execution.executionId, now }),
    };
  }
  if (params.materializeSandboxProcessPolicy !== undefined) {
    const materialize = params.materializeSandboxProcessPolicy;
    return {
      resolveSandboxProcessPolicy: ({ now }: { readonly now: string }) =>
        materialize({
          projectId: params.execution.projectId,
          workspaceId: params.execution.workspaceId,
          executionId: params.execution.executionId,
          now,
        }),
    };
  }
  return {};
};

export const buildToolExecutionContext = (params: {
  readonly input: HandleInput;
  readonly requestedAt: string;
  readonly executionFence: NonNullable<
    ReturnType<typeof resolveExecutionFence>
  >;
  readonly currentEpisode: ToolExecutionContext["executionEpisodeBinding"];
  readonly independentVerificationTarget:
    | ToolExecutionContext["independentVerificationTarget"]
    | undefined;
  readonly exactRecoveryBindingIdentity: ReturnType<
    typeof resolveExactRecoveryBindingIdentity
  >;
  readonly currentApproval: ExecutableApprovalRecord | undefined;
  readonly prepareIndependentVerificationProcessPolicy:
    | IndependentVerificationPolicyPreparer
    | undefined;
  readonly materializeSandboxProcessPolicy:
    | SandboxPolicyMaterializer
    | undefined;
}): ToolExecutionContext => {
  const { input, currentEpisode, independentVerificationTarget } = params;
  const controlBasisDigest = sha256Hex(JSON.stringify(input.controlBasis));
  return {
    executionId: input.execution.executionId,
    ...(currentEpisode === undefined
      ? {}
      : { executionEpisodeBinding: currentEpisode }),
    ...(independentVerificationTarget === undefined
      ? {}
      : { independentVerificationTarget }),
    workspaceId: input.execution.workspaceId,
    sessionId: input.execution.sessionId,
    projectId: input.execution.projectId,
    actor: input.context.principal as never,
    authenticatedPrincipal: input.context.principal,
    controlBasisDigest,
    ...(params.exactRecoveryBindingIdentity === undefined
      ? {}
      : { recoveryBindingIdentity: params.exactRecoveryBindingIdentity }),
    ...(input.recoveryBindingPolicyRevisions === undefined
      ? {}
      : {
          recoveryBindingPolicyRevisions: input.recoveryBindingPolicyRevisions,
        }),
    ...(input.providerTurnId === undefined
      ? {}
      : { providerTurnId: input.providerTurnId }),
    ...(input.logicalActionId === undefined
      ? {}
      : { logicalActionId: input.logicalActionId }),
    executionFence: params.executionFence,
    delegationDepth:
      input.execution.binding._tag === "ExecutionBoundAgentBinding" ? 1 : 0,
    requestedAt: params.requestedAt,
    ...buildSandboxPolicyResolver({
      toolName: input.invocation.toolName,
      execution: input.execution,
      independentVerificationTarget,
      prepareIndependentVerificationProcessPolicy:
        params.prepareIndependentVerificationProcessPolicy,
      materializeSandboxProcessPolicy: params.materializeSandboxProcessPolicy,
    }),
    ...(params.currentApproval === undefined
      ? {}
      : {
          executableApproval: {
            approvalId: params.currentApproval.approvalId,
            expectedRevision:
              params.currentApproval.state === "Consumed"
                ? params.currentApproval.revision - 1
                : params.currentApproval.revision,
            state: params.currentApproval.state,
            binding: params.currentApproval,
          },
        }),
  };
};

type GuardedInvokeResult = Effect.Success<
  ReturnType<typeof executeToolRuntimeWithPreparationGuard>
>;

export const emitRuntimeOutcomeProbe = (params: {
  readonly qualificationProbe:
    | ExecutableToolHandlerQualificationProbe
    | undefined;
  readonly input: HandleInput;
  readonly intent: ToolIntent;
  readonly currentApproval: ExecutableApprovalRecord | undefined;
  readonly exactRecoveryBindingIdentity: ReturnType<
    typeof resolveExactRecoveryBindingIdentity
  >;
  readonly invoked: GuardedInvokeResult;
}) => {
  if (params.qualificationProbe === undefined) return Effect.void;
  const probe = params.qualificationProbe;
  const identity = {
    boundary: "P4ExecutableToolRuntimeOutcome" as const,
    executionId: params.input.execution.executionId,
    invocationId: String(params.intent.invocationId),
    callRef: params.input.invocation.callRef,
    toolName: params.input.invocation.toolName,
    ...(params.input.providerTurnId === undefined
      ? {}
      : { providerTurnId: params.input.providerTurnId }),
    ...(params.input.logicalActionId === undefined
      ? {}
      : { logicalActionId: params.input.logicalActionId }),
    ...(params.input.action === undefined
      ? {}
      : { actionIndex: params.input.action.actionIndex }),
    ...(params.currentApproval === undefined
      ? {}
      : { approvalId: params.currentApproval.approvalId }),
    ...(params.exactRecoveryBindingIdentity === undefined
      ? {}
      : { recoveryBindingIdentity: params.exactRecoveryBindingIdentity }),
  };
  const outcome = formatToolRuntimeOutcomeForProbe(identity, params.invoked);
  return Effect.promise(() => probe(outcome));
};

export const handleToolRuntimeFailure = (
  invoked: Exclude<GuardedInvokeResult, { readonly ok: true }>,
) => {
  if (invoked.ok === "PreparationDefect") {
    return Effect.fail({
      _tag: "AgentActionOperationalFailure" as const,
      operation: "ToolRuntime.SandboxPreparation",
      cause: invoked.defect,
    });
  }
  if (invoked.cause._tag === "ToolObservationRecoveryBlocked") {
    return Effect.fail({
      _tag: "AgentActionRecoveryBlocked" as const,
      executionId: invoked.cause.executionId,
      logicalActionId: invoked.cause.logicalActionId,
    });
  }
  if (
    "effectDisposition" in invoked.cause &&
    invoked.cause.effectDisposition === "OutcomeUncertain"
  ) {
    return Effect.succeed<ExecutableInvocationOutcome>({
      _tag: "Settle" as const,
      settlement: {
        _tag: "OutcomeUnknown" as const,
        reconciliation: {
          _tag: "ReconciliationRequired" as const,
          invocationRefs: [invoked.cause.invocationRef],
        },
      },
    });
  }
  if (invoked.cause._tag === "LeaseFencingRejected") {
    return Effect.fail({
      _tag: "AgentActionOperationalFailure" as const,
      operation: "ToolRuntime.LeaseFencingRejected",
      cause: invoked.cause,
    });
  }
  return Effect.fail({
    _tag: "AgentActionOperationalFailure" as const,
    operation: `ToolRuntime.${invoked.cause.stage}`,
    cause: invoked.cause,
  });
};

export const handleApprovalRequiredOutcome = (params: {
  readonly result: Extract<
    CanonicalToolObservation,
    { readonly _tag: "ApprovalRequired" }
  >;
  readonly input: HandleInput;
  readonly intent: ToolIntent;
  readonly toolVersion: string;
  readonly requestedAt: string;
  readonly independentVerificationTarget:
    | ToolExecutionContext["independentVerificationTarget"]
    | undefined;
  readonly approvalDependencies: ExecutableApprovalDependencies | undefined;
}) =>
  Effect.gen(function* () {
    const {
      result,
      input,
      intent,
      toolVersion,
      requestedAt,
      independentVerificationTarget,
      approvalDependencies,
    } = params;
    if (
      input.action === undefined ||
      input.executionFence === undefined ||
      approvalDependencies === undefined
    ) {
      return yield* Effect.fail({
        _tag: "AgentActionOperationalFailure" as const,
        operation: "ExecutableApproval.P3BindingUnavailable",
        cause:
          "P4 requested approval without a durable P3 action identity and lease fence",
      });
    }
    const binding: ExecutableApprovalBinding = {
      projectId: input.execution.projectId,
      workspaceId: input.execution.workspaceId,
      executionId: input.execution.executionId,
      subject: input.context.principal,
      logicalStepNo: input.action.logicalStepNo,
      repairAttempt: input.action.repairAttempt,
      actionIndex: input.action.actionIndex,
      logicalActionId: input.action.logicalActionId,
      callRef: input.invocation.callRef,
      toolInvocationId: intent.invocationId,
      toolName: input.invocation.toolName,
      toolVersion,
      sideEffectSemantics: result.sideEffectSemantics,
      argumentsJson: input.invocation.argumentsJson,
      actionDigest: result.actionDigest,
      targetResourceSpaceIds: result.targetResourceSpaceIds,
      controlBasisDigest: result.controlBasisDigest,
    };
    const issued = yield* issueExecutableApproval(
      {
        binding,
        authority: result.authority,
        requestedAt,
        executionFence: input.executionFence,
      },
      {
        store: approvalDependencies.store,
        transaction: approvalDependencies.transaction,
        resolveCandidate: (candidateBinding, candidateRequestedAt) =>
          approvalDependencies
            .resolveCandidate({
              binding: candidateBinding,
              authority: result.authority,
              requestedAt: candidateRequestedAt,
              requestedCapabilities: result.requestedCapabilities,
              delegationDepth:
                input.execution.binding._tag === "ExecutionBoundAgentBinding"
                  ? 1
                  : 0,
              ...(independentVerificationTarget !== undefined
                ? { executionRole: "Verifier" as const }
                : input.execution.binding._tag === "ExecutionBoundAgentBinding"
                  ? { executionRole: "ReadOnlySubagent" as const }
                  : {}),
            })
            .pipe(
              Effect.mapError((cause) => ({
                _tag: "AgentActionOperationalFailure" as const,
                operation: "ExecutableApproval.P12Resolve",
                cause,
              })),
            ),
      },
    ).pipe(
      Effect.mapError((cause) => ({
        _tag: "AgentActionOperationalFailure" as const,
        operation: "ExecutableApproval.Issue",
        cause,
      })),
    );
    if (issued === "ExecutionStopping") {
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: bounded("tool invocation interrupted"),
        status: "Interrupted" as const,
        disposition: "ExecutionStopping" as const,
      };
    }
    if (!executableApprovalBindingMatches(issued, binding)) {
      return yield* Effect.fail({
        _tag: "AgentActionOperationalFailure" as const,
        operation: "ExecutableApproval.BindingConflict",
        cause: { _tag: "ExecutableApprovalBindingConflict" },
      });
    }
    return {
      _tag: "ApprovalRequired" as const,
      approvalId: issued.approvalId,
      revision: issued.revision,
    };
  });
