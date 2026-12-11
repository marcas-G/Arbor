import {
  Actor,
  CommandId,
  type ContextEpochNumber,
  createWorkspace,
  Principal,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  type Workspace,
  WorkspaceId,
  type WorkspacePolicy,
  workspaceIsolationBranchName,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { makeCreateChildWorkspaceHandler } from "../src/commands/create-child-workspace.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000001");
const parentWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000002",
);
const childWorkspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000003",
);
const parentSessionId = parse(SessionId)(
  "ses_01950000-0000-7000-8000-000000000004",
);
const childSessionId = parse(SessionId)(
  "ses_01950000-0000-7000-8000-000000000005",
);
const commandId = parse(CommandId)("cmd_01950000-0000-7000-8000-000000000006");

describe("CreateChildWorkspace isolation root binding", () => {
  it("materializes an isolated worktree and binds child resourceBoundary to the isolated tree path", async () => {
    const dataDir = "/tmp/arbor-isolation-test-data";
    const parentRootPath = "/tmp/arbor-parent-repo";
    const expectedTreePath = workspaceIsolationTreePath(
      dataDir,
      childWorkspaceId,
    );
    const parentWorkspace = createWorkspace({
      workspaceId: parentWorkspaceId,
      projectId,
      parentWorkspaceId: null,
      name: "Root",
      responsibilityDefinition: {
        purpose: "Root workspace",
        ownedResponsibilities: ["Root"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: parentRootPath }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: parentWorkspaceId,
      },
      primarySessionId: parentSessionId,
      workspacePolicy: {} as WorkspacePolicy,
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: {
        _tag: "ProjectRootDirect",
        hostRealPath: parentRootPath,
      },
    });

    const createdWorkspaces: Workspace[] = [];
    const handler = makeCreateChildWorkspaceHandler({
      dataDir,
      isolationMaterializer: {
        materialize: (input) => {
          expect(input.parentRootPath).toBe(parentRootPath);
          expect(input.expectedTreePath).toBe(expectedTreePath);
          return Effect.succeed({
            _tag: "IsolatedGitWorktree",
            worktreePath: expectedTreePath,
            branchName: workspaceIsolationBranchName(childWorkspaceId),
            baseCommitSha: "a".repeat(40),
          });
        },
      },
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === parentWorkspaceId
              ? Option.some(parentWorkspace)
              : Option.none(),
          ),
        create: (ws: Workspace) =>
          Effect.sync(() => {
            createdWorkspaces.push(ws);
          }),
        update: () => Effect.void,
        listByProject: () => Effect.succeed([parentWorkspace]),
      } as never,
      sessions: {
        create: () => Effect.void,
      } as never,
    });

    const submissionContext = {
      _tag: "External" as const,
      principal: parse(Principal)("human:owner"),
    };
    const outcome = await Effect.runPromise(
      handler
        .execute(
          {
            commandId,
            commandType: "CreateChildWorkspace",
            projectId,
            actor: parse(Actor)("human:owner"),
            issuedAt: "2026-12-03T06:00:00.000Z" as never,
            payload: {
              parentWorkspaceId,
              workspaceId: childWorkspaceId,
              primarySession: {
                sessionId: childSessionId,
                contextEpoch: 0 as ContextEpochNumber,
              },
              name: "worker-featureB",
              responsibilityDefinition: {
                purpose: "Implement Feature B",
                ownedResponsibilities: ["Feature B"],
                obligations: [],
                includes: [],
                excludes: [],
                interfaces: [],
              },
              responsibilityRevision: parse(ResponsibilityRevision)(0),
              resourceBoundary: {
                basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
                addresses: [],
              },
              resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
              agentBinding: {
                _tag: "ResponsibilityBoundAgentBinding",
                workspaceId: childWorkspaceId,
              },
              workspacePolicy: {} as WorkspacePolicy,
              workspacePolicyRevision: parse(Revision)(0),
              revision: parse(Revision)(0),
            },
          },
          submissionContext,
        )
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );

    expect(outcome.ok).toBe(true);
    expect(createdWorkspaces).toHaveLength(1);
    expect(createdWorkspaces[0]?.isolationRoot).toEqual({
      _tag: "IsolatedGitWorktree",
      worktreePath: expectedTreePath,
      branchName: workspaceIsolationBranchName(childWorkspaceId),
      baseCommitSha: "a".repeat(40),
    });
    expect(createdWorkspaces[0]?.resourceBoundary.addresses).toEqual([
      { _tag: "FileTree", path: expectedTreePath },
    ]);
  });

  it("inserts pending resource activation intent for isolated child tree and derives responsibilityScope from includes when omitted", async () => {
    const dataDir = "/tmp/arbor-isolation-test-data-2";
    const parentRootPath = "/tmp/arbor-parent-repo-2";
    const expectedTreePath = workspaceIsolationTreePath(
      dataDir,
      childWorkspaceId,
    );
    const parentWorkspace = createWorkspace({
      workspaceId: parentWorkspaceId,
      projectId,
      parentWorkspaceId: null,
      name: "Root",
      responsibilityDefinition: {
        purpose: "Root workspace",
        ownedResponsibilities: ["Root"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: parentRootPath }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: parentWorkspaceId,
      },
      primarySessionId: parentSessionId,
      workspacePolicy: {} as WorkspacePolicy,
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: {
        _tag: "ProjectRootDirect",
        hostRealPath: parentRootPath,
      },
    });

    const createdWorkspaces: Workspace[] = [];
    const pendingActivations: unknown[] = [];
    const handler = makeCreateChildWorkspaceHandler({
      dataDir,
      isolationMaterializer: {
        materialize: () =>
          Effect.succeed({
            _tag: "IsolatedSnapshotCopy",
            copyPath: expectedTreePath,
            baseSnapshotDigest: "c".repeat(64),
          }),
      },
      activations: {
        insertPending: (record: unknown) =>
          Effect.sync(() => {
            pendingActivations.push(record);
          }),
      } as never,
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === parentWorkspaceId
              ? Option.some(parentWorkspace)
              : Option.none(),
          ),
        create: (ws: Workspace) =>
          Effect.sync(() => {
            createdWorkspaces.push(ws);
          }),
        update: () => Effect.void,
        listByProject: () => Effect.succeed([parentWorkspace]),
      } as never,
      sessions: {
        create: () => Effect.void,
      } as never,
    });

    const outcome = await Effect.runPromise(
      handler
        .execute(
          {
            commandId,
            commandType: "CreateChildWorkspace",
            projectId,
            actor: parse(Actor)("human:owner"),
            issuedAt: "2026-12-03T06:00:00.000Z" as never,
            payload: {
              parentWorkspaceId,
              workspaceId: childWorkspaceId,
              primarySession: {
                sessionId: childSessionId,
                contextEpoch: 0 as ContextEpochNumber,
              },
              name: "worker-auth",
              responsibilityDefinition: {
                purpose: "Implement Auth",
                ownedResponsibilities: ["Auth"],
                obligations: [],
                includes: ["src/auth", "tests/auth.test.ts"],
                excludes: [],
                interfaces: [],
              },
              responsibilityRevision: parse(ResponsibilityRevision)(0),
              resourceBoundary: {
                basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
                addresses: [],
              },
              resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
              agentBinding: {
                _tag: "ResponsibilityBoundAgentBinding",
                workspaceId: childWorkspaceId,
              },
              workspacePolicy: {} as WorkspacePolicy,
              workspacePolicyRevision: parse(Revision)(0),
              revision: parse(Revision)(0),
            },
          },
          { _tag: "External", principal: parse(Principal)("human:owner") },
        )
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );

    expect(outcome.ok).toBe(true);
    expect(pendingActivations).toHaveLength(1);
    expect(createdWorkspaces[0]?.responsibilityScope).toEqual({
      allowedWriteGlobs: ["src/auth", "src/auth/**", "tests/auth.test.ts"],
    });
  });

  it("sanitizes prose commentary and comma-separated paths in includes and inherits parent permissionMode (P0-1)", async () => {
    const dataDir = "/tmp/arbor-isolation-test-data-3";
    const parentRootPath = "/tmp/arbor-parent-repo-3";
    const expectedTreePath = workspaceIsolationTreePath(
      dataDir,
      childWorkspaceId,
    );
    const parentWorkspace = createWorkspace({
      workspaceId: parentWorkspaceId,
      projectId,
      parentWorkspaceId: null,
      name: "Root",
      responsibilityDefinition: {
        purpose: "Root workspace",
        ownedResponsibilities: ["Root"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: parentRootPath }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: parentWorkspaceId,
      },
      primarySessionId: parentSessionId,
      workspacePolicy: {} as WorkspacePolicy,
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: {
        _tag: "ProjectRootDirect",
        hostRealPath: parentRootPath,
      },
    });

    const createdWorkspaces: Workspace[] = [];
    const savedModes: Array<{
      readonly workspaceId: WorkspaceId;
      readonly mode: string;
    }> = [];
    const runWithParentMode = async (parentMode: "Bypass" | "Ask" | null) => {
      createdWorkspaces.length = 0;
      savedModes.length = 0;
      const handler = makeCreateChildWorkspaceHandler({
        dataDir,
        isolationMaterializer: {
          materialize: () =>
            Effect.succeed({
              _tag: "IsolatedGitWorktree",
              worktreePath: expectedTreePath,
              branchName: workspaceIsolationBranchName(childWorkspaceId),
              baseCommitSha: "b".repeat(40),
            }),
        },
        workspaces: {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              id === parentWorkspaceId
                ? Option.some(parentWorkspace)
                : Option.none(),
            ),
          create: (ws: Workspace) =>
            Effect.sync(() => {
              createdWorkspaces.push(ws);
            }),
        } as never,
        sessions: { create: () => Effect.void } as never,
        workspacePermissions: {
          getMode: (wsId) =>
            Effect.succeed(
              wsId === parentWorkspaceId && parentMode !== null
                ? Option.some({
                    workspaceId: parentWorkspaceId,
                    projectId,
                    mode: parentMode,
                    humanLocked: false,
                    revision: 1,
                    updatedAt: "2026-12-03T06:00:00.000Z",
                    updatedBy: parse(Principal)("human:owner"),
                    reason: null,
                  })
                : Option.none(),
            ),
          listModesByProject: () =>
            Effect.succeed(
              parentMode === null
                ? []
                : [
                    {
                      workspaceId: parentWorkspaceId,
                      projectId,
                      mode: parentMode,
                      humanLocked: false,
                      revision: 1,
                      updatedAt: "2026-12-03T06:00:00.000Z",
                      updatedBy: parse(Principal)("human:owner"),
                      reason: null,
                    },
                  ],
            ),
          setMode: ({ record }) =>
            Effect.sync(() => {
              savedModes.push({
                workspaceId: record.workspaceId,
                mode: record.mode,
              });
              return Option.some({ ...record, revision: 1 });
            }),
        },
      });

      const outcome = await Effect.runPromise(
        handler
          .execute(
            {
              commandId,
              commandType: "CreateChildWorkspace",
              projectId,
              actor: parse(Actor)("human:owner"),
              issuedAt: "2026-12-03T06:00:00.000Z" as never,
              payload: {
                parentWorkspaceId,
                workspaceId: childWorkspaceId,
                primarySession: {
                  sessionId: childSessionId,
                  contextEpoch: 0 as ContextEpochNumber,
                },
                name: "worker-release",
                responsibilityDefinition: {
                  purpose: "Release tooling",
                  ownedResponsibilities: ["Release"],
                  obligations: [],
                  includes: [
                    "scripts/release/** (bundle builders, signing scripts)",
                    "`packages/auth/login.ts, logout.ts` — auth handlers",
                    "All general coordination notes",
                  ],
                  excludes: [],
                  interfaces: [],
                },
                responsibilityRevision: parse(ResponsibilityRevision)(0),
                resourceBoundary: {
                  basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
                  addresses: [],
                },
                resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
                agentBinding: {
                  _tag: "ResponsibilityBoundAgentBinding",
                  workspaceId: childWorkspaceId,
                },
                workspacePolicy: {} as WorkspacePolicy,
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
              },
            },
            { _tag: "External", principal: parse(Principal)("human:owner") },
          )
          .pipe(Effect.provideService(TransactionScope, {} as never)),
      );
      expect(outcome.ok).toBe(true);
    };

    await runWithParentMode("Bypass");
    expect(createdWorkspaces[0]?.responsibilityScope).toEqual({
      allowedWriteGlobs: [
        "scripts/release/**",
        "packages/auth/login.ts",
        "packages/auth/logout.ts",
      ],
    });
    expect(savedModes).toEqual([
      { workspaceId: childWorkspaceId, mode: "Bypass" },
    ]);

    await runWithParentMode(null);
    expect(savedModes).toEqual([
      { workspaceId: childWorkspaceId, mode: "Ask" },
    ]);
  });
});
