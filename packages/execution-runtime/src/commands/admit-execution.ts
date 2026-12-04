import { type CommandHandler, commandErr, commandOk } from "@arbor/application";
import {
  admitExecution,
  ContextEpochNumber,
  createSession,
  type ExecutionBinding,
  type ExecutionEpisodeBinding,
  type ExecutionFocus,
  type ExecutionId,
  parse,
  type SessionId,
  type WorkspaceId,
} from "@arbor/domain";
import type {
  ConversationAttemptStoreService,
  ConversationResponseJobStoreService,
  DecisionReadmissionHeld,
  ExecutionRepositoryService,
  PendingDomainEvent,
  ProjectRepositoryService,
  ReadmissionGateIntegrityFailure,
  ReadmissionGateStoreError,
  ReadmissionTargetMismatch,
  SessionRepositoryService,
  WorkReadmissionGateStoreService,
  WorkReadmissionHeld,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export type AdmitExecutionPayload =
  | {
      readonly _tag: "WorkspaceMain";
      readonly executionId: ExecutionId;
      readonly workspaceId: WorkspaceId;
      readonly focus?: ExecutionFocus;
      readonly episode?: ExecutionEpisodeBinding;
    }
  | {
      readonly _tag: "ExecutionBound";
      readonly executionId: ExecutionId;
      readonly workspaceId: WorkspaceId;
      /** M-3 (P8 `02` §1, declared P2 inherited evolution): Verifier
       * executions bind without a causal parent — the domain binding is
       * already `ExecutionId | null`; specialists keep passing a parent. */
      readonly parentExecutionId: ExecutionId | null;
      readonly mission: string;
      readonly sessionId: SessionId;
    };

export interface AdmitExecutionResult {
  readonly executionId: ExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly bindingKind: "WorkspaceMain" | "ExecutionBound";
}

export interface AdmitExecutionDependencies {
  readonly projects: ProjectRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly sessions: SessionRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly readmissionGate: WorkReadmissionGateStoreService;
  /** P17 conversation admission is completed in the same transaction as the
   * ConversationResponseEpisode Execution. Without this binding, a crash
   * after AdmitExecution could leave an Active Execution with a Queued job. */
  readonly conversationResponse?: {
    readonly jobs: Pick<
      ConversationResponseJobStoreService,
      "find" | "transition"
    >;
    readonly attempts: Pick<ConversationAttemptStoreService, "insert">;
  };
}

type AdmitExecutionHandlerFailure =
  | ReadmissionTargetMismatch
  | ReadmissionGateIntegrityFailure
  | ReadmissionGateStoreError
  | WorkReadmissionHeld
  | DecisionReadmissionHeld;

export const makeAdmitExecutionHandler = (
  dependencies: AdmitExecutionDependencies,
): CommandHandler<AdmitExecutionPayload, AdmitExecutionResult> => ({
  commandType: "AdmitExecution",
  schemaVersion: "1",
  authority: {
    tag: "AdmitExecutionAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "AdmitExecutionAuthority" &&
      authority.workspaceId === payload.workspaceId &&
      authority.bindingKind === payload._tag,
  },
  stopAdmission: { _tag: "Unclassified" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;
      const workspace = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (Option.isNone(workspace)) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      const currentWorkspace = workspace.value;
      if (currentWorkspace.projectId !== envelope.projectId) {
        return commandErr({
          _tag: "AuthorityDenied",
          reason: "workspace belongs to another project",
        });
      }
      const project = yield* dependencies.projects.findById(envelope.projectId);
      if (Option.isSome(project) && project.value.lifecycle !== "Open") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Project",
          lifecycle: project.value.lifecycle,
        });
      }
      if (currentWorkspace.lifecycle !== "Active") {
        return commandErr({
          _tag: "TerminalLifecycleMutation",
          entity: "Workspace",
          lifecycle: currentWorkspace.lifecycle,
        });
      }

      if (
        payload._tag === "WorkspaceMain" &&
        payload.episode?._tag === "WorkEpisode"
      ) {
        const hold = yield* dependencies.readmissionGate.hasBlockingSource({
          projectId: envelope.projectId,
          workspaceId: payload.workspaceId,
          workId: payload.episode.workId,
          workRevision: payload.episode.targetWorkRevision,
        });
        if (Option.isSome(hold)) {
          return yield* Effect.fail<AdmitExecutionHandlerFailure>({
            _tag: "WorkReadmissionHeld",
            source: hold.value,
          });
        }
      }
      if (
        payload._tag === "WorkspaceMain" &&
        payload.episode?._tag === "DecisionEpisode" &&
        dependencies.readmissionGate.hasDecisionBlockingSource !== undefined
      ) {
        const hold =
          yield* dependencies.readmissionGate.hasDecisionBlockingSource({
            projectId: envelope.projectId,
            workspaceId: payload.workspaceId,
            decisionId: payload.episode.decisionId,
            requestRevision: payload.episode.requestRevision,
          });
        if (Option.isSome(hold)) {
          return yield* Effect.fail<AdmitExecutionHandlerFailure>({
            _tag: "DecisionReadmissionHeld",
            source: hold.value,
          });
        }
      }

      const isMain = payload._tag === "WorkspaceMain";
      const sessionId = isMain
        ? currentWorkspace.primarySessionId
        : payload.sessionId;
      const binding: ExecutionBinding = isMain
        ? payload.episode === undefined
          ? {
              _tag: "WorkspaceExecution",
              workspaceId: payload.workspaceId,
              focus: payload.focus as ExecutionFocus,
            }
          : {
              _tag: "WorkspaceExecution",
              workspaceId: payload.workspaceId,
              episode: payload.episode,
            }
        : {
            _tag: "ExecutionBoundAgentBinding",
            parentExecutionId: payload.parentExecutionId,
            mission: payload.mission,
          };
      const admitted = admitExecution({
        executionId: payload.executionId,
        projectId: envelope.projectId,
        workspaceId: payload.workspaceId,
        binding,
        sessionId,
        admittedAt: envelope.issuedAt,
        noOtherActiveMain: true,
      });
      if (!admitted.ok) {
        return commandErr(admitted.error);
      }

      if (isMain) {
        const inserted = yield* dependencies.executions.tryAdmitMainExecution(
          admitted.value,
        );
        if (Option.isNone(inserted)) {
          return commandErr({
            _tag: "ActiveExecutionConflict",
            workspaceId: payload.workspaceId,
          });
        }
      } else {
        yield* dependencies.sessions.create(
          createSession({
            sessionId: payload.sessionId,
            binding: {
              _tag: "ExecutionScoped",
              executionId: payload.executionId,
            },
            contextEpoch: parse(ContextEpochNumber)(0),
          }),
        );
        yield* dependencies.executions.admitExecution(admitted.value);
      }

      if (
        payload._tag === "WorkspaceMain" &&
        payload.episode?._tag === "ConversationResponseEpisode"
      ) {
        const conversationResponse = dependencies.conversationResponse;
        if (conversationResponse === undefined) {
          return yield* Effect.die(
            new Error(
              "conversation response admission stores are not registered",
            ),
          );
        }
        const job = yield* conversationResponse.jobs.find(
          payload.episode.messageId,
        );
        if (
          Option.isNone(job) ||
          job.value.projectId !== envelope.projectId ||
          job.value.rootWorkspaceId !== payload.workspaceId ||
          job.value.revision !== payload.episode.responseJobRevision ||
          (job.value.state._tag !== "Queued" &&
            job.value.state._tag !== "RetryScheduled")
        ) {
          return yield* Effect.fail({
            _tag: "ConversationJobConflict" as const,
            messageId: payload.episode.messageId,
            reason: "RevisionOrStateMismatch" as const,
          });
        }
        const attemptNo = job.value.nextAttemptNo;
        yield* conversationResponse.attempts.insert({
          messageId: payload.episode.messageId,
          attemptNo,
          executionId: payload.executionId,
          admittedAt: envelope.issuedAt,
          settledAt: null,
          settlementKind: null,
          failureClass: null,
          failureFingerprint: null,
          retryDecision: null,
          policyVersion: job.value.policyVersion,
        });
        yield* conversationResponse.jobs.transition({
          messageId: job.value.messageId,
          expectedRevision: job.value.revision,
          expectedState: job.value.state._tag,
          next: {
            ...job.value,
            state: {
              _tag: "Running",
              attemptNo,
              executionId: payload.executionId,
            },
            nextAttemptNo: attemptNo + 1,
            revision: job.value.revision + 1,
            updatedAt: envelope.issuedAt,
          },
        });
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "ExecutionAdmitted",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.workspaceId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            executionId: payload.executionId,
            workspaceId: payload.workspaceId,
            bindingKind: payload._tag,
          },
        },
      ];

      return commandOk({
        result: {
          executionId: payload.executionId,
          workspaceId: payload.workspaceId,
          sessionId,
          bindingKind: payload._tag,
        },
        events,
      });
    }),
});
