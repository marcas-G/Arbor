import type {
  ExecutionId,
  OutcomeUnknownDispositionRecord,
  Principal,
  ProjectId,
  WorkId,
  WorkspaceId,
  WorkspacePermissionModeRecord,
  WorkspacePermissionRule,
  WorkspacePermissionRuleKind,
} from "@arbor/domain";
import { Context, type Effect, type Option } from "effect";
import type { RepositoryFailure } from "./errors.js";
import type { TransactionScope } from "./session.js";

export type WorkspacePermissionStoreError =
  RepositoryFailure<"WorkspacePermissionStore">;

export type OutcomeUnknownDispositionStoreError =
  RepositoryFailure<"OutcomeUnknownDispositionStore">;

export interface WorkspacePermissionStoreService {
  readonly getMode: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    Option.Option<WorkspacePermissionModeRecord>,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly listModesByProject: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<WorkspacePermissionModeRecord>,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly setMode: (input: {
    readonly record: WorkspacePermissionModeRecord;
    readonly expectedRevision: number;
  }) => Effect.Effect<
    Option.Option<WorkspacePermissionModeRecord>,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly listRules: (
    workspaceId: WorkspaceId,
    options?: {
      readonly includeRevoked?: boolean;
      readonly includeExpired?: boolean;
      readonly asOf?: string;
      readonly ruleKind?: WorkspacePermissionRuleKind;
    },
  ) => Effect.Effect<
    ReadonlyArray<WorkspacePermissionRule>,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly findRuleById: (
    ruleId: string,
  ) => Effect.Effect<
    Option.Option<WorkspacePermissionRule>,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly putRule: (
    rule: WorkspacePermissionRule,
  ) => Effect.Effect<
    WorkspacePermissionRule,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly revokeRule: (input: {
    readonly ruleId: string;
    readonly workspaceId: WorkspaceId;
    readonly revokedAt: string;
    readonly revokedBy: Principal;
  }) => Effect.Effect<
    Option.Option<WorkspacePermissionRule>,
    WorkspacePermissionStoreError,
    TransactionScope
  >;
  readonly revokeRulesByKind?: (input: {
    readonly workspaceId: WorkspaceId;
    readonly ruleKind: WorkspacePermissionRuleKind;
    readonly revokedAt: string;
    readonly revokedBy: Principal;
  }) => Effect.Effect<number, WorkspacePermissionStoreError, TransactionScope>;
}

export class WorkspacePermissionStore extends Context.Service<
  WorkspacePermissionStore,
  WorkspacePermissionStoreService
>()("arbor/WorkspacePermissionStore") {}

export interface OutcomeUnknownDispositionStoreService {
  readonly record: (
    input: OutcomeUnknownDispositionRecord,
  ) => Effect.Effect<
    OutcomeUnknownDispositionRecord,
    OutcomeUnknownDispositionStoreError,
    TransactionScope
  >;
  readonly findByExecution: (
    executionId: ExecutionId,
  ) => Effect.Effect<
    ReadonlyArray<OutcomeUnknownDispositionRecord>,
    OutcomeUnknownDispositionStoreError,
    TransactionScope
  >;
  readonly listByWork: (
    workId: WorkId,
  ) => Effect.Effect<
    ReadonlyArray<OutcomeUnknownDispositionRecord>,
    OutcomeUnknownDispositionStoreError,
    TransactionScope
  >;
  readonly listResolvedExecutionIds: (
    projectId: ProjectId,
  ) => Effect.Effect<
    ReadonlyArray<ExecutionId>,
    OutcomeUnknownDispositionStoreError,
    TransactionScope
  >;
}

export class OutcomeUnknownDispositionStore extends Context.Service<
  OutcomeUnknownDispositionStore,
  OutcomeUnknownDispositionStoreService
>()("arbor/OutcomeUnknownDispositionStore") {}
