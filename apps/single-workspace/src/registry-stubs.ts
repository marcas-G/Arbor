import type {
  ActionApprovalStoreService,
  ExecutableApprovalStoreService,
  OutcomeUnknownDispositionStoreService,
  WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export const actionApprovalStoreUnavailable: ActionApprovalStoreService = {
  findById: () => Effect.succeed(Option.none()),
  putPendingDomain: () =>
    Effect.die(new Error("ActionApprovalStoreUnavailable")),
  decide: () => Effect.succeed(Option.none()),
  cancelPendingDomainForWorkspace: () => Effect.succeed(0),
};

export const executableApprovalStoreUnavailable: ExecutableApprovalStoreService =
  {
    findByActionKey: () => Effect.succeed(Option.none()),
    findById: () => Effect.succeed(Option.none()),
    findPendingForExecution: () =>
      Effect.die(new Error("ExecutableApprovalStoreUnavailable")),
    putPendingExact: () =>
      Effect.die(new Error("ExecutableApprovalStoreUnavailable")),
    decide: () => Effect.succeed(Option.none()),
    listResolved: () => Effect.succeed([]),
    consumeApproved: () => Effect.succeed(false),
    expireDue: () => Effect.succeed([]),
    cancelForExecution: () => Effect.succeed([]),
  };

export const workspacePermissionStoreUnavailable: WorkspacePermissionStoreService =
  {
    getMode: () => Effect.succeed(Option.none()),
    listModesByProject: () => Effect.succeed([]),
    setMode: () => Effect.die(new Error("WorkspacePermissionStoreUnavailable")),
    listRules: () => Effect.succeed([]),
    findRuleById: () => Effect.succeed(Option.none()),
    putRule: () => Effect.die(new Error("WorkspacePermissionStoreUnavailable")),
    revokeRule: () =>
      Effect.die(new Error("WorkspacePermissionStoreUnavailable")),
  };

export const outcomeUnknownDispositionStoreUnavailable: OutcomeUnknownDispositionStoreService =
  {
    record: () =>
      Effect.die(new Error("OutcomeUnknownDispositionStoreUnavailable")),
    findByExecution: () => Effect.succeed([]),
    listByWork: () => Effect.succeed([]),
    listResolvedExecutionIds: () => Effect.succeed([]),
  };
