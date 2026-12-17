import type {
  Acceptance,
  Dependency,
  DomainEvent,
  EventTypeName,
  Execution,
  InboxEntry,
  ProjectId,
  ResourceBoundary,
  ResponsibilityDefinition,
  ResponsibilityScope,
  Verification,
  Work,
  WorkId,
  Workspace,
  WorkspaceId,
  WorkspaceIsolationRoot,
  WorkspacePermissionMode,
} from "@arbor/domain";
import type {
  EvidenceRecordRow,
  ProjectionQueryError,
  RetryVerificationUnboundLegacyInboxProjection,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { ProjectionReadError } from "../errors.js";
import { projectionReadError } from "../errors.js";
import type {
  AuditTimelineEntryView,
  CurrentWorkSummaryView,
  DependencyRowView,
  ExecutionSummaryView,
  InboxUnconsumedEntryView,
  PendingWorkRefView,
  VerificationViewView,
  WorkPlanView,
} from "./shared.js";
import { verificationIdentityView } from "./shared.js";

export type {
  AuditTimelineEntryView,
  CurrentWorkSummaryView,
  DependencyRowView,
  ExecutionSummaryView,
  InboxUnconsumedEntryView,
  PendingWorkRefView,
  VerificationViewView,
};

// --- P10 `01` §1 Workspace Detail (SD §12.4 ①–⑥) ------------------------
//
// Shapes mirror the frozen api-contracts cores (P10 `05` §1,
// WorkspaceDetailReq/Res) — projection-runtime depends on domain + ports
// only, so the cores are restated verbatim here and asserted structurally
// in the test suite. ⑥ = audit timeline from domain_events (the frozen
// Memory/Decisions-store substitute — P10 `00` boundary list).

interface WorkspaceDetailViewCore {
  readonly workspaceSandboxAuthorization?: {
    readonly expectedAuthorizationRevision: number;
    readonly resourceBoundaryRevision: number;
    readonly workspacePolicyRevision: number;
    readonly current:
      | import("@arbor/domain").WorkspaceSandboxAuthorization
      | null;
  };
  readonly responsibility: ResponsibilityDefinition;
  readonly boundary: ResourceBoundary;
  readonly isolationRoot?: WorkspaceIsolationRoot | undefined;
  readonly responsibilityScope?: ResponsibilityScope | undefined;
  readonly permissionMode?: WorkspacePermissionMode | undefined;
  readonly permissionCeiling?: WorkspacePermissionMode | undefined;
  readonly currentWork?: CurrentWorkSummaryView | undefined;
  readonly pendingWorks: ReadonlyArray<PendingWorkRefView>;
  readonly executionSummary?: ExecutionSummaryView | undefined;
  readonly dependencies: ReadonlyArray<DependencyRowView>;
  readonly inboxUnconsumed: ReadonlyArray<InboxUnconsumedEntryView>;
  readonly verification?: VerificationViewView | undefined;
  readonly auditTimeline: ReadonlyArray<AuditTimelineEntryView>;
}

export type WorkspaceDetailView = WorkspaceDetailViewCore &
  (
    | {
        readonly sandboxPolicyPreconditions?: import("@arbor/domain").SandboxPolicyPreconditionsV1;
        readonly sandboxPolicyCandidateRead?: never;
      }
    | {
        readonly sandboxPolicyPreconditions?: never;
        readonly sandboxPolicyCandidateRead?: import("@arbor/domain").SandboxPolicyCandidateReadV2;
      }
  );

export type WorkspaceDetailSandboxPolicyProjection = {
  readonly sandboxPolicy?: ExecutionSummaryView["sandboxPolicy"];
} & (
  | {
      readonly sandboxPolicyPreconditions?: import("@arbor/domain").SandboxPolicyPreconditionsV1;
      readonly sandboxPolicyCandidateRead?: never;
    }
  | {
      readonly sandboxPolicyPreconditions?: never;
      readonly sandboxPolicyCandidateRead?: import("@arbor/domain").SandboxPolicyCandidateReadV2;
    }
);

/** Read faces the Workspace Detail derives from (P10 `01` §1 derive
 * inputs: workspaces / works / executions / dependencies+messages+inbox /
 * verification+evidence / journal). Injected; read-only; never writes. */
export interface WorkspaceDetailDeps {
  readonly workspaceSandboxAuthorizationForWorkspace?: (
    workspace: Workspace,
  ) => Effect.Effect<
    WorkspaceDetailView["workspaceSandboxAuthorization"],
    ProjectionReadError
  >;
  readonly workspacePermissionModeForWorkspace?: (
    workspace: Workspace,
  ) => Effect.Effect<
    | {
        readonly permissionMode: WorkspacePermissionMode;
        readonly permissionCeiling: WorkspacePermissionMode;
      }
    | undefined,
    ProjectionReadError
  >;
  readonly findWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<Option.Option<Workspace>, ProjectionReadError>;
  readonly findWork: (
    workId: WorkId,
  ) => Effect.Effect<Option.Option<Work>, ProjectionReadError>;
  readonly listWorksByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<Work>, ProjectionReadError>;
  readonly findActiveMainExecution: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<Option.Option<Execution>, ProjectionReadError>;
  readonly sandboxPolicyForExecution?: (
    execution: Execution,
  ) => Effect.Effect<
    WorkspaceDetailSandboxPolicyProjection,
    ProjectionReadError | ProjectionQueryError
  >;
  readonly listDependenciesByWorkspace: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<Dependency>, ProjectionReadError>;
  readonly listUnconsumedInbox: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<ReadonlyArray<InboxEntry>, ProjectionReadError>;
  readonly listUnboundLegacyInbox?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<
    ReadonlyArray<RetryVerificationUnboundLegacyInboxProjection>,
    ProjectionReadError
  >;
  readonly listVerificationsByWork: (
    workId: WorkId,
  ) => Effect.Effect<ReadonlyArray<Verification>, ProjectionReadError>;
  readonly listEvidenceByVerification: (
    verificationId: string,
  ) => Effect.Effect<ReadonlyArray<EvidenceRecordRow>, ProjectionReadError>;
  readonly findAcceptanceByWorkRevision: (
    workId: WorkId,
    targetWorkRevision: number,
  ) => Effect.Effect<Option.Option<Acceptance>, ProjectionReadError>;
  readonly journalLastSequence: (
    projectId: ProjectId,
  ) => Effect.Effect<number, ProjectionReadError>;
  readonly readEventsAfter: (
    projectId: ProjectId,
    sequence: number,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<DomainEvent<unknown>>, ProjectionReadError>;
  /** DecisionRecorded carries only the proposal id — the originating
   * workspace resolves through the formation-proposal parent. */
  readonly proposalOriginWorkspace: (
    proposalId: string,
  ) => Effect.Effect<Option.Option<WorkspaceId>, ProjectionReadError>;
  readonly findWorkPlan?: (
    workId: WorkId,
  ) => Effect.Effect<Option.Option<WorkPlanView>, ProjectionReadError>;
}

// --- ⑥ audit timeline (P10 `06` §3: intervention facts, journal order) ---

/** The frozen intervention/governance event filter (P10 `00` boundary:
 * audit timeline renders intervention facts in order). */
export const AUDIT_TIMELINE_EVENT_TYPES: ReadonlyArray<EventTypeName> = [
  "HumanInterventionApplied",
  "WorkSteered",
  "WorkAmended",
  "DecisionRecorded",
];

const asRecord = (payload: unknown): Record<string, unknown> =>
  typeof payload === "object" && payload !== null
    ? (payload as Record<string, unknown>)
    : {};

const isPermissionModeValue = (
  value: unknown,
): value is WorkspacePermissionMode =>
  value === "Plan" || value === "Ask" || value === "Bypass";

const isWorkspaceIsolationRootValue = (
  value: unknown,
): value is WorkspaceIsolationRoot => {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  if (rec._tag === "ProjectRootDirect") {
    return typeof rec.hostRealPath === "string" && rec.hostRealPath.length > 0;
  }
  if (rec._tag === "IsolatedGitWorktree") {
    return (
      typeof rec.worktreePath === "string" &&
      rec.worktreePath.length > 0 &&
      typeof rec.branchName === "string" &&
      typeof rec.baseCommitSha === "string"
    );
  }
  if (rec._tag === "IsolatedSnapshotCopy") {
    return (
      typeof rec.copyPath === "string" &&
      rec.copyPath.length > 0 &&
      typeof rec.baseSnapshotDigest === "string"
    );
  }
  return false;
};

const resolveWorkspaceIsolationRoot = (
  workspace: Workspace,
): WorkspaceIsolationRoot | undefined => {
  if (workspace.isolationRoot !== undefined) {
    return workspace.isolationRoot;
  }
  const boundaryRec = asRecord(workspace.resourceBoundary);
  if (isWorkspaceIsolationRootValue(boundaryRec.isolationRoot)) {
    return boundaryRec.isolationRoot;
  }
  if (
    workspace.parentWorkspaceId === null &&
    Array.isArray(workspace.resourceBoundary?.addresses)
  ) {
    for (const addr of workspace.resourceBoundary.addresses) {
      const addrRec = asRecord(addr);
      if (
        (addrRec._tag === "FileTree" || addrRec._tag === "GitWorktree") &&
        typeof addrRec.path === "string" &&
        addrRec.path.trim().length > 0
      ) {
        return {
          _tag: "ProjectRootDirect",
          hostRealPath: addrRec.path.trim(),
        };
      }
    }
  }
  return undefined;
};

const resolveWorkspaceResponsibilityScope = (
  workspace: Workspace,
): ResponsibilityScope | undefined => {
  if (workspace.responsibilityScope !== undefined) {
    return workspace.responsibilityScope;
  }
  const boundaryRec = asRecord(workspace.resourceBoundary);
  const scopeRec = asRecord(boundaryRec.responsibilityScope);
  if (Array.isArray(scopeRec.allowedWriteGlobs)) {
    const allowedWriteGlobs = scopeRec.allowedWriteGlobs.filter(
      (glob): glob is string => typeof glob === "string" && glob.length > 0,
    );
    return { allowedWriteGlobs };
  }
  return undefined;
};

/** Journal-sequenced audit timeline scoped to one workspace: an event
 * renders when its payload targets the workspace (targetWorkspaceId), a
 * work of the workspace (workId), or its aggregate is a formation
 * proposal originating at the workspace (DecisionRecorded). */
export const deriveAuditTimeline = (
  workspaceId: WorkspaceId,
  events: ReadonlyArray<DomainEvent<unknown>>,
  workIdsOfWorkspace: ReadonlySet<WorkId>,
  proposalOrigin: (proposalId: string) => WorkspaceId | null,
): ReadonlyArray<AuditTimelineEntryView> => {
  const timeline: Array<AuditTimelineEntryView> = [];
  for (const event of events) {
    if (!AUDIT_TIMELINE_EVENT_TYPES.includes(event.eventType)) {
      continue;
    }
    const payload = asRecord(event.payload);
    const targetWorkspaceId =
      typeof payload.targetWorkspaceId === "string"
        ? payload.targetWorkspaceId
        : null;
    const workId = typeof payload.workId === "string" ? payload.workId : null;
    const proposalId =
      typeof payload.proposalId === "string" ? payload.proposalId : null;
    const scoped =
      targetWorkspaceId === workspaceId ||
      (workId !== null && workIdsOfWorkspace.has(workId as WorkId)) ||
      (proposalId !== null && proposalOrigin(proposalId) === workspaceId);
    if (scoped) {
      timeline.push({
        sequence: Number(event.sequence),
        eventType: event.eventType,
        at: event.occurredAt,
      });
    }
  }
  timeline.sort((a, b) => a.sequence - b.sequence);
  return timeline;
};

const AUDIT_TIMELINE_EVENT_TYPE_SET: ReadonlySet<EventTypeName> = new Set(
  AUDIT_TIMELINE_EVENT_TYPES,
);

const readAuditEvents = (
  projectId: ProjectId,
  deps: WorkspaceDetailDeps,
): Effect.Effect<ReadonlyArray<DomainEvent<unknown>>, ProjectionReadError> =>
  Effect.gen(function* () {
    const events: Array<DomainEvent<unknown>> = [];
    const limit = 500;
    let cursor = 0;
    while (true) {
      const page = yield* deps.readEventsAfter(projectId, cursor, limit);
      for (const event of page) {
        if (AUDIT_TIMELINE_EVENT_TYPE_SET.has(event.eventType)) {
          events.push(event);
        }
      }
      if (page.length < limit) {
        return events;
      }
      const nextCursor = Number(page[page.length - 1]?.sequence ?? cursor);
      if (!Number.isFinite(nextCursor) || nextCursor <= cursor) {
        return events;
      }
      cursor = nextCursor;
    }
  });

/** Workspace Detail derive — read-only over canonical tables + journal. */
export const deriveWorkspaceDetail = (
  workspaceId: WorkspaceId,
  deps: WorkspaceDetailDeps,
): Effect.Effect<
  WorkspaceDetailView,
  ProjectionReadError | ProjectionQueryError
> =>
  Effect.gen(function* () {
    const found = yield* deps.findWorkspace(workspaceId);
    if (Option.isNone(found)) {
      return yield* Effect.fail(
        projectionReadError(`no workspace ${workspaceId}`),
      );
    }
    const workspace = found.value;

    const works = yield* deps.listWorksByWorkspace(workspaceId);
    const ownedWorkIds = new Set(works.map((work) => work.workId));
    const openWorks = works.filter((work) => work.lifecycle === "Open");

    const activeMain = yield* deps.findActiveMainExecution(workspaceId);
    let executionSummary: ExecutionSummaryView | undefined;
    let sandboxPolicyPreconditions:
      | import("@arbor/domain").SandboxPolicyPreconditionsV1
      | undefined;
    let sandboxPolicyCandidateRead:
      | import("@arbor/domain").SandboxPolicyCandidateReadV2
      | undefined;
    if (Option.isSome(activeMain)) {
      const sandboxPolicyProjection = yield* deps.sandboxPolicyForExecution?.(
        activeMain.value,
      ) ?? Effect.succeed(undefined);
      sandboxPolicyPreconditions =
        sandboxPolicyProjection?.sandboxPolicyPreconditions;
      sandboxPolicyCandidateRead =
        sandboxPolicyProjection?.sandboxPolicyCandidateRead;
      if (
        sandboxPolicyPreconditions !== undefined &&
        sandboxPolicyCandidateRead !== undefined
      ) {
        return yield* Effect.fail(
          projectionReadError(
            "sandbox policy candidate read and singular preconditions cannot coexist",
          ),
        );
      }
      executionSummary = {
        executionId: activeMain.value.executionId,
        admittedAt: activeMain.value.admittedAt,
        ...(sandboxPolicyProjection?.sandboxPolicy === undefined
          ? {}
          : { sandboxPolicy: sandboxPolicyProjection.sandboxPolicy }),
      };
    }

    let currentWork: CurrentWorkSummaryView | undefined;
    if (workspace.currentWorkId !== null) {
      const workFromList = works.find(
        (work) => work.workId === workspace.currentWorkId,
      );
      const work =
        workFromList !== undefined
          ? Option.some(workFromList)
          : yield* deps.findWork(workspace.currentWorkId);
      if (Option.isSome(work)) {
        const planOption =
          deps.findWorkPlan === undefined
            ? Option.none()
            : yield* deps.findWorkPlan(work.value.workId);
        const plan =
          Option.isSome(planOption) &&
          planOption.value.targetWorkRevision === work.value.revision
            ? planOption.value
            : undefined;
        currentWork = {
          workId: work.value.workId,
          objective: work.value.objective,
          status: work.value.lifecycle,
          revision: work.value.revision,
          activeExecution: executionSummary,
          ...(plan === undefined ? {} : { plan }),
        };
      }
    }

    const dependencies = yield* deps.listDependenciesByWorkspace(workspaceId);
    const inbox = yield* deps.listUnconsumedInbox(workspaceId);
    const unboundLegacy = yield* deps.listUnboundLegacyInbox?.(workspaceId) ??
      Effect.succeed([]);
    const watermark = yield* deps.journalLastSequence(workspace.projectId);

    // ⑤ verification: the Open verification of the current work first,
    // else any Open verification of the workspace's works; a workspace
    // with no Open verification renders none (the per-work Verification
    // view covers concluded history).
    const verificationTargets =
      workspace.currentWorkId !== null
        ? [
            workspace.currentWorkId,
            ...works
              .filter((work) => work.workId !== workspace.currentWorkId)
              .map((work) => work.workId),
          ]
        : works.map((work) => work.workId);
    let verificationView: VerificationViewView | undefined;
    for (const workId of verificationTargets) {
      const rows = yield* deps.listVerificationsByWork(workId);
      const open = rows.find((row) => row.state.status === "Open");
      if (open === undefined) {
        continue;
      }
      const evidence = yield* deps.listEvidenceByVerification(
        open.verificationId,
      );
      const acceptance =
        open.workId === null
          ? Option.none()
          : yield* deps.findAcceptanceByWorkRevision(
              open.workId,
              open.targetWorkRevision,
            );
      verificationView = {
        ...verificationIdentityView(open),
        verdict: undefined,
        criteriaResults: open.missionSnapshot.criteria.map((criterion) => ({
          criterionId: criterion.criterionId,
          requirement: criterion.requirement,
          required: criterion.required,
          // Canonical persistence carries the aggregate verdict only
          // (P8 frozen stores): per-criterion verdicts are not persisted,
          // so an Open verification renders Unknown per criterion rather
          // than inventing one.
          verdict: "Unknown",
        })),
        evidenceRefs: evidence.map((row) => row.evidenceId),
        acceptance:
          Option.isSome(acceptance) &&
          acceptance.value.verificationId === open.verificationId
            ? {
                acceptanceId: acceptance.value.acceptanceId,
                actor: acceptance.value.actor,
                acceptedAt: acceptance.value.acceptedAt,
              }
            : undefined,
      };
      break;
    }

    const events = yield* readAuditEvents(workspace.projectId, deps);
    const proposalOrigins = new Map<string, WorkspaceId | null>();
    for (const event of events) {
      if (event.eventType !== "DecisionRecorded") {
        continue;
      }
      const proposalId = asRecord(event.payload).proposalId;
      if (typeof proposalId === "string" && !proposalOrigins.has(proposalId)) {
        const origin = yield* deps.proposalOriginWorkspace(proposalId);
        proposalOrigins.set(
          proposalId,
          Option.isSome(origin) ? origin.value : null,
        );
      }
    }
    const auditTimeline = deriveAuditTimeline(
      workspaceId,
      events,
      ownedWorkIds,
      (proposalId) => proposalOrigins.get(proposalId) ?? null,
    );

    const workspaceSandboxAuthorization =
      yield* deps.workspaceSandboxAuthorizationForWorkspace?.(workspace) ??
        Effect.succeed(undefined);
    const resolvedPermission =
      yield* deps.workspacePermissionModeForWorkspace?.(workspace) ??
        Effect.succeed(undefined);
    const policyRec = asRecord(workspace.workspacePolicy);
    const permissionMode =
      resolvedPermission?.permissionMode ??
      (isPermissionModeValue(policyRec.permissionMode)
        ? policyRec.permissionMode
        : undefined);
    const permissionCeiling =
      resolvedPermission?.permissionCeiling ??
      (isPermissionModeValue(policyRec.permissionCeiling)
        ? policyRec.permissionCeiling
        : undefined);
    const isolationRoot = resolveWorkspaceIsolationRoot(workspace);
    const responsibilityScope = resolveWorkspaceResponsibilityScope(workspace);

    const view = {
      ...(workspaceSandboxAuthorization === undefined
        ? {}
        : { workspaceSandboxAuthorization }),
      responsibility: workspace.responsibilityDefinition,
      boundary: workspace.resourceBoundary,
      ...(isolationRoot === undefined ? {} : { isolationRoot }),
      ...(responsibilityScope === undefined ? {} : { responsibilityScope }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(permissionCeiling === undefined ? {} : { permissionCeiling }),
      currentWork,
      pendingWorks: openWorks
        .filter(
          (work) =>
            workspace.currentWorkId === null ||
            work.workId !== workspace.currentWorkId,
        )
        .map((work) => ({ workId: work.workId, objective: work.objective })),
      executionSummary,
      dependencies: dependencies.map((dependency) => ({
        dependencyId: dependency.dependencyId,
        consumerWorkId: dependency.consumerWorkId,
        binding: dependency.producerBinding,
        state: dependency.state,
        satisfiedBy: dependency.satisfiedByDeliverableId ?? undefined,
      })),
      inboxUnconsumed: [
        ...inbox
          .filter(
            (entry) =>
              !entry.entryKey.startsWith("retry-verification-unbound:"),
          )
          .map((entry) => ({
            entryKey: entry.entryKey,
            kind: entry.kind,
            summary: entry.summary,
            watermark,
          })),
        ...unboundLegacy.map((projection) => ({
          entryKey: `retry-verification-unbound:${projection.commandId}`,
          kind: "Governance" as const,
          summary:
            "A historical RetryVerification receipt has incomplete origin evidence.",
          watermark,
          target: {
            kind: "RetryVerificationUnboundLegacy" as const,
            commandId: projection.commandId,
            projectId: projection.projectId,
            sourceWorkId: projection.sourceWorkId,
            sourceVerificationId: projection.sourceVerificationId,
            disposition: projection.disposition,
            reasonCode: projection.reasonCode,
            createdAt: projection.createdAt,
            revision: projection.revision,
            updatedAt: projection.updatedAt,
          },
        })),
      ],
      verification: verificationView,
      auditTimeline,
    };
    if (sandboxPolicyCandidateRead !== undefined) {
      return { ...view, sandboxPolicyCandidateRead };
    }
    if (sandboxPolicyPreconditions !== undefined) {
      return { ...view, sandboxPolicyPreconditions };
    }
    return view;
  });
