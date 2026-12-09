import {
  type AgentAction,
  ControlActionAuthorizer,
  type ControlActionAuthorizerService,
  permissionGrantMatchesExecution,
} from "@arbor/agent-runtime";
import {
  CommandHandlerRegistry,
  decodeRegisteredCommandReceipt,
  newUuid7,
} from "@arbor/application";
import {
  type CommandId,
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  type PermissionGrant,
  type ProjectId,
  resolveEffectiveWorkspacePermissionMode,
  type Workspace,
  type WorkspaceId,
  type WorkspacePermissionLineageEntry,
  type WorkspacePermissionMode,
  type WorkspacePolicy,
} from "@arbor/domain";
import {
  type AssignWorkControlAuthorizationEvidence,
  Clock,
  CommandStore,
  ControlApprovalStore,
  InboxProjectionStore,
  PermissionGrantRepository,
  sha256Hex,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";

const stableIdOf = (action: AgentAction): string =>
  ({
    AssignWork: "core.control.assign-work",
    AllocateWorkspaceSandbox: "core.control.allocate-workspace-sandbox",
    ListWorkspaces: "core.control.list-workspaces",
    ReadWorkspace: "core.control.read-workspace",
    AcceptResult: "core.control.accept-result",
    SelectCurrentWork: "core.control.select-current-work",
    UpdatePlan: "core.control.update-plan",
    RecordVerificationEvidence: "core.control.record-verification-evidence",
    ConcludeVerification: "core.control.conclude-verification",
    Wait: "core.control.wait",
    ResolveWorkBlocker: "core.control.resolve-work-blocker",
    SendMessage: "core.control.send-message",
    ClaimCompletion: "core.control.claim-completion",
    SpawnSpecialist: "core.control.spawn-specialist",
    DeclareDependency: "core.control.declare-dependency",
    ProduceDeliverable: "core.control.produce-deliverable",
    Deliver: "core.control.deliver",
    ProposeChildWorkspace: "core.control.propose-workspace",
    GuideChild: "core.control.guide-child",
    ReviewDelivery: "core.control.review-delivery",
    CancelChildWork: "core.control.cancel-child-work",
    Escalate: "core.control.escalate",
    AskQuestion: "core.control.ask-question",
  })[action._tag];

const targetOf = (action: AgentAction, workspaceId: string): string => {
  switch (action._tag) {
    case "AssignWork":
      return (
        action.targetWorkspaceRef ?? action.targetWorkspaceId ?? workspaceId
      );
    case "ReadWorkspace":
      return action.workspaceRef;
    case "AllocateWorkspaceSandbox":
      return action.targetWorkspaceRef;
    case "AcceptResult":
    case "ReviewDelivery":
      return action.resultRef;
    case "GuideChild":
    case "CancelChildWork":
      return action.targetWorkspaceRef;
    default:
      return workspaceId;
  }
};

const summaryOf = (action: AgentAction, targetRef: string): string => {
  switch (action._tag) {
    case "AssignWork":
      return JSON.stringify({
        action: "AssignWork",
        targetWorkspaceId: targetRef,
        objective: action.objective,
        why: action.why,
        constraints: action.constraints,
        completionExpectation: action.completionExpectation,
        verificationMission: action.verificationMission,
      });
    case "SpawnSpecialist":
      return JSON.stringify({
        action: "SpawnSpecialist",
        targetWorkspaceId: targetRef,
        mission: action.mission,
        constraints: action.constraints,
      });
    default:
      return JSON.stringify({ action: action._tag, targetRef });
  }
};

const mutatingControlActionsBlockedInPlan = new Set<AgentAction["_tag"]>([
  "AssignWork",
  "AllocateWorkspaceSandbox",
  "AcceptResult",
  "GuideChild",
  "ReviewDelivery",
  "CancelChildWork",
  "ClaimCompletion",
  "DeclareDependency",
  "ProduceDeliverable",
  "Deliver",
  "ProposeChildWorkspace",
  "ResolveWorkBlocker",
]);

const intrinsic = new Set<AgentAction["_tag"]>([
  "AllocateWorkspaceSandbox",
  "SelectCurrentWork",
  "ListWorkspaces",
  "ReadWorkspace",
  "AcceptResult",
  "GuideChild",
  "ReviewDelivery",
  "CancelChildWork",
  "Escalate",
  "UpdatePlan",
  "RecordVerificationEvidence",
  "ConcludeVerification",
  "Wait",
  "ResolveWorkBlocker",
  "SendMessage",
  "ClaimCompletion",
  "DeclareDependency",
  "ProduceDeliverable",
  "Deliver",
  "ProposeChildWorkspace",
  "AskQuestion",
]);

type ApprovalMode = "Deny" | "Ask" | "AllowWithinGrant";

const modeOf = (policy: WorkspacePolicy, stableId: string): ApprovalMode => {
  const raw = (policy as Readonly<Record<string, unknown>>)
    .controlApprovalPolicy;
  if (typeof raw === "object" && raw !== null) {
    const value = (raw as Readonly<Record<string, unknown>>)[stableId];
    if (value === "Deny" || value === "Ask" || value === "AllowWithinGrant") {
      return value;
    }
  }
  return stableId === "core.control.assign-work" ||
    stableId === "core.control.spawn-specialist"
    ? "Ask"
    : "AllowWithinGrant";
};

const ttlOf = (policy: WorkspacePolicy): number => {
  const raw = (policy as Readonly<Record<string, unknown>>)
    .controlApprovalTtlSeconds;
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0
    ? raw
    : 900;
};

const addSeconds = (instant: string, seconds: number): string =>
  new Date(Date.parse(instant) + seconds * 1000).toISOString();

const makeApprovedAssignWorkResult = (
  rec: {
    readonly approvalId: string;
    readonly revision: number;
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly executionId: import("@arbor/domain").ExecutionId;
    readonly expiresAt: string;
  },
  actionDigest: string,
  targetRef: string,
  controlBasisDigest: string,
) => ({
  _tag: "Authorized" as const,
  authorityRef: `approval:${rec.approvalId}`,
  approvalId: rec.approvalId,
  approvalRevision: rec.revision,
  actionDigest,
  controlBasisDigest,
  assignWorkEvidence: {
    _tag: "ActionApproval" as const,
    approvalId: rec.approvalId,
    approvalRevision: rec.revision,
    projectId: rec.projectId,
    workspaceId: rec.workspaceId,
    executionId: rec.executionId,
    stableActionId: "core.control.assign-work" as const,
    actionDigest,
    targetRef,
    controlBasisDigest,
    expiresAt: rec.expiresAt,
  } satisfies AssignWorkControlAuthorizationEvidence,
});

const assignWorkPermissionGrantEvidence = (input: {
  readonly grant: PermissionGrant;
  readonly projectId: ProjectId;
  readonly targetRef: string;
  readonly actionDigest: string;
  readonly controlBasisDigest: string;
}): AssignWorkControlAuthorizationEvidence | undefined => {
  const { grant } = input;
  const subject = grant.subject;
  if (
    (subject?._tag !== "WorkspaceAgent" && subject?._tag !== "Execution") ||
    grant.capability !== "core.control.assign-work" ||
    grant.target !== input.targetRef ||
    grant.revision === undefined ||
    !Number.isSafeInteger(grant.revision) ||
    grant.revision < 0 ||
    grant.validFrom === undefined
  ) {
    return undefined;
  }
  return {
    _tag: "PermissionGrant",
    permissionGrantId: grant.permissionGrantId,
    permissionGrantRevision: grant.revision,
    projectId: input.projectId,
    subjectKind: subject._tag,
    subjectRef:
      subject._tag === "WorkspaceAgent"
        ? subject.workspaceId
        : subject.executionId,
    capability: "core.control.assign-work",
    targetRef: input.targetRef,
    validFrom: grant.validFrom,
    expiresAt: grant.expiresAt ?? null,
    actionDigest: input.actionDigest,
    controlBasisDigest: input.controlBasisDigest,
  };
};

export const ControlActionAuthorizerLive: Layer.Layer<
  ControlActionAuthorizer,
  never,
  | Clock
  | CommandHandlerRegistry
  | ControlApprovalStore
  | CommandStore
  | InboxProjectionStore
  | PermissionGrantRepository
  | TransactionPort
  | WorkspaceRepository
> = Layer.effect(
  ControlActionAuthorizer,
  Effect.gen(function* () {
    const clock = yield* Clock;
    const commandHandlers = yield* CommandHandlerRegistry;
    const approvals = yield* ControlApprovalStore;
    const commands = yield* CommandStore;
    const inbox = yield* InboxProjectionStore;
    const grants = yield* PermissionGrantRepository;
    const tx = yield* TransactionPort;
    const workspaces = yield* WorkspaceRepository;
    const workspacePermissions = yield* Effect.serviceOption(
      WorkspacePermissionStore,
    );

    const resolveWorkspacePermissionMode = (
      projectId: ProjectId,
      workspaceId: WorkspaceId,
    ) =>
      Effect.gen(function* () {
        if (Option.isNone(workspacePermissions)) {
          return DEFAULT_WORKSPACE_PERMISSION_MODE as WorkspacePermissionMode;
        }
        return yield* tx.transact(
          Effect.gen(function* () {
            const modes =
              yield* workspacePermissions.value.listModesByProject(projectId);
            const modeMap = new Map(modes.map((m) => [m.workspaceId, m.mode]));
            const lineage: Array<WorkspacePermissionLineageEntry> = [];
            const visited = new Set<WorkspaceId>();
            let cursor: WorkspaceId | null = workspaceId;
            while (cursor !== null && !visited.has(cursor)) {
              visited.add(cursor);
              const ws: Option.Option<Workspace> =
                yield* workspaces.findById(cursor);
              if (Option.isNone(ws)) break;
              lineage.push({
                workspaceId: ws.value.workspaceId,
                parentWorkspaceId: ws.value.parentWorkspaceId,
                mode:
                  modeMap.get(ws.value.workspaceId) ??
                  DEFAULT_WORKSPACE_PERMISSION_MODE,
              });
              cursor = ws.value.parentWorkspaceId;
            }
            if (lineage.length === 0) {
              return DEFAULT_WORKSPACE_PERMISSION_MODE as WorkspacePermissionMode;
            }
            return resolveEffectiveWorkspacePermissionMode({
              projectId,
              workspaceId,
              lineage,
            }).effectiveMode;
          }),
        );
      });

    const authorize: ControlActionAuthorizerService["authorize"] = (input) =>
      Effect.gen(function* () {
        if (input.action._tag === "SpawnSpecialist") {
          return {
            _tag: "Denied" as const,
            reason:
              "spawn_specialist is retired in v2.0; use ReadOnlySubagent (spawn_agent) with read-only mount and no write/shell tools",
          };
        }
        const stableActionId = stableIdOf(input.action);
        const targetRef = targetOf(input.action, input.execution.workspaceId);
        const now = yield* clock.now();
        const actionDigest = sha256Hex(
          JSON.stringify({ stableActionId, action: input.action }),
        );
        const controlBasisDigest = sha256Hex(
          JSON.stringify(input.controlBasis),
        );
        const approvalId = `cap_${sha256Hex(
          JSON.stringify({
            executionId: input.execution.executionId,
            callRef: input.invocation.callRef,
            actionDigest,
            controlBasisDigest,
          }),
        )}`;
        const currentWorkspaceAssignWork =
          input.action._tag === "AssignWork" &&
          (input.action.targetWorkspaceRef === undefined ||
            input.action.targetWorkspaceRef === "current") &&
          (input.action.targetWorkspaceId === undefined ||
            input.action.targetWorkspaceId === input.execution.workspaceId);
        if (
          input.action._tag === "AssignWork" &&
          input.context._tag === "ExecutionOrigin" &&
          input.context.fencingGeneration > 0 &&
          input.logicalActionId !== undefined
        ) {
          const occurrence = `${input.invocation.providerTurnId}:${input.invocation.outputPosition}`;
          for (
            let generation = 0;
            generation < input.context.fencingGeneration;
            generation += 1
          ) {
            const seed =
              generation === 0
                ? occurrence
                : `${occurrence}:generation:${generation}`;
            const priorCommandId =
              `cmd_${newUuid7("assign-work-command", seed)}` as CommandId;
            const prior = yield* tx.transact(
              commands.findResolution(priorCommandId),
            );
            if (Option.isNone(prior)) continue;
            if (
              prior.value.commandId !== priorCommandId ||
              prior.value.projectId !== input.execution.projectId
            ) {
              return { _tag: "RecoveryBlocked" as const };
            }
            if (prior.value.resolution === "Committed") {
              if (currentWorkspaceAssignWork) {
                const handler = commandHandlers.lookup("AssignWork");
                if (
                  Option.isNone(handler) ||
                  handler.value.commandType !== "AssignWork"
                ) {
                  return { _tag: "RecoveryBlocked" as const };
                }
                const decoded = yield* Effect.match(
                  decodeRegisteredCommandReceipt<unknown>(
                    prior.value,
                    "AssignWork",
                    handler.value.schemaVersion,
                  ),
                  {
                    onSuccess: (value) => ({ _tag: "Decoded" as const, value }),
                    onFailure: () => ({ _tag: "Corrupt" as const }),
                  },
                );
                if (
                  decoded._tag === "Corrupt" ||
                  decoded.value.resolution._tag !== "Committed" ||
                  typeof decoded.value.resolution.result !== "object" ||
                  decoded.value.resolution.result === null ||
                  !("workspaceId" in decoded.value.resolution.result) ||
                  decoded.value.resolution.result.workspaceId !==
                    input.execution.workspaceId
                ) {
                  return { _tag: "RecoveryBlocked" as const };
                }
                const approval = yield* tx.transact(
                  approvals.findById(approvalId),
                );
                if (Option.isSome(approval)) {
                  if (
                    approval.value.state !== "Consumed" ||
                    approval.value.bindingProven !== true ||
                    approval.value.revision !== 2 ||
                    approval.value.consumedBy !== priorCommandId ||
                    approval.value.projectId !== input.execution.projectId ||
                    approval.value.workspaceId !==
                      input.execution.workspaceId ||
                    approval.value.executionId !==
                      input.execution.executionId ||
                    approval.value.stableActionId !== stableActionId ||
                    approval.value.actionDigest !== actionDigest ||
                    approval.value.targetRef !== targetRef ||
                    approval.value.controlBasisDigest !== controlBasisDigest
                  ) {
                    return { _tag: "RecoveryBlocked" as const };
                  }
                  const authority = {
                    _tag: "ActionApproval" as const,
                    approvalId: approval.value.approvalId,
                    approvalRevision: approval.value.revision - 1,
                    projectId: approval.value.projectId,
                    workspaceId: approval.value.workspaceId,
                    executionId: approval.value.executionId,
                    stableActionId: "core.control.assign-work" as const,
                    actionDigest: approval.value.actionDigest,
                    targetRef: approval.value.targetRef,
                    controlBasisDigest: approval.value.controlBasisDigest,
                    expiresAt: approval.value.expiresAt,
                  } satisfies AssignWorkControlAuthorizationEvidence;
                  return {
                    _tag: "Authorized" as const,
                    authorityRef: "receipt-first:assign-work-current-workspace",
                    actionDigest,
                    controlBasisDigest,
                    approvalId,
                    approvalRevision: authority.approvalRevision,
                    assignWorkEvidence: authority,
                    assignWorkCommandReplay: {
                      commandId: priorCommandId,
                      approvalId,
                      approvalRevision: authority.approvalRevision,
                      consumedRevision: approval.value.revision,
                    },
                  };
                }

                const activeGrants = yield* tx.transact(
                  grants.activeGrants(input.execution.projectId),
                );
                const grant = activeGrants.find((candidate) => {
                  const evidence = assignWorkPermissionGrantEvidence({
                    grant: candidate,
                    projectId: input.execution.projectId,
                    targetRef,
                    actionDigest,
                    controlBasisDigest,
                  });
                  return (
                    evidence !== undefined &&
                    permissionGrantMatchesExecution(candidate, {
                      execution: input.execution,
                      principal: input.context.principal,
                      capability: stableActionId,
                      targetRef,
                      now,
                    })
                  );
                });
                const authority =
                  grant === undefined
                    ? undefined
                    : assignWorkPermissionGrantEvidence({
                        grant,
                        projectId: input.execution.projectId,
                        targetRef,
                        actionDigest,
                        controlBasisDigest,
                      });
                if (authority === undefined) {
                  return { _tag: "RecoveryBlocked" as const };
                }
                return {
                  _tag: "Authorized" as const,
                  authorityRef:
                    "receipt-first:assign-work-current-workspace-grant",
                  actionDigest,
                  controlBasisDigest,
                  assignWorkEvidence: authority,
                };
              }
              return {
                _tag: "Authorized" as const,
                authorityRef: "receipt-first:assign-work",
                actionDigest,
                controlBasisDigest,
                assignWorkReplay: true,
              };
            }
          }
        }
        if (
          input.action._tag === "AssignWork" &&
          input.action.targetWorkspaceId !== undefined &&
          input.action.targetWorkspaceId !== input.execution.workspaceId
        ) {
          return {
            _tag: "Denied" as const,
            reason:
              "AssignWork direct-child targets require an opaque targetWorkspaceRef",
          };
        }
        const workspace = yield* tx.transact(
          workspaces.findById(input.execution.workspaceId),
        );
        if (Option.isNone(workspace)) {
          return { _tag: "Denied" as const, reason: "workspace missing" };
        }
        const effectivePermissionMode = yield* resolveWorkspacePermissionMode(
          input.execution.projectId,
          input.execution.workspaceId,
        );
        if (
          effectivePermissionMode === "Plan" &&
          mutatingControlActionsBlockedInPlan.has(input.action._tag)
        ) {
          return {
            _tag: "Denied" as const,
            reason: `workspace is in Plan (read-only) permission mode; mutating control action ${stableActionId} is not permitted`,
          };
        }
        if (intrinsic.has(input.action._tag)) {
          return {
            _tag: "Authorized" as const,
            authorityRef: `intrinsic:${stableActionId}`,
            actionDigest,
            controlBasisDigest,
          };
        }
        const snapshot = yield* tx.transact(
          Effect.gen(function* () {
            const activeGrants = yield* grants.activeGrants(
              input.execution.projectId,
            );
            const approval = yield* approvals.findById(approvalId);
            return { activeGrants, approval };
          }),
        );
        const mode = modeOf(workspace.value.workspacePolicy, stableActionId);
        if (mode === "Deny") {
          return { _tag: "Denied" as const, reason: "policy denied action" };
        }
        const grant = snapshot.activeGrants.find(
          (candidate) =>
            permissionGrantMatchesExecution(candidate, {
              execution: input.execution,
              principal: input.context.principal,
              capability: stableActionId,
              targetRef,
              now,
            }) &&
            (input.action._tag !== "AssignWork" ||
              assignWorkPermissionGrantEvidence({
                grant: candidate,
                projectId: input.execution.projectId,
                targetRef,
                actionDigest,
                controlBasisDigest,
              }) !== undefined),
        );
        if (grant !== undefined) {
          const assignWorkEvidence =
            input.action._tag === "AssignWork"
              ? assignWorkPermissionGrantEvidence({
                  grant,
                  projectId: input.execution.projectId,
                  targetRef,
                  actionDigest,
                  controlBasisDigest,
                })
              : undefined;
          return {
            _tag: "Authorized" as const,
            authorityRef: `grant:${grant.permissionGrantId}`,
            actionDigest,
            controlBasisDigest,
            ...(assignWorkEvidence === undefined ? {} : { assignWorkEvidence }),
          };
        }
        if (mode === "AllowWithinGrant") {
          return {
            _tag: "Denied" as const,
            reason: "no matching subject-bound grant",
          };
        }
        if (Option.isSome(snapshot.approval)) {
          const approval = snapshot.approval.value;
          if (
            approval.actionDigest !== actionDigest ||
            approval.controlBasisDigest !== controlBasisDigest ||
            approval.targetRef !== targetRef ||
            Date.parse(now) >= Date.parse(approval.expiresAt)
          ) {
            return {
              _tag: "Denied" as const,
              reason: "approval is stale or expired",
            };
          }
          if (approval.state === "Approved" || approval.state === "Consumed") {
            if (
              input.action._tag === "AssignWork" &&
              (approval.state !== "Approved" || approval.bindingProven !== true)
            ) {
              return {
                _tag: "Denied" as const,
                reason:
                  "AssignWork approval lacks exact durable binding evidence",
              };
            }
            if (
              input.action._tag === "AssignWork" &&
              approval.state === "Approved" &&
              approval.bindingProven === true
            ) {
              return makeApprovedAssignWorkResult(
                approval,
                actionDigest,
                targetRef,
                controlBasisDigest,
              );
            }
            return {
              _tag: "Authorized" as const,
              authorityRef: `approval:${approval.approvalId}`,
              approvalId: approval.approvalId,
              approvalRevision: approval.revision,
              actionDigest,
              controlBasisDigest,
            };
          }
          if (approval.state === "Rejected") {
            return {
              _tag: "Denied" as const,
              reason: approval.decisionReason ?? "human rejected action",
            };
          }
          if (approval.state === "Expired") {
            return {
              _tag: "Denied" as const,
              reason: "control approval expired",
            };
          }
          if (
            effectivePermissionMode === "Bypass" &&
            input.action._tag === "AssignWork"
          ) {
            const approved = yield* tx.transact(
              approvals.decide({
                approvalId,
                expectedRevision: approval.revision,
                decision: "Approve",
                decidedAt: now,
                decidedBy: "workspace-permission-mode:bypass",
                reason: "auto-approved by workspace Bypass permission mode",
              }),
            );
            if (Option.isSome(approved)) {
              return makeApprovedAssignWorkResult(
                approved.value,
                actionDigest,
                targetRef,
                controlBasisDigest,
              );
            }
          }
          return {
            _tag: "ApprovalRequired" as const,
            approvalId,
            revision: approval.revision,
          };
        }
        const expiresAt = addSeconds(
          now,
          ttlOf(workspace.value.workspacePolicy),
        );
        const pendingRecord = {
          approvalId,
          projectId: input.execution.projectId,
          workspaceId: input.execution.workspaceId,
          executionId: input.execution.executionId,
          stableActionId,
          actionDigest,
          argumentsJson: input.invocation.argumentsJson,
          targetRef,
          controlBasisDigest,
          state: "Pending" as const,
          revision: 0,
          requestedAt: now,
          expiresAt,
          decidedAt: null,
          decidedBy: null,
          decisionReason: null,
          consumedAt: null,
        };
        if (
          effectivePermissionMode === "Bypass" &&
          input.action._tag === "AssignWork"
        ) {
          const approved = yield* tx.transact(
            Effect.gen(function* () {
              yield* approvals.putPending(pendingRecord);
              return yield* approvals.decide({
                approvalId,
                expectedRevision: 0,
                decision: "Approve",
                decidedAt: now,
                decidedBy: "workspace-permission-mode:bypass",
                reason: "auto-approved by workspace Bypass permission mode",
              });
            }),
          );
          if (Option.isSome(approved)) {
            return makeApprovedAssignWorkResult(
              approved.value,
              actionDigest,
              targetRef,
              controlBasisDigest,
            );
          }
        }
        yield* tx.transact(
          Effect.gen(function* () {
            yield* approvals.putPending(pendingRecord);
            yield* inbox.admitUpsert({
              recipientWorkspaceId: input.execution.workspaceId,
              entryKey: `cap:${approvalId}:0`,
              kind: "Governance",
              summary: summaryOf(input.action, targetRef),
              admittedAt: now,
            });
          }),
        );
        return { _tag: "ApprovalRequired" as const, approvalId, revision: 0 };
      }).pipe(Effect.orDie);

    const consumeApproval: ControlActionAuthorizerService["consumeApproval"] = (
      input,
    ) =>
      Effect.gen(function* () {
        const existing = yield* tx.transact(
          approvals.findById(input.approvalId),
        );
        if (Option.isNone(existing)) return false;
        const isConsumedBy = (commandId: string): boolean =>
          existing.value.state === "Consumed" &&
          existing.value.revision === input.approvalRevision + 1 &&
          existing.value.consumedBy === commandId &&
          existing.value.actionDigest === input.actionDigest &&
          existing.value.controlBasisDigest === input.controlBasisDigest;
        if (input.alreadyConsumedByCommandId !== undefined) {
          return isConsumedBy(input.alreadyConsumedByCommandId);
        }
        if (isConsumedBy(input.consumedBy)) return true;
        if (
          existing.value.state !== "Approved" ||
          existing.value.revision !== input.approvalRevision ||
          existing.value.actionDigest !== input.actionDigest ||
          existing.value.controlBasisDigest !== input.controlBasisDigest
        ) {
          return false;
        }
        const now = yield* clock.now();
        const consumed = yield* tx.transact(
          approvals.consumeApproved({
            approvalId: input.approvalId,
            expectedRevision: input.approvalRevision,
            actionDigest: input.actionDigest,
            controlBasisDigest: input.controlBasisDigest,
            consumedAt: now,
            consumedBy: input.consumedBy,
          }),
        );
        return Option.isSome(consumed);
      }).pipe(Effect.orDie);

    return ControlActionAuthorizer.of({ authorize, consumeApproval });
  }),
);
