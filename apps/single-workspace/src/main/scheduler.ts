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
import {
  ExecutionRepository,
  TransactionPort,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option, type Scope } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  isTransientSqliteLock,
  type ProductionDaemonRunConfig,
  type SchedulerQualificationEvent,
  schedulerWorkspaceTargets,
} from "./config.js";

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

export interface SchedulerTickOptions {
  readonly executionScope?: Scope.Scope;
  readonly inFlightWorkspaces?: Set<WorkspaceId>;
}

export const makeSchedulerTick = (
  config: ProductionDaemonRunConfig,
  principal: Principal,
  options?: SchedulerTickOptions,
) => {
  let schedulerTickSequence = 0;
  let pendingFatalError: unknown;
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
      yield* runExecution(
        executionId,
        { _tag: "Recovery" },
        principal,
        undefined,
        config.executionSettlementQualificationProbe,
        config.executionLeaseQualificationProbe,
      ).pipe(Effect.catchTag("LeaseFencingRejected", () => Effect.void));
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

  const dispatchWorkspace = (
    workspaceId: WorkspaceId,
    tickSequence: number,
  ) => {
    if (executionScope === undefined) {
      return runWorkspaceStep(workspaceId, tickSequence);
    }
    if (inFlightWorkspaces.has(workspaceId)) {
      return Effect.void;
    }
    inFlightWorkspaces.add(workspaceId);
    const task = runWorkspaceStep(workspaceId, tickSequence).pipe(
      Effect.tapError((cause) =>
        Effect.sync(() => {
          if (
            !isTransientSqliteLock(cause) &&
            pendingFatalError === undefined
          ) {
            pendingFatalError = cause;
          }
        }),
      ),
      Effect.catchIf(isTransientSqliteLock, () => Effect.void),
      Effect.ensuring(
        Effect.sync(() => {
          inFlightWorkspaces.delete(workspaceId);
        }),
      ),
    );
    return Effect.forkIn(task, executionScope).pipe(Effect.asVoid);
  };

  return Effect.gen(function* () {
    if (pendingFatalError !== undefined) {
      const error = pendingFatalError;
      pendingFatalError = undefined;
      return yield* Effect.fail(error);
    }
    const tickSequence = ++schedulerTickSequence;
    reportSchedulerEvent({
      boundary: "SchedulerTickEnter",
      tickSequence,
    });
    if (config.workspaceId !== undefined) {
      yield* dispatchWorkspace(config.workspaceId, tickSequence);
      return;
    }
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ workspace_id: string }>(
      `SELECT DISTINCT w.workspace_id AS workspace_id
         FROM works w JOIN workspaces ws ON ws.workspace_id = w.workspace_id
        WHERE w.lifecycle = 'Open' AND ws.lifecycle = 'Active'
          AND NOT EXISTS (SELECT 1 FROM work_sealing_records s WHERE s.work_id = w.work_id)
        UNION
       SELECT root_workspace_id AS workspace_id FROM projects WHERE lifecycle = 'Open'`,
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
  });
};
