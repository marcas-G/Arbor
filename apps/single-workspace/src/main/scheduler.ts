import {
  type Execution,
  type Principal,
  type Work,
  type Workspace,
  type WorkspaceId,
  workEpisode,
} from "@arbor/domain";
import {
  consumeWorkspaceWake,
  preDispatchCheck,
  runExecution,
} from "@arbor/execution-runtime";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  Clock,
  ExecutionRepository,
  InboxProjectionStore,
  TransactionPort,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Cause, Effect, Exit, Option, type Scope } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { publishExecutionSettled } from "../transport/conversation-progress-bridge.js";
import {
  isTransientSqliteLock,
  type ProductionDaemonRunConfig,
  type SchedulerQualificationEvent,
  schedulerWorkspaceTargets,
} from "./daemon-helpers.js";

const buildActiveCandidateSummary = (
  active: Execution,
  workspace: Option.Option<Workspace>,
  work: Option.Option<Work>,
): NonNullable<SchedulerQualificationEvent["candidate"]> => {
  const boundWork = workEpisode(active);
  const episode =
    active.binding._tag === "WorkspaceExecution" && "episode" in active.binding
      ? active.binding.episode
      : undefined;
  const episodeRef =
    episode === undefined
      ? undefined
      : episode._tag === "WorkEpisode"
        ? episode.workId
        : episode._tag === "ConversationResponseEpisode"
          ? episode.messageId
          : episode._tag === "InboxEpisode"
            ? episode.entryKey
            : episode.decisionId;
  const episodeRevision =
    episode !== undefined && "targetWorkRevision" in episode
      ? { episodeRevision: episode.targetWorkRevision }
      : episode !== undefined && "responseJobRevision" in episode
        ? { episodeRevision: episode.responseJobRevision }
        : episode !== undefined && "requestRevision" in episode
          ? { episodeRevision: episode.requestRevision }
          : {};
  const currentWorkId = Option.isSome(workspace)
    ? workspace.value.currentWorkId
    : undefined;
  return {
    executionId: active.executionId,
    workspaceId: active.workspaceId,
    episodeType:
      episode?._tag ??
      (boundWork === null ? "LegacyOrBoundAgentEpisode" : "LegacyWorkEpisode"),
    ...(episodeRef !== undefined ? { episodeRef } : {}),
    ...episodeRevision,
    executionStatus: active.state.status,
    ...(boundWork !== null
      ? {
          workId: boundWork.workId,
          ...(Option.isSome(work)
            ? {
                workLifecycle: work.value.lifecycle,
                workRevision: work.value.revision,
              }
            : {}),
          ...(currentWorkId !== undefined
            ? {
                currentWorkId,
                currentWorkMatchesEpisode: currentWorkId === boundWork.workId,
              }
            : {}),
        }
      : currentWorkId !== undefined
        ? { currentWorkId }
        : {}),
  };
};

const FATAL_INVARIANT_TAGS = new Set<string>([
  "ExecutionDriverInvariantFailure",
  "PersistenceCorruption",
  "AgentLoopStepInvariantConflict",
  "AgentLoopStepReplayBindingMismatch",
  "SummaryCompactionInvalid",
  "NativeCompactionInvalid",
  "ConversationSummaryCompactionInvalid",
  "ConversationNativeCompactionInvalid",
  "ConversationCompactionManifestMissing",
  "ConversationCheckpointEvidenceInvalid",
  "ConversationCheckpointBlobInvalid",
  "ConversationCheckpointBlobMismatch",
  "ConversationCheckpointNativeBindingInvalid",
  "ConversationCheckpointRebaseMismatch",
  "InputPromotionTargetMismatch",
  "SandboxProviderUnavailableFactInvariantConflict",
  "CompactionFenceUnavailable",
  "ReasoningRoundTripBindingUnavailable",
  "ReasoningRoundTripTimelineUnavailable",
  "SessionSourceConflict",
  "SessionEpochConflict",
  "SessionTimelineContextMissing",
  "WorkspaceContextMissing",
  "WorkContextMissing",
  "SessionContextMissing",
]);

const FATAL_PROVIDER_FAILURE_DIAGNOSTICS = new Set<string>([
  "provider-turn-resume-binding-invalid",
  "provider-turn-recovery-binding-invalid",
  "provider-turn-recovery-attempt-invalid",
  "provider-turn-recovery-decision-stale",
  "manifest-identity-mismatch",
  "manifest-receipt-mismatch",
]);

const isFatalInvariantTag = (tag: unknown): boolean =>
  typeof tag === "string" &&
  (FATAL_INVARIANT_TAGS.has(tag) ||
    tag.startsWith("SessionContextBlocked") ||
    tag.startsWith("SettledProvider") ||
    tag.startsWith("LegacyProvider") ||
    tag.startsWith("AgentLoopStepReplay"));

export const isFatalInvariantFailure = (cause: unknown): boolean => {
  let current: unknown = cause;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== "object" || current === null) {
      return false;
    }
    const record = current as Record<string, unknown>;
    if (
      isFatalInvariantTag(record._tag) ||
      isFatalInvariantTag(record.sourceTag)
    ) {
      return true;
    }
    if (record._tag === "ProviderFailure") {
      if (record.kind === "ProtocolViolation") {
        return true;
      }
      if (
        record.kind === "UnknownProviderFailure" &&
        typeof record.safeDiagnostic === "string" &&
        FATAL_PROVIDER_FAILURE_DIAGNOSTICS.has(record.safeDiagnostic)
      ) {
        return true;
      }
    }
    if ("cause" in record && record.cause !== undefined) {
      current = record.cause;
      continue;
    }
    if ("error" in record && record.error !== undefined) {
      current = record.error;
      continue;
    }
    return false;
  }
  return false;
};

export interface SchedulerTickOptions {
  readonly executionScope?: Scope.Scope;
  readonly inFlightWorkspaces?: Set<WorkspaceId>;
  readonly onWorkspaceError?: (
    workspaceId: WorkspaceId,
    cause: unknown,
  ) => void;
}

export const makeSchedulerTick = (
  config: ProductionDaemonRunConfig,
  principal: Principal,
  options?: SchedulerTickOptions,
) => {
  let schedulerTickSequence = 0;
  let pendingFatalInvariantError: unknown;
  const workspaceErrors = new Map<
    WorkspaceId,
    {
      readonly error: unknown;
      readonly count: number;
      readonly lastFailedAtMs: number;
    }
  >();
  const executionScope = options?.executionScope;
  const inFlightWorkspaces =
    options?.inFlightWorkspaces ?? new Set<WorkspaceId>();
  const reportSchedulerEvent = (event: SchedulerQualificationEvent) => {
    try {
      config.schedulerQualificationProbe?.(event);
    } catch {
      // Test scheduler observation is non-authoritative.
    }
  };

  const resumeActiveExecution = (
    workspaceId: WorkspaceId,
    tickSequence: number,
  ) =>
    Effect.gen(function* () {
      const tx = yield* TransactionPort;
      const executions = yield* ExecutionRepository;
      const active = yield* tx.transact(
        executions.findActiveMainByWorkspace(workspaceId),
      );
      if (Option.isNone(active)) {
        if (config.schedulerQualificationProbe !== undefined) {
          reportSchedulerEvent({
            boundary: "ActiveCandidateSummary",
            tickSequence,
            workspaceId,
            selectionRejectionReason: "NoActiveMainExecution",
          });
        }
        reportSchedulerEvent({
          boundary: "ActiveExecutionSelected",
          tickSequence,
          workspaceId,
        });
        return;
      }
      const executionId = active.value.executionId;
      if (config.schedulerQualificationProbe !== undefined) {
        const workspaces = yield* WorkspaceRepository;
        const works = yield* WorkRepository;
        const workspace = yield* tx.transact(workspaces.findById(workspaceId));
        const boundWork = workEpisode(active.value);
        const work =
          boundWork === null
            ? Option.none()
            : yield* tx.transact(works.findById(boundWork.workId));
        reportSchedulerEvent({
          boundary: "ActiveCandidateSummary",
          tickSequence,
          workspaceId,
          candidate: buildActiveCandidateSummary(active.value, workspace, work),
        });
      }
      reportSchedulerEvent({
        boundary: "ActiveExecutionSelected",
        tickSequence,
        workspaceId,
        executionId,
      });
      const lease = yield* tx.transact(executions.currentLease(executionId));
      const dispatchable = yield* preDispatchCheck(executionId);
      reportSchedulerEvent({
        boundary: "PreDispatchLeaseCheck",
        tickSequence,
        workspaceId,
        executionId,
        ...(Option.isSome(lease)
          ? {
              lease: {
                workerId: lease.value.workerId,
                workerIncarnationId: lease.value.workerIncarnationId,
                generation: lease.value.generation,
                expiresAt: lease.value.expiresAt,
              },
            }
          : {}),
        dispatchable,
      });
      if (!dispatchable) {
        const leaseProbe = config.executionLeaseQualificationProbe;
        if (leaseProbe !== undefined) {
          yield* Effect.promise(() =>
            leaseProbe({
              boundary: "AH10PreDispatchSkippedLiveLease",
              executionId,
            }),
          );
        }
        return;
      }
      const settlement = yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
        undefined,
        config.executionSettlementQualificationProbe,
        config.executionLeaseQualificationProbe,
      ).pipe(Effect.catchTag("LeaseFencingRejected", () => Effect.void));
      if (settlement != null && settlement._tag !== "ApprovalRequired") {
        publishExecutionSettled(String(executionId), settlement);
      }
    });

  const runWorkspaceStep = (workspaceId: WorkspaceId, tickSequence: number) =>
    Effect.gen(function* () {
      yield* consumeWorkspaceWake(
        workspaceId,
        { _tag: "Recovery" },
        principal,
        config.executionSettlementQualificationProbe,
        config.executionLeaseQualificationProbe,
      );
      yield* resumeActiveExecution(workspaceId, tickSequence);
    });

  const recordWorkspaceIsolationFailure = (
    workspaceId: WorkspaceId,
    cause: unknown,
  ) =>
    Effect.gen(function* () {
      yield* Effect.logError("scheduler workspace step failed", {
        workspaceId,
        cause,
      });
      if (workspaceErrors.size >= 1024 && !workspaceErrors.has(workspaceId)) {
        const oldest = workspaceErrors.keys().next();
        if (!oldest.done) {
          workspaceErrors.delete(oldest.value);
        }
      }
      const prev = workspaceErrors.get(workspaceId);
      workspaceErrors.set(workspaceId, {
        error: cause,
        count: (prev?.count ?? 0) + 1,
        lastFailedAtMs: Date.now(),
      });
      try {
        options?.onWorkspaceError?.(workspaceId, cause);
      } catch {
        // Test observer never breaks scheduler isolation.
      }
      const inboxOpt = yield* Effect.serviceOption(InboxProjectionStore);
      const clockOpt = yield* Effect.serviceOption(Clock);
      const txOpt = yield* Effect.serviceOption(TransactionPort);
      if (
        Option.isSome(inboxOpt) &&
        typeof inboxOpt.value.admitUpsert === "function" &&
        Option.isSome(clockOpt) &&
        Option.isSome(txOpt) &&
        typeof txOpt.value.transact === "function"
      ) {
        const now = yield* Effect.match(clockOpt.value.now(), {
          onFailure: () => new Date().toISOString(),
          onSuccess: (timestamp) => timestamp,
        });
        yield* txOpt.value
          .transact(
            inboxOpt.value.admitUpsert({
              recipientWorkspaceId: workspaceId,
              entryKey: `scheduler-error:${workspaceId}`,
              kind: "WorkBlocked",
              summary: "Workspace scheduler step failed; workspace isolated",
              admittedAt: now,
              updatedAt: now,
            }),
          )
          .pipe(Effect.ignore);
      }
    });

  const runWorkspaceStepIsolated = (
    workspaceId: WorkspaceId,
    tickSequence: number,
  ) =>
    Effect.flatMap(
      Effect.exit(runWorkspaceStep(workspaceId, tickSequence)),
      (exit) => {
        if (Exit.isSuccess(exit)) {
          return Effect.void;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.failCause(exit.cause as Cause.Cause<never>);
        }
        const squashed = Cause.squash(exit.cause);
        if (isTransientSqliteLock(squashed)) {
          return Effect.void;
        }
        if (isFatalInvariantFailure(squashed)) {
          pendingFatalInvariantError ??= squashed;
          return executionScope === undefined
            ? Effect.fail(squashed)
            : Effect.void;
        }
        return recordWorkspaceIsolationFailure(workspaceId, squashed);
      },
    );

  const dispatchWorkspace = (
    workspaceId: WorkspaceId,
    tickSequence: number,
  ) => {
    if (executionScope === undefined) {
      return config.workspaceId === undefined
        ? runWorkspaceStepIsolated(workspaceId, tickSequence)
        : runWorkspaceStep(workspaceId, tickSequence);
    }
    if (inFlightWorkspaces.has(workspaceId)) {
      return Effect.void;
    }
    inFlightWorkspaces.add(workspaceId);
    const task = runWorkspaceStepIsolated(workspaceId, tickSequence).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightWorkspaces.delete(workspaceId);
        }),
      ),
    );
    return Effect.forkIn(task, executionScope).pipe(Effect.asVoid);
  };

  return Effect.gen(function* () {
    if (pendingFatalInvariantError !== undefined) {
      return yield* Effect.fail(pendingFatalInvariantError);
    }
    const tickSequence = ++schedulerTickSequence;
    reportSchedulerEvent({
      boundary: "SchedulerTickEnter",
      tickSequence,
    });
    if (config.workspaceId !== undefined) {
      yield* dispatchWorkspace(config.workspaceId, tickSequence);
      if (pendingFatalInvariantError !== undefined) {
        return yield* Effect.fail(pendingFatalInvariantError);
      }
      return;
    }
    const sql = yield* SqlClient;
    const rows = yield* withSerializedSqliteRead(
      sql,
      sql.unsafe<{ workspace_id: string }>(
        `SELECT DISTINCT w.workspace_id AS workspace_id
           FROM works w JOIN workspaces ws ON ws.workspace_id = w.workspace_id
          WHERE w.lifecycle = 'Open' AND ws.lifecycle = 'Active'
            AND NOT EXISTS (SELECT 1 FROM work_sealing_records s WHERE s.work_id = w.work_id)
          UNION
         SELECT root_workspace_id AS workspace_id FROM projects WHERE lifecycle = 'Open'
          UNION
         SELECT DISTINCT ie.workspace_id AS workspace_id
           FROM inbox_entries ie
           JOIN workspaces ws ON ws.workspace_id = ie.workspace_id
           JOIN projects p ON p.project_id = ws.project_id
          WHERE ie.consumed_at IS NULL
            AND ws.lifecycle = 'Active'
            AND p.lifecycle = 'Open'`,
      ),
    );
    const workspaceIds = schedulerWorkspaceTargets(rows);
    reportSchedulerEvent({
      boundary: "WorkspaceScanComplete",
      tickSequence,
      workspaceIds,
    });
    for (const workspaceId of workspaceIds) {
      yield* dispatchWorkspace(workspaceId, tickSequence);
    }
    if (pendingFatalInvariantError !== undefined) {
      return yield* Effect.fail(pendingFatalInvariantError);
    }
  });
};
