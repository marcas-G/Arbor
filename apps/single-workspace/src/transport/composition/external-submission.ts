import {
  type AuthorityDecisionInput,
  AuthorityResolverPort,
  type AuthorityResolverPortService,
  activateWorkspaceBoundary,
  CommandGateway,
  type CommandGatewayService,
  type CommandHandlerError,
  CommandHandlerRegistry,
  type CommandHandlerRegistryService,
  CommandInputContractRegistry,
  type CommandRejection,
  type CriticalSteerActiveMain,
  type CriticalSteerPreparation,
  type DecodedExternalCommandEnvelope,
  decodeExternalCommand,
  deliverWakeSignal,
  type GatewayEnvelope,
  type ParentUserGovernanceFacts,
  type RegisteredCommandType,
  type SteerWorkPayload,
  semanticRequestFingerprint,
} from "@arbor/application";
import type {
  CommandReceipt,
  Principal,
  SandboxPolicyAuthoritySnapshotV2,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  decodeCanonicalSandboxPolicyDecisionCommittedInternal,
  sandboxPolicyCommittedViewOfCurrent,
} from "@arbor/domain";
import {
  AttentionProjectionStore,
  Clock,
  ExecutionRepository,
  ExecutionScheduler,
  IdGenerator,
  InboxProjectionStore,
  OwnershipWriteService,
  ProjectEnvironmentPort,
  ResourceOwnershipRepository,
  sha256Hex,
  TransactionPort,
  WorkBlockerStore,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceResourceActivationStore,
  WorkWaitStore,
} from "@arbor/ports";
import { reconcileProjectActivationAttention } from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import type {
  CommandReceiptView,
  ExternalSubmissionPort,
} from "../contracts.js";
import {
  authorityDeniedProblem,
  failureResponse,
  invalidCommandPayloadProblem,
  problemFromCommandFailure,
  problemFromUnknownFailure,
} from "../errors.js";
import {
  type AuthorityInputsServices,
  makeFallibleRepositoryInputsLoader,
  payloadRecord,
  payloadString,
} from "./repository-inputs-loader.js";
import type { AuthorityInputs } from "./view-query-face.js";

export interface ExternalSubmissionDeps {
  readonly resolver: AuthorityResolverPortService;
  readonly gateway: CommandGatewayService;
  readonly registry: CommandHandlerRegistryService;
  readonly loadInputs: (
    envelope: DecodedExternalCommandEnvelope,
  ) => Effect.Effect<AuthorityInputs, unknown>;
  /** Read-only active-main selector used only after the Gateway's advisory
   * receipt miss for Critical Steer preparation. */
  readonly findActiveMainByWorkspace?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<CriticalSteerActiveMain | null, unknown>;
  readonly afterCommitted?: (
    envelope: DecodedExternalCommandEnvelope,
  ) => Effect.Effect<void, unknown>;
  readonly afterGatewayCommitBeforeCreateProjectActivation?: (
    envelope: DecodedExternalCommandEnvelope,
  ) => Effect.Effect<void, unknown>;
}

export interface CreateProjectPostCommitBeforeActivationQualificationEvent {
  readonly commandId: string;
  readonly projectId: DecodedExternalCommandEnvelope["projectId"];
  readonly workspaceId: WorkspaceId;
}

/** Test-only process-local boundary after Gateway commit and before activation entry. */
export type CreateProjectPostCommitBeforeActivationQualificationProbe = (
  event: CreateProjectPostCommitBeforeActivationQualificationEvent,
) => Promise<void>;

const extractRejectionReason = (
  error: CommandRejection,
): string | undefined => {
  if (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    typeof error.reason === "string" &&
    error.reason.trim().length > 0
  ) {
    return error.reason;
  }
  return undefined;
};

const receiptToView = (
  receipt: CommandReceipt<unknown, CommandRejection>,
  commandType?: string,
): CommandReceiptView =>
  receipt.resolution._tag === "Committed"
    ? {
        commandId: receipt.commandId,
        resolution: "Committed",
        result:
          commandType === "DecideSandboxPolicy"
            ? (() => {
                const decoded =
                  decodeCanonicalSandboxPolicyDecisionCommittedInternal(
                    JSON.stringify(receipt.resolution.result),
                    sha256Hex,
                  );
                if (decoded === undefined) {
                  throw new Error(
                    "committed sandbox policy receipt failed strict view projection",
                  );
                }
                return sandboxPolicyCommittedViewOfCurrent(decoded);
              })()
            : receipt.resolution.result,
      }
    : (() => {
        const rejectionReason = extractRejectionReason(
          receipt.resolution.error,
        );
        return {
          commandId: receipt.commandId,
          resolution: "TerminalRejected" as const,
          rejection: receipt.resolution.error._tag,
          ...(rejectionReason !== undefined ? { rejectionReason } : {}),
        };
      })();

const isActiveResourceOverlapFailure = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Record<string, unknown>;
  return (
    record._tag === "PersistenceConstraintViolation" &&
    record.repository === "ResourceOwnershipRepository" &&
    record.operation === "insert-active-claim" &&
    record.constraint === "active-resource-overlap"
  );
};

const makePrepareCriticalSteerStop = (
  deps: ExternalSubmissionDeps,
  principal: Principal,
  envelope: DecodedExternalCommandEnvelope,
  inputs: AuthorityInputs,
) =>
  envelope.commandType === "SteerWork" &&
  envelope.payload.steer.severity === "Critical"
    ? (
        payload: SteerWorkPayload,
        context: Parameters<ExternalSubmissionPort["submit"]>[1],
        selectedMain?: CriticalSteerActiveMain,
      ): Effect.Effect<CriticalSteerPreparation, CommandHandlerError> =>
        Effect.gen(function* () {
          let activeMain: CriticalSteerActiveMain | null | undefined =
            selectedMain;
          if (activeMain === undefined) {
            const findActiveMain = deps.findActiveMainByWorkspace;
            if (findActiveMain === undefined) {
              return { _tag: "Unavailable" } satisfies CriticalSteerPreparation;
            }
            const foundMain = yield* Effect.match(
              findActiveMain(payload.workspaceId),
              {
                onFailure: () => ({ _tag: "unavailable" as const }),
                onSuccess: (value) => ({ _tag: "ok" as const, value }),
              },
            );
            if (foundMain._tag === "unavailable") {
              return { _tag: "Unavailable" } satisfies CriticalSteerPreparation;
            }
            activeMain = foundMain.value;
          }
          if (activeMain === null || activeMain === undefined) {
            return { _tag: "NoActiveMain" } satisfies CriticalSteerPreparation;
          }
          if (
            activeMain.projectId !== envelope.projectId ||
            activeMain.workspaceId !== payload.workspaceId
          ) {
            return {
              _tag: "AuthorityDenied",
              reason:
                "StopExecution target is not the current Workspace active main",
            } satisfies CriticalSteerPreparation;
          }
          const stopPayload = { executionId: activeMain.executionId };
          const stopEnvelope: GatewayEnvelope<typeof stopPayload> = {
            commandType: "StopExecution",
            commandId: envelope.commandId,
            projectId: envelope.projectId,
            actor: envelope.actor,
            issuedAt: envelope.issuedAt,
            payload: stopPayload,
          };
          const stopHandler = deps.registry.lookup("StopExecution");
          if (Option.isNone(stopHandler)) {
            return { _tag: "Unavailable" } satisfies CriticalSteerPreparation;
          }
          const stopFingerprint = semanticRequestFingerprint({
            commandType: "StopExecution",
            projectId: envelope.projectId,
            actor: envelope.actor,
            schemaVersion: stopHandler.value.schemaVersion,
            payload: stopPayload,
          });
          const stopDecision: AuthorityDecisionInput = {
            principal,
            submissionContext: context,
            envelope: stopEnvelope,
            semanticRequestFingerprint: stopFingerprint,
            canonicalFacts: {
              ...inputs.canonicalFacts,
              execution: {
                executionId: activeMain.executionId,
                projectId: activeMain.projectId,
                workspaceId: activeMain.workspaceId,
                status: "Active",
              },
            },
            grants: inputs.grants,
            governance: inputs.governance,
            policy: inputs.policy,
            ...(inputs.sandboxPolicyGrantIssuerConfigSnapshot === undefined
              ? {}
              : {
                  sandboxPolicyGrantIssuerConfigSnapshot:
                    inputs.sandboxPolicyGrantIssuerConfigSnapshot,
                }),
            ...(inputs.sandboxPolicyAuthorityNow === undefined
              ? {}
              : {
                  sandboxPolicyAuthorityNow: inputs.sandboxPolicyAuthorityNow,
                }),
            ...(inputs.sandboxPolicyGrantIssuerProvenance === undefined
              ? {}
              : {
                  sandboxPolicyGrantIssuerProvenance:
                    inputs.sandboxPolicyGrantIssuerProvenance,
                }),
          };
          const stopResolved = yield* Effect.match(
            deps.resolver.resolve(stopDecision),
            {
              onFailure: (error) => ({ _tag: "denied" as const, error }),
              onSuccess: (fact) => ({ _tag: "fact" as const, fact }),
            },
          );
          if (stopResolved._tag === "denied") {
            return {
              _tag: "AuthorityDenied",
              reason: `${stopResolved.error._tag}:StopExecution`,
            } satisfies CriticalSteerPreparation;
          }
          const authority = stopResolved.fact;
          if (
            authority._tag !== "StopExecutionAuthority" ||
            authority.submissionOrigin !== "External" ||
            authority.principal !== principal ||
            authority.commandId !== envelope.commandId ||
            authority.semanticRequestFingerprint !== stopFingerprint ||
            authority.projectId !== envelope.projectId ||
            authority.executionId !== activeMain.executionId
          ) {
            return {
              _tag: "AuthorityDenied",
              reason:
                "StopExecution authority did not bind the selected active main",
            } satisfies CriticalSteerPreparation;
          }
          return {
            _tag: "Ready",
            executionId: activeMain.executionId,
            authority,
          } satisfies CriticalSteerPreparation;
        })
    : undefined;

export const makeExternalSubmission = (
  deps: ExternalSubmissionDeps,
): ExternalSubmissionPort => ({
  submit: (principal: Principal, submissionContext, rawEnvelope) =>
    Effect.gen(function* () {
      const decoded = decodeExternalCommand(rawEnvelope);
      if (!decoded.ok) {
        const rawCommandType = payloadString(rawEnvelope, "commandType");
        const safeCommandType =
          rawCommandType !== null &&
          CommandInputContractRegistry.lookup(rawCommandType) !== undefined
            ? (rawCommandType as RegisteredCommandType)
            : undefined;
        return failureResponse(
          invalidCommandPayloadProblem({
            ...(safeCommandType !== undefined
              ? { commandType: safeCommandType }
              : {}),
            issues: decoded.issues,
          }),
        );
      }
      const envelope = decoded.value;
      const handler = deps.registry.lookup(envelope.commandType);
      if (Option.isNone(handler)) {
        return failureResponse(
          invalidCommandPayloadProblem({
            commandType: envelope.commandType,
            issues: [{ path: ["commandType"], rule: "unsupported-command" }],
          }),
        );
      }
      const gatewayEnvelopeBase: GatewayEnvelope<unknown> = {
        commandType: envelope.commandType,
        commandId: envelope.commandId,
        projectId: envelope.projectId,
        actor: envelope.actor,
        issuedAt: envelope.issuedAt,
        payload: envelope.payload,
      };
      const fingerprint = semanticRequestFingerprint({
        commandType: envelope.commandType,
        projectId: envelope.projectId,
        actor: envelope.actor,
        schemaVersion: handler.value.schemaVersion,
        payload: envelope.payload,
      });
      if (String(envelope.actor) !== String(principal)) {
        return failureResponse(
          authorityDeniedProblem("principal/actor-mismatch"),
        );
      }
      const inputContract = CommandInputContractRegistry.lookup(
        envelope.commandType,
      );
      if (inputContract === undefined || !inputContract.externalOriginAllowed) {
        return failureResponse(
          authorityDeniedProblem(`UnsupportedOrigin:${envelope.commandType}`),
        );
      }
      const inputsLoaded = yield* Effect.match(deps.loadInputs(envelope), {
        onFailure: (error) => ({ _tag: "failure" as const, error }),
        onSuccess: (inputs) => ({ _tag: "ok" as const, inputs }),
      });
      if (inputsLoaded._tag === "failure") {
        return failureResponse(problemFromCommandFailure(inputsLoaded.error));
      }
      const inputs = inputsLoaded.inputs;
      const prepareCriticalSteerStop = makePrepareCriticalSteerStop(
        deps,
        principal,
        envelope,
        inputs,
      );
      const gatewayEnvelope: GatewayEnvelope<unknown> = {
        ...gatewayEnvelopeBase,
        ...(prepareCriticalSteerStop === undefined
          ? {}
          : { prepareCriticalSteerStop }),
      };
      const decision: AuthorityDecisionInput = {
        principal,
        submissionContext,
        envelope: gatewayEnvelopeBase,
        semanticRequestFingerprint: fingerprint,
        canonicalFacts: inputs.canonicalFacts,
        grants: inputs.grants,
        governance: inputs.governance,
        policy: inputs.policy,
        ...(inputs.sandboxPolicyGrantIssuerConfigSnapshot === undefined
          ? {}
          : {
              sandboxPolicyGrantIssuerConfigSnapshot:
                inputs.sandboxPolicyGrantIssuerConfigSnapshot,
            }),
        ...(inputs.sandboxPolicyAuthorityNow === undefined
          ? {}
          : { sandboxPolicyAuthorityNow: inputs.sandboxPolicyAuthorityNow }),
        ...(inputs.sandboxPolicyGrantIssuerProvenance === undefined
          ? {}
          : {
              sandboxPolicyGrantIssuerProvenance:
                inputs.sandboxPolicyGrantIssuerProvenance,
            }),
      };
      const resolved = yield* Effect.match(deps.resolver.resolve(decision), {
        onFailure: (error) => ({ _tag: "denied" as const, error }),
        onSuccess: (fact) => ({ _tag: "fact" as const, fact }),
      });
      if (resolved._tag === "denied") {
        return failureResponse(
          authorityDeniedProblem(
            `${resolved.error._tag}:${envelope.commandType}`,
          ),
        );
      }
      const authority = resolved.fact;
      const executed = yield* Effect.match(
        deps.gateway.execute(gatewayEnvelope, submissionContext, authority),
        {
          onFailure: (error) => ({ _tag: "failure" as const, error }),
          onSuccess: (receipt) => ({ _tag: "receipt" as const, receipt }),
        },
      );
      if (executed._tag === "failure") {
        return failureResponse(problemFromCommandFailure(executed.error));
      }
      if (
        executed.receipt.resolution._tag === "Committed" &&
        envelope.commandType === "CreateProject" &&
        deps.afterGatewayCommitBeforeCreateProjectActivation !== undefined
      ) {
        const held = yield* Effect.match(
          deps.afterGatewayCommitBeforeCreateProjectActivation(envelope),
          {
            onFailure: (error) => ({ _tag: "failure" as const, error }),
            onSuccess: () => ({ _tag: "success" as const }),
          },
        );
        if (held._tag === "failure") {
          return failureResponse(
            problemFromUnknownFailure(
              "command/post-commit-convergence-failure",
              held.error,
            ),
          );
        }
      }
      if (
        executed.receipt.resolution._tag === "Committed" &&
        deps.afterCommitted !== undefined
      ) {
        const converged = yield* Effect.match(deps.afterCommitted(envelope), {
          onFailure: (error) => ({ _tag: "failure" as const, error }),
          onSuccess: () => ({ _tag: "success" as const }),
        });
        if (converged._tag === "failure") {
          if (
            envelope.commandType === "CreateProject" &&
            executed.receipt.resolution._tag === "Committed" &&
            isActiveResourceOverlapFailure(converged.error)
          ) {
            return {
              ok: true as const,
              status: 200,
              body: receiptToView(executed.receipt, envelope.commandType),
            };
          }
          return failureResponse(
            problemFromUnknownFailure(
              "command/post-commit-convergence-failure",
              converged.error,
            ),
          );
        }
      }
      return {
        ok: true as const,
        status: 200,
        body: receiptToView(executed.receipt, envelope.commandType),
      };
    }),
});

/** Convenience composition-root constructor: pulls the resolver, gateway,
 * registry and repository snapshots from the running layer and returns the
 * submission port the transport shells bind to. */
export const makeExternalSubmissionFromServices = (
  governance: ParentUserGovernanceFacts,
  postCommitBeforeActivationProbe?: CreateProjectPostCommitBeforeActivationQualificationProbe,
  sandboxPolicyGrantIssuerConfigSnapshot?: SandboxPolicyAuthoritySnapshotV2,
): Effect.Effect<
  ExternalSubmissionPort,
  never,
  | AuthorityInputsServices
  | AuthorityResolverPort
  | CommandGateway
  | CommandHandlerRegistry
> =>
  Effect.gen(function* () {
    const resolver = yield* AuthorityResolverPort;
    const gateway = yield* CommandGateway;
    const registry = yield* CommandHandlerRegistry;
    const loadInputs = yield* makeFallibleRepositoryInputsLoader(
      governance,
      sandboxPolicyGrantIssuerConfigSnapshot,
    );
    const tx = yield* TransactionPort;
    const executions = yield* ExecutionRepository;
    const findActiveMainByWorkspace = (workspaceId: WorkspaceId) =>
      tx.transact(executions.findActiveMainByWorkspace(workspaceId)).pipe(
        Effect.map((execution) =>
          Option.isSome(execution)
            ? {
                executionId: execution.value.executionId,
                projectId: execution.value.projectId,
                workspaceId: execution.value.workspaceId,
              }
            : null,
        ),
      );
    const afterGatewayCommitBeforeCreateProjectActivation =
      postCommitBeforeActivationProbe === undefined
        ? undefined
        : (envelope: DecodedExternalCommandEnvelope) => {
            const payload = payloadRecord(envelope.payload);
            return envelope.commandType !== "CreateProject"
              ? Effect.void
              : Effect.promise(() =>
                  postCommitBeforeActivationProbe({
                    commandId: String(envelope.commandId),
                    projectId: envelope.projectId,
                    workspaceId: String(payload.rootWorkspaceId) as WorkspaceId,
                  }),
                );
          };
    const workspaces = yield* WorkspaceRepository;
    const works = yield* WorkRepository;
    const activationIntentsOption = yield* Effect.serviceOption(
      WorkspaceResourceActivationStore,
    );
    const attentionProjectionOption = yield* Effect.serviceOption(
      AttentionProjectionStore,
    );
    const ownershipOption = yield* Effect.serviceOption(
      ResourceOwnershipRepository,
    );
    const environmentOption = yield* Effect.serviceOption(
      ProjectEnvironmentPort,
    );
    const ownershipWriteOption = yield* Effect.serviceOption(
      OwnershipWriteService,
    );
    const clockOption = yield* Effect.serviceOption(Clock);
    const idsOption = yield* Effect.serviceOption(IdGenerator);
    const schedulerOption = yield* Effect.serviceOption(ExecutionScheduler);
    const blockerStoreOption = yield* Effect.serviceOption(WorkBlockerStore);
    const inboxProjectionOption =
      yield* Effect.serviceOption(InboxProjectionStore);
    const workWaitStoreOption = yield* Effect.serviceOption(WorkWaitStore);
    if (
      Option.isNone(ownershipOption) ||
      Option.isNone(environmentOption) ||
      Option.isNone(ownershipWriteOption) ||
      Option.isNone(clockOption) ||
      Option.isNone(idsOption) ||
      Option.isNone(schedulerOption)
    ) {
      return makeExternalSubmission({
        resolver,
        gateway,
        registry,
        loadInputs,
        findActiveMainByWorkspace,
        ...(afterGatewayCommitBeforeCreateProjectActivation !== undefined
          ? { afterGatewayCommitBeforeCreateProjectActivation }
          : {}),
      });
    }
    const ownership = ownershipOption.value;
    const environment = environmentOption.value;
    const ownershipWrite = ownershipWriteOption.value;
    const clock = clockOption.value;
    const ids = idsOption.value;
    const scheduler = schedulerOption.value;
    const reconcileActivationAttention = (
      projectId: DecodedExternalCommandEnvelope["projectId"],
    ) => {
      if (
        Option.isNone(activationIntentsOption) ||
        Option.isNone(attentionProjectionOption)
      ) {
        return Effect.fail(
          new Error("F21 Activation Attention services are unavailable"),
        );
      }
      return reconcileProjectActivationAttention(
        {
          transactions: tx,
          activationIntents: activationIntentsOption.value,
          attentionProjection: attentionProjectionOption.value,
        },
        projectId,
      );
    };
    const activateIfMissing = (input: {
      readonly projectId: DecodedExternalCommandEnvelope["projectId"];
      readonly workspaceId: WorkspaceId;
      readonly resourceBoundaryRevision: number;
      readonly resourceBoundary: { readonly addresses?: unknown };
    }) =>
      Effect.gen(function* () {
        const active = yield* tx.transact(
          ownership.listActiveByWorkspace(input.workspaceId),
        );
        if (active.length > 0) return;
        const addresses = Array.isArray(input.resourceBoundary.addresses)
          ? input.resourceBoundary.addresses
          : [];
        yield* activateWorkspaceBoundary(
          {
            projectId: input.projectId,
            workspaceId: input.workspaceId,
            resourceBoundaryRevision: input.resourceBoundaryRevision as never,
            addresses: addresses as never,
          },
          { environment, ownershipWrite, clock, ids },
        );
      });
    const activateCommittedProjectResource = (input: {
      readonly projectId: DecodedExternalCommandEnvelope["projectId"];
      readonly workspaceId: WorkspaceId;
    }) =>
      Effect.gen(function* () {
        const workspace = yield* tx.transact(
          workspaces.findById(input.workspaceId),
        );
        if (Option.isNone(workspace)) {
          return yield* Effect.fail(
            new Error("committed workspace boundary is unavailable"),
          );
        }
        const resourceBoundaryRevision =
          workspace.value.resourceBoundaryRevision;
        const addresses = workspace.value.resourceBoundary.addresses;
        if (Option.isNone(activationIntentsOption)) {
          return yield* Effect.fail(
            new Error("F21 activation intent store is unavailable"),
          );
        }
        const intent = yield* tx.transact(
          activationIntentsOption.value.find(
            input.projectId,
            input.workspaceId,
            resourceBoundaryRevision,
          ),
        );
        if (Option.isSome(intent)) {
          const activation = yield* Effect.match(
            ownershipWrite.activatePendingWorkspaceResource(
              input.projectId,
              input.workspaceId,
              resourceBoundaryRevision,
              addresses,
            ),
            {
              onFailure: (error) => ({ _tag: "Failed" as const, error }),
              onSuccess: () => ({ _tag: "Activated" as const }),
            },
          );
          yield* reconcileActivationAttention(input.projectId);
          if (activation._tag === "Failed") {
            return yield* Effect.fail(activation.error);
          }
          return;
        }
        yield* reconcileActivationAttention(input.projectId);
        if (addresses.length === 0) return;
        yield* activateIfMissing({
          projectId: input.projectId,
          workspaceId: input.workspaceId,
          resourceBoundaryRevision,
          resourceBoundary: workspace.value.resourceBoundary,
        });
      });
    const afterCommitted = (envelope: DecodedExternalCommandEnvelope) => {
      const payload = payloadRecord(envelope.payload);
      if (envelope.commandType === "CreateProject") {
        return activateCommittedProjectResource({
          projectId: envelope.projectId,
          workspaceId: String(payload.rootWorkspaceId) as WorkspaceId,
        });
      }
      if (envelope.commandType === "CreateChildWorkspace") {
        const workspaceId = String(payload.workspaceId) as WorkspaceId;
        return Effect.gen(function* () {
          const workspace = yield* tx.transact(
            workspaces.findById(workspaceId),
          );
          const committedBoundary = Option.isSome(workspace)
            ? workspace.value.resourceBoundary
            : payloadRecord(payload.resourceBoundary);
          const committedRevision = Option.isSome(workspace)
            ? workspace.value.resourceBoundaryRevision
            : Number(payload.resourceBoundaryRevision);
          yield* activateIfMissing({
            projectId: envelope.projectId,
            workspaceId,
            resourceBoundaryRevision: committedRevision,
            resourceBoundary: committedBoundary,
          });
        });
      }
      if (envelope.commandType === "SteerWork") {
        const workId = payloadString(payload, "workId") as WorkId | null;
        if (workId === null) return Effect.void;
        if (
          Option.isSome(blockerStoreOption) &&
          Option.isSome(inboxProjectionOption) &&
          Option.isSome(workWaitStoreOption)
        ) {
          return Effect.gen(function* () {
            const work = yield* tx.transact(works.findById(workId));
            if (Option.isNone(work)) return;
            const sequence = yield* tx.transact(
              inboxProjectionOption.value.currentSequence(
                work.value.workspaceId,
              ),
            );
            const expectedRevision = Number(payload.expectedWorkRevision);
            const entryKey =
              work.value.revision === expectedRevision
                ? `steer:${workId}:${work.value.revision}:${envelope.commandId}`
                : `steer:${workId}:${work.value.revision}`;
            yield* deliverWakeSignal(
              {
                workspaceId: work.value.workspaceId,
                reason: "HumanIntervention",
                detail: {
                  inboxSequence: sequence,
                  workId,
                  entryKey,
                },
              },
              {
                tx,
                waits: workWaitStoreOption.value,
                works,
                scheduler,
                inbox: inboxProjectionOption.value,
              },
            );
          });
        }
        return tx.transact(scheduler.clearWorkWait(workId));
      }
      return Effect.void;
    };
    return makeExternalSubmission({
      resolver,
      gateway,
      registry,
      loadInputs,
      findActiveMainByWorkspace,
      ...(afterGatewayCommitBeforeCreateProjectActivation !== undefined
        ? { afterGatewayCommitBeforeCreateProjectActivation }
        : {}),
      afterCommitted,
    });
  });
