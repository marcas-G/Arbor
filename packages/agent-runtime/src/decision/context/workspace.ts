import {
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  executionEpisode,
  MAX_WORKSPACE_DEPTH,
  resolveEffectiveWorkspacePermissionMode,
  type Work,
  type Workspace,
  type WorkspaceId,
  type WorkspacePermissionLineageEntry,
  type WorkspacePermissionMode,
  workEpisode,
} from "@arbor/domain";
import {
  LocalPlanStore,
  type PortableInputItem,
  WorkspaceKnowledgePort,
  WorkspacePermissionStore,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type {
  WorkspaceHierarchyAncestor,
  WorkspaceHierarchyContext,
} from "../../work-context.js";
import type { ModelDecisionDependencies } from "../contract.js";
import type { DecisionWorkspaceContextError } from "./errors.js";
import { loadVerificationFailureFeedback } from "./verification-feedback.js";

const MAX_ANCESTOR_PURPOSE_CHARS = 120;

const truncateHierarchyPurpose = (raw: string | undefined): string => {
  if (typeof raw !== "string") return "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_ANCESTOR_PURPOSE_CHARS) return normalized;
  return `${normalized.slice(0, MAX_ANCESTOR_PURPOSE_CHARS - 1)}…`;
};

type WorkspaceContextDependencies = Pick<
  ModelDecisionDependencies,
  "input" | "tx" | "workspaces" | "works"
>;

/** Read the bound workspace, accepted knowledge, placement and work plan.
 * Return context additions rather than mutating the decision driver's arrays. */
export const loadDecisionWorkspaceContext = (
  dependencies: WorkspaceContextDependencies,
  placementExecution: boolean,
): Effect.Effect<
  {
    readonly workspace: Option.Some<Workspace>;
    readonly currentWork: Work | null;
    readonly inputItems: PortableInputItem[];
    readonly messageContextRefs: string[];
    readonly localPlanScope: boolean;
    readonly effectivePermissionMode: WorkspacePermissionMode;
    readonly hierarchy: WorkspaceHierarchyContext;
  },
  DecisionWorkspaceContextError,
  LocalPlanStore | WorkspaceKnowledgePort | WorkspacePlacementPort
> => {
  const { input, tx, workspaces, works } = dependencies;
  return Effect.gen(function* () {
    // E05 sink: these capabilities belong to this module alone; they are
    // acquired from the environment instead of travelling through the
    // giant Dependencies object.
    const workspaceKnowledge = yield* WorkspaceKnowledgePort;
    const workspacePlacement = yield* WorkspacePlacementPort;
    const localPlans = yield* LocalPlanStore;
    const workspacePermissions = yield* Effect.serviceOption(
      WorkspacePermissionStore,
    );
    const inputItems: PortableInputItem[] = [];
    const messageContextRefs: string[] = [];
    let localPlanScope = false;
    const workspace = yield* tx.transact(
      workspaces.findById(input.execution.workspaceId),
    );
    if (Option.isNone(workspace)) {
      return yield* Effect.fail<DecisionWorkspaceContextError>({
        _tag: "WorkspaceContextMissing",
        workspaceId: input.execution.workspaceId,
      });
    }
    const lineageWorkspaces: Workspace[] = [workspace.value];
    if (workspace.value.parentWorkspaceId !== null) {
      const ancestors = yield* tx.transact(
        Effect.gen(function* () {
          const chain: Workspace[] = [];
          const visited = new Set<WorkspaceId>([workspace.value.workspaceId]);
          let cursor: WorkspaceId | null = workspace.value.parentWorkspaceId;
          while (cursor !== null && !visited.has(cursor)) {
            visited.add(cursor);
            const ws: Option.Option<Workspace> =
              yield* workspaces.findById(cursor);
            if (Option.isNone(ws)) break;
            if (
              visited.has(ws.value.workspaceId) &&
              ws.value.workspaceId !== cursor
            ) {
              break;
            }
            visited.add(ws.value.workspaceId);
            chain.push(ws.value);
            cursor = ws.value.parentWorkspaceId;
          }
          return chain;
        }),
      );
      lineageWorkspaces.push(...ancestors);
    }
    let effectivePermissionMode: WorkspacePermissionMode =
      DEFAULT_WORKSPACE_PERMISSION_MODE;
    if (Option.isSome(workspacePermissions)) {
      const store = workspacePermissions.value;
      effectivePermissionMode = yield* tx.transact(
        Effect.gen(function* () {
          const modes = yield* store.listModesByProject(
            input.execution.projectId,
          );
          const modeMap = new Map(modes.map((m) => [m.workspaceId, m.mode]));
          const lineage: Array<WorkspacePermissionLineageEntry> =
            lineageWorkspaces.map((ws) => ({
              workspaceId: ws.workspaceId,
              parentWorkspaceId: ws.parentWorkspaceId,
              mode:
                modeMap.get(ws.workspaceId) ??
                DEFAULT_WORKSPACE_PERMISSION_MODE,
            }));
          return lineage.length === 0
            ? DEFAULT_WORKSPACE_PERMISSION_MODE
            : resolveEffectiveWorkspacePermissionMode({
                projectId: input.execution.projectId,
                workspaceId: input.execution.workspaceId,
                lineage,
              }).effectiveMode;
        }),
      );
    }
    {
      const knowledge = yield* workspaceKnowledge.load(
        input.execution.workspaceId,
      );
      if (knowledge.entries.length > 0) {
        inputItems.push({
          _tag: "ContextUpdate",
          sourceRef: `workspace-knowledge:${input.execution.workspaceId}`,
          revision: Number(workspace.value.revision),
          updateKind: "Full",
          text: JSON.stringify({
            scope: "accepted-workspace-knowledge",
            provenance: "CanonicalAcceptance",
            entries: knowledge.entries,
          }),
        });
        messageContextRefs.push(
          `workspace-knowledge:${input.execution.workspaceId}:${knowledge.fingerprint}`,
        );
      }
    }
    let directChildrenCount = 0;
    let pendingFormationCount = 0;
    if (placementExecution) {
      const placement = yield* workspacePlacement.list({
        rootWorkspaceId: input.execution.workspaceId,
      });
      directChildrenCount = placement.directChildren.length;
      pendingFormationCount = placement.inFlightFormations.length;
      inputItems.push({
        _tag: "ContextUpdate",
        sourceRef: `workspace-placement:${input.execution.workspaceId}`,
        revision: Number(workspace.value.revision),
        updateKind: "Full",
        text: JSON.stringify({
          scope: "workspace-placement",
          current: placement.current,
          directChildren: placement.directChildren,
          inFlightFormations: placement.inFlightFormations,
          nextCursor: placement.nextCursor,
        }),
      });
      messageContextRefs.push(
        `workspace-placement:${input.execution.workspaceId}:${placement.fingerprint}`,
      );
    } else if (typeof workspaces.listActiveChildren === "function") {
      const activeChildren = yield* tx.transact(
        workspaces.listActiveChildren(input.execution.workspaceId),
      );
      directChildrenCount = activeChildren.length;
      if (
        executionEpisode(input.execution)?._tag === "WorkEpisode" &&
        typeof workspacePlacement.list === "function" &&
        activeChildren.length > 0
      ) {
        const placement = yield* workspacePlacement.list({
          rootWorkspaceId: input.execution.workspaceId,
        });
        directChildrenCount = placement.directChildren.length;
        pendingFormationCount = placement.inFlightFormations.length;
        inputItems.push({
          _tag: "ContextUpdate",
          sourceRef: `workspace-placement:${input.execution.workspaceId}`,
          revision: Number(workspace.value.revision),
          updateKind: "Full",
          text: JSON.stringify({
            scope: "workspace-placement",
            current: placement.current,
            directChildren: placement.directChildren,
            inFlightFormations: placement.inFlightFormations,
            nextCursor: placement.nextCursor,
          }),
        });
        messageContextRefs.push(
          `workspace-placement:${input.execution.workspaceId}:${placement.fingerprint}`,
        );
      }
    }
    const depth = workspace.value.depth ?? lineageWorkspaces.length - 1;
    const maxDepth = MAX_WORKSPACE_DEPTH;
    const remainingDepth = Math.max(0, maxDepth - depth);
    const ancestorsFromRoot = lineageWorkspaces.slice(1).reverse();
    const ancestry: WorkspaceHierarchyAncestor[] = ancestorsFromRoot.map(
      (ancestor, index) => ({
        name: ancestor.name,
        depth:
          ancestor.depth ??
          Math.max(0, depth - (ancestorsFromRoot.length - index)),
        purpose: truncateHierarchyPurpose(
          ancestor.responsibilityDefinition?.purpose,
        ),
      }),
    );
    const hierarchy: WorkspaceHierarchyContext = {
      depth,
      maxDepth,
      remainingDepth,
      ancestry,
      directChildrenCount,
      pendingFormationCount,
    };
    let currentWork: Work | null = null;
    const boundWork = workEpisode(input.execution);
    if (boundWork !== null) {
      const work = yield* tx.transact(works.findById(boundWork.workId));
      if (Option.isNone(work)) {
        return yield* Effect.fail<DecisionWorkspaceContextError>({
          _tag: "WorkContextMissing",
          workId: boundWork.workId,
        });
      }
      currentWork = work.value;
      if (executionEpisode(input.execution)?._tag === "WorkEpisode") {
        localPlanScope = true;
        const plan = yield* tx.transact(
          localPlans.findByWork(boundWork.workId),
        );
        if (
          Option.isSome(plan) &&
          plan.value.targetWorkRevision === currentWork.revision
        ) {
          inputItems.push({
            _tag: "ContextUpdate",
            sourceRef: `local-plan:${boundWork.workId}`,
            revision: plan.value.revision,
            updateKind: "Full",
            text: JSON.stringify({
              scope: "progress-only",
              items: plan.value.items,
            }),
          });
          messageContextRefs.push(
            `local-plan:${boundWork.workId}:${String(plan.value.revision)}`,
          );
        }
        yield* loadVerificationFailureFeedback({
          dependencies: { tx },
          work: currentWork,
          inputItems,
          messageContextRefs,
        });
      }
    }
    return {
      workspace,
      currentWork,
      inputItems,
      messageContextRefs,
      localPlanScope,
      effectivePermissionMode,
      hierarchy,
    };
  });
};
