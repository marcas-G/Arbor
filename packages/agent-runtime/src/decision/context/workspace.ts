import {
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  executionEpisode,
  resolveEffectiveWorkspacePermissionMode,
  type Work,
  type Workspace,
  type WorkspaceId,
  type WorkspacePermissionLineageEntry,
  type WorkspacePermissionMode,
  workEpisode,
} from "@arbor/domain";
import {
  BlobStorePort,
  LocalPlanStore,
  type PortableInputItem,
  VerificationRepository,
  WorkspaceKnowledgePort,
  WorkspacePermissionStore,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { ModelDecisionDependencies } from "../contract.js";
import type { DecisionWorkspaceContextError } from "./errors.js";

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
          const lineage: Array<WorkspacePermissionLineageEntry> = [];
          const visited = new Set<WorkspaceId>();
          let cursor: WorkspaceId | null = input.execution.workspaceId;
          while (cursor !== null && !visited.has(cursor)) {
            visited.add(cursor);
            const ws: Option.Option<Workspace> =
              cursor === workspace.value.workspaceId
                ? workspace
                : yield* workspaces.findById(cursor);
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
    if (placementExecution) {
      const placement = yield* workspacePlacement.list({
        rootWorkspaceId: input.execution.workspaceId,
      });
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
    } else if (
      executionEpisode(input.execution)?._tag === "WorkEpisode" &&
      typeof workspaces.listActiveChildren === "function" &&
      typeof workspacePlacement.list === "function"
    ) {
      const activeChildren = yield* tx.transact(
        workspaces.listActiveChildren(input.execution.workspaceId),
      );
      if (activeChildren.length > 0) {
        const placement = yield* workspacePlacement.list({
          rootWorkspaceId: input.execution.workspaceId,
        });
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
        const verificationRepo = yield* Effect.serviceOption(
          VerificationRepository,
        );
        const blobStore = yield* Effect.serviceOption(BlobStorePort);
        if (Option.isSome(verificationRepo)) {
          const history = yield* tx.transact(
            verificationRepo.value.listByWork(boundWork.workId),
          );
          const failedOrUnknown = history.filter(
            (entry) =>
              entry.targetWorkRevision === currentWork?.revision &&
              entry.state.status === "Concluded" &&
              (entry.state.verdict === "Fail" ||
                entry.state.verdict === "Unknown"),
          );
          if (failedOrUnknown.length > 0) {
            const attempts: Array<{
              readonly verificationId: string;
              readonly verdict: "Fail" | "Unknown";
              readonly summary: string | null;
              readonly failedOrUnknownCriteria: ReadonlyArray<{
                readonly criterionId: string;
                readonly requirement: string;
                readonly required: boolean;
                readonly verdict: string;
              }>;
            }> = [];
            for (const entry of failedOrUnknown) {
              if (
                entry.state.status !== "Concluded" ||
                entry.state.verdict === "Pass"
              ) {
                continue;
              }
              let summary: string | null = null;
              if (entry.summaryRef !== null && Option.isSome(blobStore)) {
                const bytes = yield* blobStore.value
                  .get(entry.summaryRef as never)
                  .pipe(
                    Effect.catchTag("BlobStoreError", () =>
                      Effect.succeed(null),
                    ),
                  );
                if (bytes !== null) {
                  const decoded = new TextDecoder().decode(bytes);
                  summary =
                    decoded.length > 8_000
                      ? `${decoded.slice(0, 8_000)}…[truncated]`
                      : decoded;
                }
              }
              const criteriaResults = entry.criteriaResults ?? [];
              attempts.push({
                verificationId: String(entry.verificationId),
                verdict: entry.state.verdict,
                summary,
                failedOrUnknownCriteria: criteriaResults
                  .filter((criterion) => criterion.verdict !== "Pass")
                  .map((criterion) => ({
                    criterionId: criterion.criterionId,
                    requirement: criterion.requirement,
                    required: criterion.required,
                    verdict: criterion.verdict,
                  })),
              });
            }
            const feedbackPayload = {
              scope: "verification-feedback",
              provenance: "CanonicalVerification",
              workId: String(boundWork.workId),
              workRevision: Number(currentWork.revision),
              attempts,
              guidance:
                "Independent Verification did not pass on the current WorkRevision. Inspect the failedOrUnknownCriteria and summary above, change your implementation strategy rather than repeating the same attempt, re-verify locally, and only then call claim_completion again (or call wait with disposition Blocked if requirements conflict or local remedies are exhausted).",
            };
            inputItems.push({
              _tag: "ContextUpdate",
              sourceRef: `verification-feedback:${boundWork.workId}`,
              revision: failedOrUnknown.length,
              updateKind: "Full",
              text: JSON.stringify(feedbackPayload),
            });
            messageContextRefs.push(
              `verification-feedback:${boundWork.workId}:${Number(currentWork.revision)}:${failedOrUnknown.length}`,
            );
          }
        }
      }
    }
    return {
      workspace,
      currentWork,
      inputItems,
      messageContextRefs,
      localPlanScope,
      effectivePermissionMode,
    };
  });
};
