import type { AgentAction } from "@arbor/agent-runtime";
import type { WorkspacePolicy } from "@arbor/domain";

export const stableIdOfAction = (action: AgentAction): string =>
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
    SpawnReadOnlySubagent: "core.control.spawn-agent",
    SpawnSpecialist: "core.control.spawn-specialist",
    DeclareDependency: "core.control.declare-dependency",
    ProduceDeliverable: "core.control.produce-deliverable",
    Deliver: "core.control.deliver",
    ProposeChildWorkspace: "core.control.propose-workspace",
    GuideChild: "core.control.guide-child",
    ReviewDelivery: "core.control.review-delivery",
    CancelChildWork: "core.control.cancel-child-work",
    MergeChild: "core.control.merge-child",
    Escalate: "core.control.escalate",
    AskQuestion: "core.control.ask-question",
    DispatchExecutor: "core.control.dispatch-executor",
    WorkingNoteMem: "core.control.mem",
    WorkspaceMemoryRead: "core.control.workspace-memory-read",
    WaitExternal: "core.control.wait-external",
  })[action._tag];

export const targetOfAction = (
  action: AgentAction,
  workspaceId: string,
): string => {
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
    case "MergeChild":
      return action.childWorkspaceRef ?? action.childWorkspaceId ?? workspaceId;
    default:
      return workspaceId;
  }
};

export const summaryOfAction = (
  action: AgentAction,
  targetRef: string,
): string => {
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
    case "SpawnReadOnlySubagent":
      return JSON.stringify({
        action: "SpawnReadOnlySubagent",
        targetWorkspaceId: targetRef,
        mission: action.mission,
        ...(action.agentProfile !== undefined
          ? { agentProfile: action.agentProfile }
          : {}),
        constraints: action.constraints,
      });
    case "SpawnSpecialist":
      return JSON.stringify({
        action: "SpawnSpecialist",
        targetWorkspaceId: targetRef,
        mission: action.mission,
        constraints: action.constraints,
      });
    case "MergeChild":
      return JSON.stringify({
        action: "MergeChild",
        ...(action.childWorkspaceRef === undefined
          ? {}
          : { childWorkspaceRef: action.childWorkspaceRef }),
        ...(action.childWorkspaceId === undefined
          ? {}
          : { childWorkspaceId: action.childWorkspaceId }),
        allowOutOfScope: action.allowOutOfScope === true,
        ...(action.requireVerification === undefined
          ? {}
          : { requireVerification: action.requireVerification }),
        ...(action.overrideUnverified === undefined
          ? {}
          : { overrideUnverified: action.overrideUnverified }),
      });
    default:
      return JSON.stringify({ action: action._tag, targetRef });
  }
};

export const mutatingControlActionsBlockedInPlan = new Set<AgentAction["_tag"]>(
  [
    "AssignWork",
    "AllocateWorkspaceSandbox",
    "AcceptResult",
    "GuideChild",
    "ReviewDelivery",
    "CancelChildWork",
    "MergeChild",
    "ClaimCompletion",
    "DeclareDependency",
    "ProduceDeliverable",
    "Deliver",
    "ProposeChildWorkspace",
    "ResolveWorkBlocker",
  ],
);

export const intrinsicControlActions = new Set<AgentAction["_tag"]>([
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
  "SpawnReadOnlySubagent",
  "DeclareDependency",
  "ProduceDeliverable",
  "Deliver",
  "ProposeChildWorkspace",
  "AskQuestion",
  "DispatchExecutor",
  "WorkingNoteMem",
  "WorkspaceMemoryRead",
  "WaitExternal",
]);

export type ControlApprovalMode = "Deny" | "Ask" | "AllowWithinGrant";

export const explicitControlApprovalModeOf = (
  policy: WorkspacePolicy,
  stableId: string,
): ControlApprovalMode | undefined => {
  const raw = (policy as Readonly<Record<string, unknown>>)
    .controlApprovalPolicy;
  if (typeof raw === "object" && raw !== null) {
    const value = (raw as Readonly<Record<string, unknown>>)[stableId];
    if (value === "Deny" || value === "Ask" || value === "AllowWithinGrant") {
      return value;
    }
  }
  return undefined;
};

export const controlApprovalModeOf = (
  policy: WorkspacePolicy,
  stableId: string,
): ControlApprovalMode => {
  const explicit = explicitControlApprovalModeOf(policy, stableId);
  if (explicit !== undefined) return explicit;
  return stableId === "core.control.assign-work" ||
    stableId === "core.control.spawn-specialist" ||
    stableId === "core.control.merge-child"
    ? "Ask"
    : "AllowWithinGrant";
};
