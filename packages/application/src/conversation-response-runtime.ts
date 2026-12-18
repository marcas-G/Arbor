import type {
  CommandSubmissionContext,
  ExecutionEpisodeBinding,
  MessageId,
  Principal,
  ProjectId,
} from "@arbor/domain";
import {
  Actor,
  CommandId,
  ExecutionId,
  executionEpisode,
  parse,
} from "@arbor/domain";
import type {
  ClockService,
  ConversationAttemptConflict,
  ConversationAttemptStoreError,
  ConversationAttemptStoreService,
  ConversationJobConflict,
  ConversationJobStoreError,
  ConversationResponseJob,
  ConversationResponseJobStoreService,
  ExecutionRepositoryError,
  ExecutionRepositoryService,
  InboxProjectionStoreService,
  ProjectRepositoryError,
  ProjectRepositoryService,
  ProviderDeploymentBreakerService,
  TransactionPortService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { CommandAuthorityFact } from "./authority.js";
import {
  CONVERSATION_RETRY_POLICY_V1,
  decideConversationRecovery,
  WAIT_EXTERNAL_YIELDED_FINGERPRINT,
} from "./conversation-recovery.js";
import { semanticRequestFingerprint } from "./fingerprint.js";
import { newUuid7 } from "./formation-plan.js";
import type { CommandGatewayError, CommandGatewayService } from "./gateway.js";

interface AdmitWorkspaceMainPayload {
  readonly _tag: "WorkspaceMain";
  readonly executionId: ExecutionId;
  readonly workspaceId: never;
  readonly episode: Extract<
    ExecutionEpisodeBinding,
    { readonly _tag: "ConversationResponseEpisode" }
  >;
}

const executionIdOf = (messageId: MessageId, attemptNo: number): ExecutionId =>
  parse(ExecutionId)(
    `exe_${newUuid7("p14-conversation", `${messageId}:${String(attemptNo)}`)}`,
  );

const commandIdOf = (messageId: MessageId, attemptNo: number): CommandId =>
  parse(CommandId)(
    `cmd_${newUuid7("p14-conversation-admit", `${messageId}:${String(attemptNo)}`)}`,
  );

export interface ConversationResponseTriggerDependencies {
  readonly gateway: CommandGatewayService;
  readonly jobs: Pick<
    ConversationResponseJobStoreService,
    "find" | "listEligible" | "transition"
  >;
  readonly attempts: Pick<
    ConversationAttemptStoreService,
    "insert" | "list" | "settle"
  >;
  readonly projects: Pick<ProjectRepositoryService, "findById">;
  readonly executions: Pick<
    ExecutionRepositoryService,
    "findActiveMainByWorkspace"
  > &
    Partial<Pick<ExecutionRepositoryService, "findById">>;
  readonly clock: Pick<ClockService, "now">;
  readonly tx: Pick<TransactionPortService, "transact">;
  readonly principal: Principal;
  readonly breaker?: ProviderDeploymentBreakerService;
  readonly bindingFingerprint?: string;
  readonly configurationRevision?: string;
  /** Optional predicate for `wait_external`-suspended conversation jobs: when
   * true, the workspace is still silently waiting for external IRQs / inbox
   * advances and must not re-admit an execution yet. */
  readonly isWaitingExternal?: (
    job: ConversationResponseJob,
  ) => Effect.Effect<boolean, never, never>;
  /** Optional hook capturing the workspace changeset baseline digest before a
   * Root conversation job's first execution is admitted (OS Delivery Gate). */
  readonly captureBaselineDigest?: (
    job: ConversationResponseJob,
  ) => Effect.Effect<string | null, never, never>;
}

export type ConversationResponseRuntimeError =
  | CommandGatewayError
  | ConversationAttemptConflict
  | ConversationJobConflict
  | ConversationJobStoreError
  | ConversationAttemptStoreError
  | ExecutionRepositoryError
  | ProjectRepositoryError;

const admissionRecoveryCommandId = (executionId: ExecutionId): CommandId =>
  parse(CommandId)(
    `cmd_${newUuid7("p17-conversation-admission-recovery", String(executionId))}`,
  );

const admissionRecoveryFingerprint = (executionId: ExecutionId): string =>
  `conversation-admission:${String(executionId)}`;

const admissionRecoverySettlement = {
  _tag: "Failed" as const,
  failure: {
    _tag: "ExecutionFailure" as const,
    reason:
      "Conversation response admission was interrupted before the response attempt was bound; resend is required.",
  },
};

/**
 * Repairs a conversation admission whose Execution exists without its
 * Attempt/Job binding. The old response is made visible as NeedsAttention;
 * the next user retry receives a new deterministic attempt identity.
 *
 * The operation is idempotent and also covers a process exit between the
 * settlement command and the Attempt/Job repair transaction.
 */
export const recoverConversationResponseAdmission = (
  dependencies: Pick<
    ConversationResponseTriggerDependencies,
    | "gateway"
    | "jobs"
    | "attempts"
    | "executions"
    | "clock"
    | "tx"
    | "principal"
  >,
  projectId?: ProjectId,
): Effect.Effect<ReadonlyArray<string>, ConversationResponseRuntimeError> =>
  Effect.gen(function* () {
    const findExecutionById = dependencies.executions.findById;
    if (findExecutionById === undefined) return [];
    const now = yield* dependencies.clock.now();
    const eligible = (yield* dependencies.tx.transact(
      dependencies.jobs.listEligible(now),
    )).filter((job) => projectId === undefined || job.projectId === projectId);
    const recovered: string[] = [];
    for (const job of eligible) {
      const attemptNo = job.nextAttemptNo;
      const executionId = executionIdOf(job.messageId, attemptNo);
      const execution = yield* dependencies.tx.transact(
        findExecutionById(executionId),
      );
      if (Option.isNone(execution)) continue;
      const episode = executionEpisode(execution.value);
      if (
        episode?._tag !== "ConversationResponseEpisode" ||
        episode.messageId !== job.messageId ||
        episode.responseJobRevision !== job.revision
      ) {
        continue;
      }
      const attempts = yield* dependencies.tx.transact(
        dependencies.attempts.list(job.messageId),
      );
      const existingAttempt = attempts.find(
        (attempt) =>
          attempt.attemptNo === attemptNo &&
          attempt.executionId === executionId,
      );
      if (
        execution.value.state.status === "Active" &&
        existingAttempt !== undefined &&
        existingAttempt.settledAt === null
      ) {
        yield* dependencies.tx.transact(
          dependencies.attempts.settle({
            messageId: existingAttempt.messageId,
            attemptNo: existingAttempt.attemptNo,
            settledAt: now,
            settlementKind: "AdmissionInterrupted",
            failureClass: "UnknownFailure",
            failureFingerprint: admissionRecoveryFingerprint(executionId),
            retryDecision: {
              _tag: "Attention",
              reason: "AdmissionInterrupted",
            },
          }),
        );
      }
      if (execution.value.state.status === "Active") {
        const payload = {
          executionId,
          settlement: admissionRecoverySettlement,
        };
        const commandId = admissionRecoveryCommandId(executionId);
        const authority = {
          _tag: "SettleExecutionAuthority" as const,
          submissionOrigin: "RecoveryController" as const,
          principal: dependencies.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SettleExecution",
            projectId: job.projectId,
            actor: parse(Actor)(dependencies.principal),
            schemaVersion: "1",
            payload,
          }),
          projectId: job.projectId,
          commandKind: "SettleExecution" as const,
          executionId,
        };
        const receipt = yield* dependencies.gateway.execute(
          {
            commandType: "SettleExecution",
            commandId,
            projectId: job.projectId,
            actor: parse(Actor)(dependencies.principal),
            issuedAt: now,
            causationRef: String(job.messageId),
            payload,
          },
          {
            _tag: "RecoveryController",
            principal: dependencies.principal,
            causationRef: `p17-conversation-admission-recovery:${String(job.messageId)}`,
          },
          authority,
        );
        if (receipt.resolution._tag !== "Committed") {
          return yield* Effect.die(
            new Error(
              `conversation admission recovery could not settle ${String(executionId)}`,
            ),
          );
        }
      }
      if (existingAttempt === undefined) {
        yield* dependencies.tx.transact(
          dependencies.attempts.insert({
            messageId: job.messageId,
            attemptNo,
            executionId,
            admittedAt: execution.value.admittedAt,
            settledAt: now,
            settlementKind: "AdmissionInterrupted",
            failureClass: "UnknownFailure",
            failureFingerprint: admissionRecoveryFingerprint(executionId),
            retryDecision: {
              _tag: "Attention",
              reason: "AdmissionInterrupted",
            },
            policyVersion: job.policyVersion,
          }),
        );
      }
      yield* dependencies.tx.transact(
        dependencies.jobs.transition({
          messageId: job.messageId,
          expectedRevision: job.revision,
          expectedState: job.state._tag,
          next: {
            ...job,
            state: {
              _tag: "NeedsAttention",
              reason: "UnknownFailure",
              failureFingerprint: admissionRecoveryFingerprint(executionId),
              lastExecutionId: executionId,
            },
            nextAttemptNo: Math.max(job.nextAttemptNo, attemptNo + 1),
            lastFailureClass: "UnknownFailure",
            revision: job.revision + 1,
            updatedAt: now,
          },
        }),
      );
      recovered.push(`attention:${job.messageId}`);
    }
    return recovered;
  });

export const runConversationResponseTrigger = (
  dependencies: ConversationResponseTriggerDependencies,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<string>, ConversationResponseRuntimeError> =>
  Effect.gen(function* () {
    if (dependencies.executions.findById !== undefined) {
      const recovered = yield* recoverConversationResponseAdmission(
        dependencies as ConversationResponseTriggerDependencies & {
          readonly executions: Pick<
            ExecutionRepositoryService,
            "findActiveMainByWorkspace" | "findById"
          >;
        },
        projectId,
      );
      if (recovered.length > 0) return recovered;
    }
    const now = yield* dependencies.clock.now();
    const eligible = (yield* dependencies.tx.transact(
      dependencies.jobs.listEligible(now),
    )).filter((job) => job.projectId === projectId);
    if (eligible.length === 0) return [];
    const project = yield* dependencies.tx.transact(
      dependencies.projects.findById(projectId),
    );
    if (Option.isNone(project)) return ["skipped:ProjectNotFound"];
    const records: string[] = [];
    if (project.value.lifecycle === "Closed") {
      for (const job of eligible) {
        yield* dependencies.tx.transact(
          dependencies.jobs.transition({
            messageId: job.messageId,
            expectedRevision: job.revision,
            expectedState: job.state._tag,
            next: {
              ...job,
              state: { _tag: "Cancelled", reason: "ProjectClosed" },
              revision: job.revision + 1,
              updatedAt: now,
            },
          }),
        );
        records.push(`cancelled:${job.messageId}`);
      }
      return records;
    }

    // Admit up to one eligible job per idle workspace in this tick so Root and
    // multiple Child Workspaces run in parallel while preserving one-active-main
    // execution per Workspace.
    const admittedWorkspaces = new Set<string>();
    for (const rawJob of eligible) {
      let job = rawJob;
      if (
        job.state._tag === "RetryScheduled" &&
        job.state.failureFingerprint === WAIT_EXTERNAL_YIELDED_FINGERPRINT &&
        dependencies.isWaitingExternal !== undefined
      ) {
        const stillWaiting = yield* dependencies.isWaitingExternal(job);
        if (stillWaiting) {
          records.push(`waiting:${job.messageId}`);
          continue;
        }
      }
      const targetWorkspaceId =
        job.rootWorkspaceId ?? project.value.rootWorkspaceId;
      const targetWorkspaceKey = String(targetWorkspaceId);
      if (admittedWorkspaces.has(targetWorkspaceKey)) {
        records.push(`queued:${job.messageId}`);
        continue;
      }
      const active = yield* dependencies.tx.transact(
        dependencies.executions.findActiveMainByWorkspace(targetWorkspaceId),
      );
      if (Option.isSome(active)) {
        records.push(`queued:${job.messageId}`);
        continue;
      }
      if (
        targetWorkspaceId === project.value.rootWorkspaceId &&
        (job.baselineChangesetDigest === undefined ||
          job.baselineChangesetDigest === null) &&
        dependencies.captureBaselineDigest !== undefined
      ) {
        const baselineDigest = yield* dependencies.captureBaselineDigest(job);
        if (baselineDigest !== null) {
          // Stamp the pre-execution baseline digest in-place without consuming
          // a lifecycle revision so admission/running/answered revision
          // contracts (0 -> 1 -> 2) remain invariant.
          const stamped = yield* dependencies.tx.transact(
            dependencies.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: job.state._tag,
              next: {
                ...job,
                baselineChangesetDigest: baselineDigest,
                revision: job.revision,
                updatedAt: now,
              },
            }),
          );
          job = stamped;
        }
      }
      const attemptNo = job.nextAttemptNo;
      const executionId = executionIdOf(job.messageId, attemptNo);
      const commandId = commandIdOf(job.messageId, attemptNo);
      if (
        dependencies.breaker !== undefined &&
        dependencies.bindingFingerprint !== undefined &&
        dependencies.configurationRevision !== undefined
      ) {
        const admission = yield* dependencies.tx.transact(
          dependencies.breaker.admit({
            bindingFingerprint: dependencies.bindingFingerprint,
            configurationRevision: dependencies.configurationRevision,
            executionId,
            now,
          }),
        );
        if (admission._tag === "Denied") {
          const failureFingerprint = `breaker:${dependencies.bindingFingerprint}:${admission.failureClass}`;
          const next: ConversationResponseJob = {
            ...job,
            state:
              admission.retryAt === undefined
                ? {
                    _tag: "NeedsAttention",
                    reason:
                      admission.failureClass === "AuthenticationFailed"
                        ? "AuthenticationFailed"
                        : admission.failureClass === "RequestRejected"
                          ? "RequestRejected"
                          : "UnknownFailure",
                    failureFingerprint,
                  }
                : {
                    _tag: "RetryScheduled",
                    attemptNo,
                    nextEligibleAt: admission.retryAt,
                    failureFingerprint,
                  },
            lastFailureClass: admission.failureClass,
            revision: job.revision + 1,
            updatedAt: now,
          };
          yield* dependencies.tx.transact(
            dependencies.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: job.state._tag,
              next,
            }),
          );
          records.push(`breaker:${next.state._tag}:${job.messageId}`);
          continue;
        }
      }
      const payload: AdmitWorkspaceMainPayload = {
        _tag: "WorkspaceMain",
        executionId,
        workspaceId: targetWorkspaceId as never,
        episode: {
          _tag: "ConversationResponseEpisode",
          messageId: job.messageId,
          responseJobRevision: job.revision,
        },
      };
      const actor = parse(Actor)("system:conversation-trigger");
      const context: CommandSubmissionContext = {
        _tag: "System",
        principal: dependencies.principal,
        causationRef: `p17-conversation-trigger:${job.messageId}`,
      };
      const authority: CommandAuthorityFact = {
        _tag: "AdmitExecutionAuthority",
        submissionOrigin: "System",
        principal: dependencies.principal,
        commandId,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "AdmitExecution",
          projectId,
          actor,
          schemaVersion: "1",
          payload: payload as unknown,
        }),
        projectId,
        commandKind: "AdmitExecution",
        workspaceId: targetWorkspaceId,
        bindingKind: "WorkspaceMain",
      };
      const issuedAt = yield* dependencies.clock.now();
      const receipt = yield* dependencies.gateway.execute(
        {
          commandType: "AdmitExecution",
          commandId,
          projectId,
          actor,
          issuedAt,
          causationRef: job.messageId,
          payload: payload as unknown,
        },
        context,
        authority,
      );
      if (receipt.resolution._tag !== "Committed") {
        records.push(
          `skipped:${receipt.resolution.error._tag}:${String(job.messageId)}`,
        );
        continue;
      }

      admittedWorkspaces.add(targetWorkspaceKey);

      // Production's AdmitExecution handler binds the Attempt and Job in the
      // same transaction. Keep this idempotent fallback for older/programmatic
      // compositions whose handler only admits the Execution; it is a no-op
      // once the atomic binding has already changed the Job to Running.
      const currentJob = yield* dependencies.tx.transact(
        dependencies.jobs.find(job.messageId),
      );
      if (
        Option.isSome(currentJob) &&
        currentJob.value.state._tag === "Running" &&
        currentJob.value.state.executionId === executionId
      ) {
        records.push(`admitted:${executionId}`);
        continue;
      }

      if (
        Option.isSome(currentJob) &&
        currentJob.value.revision === job.revision &&
        currentJob.value.state._tag === job.state._tag
      ) {
        yield* dependencies.tx.transact(
          Effect.gen(function* () {
            yield* dependencies.attempts.insert({
              messageId: job.messageId,
              attemptNo,
              executionId,
              admittedAt: issuedAt,
              settledAt: null,
              settlementKind: null,
              failureClass: null,
              failureFingerprint: null,
              retryDecision: null,
              policyVersion: job.policyVersion,
            });
            yield* dependencies.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: job.state._tag,
              next: {
                ...job,
                state: { _tag: "Running", attemptNo, executionId },
                nextAttemptNo: attemptNo + 1,
                revision: job.revision + 1,
                updatedAt: issuedAt,
              },
            });
          }),
        );
      }
      records.push(`admitted:${executionId}`);
    }
    return records;
  });

export interface ConversationResponseSweepDependencies {
  readonly jobs: Pick<
    ConversationResponseJobStoreService,
    "listRunning" | "transition"
  >;
  readonly attempts: Pick<ConversationAttemptStoreService, "settle" | "list">;
  readonly executions: Pick<ExecutionRepositoryService, "findById">;
  readonly clock: Pick<ClockService, "now">;
  readonly responseBodyOf: (
    messageId: string,
  ) => Effect.Effect<string | null, never, never>;
  readonly inbox?: Pick<InboxProjectionStoreService, "markConsumed">;
  readonly breaker?: ProviderDeploymentBreakerService;
  readonly bindingFingerprint?: string;
  readonly configurationRevision?: string;
  /** Message IDs currently held by the OS Delivery Gate (e.g. Open
   * Verification in progress or Auto-Rework already queued). */
  readonly skipMessageIds?: ReadonlySet<string>;
}

const attentionJob = (
  job: ConversationResponseJob,
  executionId: ExecutionId,
  reason: "UnknownFailure" | "ReconciliationRequired",
  now: string,
): ConversationResponseJob => ({
  ...job,
  state: {
    _tag: "NeedsAttention",
    reason,
    failureFingerprint: `${reason}:${executionId}`,
    lastExecutionId: executionId,
  },
  lastFailureClass:
    reason === "ReconciliationRequired"
      ? "ReconciliationRequired"
      : "UnknownFailure",
  revision: job.revision + 1,
  updatedAt: now,
});

export const runConversationResponseSettlementSweep = (
  dependencies: ConversationResponseSweepDependencies,
  projectId: ProjectId,
): Effect.Effect<
  ReadonlyArray<string>,
  ConversationResponseRuntimeError,
  import("@arbor/ports").TransactionScope
> =>
  Effect.gen(function* () {
    const records: string[] = [];
    const running = yield* dependencies.jobs.listRunning(projectId);
    for (const job of running) {
      if (job.state._tag !== "Running") continue;
      if (dependencies.skipMessageIds?.has(String(job.messageId)) === true) {
        continue;
      }
      const runningState = job.state;
      const executionId = runningState.executionId;
      const execution = yield* dependencies.executions.findById(executionId);
      if (Option.isNone(execution)) {
        const now = yield* dependencies.clock.now();
        const next = attentionJob(job, executionId, "UnknownFailure", now);
        yield* dependencies.attempts.settle({
          messageId: job.messageId,
          attemptNo: runningState.attemptNo,
          settledAt: now,
          settlementKind: "MissingExecution",
          failureClass: "UnknownFailure",
          failureFingerprint: `MissingExecution:${executionId}`,
          retryDecision: { _tag: "Attention", reason: "UnknownFailure" },
        });
        yield* dependencies.jobs.transition({
          messageId: job.messageId,
          expectedRevision: job.revision,
          expectedState: "Running",
          next,
        });
        if (dependencies.inbox !== undefined) {
          yield* dependencies.inbox
            .markConsumed(job.rootWorkspaceId, `humanmsg:${job.messageId}`)
            .pipe(
              Effect.catchTags({
                InboxProjectionStoreRevisionConflict: () => Effect.void,
                PersistenceConstraintViolation: () => Effect.void,
                PersistenceCorruption: () => Effect.void,
                PersistenceUnavailable: () => Effect.void,
              }),
            );
        }
        records.push(`attention:${job.messageId}`);
        continue;
      }
      if (execution.value.state.status === "Active") continue;
      const now = yield* dependencies.clock.now();
      const settlement = execution.value.state.settlement;
      const responseBody =
        settlement._tag === "Completed"
          ? yield* dependencies.responseBodyOf(job.messageId)
          : null;
      const priorAttempts = (yield* dependencies.attempts.list(
        job.messageId,
      )).filter((attempt) => attempt.attemptNo < runningState.attemptNo);
      const decision = decideConversationRecovery({
        job,
        attempts: priorAttempts,
        settlement,
        responseBody,
        now,
        policy: CONVERSATION_RETRY_POLICY_V1,
      });
      const next: ConversationResponseJob = {
        ...job,
        state: decision.nextState,
        lastFailureClass: decision.failureClass,
        revision: job.revision + 1,
        updatedAt: now,
      };
      if (
        dependencies.breaker !== undefined &&
        dependencies.bindingFingerprint !== undefined &&
        dependencies.configurationRevision !== undefined
      ) {
        if (decision.failureClass === null) {
          yield* dependencies.breaker.recordSuccess({
            bindingFingerprint: dependencies.bindingFingerprint,
            configurationRevision: dependencies.configurationRevision,
            now,
          });
        } else if (
          decision.failureClass === "TransientProviderUnavailable" ||
          decision.failureClass === "AuthenticationFailed" ||
          decision.failureClass === "RequestRejected"
        ) {
          yield* dependencies.breaker.recordFailure({
            bindingFingerprint: dependencies.bindingFingerprint,
            configurationRevision: dependencies.configurationRevision,
            failureClass: decision.failureClass,
            now,
          });
        }
      }
      yield* dependencies.attempts.settle({
        messageId: job.messageId,
        attemptNo: runningState.attemptNo,
        settledAt: now,
        settlementKind: settlement._tag,
        failureClass: decision.failureClass,
        failureFingerprint: decision.failureFingerprint,
        retryDecision: decision.retryDecision,
      });
      yield* dependencies.jobs.transition({
        messageId: job.messageId,
        expectedRevision: job.revision,
        expectedState: "Running",
        next,
      });
      if (
        dependencies.inbox !== undefined &&
        (next.state._tag === "Answered" ||
          next.state._tag === "NeedsAttention" ||
          next.state._tag === "Cancelled")
      ) {
        yield* dependencies.inbox
          .markConsumed(job.rootWorkspaceId, `humanmsg:${job.messageId}`)
          .pipe(
            Effect.catchTags({
              InboxProjectionStoreRevisionConflict: () => Effect.void,
              PersistenceConstraintViolation: () => Effect.void,
              PersistenceCorruption: () => Effect.void,
              PersistenceUnavailable: () => Effect.void,
            }),
          );
      }
      records.push(`${next.state._tag.toLowerCase()}:${job.messageId}`);
    }
    return records;
  });
