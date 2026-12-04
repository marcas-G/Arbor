import type { CommandHandler } from "@arbor/application";
import { Effect } from "effect";
import {
  type AdmitExecutionDependencies,
  makeAdmitExecutionHandler,
} from "./admit-execution.js";
import { makeSettleExecutionHandler } from "./settle-execution.js";
import { makeStopExecutionHandler } from "./stop-execution.js";

export interface ExecutionCommandDependencies {
  readonly projects: import("@arbor/ports").ProjectRepositoryService;
  readonly workspaces: import("@arbor/ports").WorkspaceRepositoryService;
  readonly sessions: import("@arbor/ports").SessionRepositoryService;
  readonly executions: import("@arbor/ports").ExecutionRepositoryService;
  /** E06: the durable environment-blocking fact source is a required
   * dependency of WorkspaceMain WorkEpisode admission — a composition
   * without it must fail at layer construction, not at admission time. */
  readonly readmissionGate: import("@arbor/ports").WorkReadmissionGateStoreService;
  readonly workWaits: import("@arbor/ports").WorkWaitStoreService;
  readonly schedulerTimers?: Pick<
    import("@arbor/ports").SchedulerTimerStoreService,
    "schedule"
  >;
  readonly blockers?: import("@arbor/ports").WorkBlockerStoreService;
  readonly works?: Pick<
    import("@arbor/ports").WorkRepositoryService,
    "findById"
  >;
  readonly inbox?: Pick<
    import("@arbor/ports").InboxProjectionStoreService,
    "currentSequence"
  >;
  readonly blockedEvidence?: import("@arbor/application").BlockedEvidenceDependencies;
  readonly executableApprovals?: Pick<
    import("@arbor/ports").ExecutableApprovalStoreService,
    "cancelForExecution"
  >;
  readonly conversationResponse?: AdmitExecutionDependencies["conversationResponse"];
}

export const makeExecutionLifecycleCommandHandlers = (
  dependencies: ExecutionCommandDependencies,
): ReadonlyArray<CommandHandler<unknown, unknown>> => {
  const executableApprovals = dependencies.executableApprovals ?? {
    // Test compositions without the ExecutableApprovalStore fail closed on Stop;
    // production SingleWorkspace composition always supplies the real store.
    cancelForExecution: () =>
      Effect.fail({
        _tag: "PersistenceUnavailable" as const,
        repository: "ToolInvocationStore" as const,
        operation: "StopExecution.ExecutableApprovalCancellation",
        retryDisposition: "non-retryable" as const,
        sourceTag: "ExecutableApprovalStoreUnavailable",
        cause: "ordered ExecutableApprovalStore is not registered",
      }),
  };
  return [
    makeAdmitExecutionHandler({
      projects: dependencies.projects,
      workspaces: dependencies.workspaces,
      sessions: dependencies.sessions,
      executions: dependencies.executions,
      readmissionGate: dependencies.readmissionGate,
      ...(dependencies.conversationResponse === undefined
        ? {}
        : { conversationResponse: dependencies.conversationResponse }),
    }) as unknown as CommandHandler<unknown, unknown>,
    makeStopExecutionHandler({
      executions: dependencies.executions,
      executableApprovals,
    }) as unknown as CommandHandler<unknown, unknown>,
    makeSettleExecutionHandler(dependencies) as unknown as CommandHandler<
      unknown,
      unknown
    >,
  ];
};
