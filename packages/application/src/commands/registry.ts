import type {
  AssignWorkTargetBindingRepositoryService,
  ClockService,
  ControlApprovalStoreService,
  ConversationResponseJobStoreService,
  ExecutableApprovalStoreService,
  ExecutionRepositoryService,
  InboxProjectionStoreService,
  PermissionGrantRepositoryService,
  ProjectRepositoryService,
  ProjectResourceProfilePortService,
  ProjectToolRegistryService,
  ResourceOwnershipRepositoryService,
  SessionRepositoryService,
  WorkContractRevisionRepositoryService,
  WorkRepositoryService,
  WorkspacePermissionStoreService,
  WorkspaceRepositoryService,
  WorkspaceResourceActivationStoreService,
  WorkspaceSandboxAuthorizationInitializationPortService,
  WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import type { CommandHandler } from "../gateway.js";
import {
  type ChildWorkspaceBaselineSynchronizer,
  makeAssignWorkHandler,
} from "./assign-work.js";
import {
  makeCreateChildWorkspaceHandler,
  type WorkspaceIsolationCleaner,
  type WorkspaceIsolationMaterializer,
} from "./create-child-workspace.js";
import { makeCreateProjectHandler } from "./create-project.js";
import { makeGrantPermissionHandler } from "./grant-permission.js";
import {
  makeCloseProjectHandler,
  makeRenameProjectHandler,
} from "./project-management.js";
import { makeRegisterProjectToolHandler } from "./register-project-tool.js";
import { makeRevokePermissionHandler } from "./revoke-permission.js";
import { makeUpdateResourceBoundaryHandler } from "./update-resource-boundary.js";

export interface CommandExecutionDependencies {
  readonly clock?: Pick<ClockService, "now">;
  readonly projects: ProjectRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly sessions: SessionRepositoryService;
  readonly activations?: WorkspaceResourceActivationStoreService;
  readonly projectResourceProfiles?: ProjectResourceProfilePortService;
  readonly works: WorkRepositoryService;
  readonly workContractRevisions?: Pick<
    WorkContractRevisionRepositoryService,
    "append"
  >;
  readonly resourceOwnership?: Pick<
    ResourceOwnershipRepositoryService,
    "listActiveByWorkspace" | "releaseClaim"
  >;
  readonly executions?: Pick<ExecutionRepositoryService, "findById">;
  readonly bindings?: Pick<AssignWorkTargetBindingRepositoryService, "insert">;
  readonly grants?: Pick<PermissionGrantRepositoryService, "findById">;
  readonly approvals?: Pick<
    ControlApprovalStoreService,
    "findById" | "consumeApproved"
  >;
  readonly workspaceAuthorizationInitialization?: WorkspaceSandboxAuthorizationInitializationPortService;
  readonly workspaceAuthorizations?: Pick<
    WorkspaceSandboxAuthorizationStoreService,
    "findCurrent"
  >;
  readonly workspacePermissions?: Pick<
    WorkspacePermissionStoreService,
    "getMode" | "setMode"
  > &
    Partial<Pick<WorkspacePermissionStoreService, "listModesByProject">>;
  readonly dataDir?: string;
  readonly isolationMaterializer?: WorkspaceIsolationMaterializer;
  readonly isolationCleaner?: WorkspaceIsolationCleaner;
  readonly isolationSynchronizer?: ChildWorkspaceBaselineSynchronizer;
}

export const makeWorkspaceWorkCommandHandlers = (
  dependencies: CommandExecutionDependencies,
): ReadonlyArray<CommandHandler<unknown, unknown>> => [
  makeCreateProjectHandler(dependencies) as unknown as CommandHandler<
    unknown,
    unknown
  >,
  makeCreateChildWorkspaceHandler(dependencies) as unknown as CommandHandler<
    unknown,
    unknown
  >,
  makeAssignWorkHandler({
    ...dependencies,
    ...(dependencies.workContractRevisions === undefined
      ? {}
      : { revisions: dependencies.workContractRevisions }),
  }) as unknown as CommandHandler<unknown, unknown>,
  ...(dependencies.resourceOwnership === undefined
    ? []
    : [
        makeUpdateResourceBoundaryHandler({
          workspaces: dependencies.workspaces,
          ownership: dependencies.resourceOwnership,
        }) as unknown as CommandHandler<unknown, unknown>,
      ]),
];

export interface GovernanceCommandDependencies {
  readonly projects: ProjectRepositoryService;
  readonly workspaces?: Pick<
    WorkspaceRepositoryService,
    "listWorkspaceIdsByProject"
  >;
  readonly executions: ExecutionRepositoryService;
  readonly responseJobs: Pick<
    ConversationResponseJobStoreService,
    "listForWorkspace" | "transition"
  >;
  readonly inbox: Pick<InboxProjectionStoreService, "markConsumed">;
  readonly executableApprovals: Pick<
    ExecutableApprovalStoreService,
    "cancelForExecution"
  >;
}

export const makeProjectGovernanceCommandHandlers = (
  dependencies: GovernanceCommandDependencies,
): ReadonlyArray<CommandHandler<unknown, unknown>> => [
  makeRenameProjectHandler({
    projects: dependencies.projects,
  }) as unknown as CommandHandler<unknown, unknown>,
  makeCloseProjectHandler({
    projects: dependencies.projects,
    ...(dependencies.workspaces === undefined
      ? {}
      : { workspaces: dependencies.workspaces }),
    executions: dependencies.executions,
    responseJobs: dependencies.responseJobs,
    inbox: dependencies.inbox,
    executableApprovals: dependencies.executableApprovals,
  }) as unknown as CommandHandler<unknown, unknown>,
];

/** Project-tool registration and permission governance command handlers. */
export interface ExternalCommandDependencies {
  readonly projectToolRegistry: ProjectToolRegistryService;
  readonly clock?: Pick<ClockService, "now">;
  readonly workspaces?: Pick<WorkspaceRepositoryService, "findById">;
  /** When provided, the `GrantPermission` / `RevokePermission` handlers are
   * registered; they are the only durable writers of the grant store. */
  readonly permissionGrantRepository?: PermissionGrantRepositoryService;
}

export const makeExternalToolPermissionCommandHandlers = (
  dependencies: ExternalCommandDependencies,
): ReadonlyArray<CommandHandler<unknown, unknown>> => {
  const handlers: Array<CommandHandler<unknown, unknown>> = [
    makeRegisterProjectToolHandler({
      registry: dependencies.projectToolRegistry,
    }) as unknown as CommandHandler<unknown, unknown>,
  ];
  if (dependencies.permissionGrantRepository !== undefined) {
    const grants = dependencies.permissionGrantRepository;
    handlers.push(
      makeGrantPermissionHandler({
        grants,
        ...(dependencies.workspaces === undefined
          ? {}
          : { workspaces: dependencies.workspaces }),
        ...(dependencies.clock === undefined
          ? {}
          : { clock: dependencies.clock }),
      }) as unknown as CommandHandler<unknown, unknown>,
      makeRevokePermissionHandler({ grants }) as unknown as CommandHandler<
        unknown,
        unknown
      >,
    );
  }
  return handlers;
};
