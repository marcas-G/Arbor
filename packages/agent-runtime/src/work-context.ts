import {
  type Execution,
  type ResourceBoundary,
  type Work,
  type Workspace,
  workEpisode,
} from "@arbor/domain";
import {
  hashInstructionContent,
  type InstructionFragment,
} from "@arbor/model-context";
import { CANONICAL_TRUST } from "./prompt-assets.js";

export interface WorkContextAssembly {
  readonly fragments: ReadonlyArray<InstructionFragment>;
  readonly contents: ReadonlyMap<string, string>;
}

const makeFragment = (value: {
  identity: string;
  revision: number;
  semanticKind: string;
  scope: string;
  authorityRole: "A2" | "A3";
  contentRef: string;
  content: string;
}): InstructionFragment => ({
  identity: value.identity,
  revision: value.revision,
  hash: hashInstructionContent(value.content),
  semanticKind: value.semanticKind,
  source: "Canonical",
  scope: value.scope,
  authorityRole: value.authorityRole,
  strength: "Hard",
  compositionMode: "Constrain",
  activationCondition: "always",
  lifetime: "Protected",
  cacheClass: value.authorityRole === "A2" ? "SemiStable" : "TurnDynamic",
  budgetClass: value.authorityRole === "A2" ? "responsibility" : "work",
  modelCompatibility: [],
  contentRef: value.contentRef,
  provenance: CANONICAL_TRUST,
});

/**
 * ResourceBoundary is an application-owned fact and its filesystem addresses
 * are intentionally host paths.  Those paths are useful to the trusted
 * resolver and sandbox materializer, but they are not a model-facing tool
 * coordinate: executable tools address the admitted filesystem through the
 * logical `workspace` mount and a mount-relative path.
 *
 * Keeping this projection here also prevents a provider request from leaking
 * the daemon's database/project layout (and prevents the model from copying
 * a host path into a shell cwd).  Do not replace this with JSON.stringify on
 * the domain ResourceBoundary.
 */
export const modelResourceBoundary = (
  boundary: ResourceBoundary,
): Readonly<Record<string, unknown>> => ({
  basisResponsibilityRevision: Number(boundary.basisResponsibilityRevision),
  admittedResourceKinds: (Array.isArray(boundary.addresses)
    ? boundary.addresses
    : []
  ).map((address) =>
    address._tag === "FileTree" || address._tag === "GitWorktree"
      ? "filesystem"
      : address._tag === "DatabaseNamespace"
        ? "database"
        : "external",
  ),
  executableFilesystemMount: "workspace",
  pathConvention: "mount-relative",
});

export const assembleWorkContext = (
  workspace: Workspace,
  work: Work | null,
  execution?: Execution,
): WorkContextAssembly => {
  const items = [
    {
      identity: `responsibility:${workspace.workspaceId}`,
      revision: Number(workspace.responsibilityRevision),
      semanticKind: "ResponsibilityDefinition",
      scope: "responsibility-definition",
      authorityRole: "A2" as const,
      contentRef: `responsibility:${workspace.workspaceId}:${workspace.responsibilityRevision}`,
      content: `## Workspace Responsibility\n${JSON.stringify(workspace.responsibilityDefinition)}`,
    },
    {
      identity: `resource-boundary:${workspace.workspaceId}`,
      revision: Number(workspace.resourceBoundaryRevision),
      semanticKind: "ResourceBoundary",
      scope: "resource-boundary",
      authorityRole: "A2" as const,
      contentRef: `resource-boundary:${workspace.workspaceId}:${workspace.resourceBoundaryRevision}`,
      content: `## Resource Boundary\n${JSON.stringify(modelResourceBoundary(workspace.resourceBoundary))}`,
    },
    ...(work === null
      ? []
      : [
          {
            identity: `work-objective:${work.workId}`,
            revision: Number(work.revision),
            semanticKind: "WorkObjective",
            scope: "work-objective",
            authorityRole: "A3" as const,
            contentRef: `work-objective:${work.workId}:${work.revision}`,
            content: `## Work Objective\nobjective: ${work.objective}\nwhy: ${work.why}`,
          },
          {
            identity: `work-constraints:${work.workId}`,
            revision: Number(work.revision),
            semanticKind: "WorkConstraints",
            scope: "work-constraints",
            authorityRole: "A3" as const,
            contentRef: `work-constraints:${work.workId}:${work.revision}`,
            content: `## Work Constraints\n${JSON.stringify(work.constraints)}`,
          },
          {
            identity: `completion-expectation:${work.workId}`,
            revision: Number(work.revision),
            semanticKind: "CompletionExpectation",
            scope: "completion-expectation",
            authorityRole: "A3" as const,
            contentRef: `completion-expectation:${work.workId}:${work.revision}`,
            content: `## Completion Expectation\n${work.completionExpectation}`,
          },
          {
            identity: `verification-mission:${work.workId}`,
            revision: Number(work.revision),
            semanticKind: "VerificationMissionSummary",
            scope: "verification-mission-summary",
            authorityRole: "A3" as const,
            contentRef: `verification-mission:${work.workId}:${work.revision}`,
            content: `## Verification Mission\n${JSON.stringify(work.verificationMission)}`,
          },
          ...(execution !== undefined && workEpisode(execution) !== null
            ? [
                {
                  identity: `work-completion-protocol:${work.workId}`,
                  revision: Number(work.revision),
                  semanticKind: "WorkCompletionProtocol",
                  scope: "work-completion-protocol",
                  authorityRole: "A3" as const,
                  contentRef: `work-completion-protocol:${work.workId}:${work.revision}`,
                  content:
                    "This is a Work execution, not a RootConversation. The Work-specific control surface for this turn includes claim_completion, wait, and escalate, plus the applicable Work inspection and strict-tree W2W coordination controls: list_workspaces, read_workspace, update_plan, assign_work, guide_child, review_delivery, cancel_child_work, and propose_workspace. Do not say these tools are unavailable unless the actual tool list in this request omits them. When the completion expectation is satisfied, call claim_completion with one bounded claim; do not end the turn with plain text alone. If verification-feedback is present in context, Independent Verification did not pass on the current WorkRevision: examine its failedOrUnknownCriteria and summary, change your implementation approach rather than repeating the same attempt, verify locally, and only then call claim_completion again. For a child Workspace: when blocked by unclear requirements, missing cross-module decisions, missing Parent authority, conflicting contracts, or exhausted local trials, call escalate with structured category, summary, and triedSummary rather than guessing or mutating outside your ResponsibilityScope. When a parent receives readyResults or child escalations: call review_delivery (Accept or Rework) for verified PASS results and guide_child to answer or steer active children. Do not modify child sandbox permissions unless an explicit Parent authority gap is reported.",
                },
              ]
            : []),
        ]),
    ...(execution?.binding._tag === "ExecutionBoundAgentBinding"
      ? [
          {
            identity: `execution-bound-mission:${execution.executionId}`,
            revision: 0,
            semanticKind: "ExecutionBoundMission",
            scope: "execution-bound-mission",
            authorityRole: "A3" as const,
            contentRef: `execution-bound-mission:${execution.executionId}`,
            content: execution.binding.mission,
          },
        ]
      : []),
  ];
  return {
    fragments: items.map(makeFragment),
    contents: new Map(items.map((item) => [item.contentRef, item.content])),
  };
};
