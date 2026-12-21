import {
  type CommandHandler,
  eraseCommandHandler,
  makeResolveApprovalHandler,
  makeResolveOutcomeUnknownActionHandler,
  makeRetryWorkExecutionHandler,
  makeRevokeWorkspacePermissionRuleHandler,
  makeSetWorkspacePermissionModeHandler,
} from "@arbor/application";
import type {
  ActionApprovalStoreService,
  ClockService,
  ExecutionRepositoryService,
  OutcomeUnknownDispositionStoreService,
  ToolDefinitionStoreService,
  WorkBlockerStoreService,
  WorkReadmissionGateStoreService,
  WorkRepositoryService,
  WorkspacePermissionStoreService,
  WorkspaceRepositoryService,
  WorkspaceSandboxAuthorizationStoreService,
  WorkWaitStoreService,
} from "@arbor/ports";
import { Effect } from "effect";
import { actionApprovalStoreUnavailable } from "./registry-stubs.js";

export interface RecoveryAndPermissionHandlerDeps {
  readonly works: WorkRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly readmissionGate: WorkReadmissionGateStoreService;
  readonly workspacePermissions: WorkspacePermissionStoreService;
  readonly workspaceAuthorizations?: WorkspaceSandboxAuthorizationStoreService;
  readonly actionApprovals?: ActionApprovalStoreService;
  readonly onApprovalResolved?: (
    record: import("@arbor/ports").UnifiedActionApprovalRecord,
  ) => void;
  readonly toolDefinitions?: Pick<ToolDefinitionStoreService, "definition">;
  readonly outcomeUnknownDispositions: OutcomeUnknownDispositionStoreService;
  readonly workWaits: WorkWaitStoreService;
  readonly blockers?: WorkBlockerStoreService;
  readonly clock: Pick<ClockService, "now">;
}

export const buildRecoveryAndPermissionCommandHandlers = (
  deps: RecoveryAndPermissionHandlerDeps,
): ReadonlyArray<CommandHandler<unknown, unknown>> => [
  eraseCommandHandler(
    makeResolveApprovalHandler({
      approvals: deps.actionApprovals ?? actionApprovalStoreUnavailable,
      executions: deps.executions,
      workspacePermissions: deps.workspacePermissions,
      now:
        deps.clock?.now ?? (() => Effect.sync(() => new Date().toISOString())),
      ...(deps.toolDefinitions !== undefined
        ? { toolDefinitions: deps.toolDefinitions }
        : {}),
      ...(deps.onApprovalResolved !== undefined
        ? { onResolved: deps.onApprovalResolved }
        : {}),
    }),
  ),
  eraseCommandHandler(
    makeSetWorkspacePermissionModeHandler({
      workspaces: deps.workspaces,
      workspacePermissions: deps.workspacePermissions,
      ...(deps.workspaceAuthorizations !== undefined
        ? { authorizations: deps.workspaceAuthorizations }
        : {}),
      clock: deps.clock,
    }),
  ),
  eraseCommandHandler(
    makeRevokeWorkspacePermissionRuleHandler({
      workspacePermissions: deps.workspacePermissions,
      clock: deps.clock,
    }),
  ),
  eraseCommandHandler(
    makeResolveOutcomeUnknownActionHandler({
      works: deps.works,
      executions: deps.executions,
      dispositions: deps.outcomeUnknownDispositions,
      workspaces: deps.workspaces,
      waits: deps.workWaits,
      ...(deps.blockers !== undefined ? { blockers: deps.blockers } : {}),
      clock: deps.clock,
    }),
  ),
  eraseCommandHandler(
    makeRetryWorkExecutionHandler({
      works: deps.works,
      workspaces: deps.workspaces,
      executions: deps.executions,
      readmissionGate: {
        hasBlockingSource: deps.readmissionGate.hasBlockingSource,
        clearHold: deps.readmissionGate.clearHold ?? (() => Effect.void),
      },
      clock: deps.clock,
    }),
  ),
];
