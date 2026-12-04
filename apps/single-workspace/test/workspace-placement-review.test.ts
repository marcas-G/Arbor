import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorkspace,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import {
  AcceptanceRepository,
  BlobStorePort,
  FormationFulfillmentStore,
  FormationProposalStore,
  TransactionPort,
  TransactionScope,
  VerificationRepository,
  WorkRepository,
  WorkspacePlacementPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspacePlacementPortLive } from "../src/runtime/workspace-placement.js";
import { makeProductionWorkspaceIsolationMaterializer } from "../src/sandbox/workspace-isolation-materializer.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const PROJECT = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000201");
const ROOT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000202");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-000000000203");
const WORK = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000204");
const VER = parse(VerificationId)("ver_01950000-0000-7000-8000-000000000205");

describe("WorkspacePlacementPortLive Parent review visibility", () => {
  it("exposes changedPaths, withinResponsibilityScope, outOfScopePaths, diffPreview, and verificationSummary on Child readyResults in both list and read", async () => {
    const parentDir = mkdtempSync(join(tmpdir(), "arbor-place-parent-"));
    const dataDir = mkdtempSync(join(tmpdir(), "arbor-place-data-"));
    tempDirs.push(parentDir, dataDir);

    mkdirSync(join(parentDir, "src", "auth"), { recursive: true });
    writeFileSync(
      join(parentDir, "src", "auth", "session.ts"),
      "export const ttl = 60;\n",
    );
    writeFileSync(join(parentDir, "tsconfig.json"), '{"strict":true}\n');

    const childTreePath = workspaceIsolationTreePath(dataDir, CHILD_WS);
    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const childRoot = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: CHILD_WS,
        parentRootPath: parentDir,
        expectedTreePath: childTreePath,
      }),
    );

    // Child edits src/auth/session.ts (in scope) and tsconfig.json (out of scope)
    writeFileSync(
      join(childTreePath, "src", "auth", "session.ts"),
      "export const ttl = 300;\n",
    );
    writeFileSync(
      join(childTreePath, "tsconfig.json"),
      '{"strict":true,"noImplicitAny":true}\n',
    );

    const rootWs = createWorkspace({
      workspaceId: ROOT_WS,
      projectId: PROJECT,
      parentWorkspaceId: null,
      name: "root",
      responsibilityDefinition: {
        purpose: "Root coordinator",
        ownedResponsibilities: ["all"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: parentDir }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: ROOT_WS,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000206",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: parentDir },
    });

    const childWs = createWorkspace({
      workspaceId: CHILD_WS,
      projectId: PROJECT,
      parentWorkspaceId: ROOT_WS,
      name: "child-auth",
      responsibilityDefinition: {
        purpose: "Auth session TTL",
        ownedResponsibilities: ["Auth"],
        obligations: [],
        includes: ["src/auth"],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: childTreePath }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: CHILD_WS,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000207",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: childRoot,
      responsibilityScope: { allowedWriteGlobs: ["src/auth/**"] },
    });

    const childWork = {
      workId: WORK,
      projectId: PROJECT,
      workspaceId: CHILD_WS,
      objective: "Update auth session TTL to 300s",
      why: "Security spec",
      constraints: [],
      completionExpectation: "TTL updated and unit tests pass",
      verificationMission: {
        goal: "Verify TTL",
        criteria: [
          { criterionId: "c1", requirement: "ttl=300", required: true },
        ],
        riskRequirements: [],
      },
      revision: parse(WorkRevision)(1),
      lifecycle: "Open" as const,
    };

    const deps = Layer.mergeAll(
      Layer.succeed(TransactionPort, {
        transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
          Effect.provideService(body, TransactionScope, {
            session: { id: "placement-test" },
          }),
      } as never),
      Layer.succeed(WorkspaceRepository, {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === ROOT_WS
              ? Option.some(rootWs)
              : id === CHILD_WS
                ? Option.some(childWs)
                : Option.none(),
          ),
        listActiveChildren: () => Effect.succeed([childWs]),
      } as never),
      Layer.succeed(WorkRepository, {
        listByWorkspace: (wsId: WorkspaceId) =>
          Effect.succeed(wsId === CHILD_WS ? ([childWork] as never) : []),
      } as never),
      Layer.succeed(VerificationRepository, {
        listByWork: () =>
          Effect.succeed([
            {
              verificationId: VER,
              workId: WORK,
              targetWorkRevision: parse(WorkRevision)(1),
              missionSnapshot: childWork.verificationMission,
              criteriaResults: null,
              snapshotStatus: "Available" as const,
              targetDeliverables: [],
              targetArtifactVersions: [],
              targetEnvironmentRevision: null,
              environmentSnapshotRef: null,
              evidenceRefs: [],
              verificationExecutionIds: [],
              summaryRef: "blob:ver-pass-summary",
              state: {
                status: "Concluded" as const,
                verdict: "Pass" as const,
                conclusionReason: undefined,
              },
            },
          ] as never),
      } as never),
      Layer.succeed(AcceptanceRepository, {
        findByWorkRevision: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(FormationProposalStore, {
        listByParent: () => Effect.succeed([]),
      } as never),
      Layer.succeed(FormationFulfillmentStore, {
        findByProposal: () => Effect.succeed(Option.none()),
      } as never),
      Layer.succeed(BlobStorePort, {
        get: (ref: string) =>
          ref === "blob:ver-pass-summary"
            ? Effect.succeed(
                new TextEncoder().encode(
                  "All 14 auth unit tests passed in isolated verification copy.",
                ),
              )
            : Effect.die("unexpected blob"),
        put: () => Effect.die("unused"),
        stream: () => Effect.die("unused"),
      } as never),
    );

    const app = Layer.provideMerge(WorkspacePlacementPortLive, deps);
    const { snapshot, singleRead } = await Effect.runPromise(
      Effect.gen(function* () {
        const placement = yield* WorkspacePlacementPort;
        const listed = yield* placement.list({ rootWorkspaceId: ROOT_WS });
        const childRefValue = listed.directChildren[0]?.ref ?? "";
        const readOpt = yield* placement.read(ROOT_WS, childRefValue);
        return { snapshot: listed, singleRead: readOpt };
      }).pipe(Effect.provide(app)),
    );

    const ready = snapshot.directChildren[0]?.readyResults[0];
    expect(ready).toBeDefined();
    expect(ready?.changedPaths).toEqual([
      "src/auth/session.ts",
      "tsconfig.json",
    ]);
    expect(ready?.withinResponsibilityScope).toBe(false);
    expect(ready?.outOfScopePaths).toEqual(["tsconfig.json"]);
    expect(ready?.diffPreview).toContain("+export const ttl = 300;");
    expect(ready?.verificationSummary).toContain(
      "All 14 auth unit tests passed",
    );
    expect(Option.isSome(singleRead)).toBe(true);
    if (Option.isSome(singleRead)) {
      expect(singleRead.value.readyResults).toHaveLength(1);
    }
  });
});
