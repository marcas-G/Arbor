import {
  createWorkspace,
  ExecutionId,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  LocalPlanStore,
  type TransactionPortService,
  TransactionScope,
  VerificationRepository,
  WorkspaceKnowledgePort,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import { loadDecisionWorkspaceContext } from "../src/decision/context/workspace.js";

const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789aa");
const PARENT_WS = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789ab");
const CHILD_WS = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789ac");
const WORK = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789aa");
const EXEC = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789aa");
const SESSION = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789aa");
const CHILD_SESSION = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789ac",
);

const tx = {
  transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
    Effect.provideService(body, TransactionScope, {
      session: { id: "w6a-placement-test" },
    }),
} as unknown as TransactionPortService;

const makeWs = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
) =>
  createWorkspace({
    workspaceId,
    projectId: PROJECT,
    parentWorkspaceId,
    name: parentWorkspaceId === null ? "root" : "child",
    responsibilityDefinition: {
      purpose: "test",
      ownedResponsibilities: ["test"],
      obligations: [],
      includes: [],
      excludes: [],
      interfaces: [],
    },
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceBoundary: {
      basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
      addresses: [{ _tag: "FileTree", path: "/tmp/test-w6a" }],
    },
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
    agentBinding: {
      _tag: "ResponsibilityBoundAgentBinding",
      workspaceId,
    },
    primarySessionId: parentWorkspaceId === null ? SESSION : CHILD_SESSION,
    workspacePolicy: makeWorkspacePolicy(),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
  });

const makeWork = () => ({
  workId: WORK,
  projectId: PROJECT,
  workspaceId: PARENT_WS,
  objective: "Coordinate child delivery",
  why: "Verify WorkEpisode placement injection",
  constraints: [],
  completionExpectation: "Integrates readyResult",
  verificationMission: {
    goal: "Check child acceptance",
    criteria: [],
    riskRequirements: [],
  },
  revision: parse(WorkRevision)(0),
  lifecycle: "Open" as const,
});

const execution = {
  executionId: EXEC,
  projectId: PROJECT,
  workspaceId: PARENT_WS,
  binding: {
    _tag: "WorkspaceExecution" as const,
    workspaceId: PARENT_WS,
    episode: {
      _tag: "WorkEpisode" as const,
      workId: WORK,
      targetWorkRevision: parse(WorkRevision)(0),
    },
  },
  sessionId: SESSION,
  admittedAt: "2026-12-09T09:00:00.000Z",
  stopRequestedAt: null,
  state: { status: "Active" as const, settlement: null },
};

describe("Wave 6A — WorkEpisode child placement injection", () => {
  it("injects workspace-placement with directChildren readyResults in WorkEpisode when active children exist", async () => {
    const parent = makeWs(PARENT_WS, null);
    const child = makeWs(CHILD_WS, PARENT_WS);
    const listPlacement = vi.fn(() =>
      Effect.succeed({
        current: {
          ref: "current" as const,
          name: "root",
          responsibilitySummary: "test",
          currentWorkSummary: "Coordinate child delivery",
          openWorkCount: 1,
          readyResults: [],
          revision: 0,
        },
        directChildren: [
          {
            ref: "wref_child_1",
            name: "child",
            responsibilitySummary: "build module",
            currentWorkSummary: null,
            openWorkCount: 1,
            readyResults: [
              {
                resultRef: "rref_1",
                objective: "Implement widget",
                workRevision: parse(WorkRevision)(1),
                changedPaths: ["src/widget.ts"],
                withinResponsibilityScope: true,
              },
            ],
            revision: 0,
          },
        ],
        inFlightFormations: [],
        nextCursor: null,
        fingerprint: "fp_child_ready_1",
      }),
    );

    const baseServices = Layer.mergeAll(
      Layer.succeed(WorkspaceKnowledgePort, {
        load: () =>
          Effect.succeed({
            workspaceId: PARENT_WS,
            entries: [],
            fingerprint: "empty",
          }),
      }),
      Layer.succeed(WorkspacePlacementPort, {
        list: listPlacement as never,
        resolveChildRef: () => Effect.die("unused"),
        read: () => Effect.die("unused"),
        resolveResultRef: () => Effect.die("unused"),
      }),
      Layer.succeed(LocalPlanStore, {
        findByWork: () => Effect.succeed(Option.none()),
        upsert: () => Effect.void,
      } as never),
      Layer.succeed(VerificationRepository, {
        listByWork: () => Effect.succeed([]),
      } as never),
    );

    const loaded = await Effect.runPromise(
      loadDecisionWorkspaceContext(
        {
          input: { execution } as never,
          tx,
          workspaces: {
            findById: () => Effect.succeed(Option.some(parent)),
            listActiveChildren: () => Effect.succeed([child]),
          } as never,
          works: {
            findById: () => Effect.succeed(Option.some(makeWork() as never)),
          } as never,
        },
        false,
      ).pipe(Effect.provide(baseServices)),
    );

    expect(listPlacement).toHaveBeenCalledTimes(1);
    const placementItem = loaded.inputItems.find(
      (item) =>
        item._tag === "ContextUpdate" &&
        item.sourceRef === `workspace-placement:${PARENT_WS}`,
    );
    expect(placementItem).toBeDefined();
    if (placementItem?._tag === "ContextUpdate") {
      const parsed = JSON.parse(placementItem.text) as {
        scope: string;
        directChildren: Array<{ readyResults: Array<{ resultRef: string }> }>;
      };
      expect(parsed.scope).toBe("workspace-placement");
      expect(parsed.directChildren[0]?.readyResults[0]?.resultRef).toBe(
        "rref_1",
      );
    }
    expect(loaded.messageContextRefs).toContain(
      `workspace-placement:${PARENT_WS}:fp_child_ready_1`,
    );
  });

  it("skips workspacePlacement.list in WorkEpisode when there are no active children", async () => {
    const parent = makeWs(PARENT_WS, null);
    const listPlacement = vi.fn(() => Effect.die("should not run"));
    const services = Layer.mergeAll(
      Layer.succeed(WorkspaceKnowledgePort, {
        load: () =>
          Effect.succeed({
            workspaceId: PARENT_WS,
            entries: [],
            fingerprint: "empty",
          }),
      }),
      Layer.succeed(WorkspacePlacementPort, {
        list: listPlacement as never,
        resolveChildRef: () => Effect.die("unused"),
        read: () => Effect.die("unused"),
        resolveResultRef: () => Effect.die("unused"),
      }),
      Layer.succeed(LocalPlanStore, {
        findByWork: () => Effect.succeed(Option.none()),
        upsert: () => Effect.void,
      } as never),
      Layer.succeed(VerificationRepository, {
        listByWork: () => Effect.succeed([]),
      } as never),
    );

    const loaded = await Effect.runPromise(
      loadDecisionWorkspaceContext(
        {
          input: { execution } as never,
          tx,
          workspaces: {
            findById: () => Effect.succeed(Option.some(parent)),
            listActiveChildren: () => Effect.succeed([]),
          } as never,
          works: {
            findById: () => Effect.succeed(Option.some(makeWork() as never)),
          } as never,
        },
        false,
      ).pipe(Effect.provide(services)),
    );

    expect(listPlacement).not.toHaveBeenCalled();
    expect(
      loaded.inputItems.some(
        (item) =>
          item._tag === "ContextUpdate" &&
          item.sourceRef === `workspace-placement:${PARENT_WS}`,
      ),
    ).toBe(false);
  });
});
