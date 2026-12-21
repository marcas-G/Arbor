import type {
  ApprovalDecision,
  ApprovalKind,
  CommandId,
  ExecutionId,
  Principal,
  ProjectId,
  WorkspaceId,
} from "@arbor/domain";
import { Context, type Effect, type Option } from "effect";
import type { RepositoryFailure } from "./errors.js";
import type { TransactionScope } from "./session.js";

export type ActionApprovalStoreError = RepositoryFailure<"ActionApprovalStore">;

export type UnifiedActionApprovalRouteKind =
  | "Control"
  | "Executable"
  | "Domain";

export type UnifiedActionApprovalState =
  | "Pending"
  | "Approved"
  | "Rejected"
  | "Consumed"
  | "Expired"
  | "Cancelled";

export interface UnifiedActionApprovalRecord {
  readonly approvalId: string;
  readonly routeKind: UnifiedActionApprovalRouteKind;
  readonly approvalKind: ApprovalKind;
  readonly projectId: ProjectId | null;
  readonly workspaceId: WorkspaceId | null;
  readonly executionId: ExecutionId | null;
  readonly stableActionId: string;
  readonly actionVersion: string;
  readonly argumentsJson: string;
  readonly targetRef: string;
  readonly targetDomain: string | null;
  readonly targetMetadataJson: string | null;
  readonly state: UnifiedActionApprovalState;
  readonly revision: number;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: Principal | null;
  readonly decisionReason: string | null;
  readonly bindingProven: boolean;
  readonly logicalActionId: string | null;
  readonly toolInvocationId: string | null;
}

export interface PutPendingDomainApprovalInput {
  readonly approvalId: string;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly targetDomain: string;
  readonly argumentsJson: string;
  readonly targetMetadataJson?: string | null | undefined;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

export interface PutPendingGitPushApprovalInput {
  readonly approvalId: string;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly executionId: ExecutionId | null;
  readonly targetRepo: string;
  readonly host: string;
  readonly repoPath: string;
  readonly argumentsJson: string;
  readonly targetMetadataJson?: string | null | undefined;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

export interface DecideUnifiedApprovalInput {
  readonly approvalId: string;
  readonly expectedRevision: number;
  readonly decision: ApprovalDecision;
  readonly reason: string | null;
  readonly decidedAt: string;
  readonly decidedBy: Principal;
  readonly commandId: CommandId;
}

export interface ActionApprovalStoreService {
  readonly findById: (
    approvalId: string,
  ) => Effect.Effect<
    Option.Option<UnifiedActionApprovalRecord>,
    ActionApprovalStoreError,
    TransactionScope
  >;
  readonly putPendingDomain: (
    input: PutPendingDomainApprovalInput,
  ) => Effect.Effect<
    UnifiedActionApprovalRecord,
    ActionApprovalStoreError,
    TransactionScope
  >;
  readonly putPendingGitPush?: (
    input: PutPendingGitPushApprovalInput,
  ) => Effect.Effect<
    UnifiedActionApprovalRecord,
    ActionApprovalStoreError,
    TransactionScope
  >;
  readonly decide: (
    input: DecideUnifiedApprovalInput,
  ) => Effect.Effect<
    Option.Option<UnifiedActionApprovalRecord>,
    ActionApprovalStoreError,
    TransactionScope
  >;
  readonly cancelPendingDomainForWorkspace: (input: {
    readonly workspaceId: WorkspaceId;
    readonly cancelledAt: string;
    readonly cancelledBy: Principal;
    readonly cancellationReason: string;
  }) => Effect.Effect<number, ActionApprovalStoreError, TransactionScope>;
  readonly cancelPendingDomainForExecution?: (input: {
    readonly executionId: ExecutionId;
    readonly cancelledAt: string;
    readonly cancelledBy: Principal;
    readonly cancellationReason: string;
  }) => Effect.Effect<number, ActionApprovalStoreError, TransactionScope>;
  readonly expirePendingDomain?: (input: {
    readonly approvalId: string;
    readonly expectedRevision: number;
    readonly expiredAt: string;
  }) => Effect.Effect<boolean, ActionApprovalStoreError, TransactionScope>;
  readonly expirePendingApproval?: (input: {
    readonly approvalId: string;
    readonly expectedRevision: number;
    readonly expiredAt: string;
  }) => Effect.Effect<boolean, ActionApprovalStoreError, TransactionScope>;
  readonly cancelAllPendingDomain?: (input: {
    readonly cancelledAt: string;
    readonly cancelledBy: Principal;
    readonly cancellationReason: string;
  }) => Effect.Effect<number, ActionApprovalStoreError, TransactionScope>;
}

export class ActionApprovalStore extends Context.Service<
  ActionApprovalStore,
  ActionApprovalStoreService
>()("arbor/ActionApprovalStore") {}
