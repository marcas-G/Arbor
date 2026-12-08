import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  makeAcceptWorkOutcomeHandler,
  makeCreateChildWorkspaceHandler,
  makeCreateProjectHandler,
  makeProduceChangesetDeliverableHandler,
  makeRetireChildWorkspaceHandler,
  runPostCommitEffect,
} from "../../../packages/application/src/index.js";
import { admitReadOnlySubagentSettlement } from "../../../packages/application/src/specialist-settlement.js";
import {
  AcceptanceId,
  Actor,
  CommandId,
  ContextEpochNumber,
  createChildWorkspace,
  createWorkspace,
  DEFAULT_RESPONSIBILITY_SCOPE,
  DeliverableId,
  ExecutionId,
  isWithinResponsibilityScope,
  makeProjectPolicy,
  makeWorkspacePolicy,
  matchesResponsibilityGlob,
  normalizeWorkspaceRelativePath,
  outOfScopeChangedPaths,
  Principal,
  ProjectId,
  parse,
  promoteInboxArrival,
  READ_ONLY_SUBAGENT_MOUNT_ACCESS,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  readOnlySubagentSettlementEntryKey,
  responsibilityBound,
  SessionId,
  startVerification,
  VerificationId,
  validateReadOnlySubagentSpec,
  validateWorkspaceIsolationRoot,
  WorkId,
  WorkRevision,
  WorkspaceId,
  workspaceIsolationBranchName,
  workspaceIsolationTreePath,
} from "../../../packages/domain/dist/index.js";

const runEffect = <A>(effect: Effect.Effect<A, unknown, unknown>): Promise<A> =>
  Effect.runPromise(effect as Effect.Effect<A, unknown, never>);

const PROJECT_1 = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678901");
const ROOT_WS = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-012345678901");
const CHILD_WS = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-012345678902");
const ROOT_SES = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678901");
const CHILD_SES = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678902");
const WORK_1 = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-012345678901");
const VER_1 = parse(VerificationId)("ver_018f2b3c-4d5e-7abc-8def-012345678901");
const ACC_1 = parse(AcceptanceId)("acc_018f2b3c-4d5e-7abc-8def-012345678901");
const DLV_1 = parse(DeliverableId)("del_018f2b3c-4d5e-7abc-8def-012345678901");
const EXE_1 = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345678901");
const CMD_1 = parse(CommandId)("cmd_018f2b3c-4d5e-7abc-8def-012345678901");
const HUMAN_ACTOR = parse(Actor)("user:local");
const HUMAN_PRINCIPAL = parse(Principal)("user:local");
const AGENT_PRINCIPAL = parse(Principal)("agent:parent-ws");

const baseResponsibility = {
  purpose: "auth module",
  ownedResponsibilities: ["packages/auth"],
  obligations: [],
  includes: ["packages/auth/**"],
  excludes: [],
  interfaces: [],
};

const makeRootWorkspace = () =>
  createWorkspace({
    workspaceId: ROOT_WS,
    projectId: PROJECT_1,
    parentWorkspaceId: null,
    name: "root",
    responsibilityDefinition: baseResponsibility,
    responsibilityRevision: parse(ResponsibilityRevision)(0),
    resourceBoundary: {
      basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
      addresses: [{ _tag: "FileTree", path: "/repo/project" }],
    },
    resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
    agentBinding: responsibilityBound(ROOT_WS),
    primarySessionId: ROOT_SES,
    workspacePolicy: makeWorkspacePolicy(),
    workspacePolicyRevision: parse(Revision)(0),
    revision: parse(Revision)(0),
    isolationRoot: {
      _tag: "ProjectRootDirect",
      hostRealPath: "/repo/project",
    },
    depth: 0,
  });

describe("v2.0 domain convergence (BE-P0-15 / BE-P0-16 / BE-P0-17 / BE-P1-02)", () => {
  describe("BE-P0-15: WorkspaceIsolationRoot, ResponsibilityScope, ProduceChangesetDeliverable & RetireChildWorkspace", () => {
    it("enforces WorkspaceIsolationRoot invariants and ResponsibilityScope glob matching", () => {
      expect(
        validateWorkspaceIsolationRoot(true, {
          _tag: "ProjectRootDirect",
          hostRealPath: "/repo/project",
        }).ok,
      ).toBe(true);
      expect(
        validateWorkspaceIsolationRoot(false, {
          _tag: "ProjectRootDirect",
          hostRealPath: "/repo/project",
        }).ok,
      ).toBe(false);
      expect(
        validateWorkspaceIsolationRoot(false, {
          _tag: "IsolatedGitWorktree",
          worktreePath: workspaceIsolationTreePath("/var/lib/arbor", CHILD_WS),
          branchName: workspaceIsolationBranchName(CHILD_WS),
          baseCommitSha: "abc123",
        }).ok,
      ).toBe(true);
      expect(workspaceIsolationTreePath("/var/lib/arbor/", CHILD_WS)).toBe(
        `/var/lib/arbor/workspaces/${CHILD_WS}/tree`,
      );
      expect(workspaceIsolationBranchName(CHILD_WS)).toBe(`arbor/${CHILD_WS}`);

      expect(normalizeWorkspaceRelativePath("./packages/auth/login.ts")).toBe(
        "packages/auth/login.ts",
      );
      expect(normalizeWorkspaceRelativePath("../escape.ts")).toBeNull();
      expect(
        matchesResponsibilityGlob(
          "packages/auth/src/index.ts",
          "packages/auth/**",
        ),
      ).toBe(true);
      expect(
        matchesResponsibilityGlob("package.json", "packages/auth/**"),
      ).toBe(false);

      const scope = { allowedWriteGlobs: ["packages/auth/**"] };
      expect(
        isWithinResponsibilityScope(["packages/auth/src/a.ts"], scope),
      ).toBe(true);
      expect(
        outOfScopeChangedPaths(
          ["packages/auth/src/a.ts", "package.json"],
          scope,
        ),
      ).toEqual(["package.json"]);
      expect(
        isWithinResponsibilityScope(
          ["anything/file.ts"],
          DEFAULT_RESPONSIBILITY_SCOPE,
        ),
      ).toBe(true);
    });

    it("rejects Child Workspace mounting ProjectRootDirect or exceeding MAX_WORKSPACE_DEPTH", () => {
      const root = makeRootWorkspace();
      const badRoot = createChildWorkspace(root, {
        workspaceId: CHILD_WS,
        name: "child",
        responsibilityDefinition: baseResponsibility,
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: root.resourceBoundary,
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(CHILD_WS),
        primarySessionId: CHILD_SES,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        authorized: true,
        isolationRoot: {
          _tag: "ProjectRootDirect",
          hostRealPath: "/repo/project",
        },
      });
      expect(badRoot.ok).toBe(false);

      const deepParent = { ...root, depth: 4 };
      const tooDeep = createChildWorkspace(deepParent, {
        workspaceId: CHILD_WS,
        name: "child-depth-5",
        responsibilityDefinition: baseResponsibility,
        responsibilityRevision: parse(ResponsibilityRevision)(0),
        resourceBoundary: root.resourceBoundary,
        resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
        agentBinding: responsibilityBound(CHILD_WS),
        primarySessionId: CHILD_SES,
        workspacePolicy: makeWorkspacePolicy(),
        workspacePolicyRevision: parse(Revision)(0),
        revision: parse(Revision)(0),
        authorized: true,
      });
      expect(tooDeep.ok).toBe(false);
    });

    it("materializes ARBOR_DATA_DIR/workspaces/<wsId>/tree in CreateChildWorkspace and cleans up in RetireChildWorkspace", async () => {
      const root = makeRootWorkspace();
      const stored = new Map([[ROOT_WS, root]]);
      let cleanedPath = "";

      const createHandler = makeCreateChildWorkspaceHandler({
        workspaces: {
          findById: (id: WorkspaceId) =>
            Effect.succeed(Option.fromNullishOr(stored.get(id))),
          create: (ws: typeof root) =>
            Effect.sync(() => {
              stored.set(ws.workspaceId, ws);
            }),
        } as never,
        sessions: { create: () => Effect.void } as never,
        dataDir: "/data/arbor",
        isolationMaterializer: {
          materialize: ({ expectedTreePath, workspaceId }) =>
            Effect.succeed({
              _tag: "IsolatedGitWorktree" as const,
              worktreePath: expectedTreePath,
              branchName: workspaceIsolationBranchName(workspaceId),
              baseCommitSha: "deadbeef",
            }),
        },
      });

      const created = await runEffect(
        createHandler.execute(
          {
            commandType: "CreateChildWorkspace",
            commandId: CMD_1,
            projectId: PROJECT_1,
            actor: HUMAN_ACTOR,
            issuedAt: "2026-12-02T00:00:00.000Z",
            payload: {
              parentWorkspaceId: ROOT_WS,
              workspaceId: CHILD_WS,
              primarySession: {
                sessionId: CHILD_SES,
                contextEpoch: parse(ContextEpochNumber)(0),
              },
              name: "auth-child",
              responsibilityDefinition: baseResponsibility,
              responsibilityRevision: parse(ResponsibilityRevision)(0),
              resourceBoundary: root.resourceBoundary,
              resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
              agentBinding: responsibilityBound(CHILD_WS),
              workspacePolicy: makeWorkspacePolicy(),
              workspacePolicyRevision: parse(Revision)(0),
              revision: parse(Revision)(0),
              responsibilityScope: { allowedWriteGlobs: ["packages/auth/**"] },
            },
          },
          { _tag: "External", principal: HUMAN_PRINCIPAL },
        ),
      );

      expect(created.ok).toBe(true);
      if (created.ok) {
        expect(created.value.result.isolationRoot).toEqual({
          _tag: "IsolatedGitWorktree",
          worktreePath: `/data/arbor/workspaces/${CHILD_WS}/tree`,
          branchName: `arbor/${CHILD_WS}`,
          baseCommitSha: "deadbeef",
        });
        expect(created.value.result.responsibilityScope).toEqual({
          allowedWriteGlobs: ["packages/auth/**"],
        });
      }

      const retireHandler = makeRetireChildWorkspaceHandler({
        workspaces: {
          findById: (id: WorkspaceId) =>
            Effect.succeed(Option.fromNullishOr(stored.get(id))),
          retireIfRevision: (id, _exp, nextRev) =>
            Effect.sync(() => {
              const ws = stored.get(id);
              if (ws !== undefined) {
                stored.set(id, {
                  ...ws,
                  lifecycle: "Retired",
                  revision: nextRev,
                });
              }
            }),
          hasOpenWork: () => Effect.succeed(false),
          countActiveChildren: () => Effect.succeed(0),
        },
        executions: {
          findActiveMainByWorkspace: () => Effect.succeed(Option.none()),
        },
        dataDir: "/data/arbor",
        isolationCleaner: {
          cleanup: ({ dataDir, workspaceId }) =>
            Effect.sync(() => {
              cleanedPath = `${dataDir}/workspaces/${workspaceId}`;
            }),
        },
      });

      const retired = await runEffect(
        retireHandler.execute(
          {
            commandType: "RetireChildWorkspace",
            commandId: CMD_1,
            projectId: PROJECT_1,
            actor: HUMAN_ACTOR,
            issuedAt: "2026-12-02T00:01:00.000Z",
            payload: {
              workspaceId: CHILD_WS,
              expectedRevision: parse(Revision)(0),
            },
          },
          { _tag: "External", principal: HUMAN_PRINCIPAL },
        ),
      );

      expect(retired.ok).toBe(true);
      if (retired.ok) {
        expect(retired.value.result.lifecycle).toBe("Retired");
        expect(retired.value.result.isolationCleaned).toBe(true);
        // R6.2: isolation cleanup is deferred to post-commit so it runs outside SQLite write locks.
        expect(cleanedPath).toBe("");
        await runEffect(runPostCommitEffect(retired.value));
      }
      expect(cleanedPath).toBe(`/data/arbor/workspaces/${CHILD_WS}`);
    });

    it("ProduceChangesetDeliverable computes withinResponsibilityScope and outOfScopePaths", async () => {
      const childWorkspace = {
        ...makeRootWorkspace(),
        workspaceId: CHILD_WS,
        parentWorkspaceId: ROOT_WS,
        responsibilityScope: { allowedWriteGlobs: ["packages/auth/**"] },
      };
      const verification = {
        ...startVerification({
          verificationId: VER_1,
          workId: WORK_1,
          targetWorkRevision: parse(WorkRevision)(1),
          missionSnapshot: { goal: "g", criteria: [], riskRequirements: [] },
        }),
        state: {
          status: "Concluded" as const,
          verdict: "Pass" as const,
          summaryRef: "blob:pass",
        },
      };

      const handler = makeProduceChangesetDeliverableHandler({
        works: {
          findById: () =>
            Effect.succeed(
              Option.some({
                workId: WORK_1,
                projectId: PROJECT_1,
                workspaceId: CHILD_WS,
                objective: "impl auth",
                why: "req",
                constraints: [],
                completionExpectation: "tests pass",
                verificationMission: {
                  goal: "g",
                  criteria: [],
                  riskRequirements: [],
                },
                provenance: { predecessorWorkId: null, reason: "init" },
                lifecycle: "Open",
                revision: parse(WorkRevision)(1),
              }),
            ),
        },
        workspaces: {
          findById: () => Effect.succeed(Option.some(childWorkspace)),
        },
        verifications: {
          findById: () => Effect.succeed(Option.some(verification)),
        },
        deliverables: {
          insert: () => Effect.void,
          findById: () => Effect.succeed(Option.none()),
          listArtifactRoles: () => Effect.succeed([]),
        },
      });

      const outcome = await runEffect(
        handler.execute(
          {
            commandType: "ProduceChangesetDeliverable",
            commandId: CMD_1,
            projectId: PROJECT_1,
            actor: HUMAN_ACTOR,
            issuedAt: "2026-12-02T00:00:00.000Z",
            payload: {
              deliverableId: DLV_1,
              sourceWorkId: WORK_1,
              observedSourceWorkRevision: parse(WorkRevision)(1),
              verificationId: VER_1,
              baseSnapshotRef: "sha-base",
              headSnapshotRef: "sha-head",
              changedPaths: ["./packages/auth/login.ts", "package.json"],
              diffBlobRef: "blob:diff-1",
            },
          },
          { _tag: "External", principal: HUMAN_PRINCIPAL },
        ),
      );

      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.value.result.changeset.withinResponsibilityScope).toBe(
          false,
        );
        expect(outcome.value.result.changeset.outOfScopePaths).toEqual([
          "package.json",
        ]);
      }
    });
  });

  describe("BE-P0-16: Atomic AcceptWorkOutcome (Human-only Root, scope guard & changeset merge for Child)", () => {
    const passVerification = {
      ...startVerification({
        verificationId: VER_1,
        workId: WORK_1,
        targetWorkRevision: parse(WorkRevision)(1),
        missionSnapshot: { goal: "g", criteria: [], riskRequirements: [] },
      }),
      state: {
        status: "Concluded" as const,
        verdict: "Pass" as const,
        summaryRef: "blob:pass",
      },
    };

    const makeWork = (workspaceId: WorkspaceId) => ({
      workId: WORK_1,
      projectId: PROJECT_1,
      workspaceId,
      objective: "obj",
      why: "why",
      constraints: [],
      completionExpectation: "done",
      verificationMission: { goal: "g", criteria: [], riskRequirements: [] },
      provenance: { predecessorWorkId: null, reason: "init" },
      lifecycle: "Open" as const,
      revision: parse(WorkRevision)(1),
    });

    it("rejects non-human principal on Root Work acceptance", async () => {
      const root = makeRootWorkspace();
      const handler = makeAcceptWorkOutcomeHandler({
        works: {
          findById: () => Effect.succeed(Option.some(makeWork(ROOT_WS))),
          completeIfRevision: () => Effect.void,
        },
        workspaces: {
          findById: () => Effect.succeed(Option.some(root)),
          clearCurrentWorkIfRevision: () => Effect.void,
        },
        verifications: {
          findById: () => Effect.succeed(Option.some(passVerification)),
        },
        acceptances: {
          findByWorkRevision: () => Effect.succeed(Option.none()),
          insert: () => Effect.void,
        },
      });

      const outcome = await runEffect(
        handler.execute(
          {
            commandType: "AcceptWorkOutcome",
            commandId: CMD_1,
            projectId: PROJECT_1,
            actor: parse(Actor)("agent:root"),
            issuedAt: "2026-12-02T00:00:00.000Z",
            payload: {
              acceptanceId: ACC_1,
              workId: WORK_1,
              targetWorkRevision: parse(WorkRevision)(1),
              verificationId: VER_1,
            },
          },
          { _tag: "External", principal: AGENT_PRINCIPAL },
        ),
      );

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error._tag).toBe("AuthorityDenied");
      }
    });

    it("guards out-of-scope Child changeset and runs atomic Child->Parent merge when permitted", async () => {
      const child = {
        ...makeRootWorkspace(),
        workspaceId: CHILD_WS,
        parentWorkspaceId: ROOT_WS,
        currentWorkId: WORK_1,
        responsibilityScope: { allowedWriteGlobs: ["packages/auth/**"] },
      };
      let completedCalled = false;
      let clearedCurrentWorkCalled = false;
      let mergedCalled = false;

      const handler = makeAcceptWorkOutcomeHandler({
        works: {
          findById: () => Effect.succeed(Option.some(makeWork(CHILD_WS))),
          completeIfRevision: () =>
            Effect.sync(() => {
              completedCalled = true;
            }),
        },
        workspaces: {
          findById: (id) =>
            Effect.succeed(
              id === ROOT_WS
                ? Option.some(makeRootWorkspace())
                : id === CHILD_WS
                  ? Option.some(child)
                  : Option.none(),
            ),
          clearCurrentWorkIfRevision: () =>
            Effect.sync(() => {
              clearedCurrentWorkCalled = true;
            }),
        },
        verifications: {
          findById: () => Effect.succeed(Option.some(passVerification)),
        },
        acceptances: {
          findByWorkRevision: () => Effect.succeed(Option.none()),
          insert: () => Effect.void,
        },
        changesetMerge: {
          applyChangeset: () =>
            Effect.sync(() => {
              mergedCalled = true;
              return { _tag: "Merged" as const };
            }),
        },
      });

      const outOfScopeChangeset = {
        baseSnapshotRef: "base",
        headSnapshotRef: "head",
        changedPaths: ["packages/auth/a.ts", "package.json"],
        diffBlobRef: "blob:diff",
        withinResponsibilityScope: false,
        outOfScopePaths: ["package.json"],
      };

      // Blocked without allowOutOfScopeIntegration: true
      const denied = await runEffect(
        handler.execute(
          {
            commandType: "AcceptWorkOutcome",
            commandId: CMD_1,
            projectId: PROJECT_1,
            actor: parse(Actor)("agent:parent"),
            issuedAt: "2026-12-02T00:00:00.000Z",
            payload: {
              acceptanceId: ACC_1,
              workId: WORK_1,
              targetWorkRevision: parse(WorkRevision)(1),
              verificationId: VER_1,
              changeset: outOfScopeChangeset,
            },
          },
          { _tag: "External", principal: AGENT_PRINCIPAL },
        ),
      );
      expect(denied.ok).toBe(false);
      expect(completedCalled).toBe(false);
      expect(mergedCalled).toBe(false);

      // Succeeds with explicit allowOutOfScopeIntegration: true
      const accepted = await runEffect(
        handler.execute(
          {
            commandType: "AcceptWorkOutcome",
            commandId: CMD_1,
            projectId: PROJECT_1,
            actor: parse(Actor)("agent:parent"),
            issuedAt: "2026-12-02T00:00:00.000Z",
            payload: {
              acceptanceId: ACC_1,
              workId: WORK_1,
              targetWorkRevision: parse(WorkRevision)(1),
              verificationId: VER_1,
              changeset: outOfScopeChangeset,
              allowOutOfScopeIntegration: true,
            },
          },
          { _tag: "External", principal: AGENT_PRINCIPAL },
        ),
      );
      expect(accepted.ok).toBe(true);
      expect(completedCalled).toBe(true);
      expect(clearedCurrentWorkCalled).toBe(true);
      expect(mergedCalled).toBe(true);
      if (accepted.ok) {
        expect(accepted.value.result.lifecycle).toBe("Completed");
        expect(accepted.value.result.clearedCurrentWork).toBe(true);
        expect(accepted.value.result.changesetMerged).toBe(true);
        expect(
          accepted.value.events.map((e: { eventType: string }) => e.eventType),
        ).toEqual(["WorkOutcomeAccepted", "WorkCompleted"]);
      }
    });
  });

  describe("BE-P0-17: ReadOnlySubagent validation & settlement", () => {
    it("enforces ReadOnly mount & forbids fs:write / shell:exec, and settles into parent Inbox", async () => {
      expect(
        validateReadOnlySubagentSpec({
          mission: "inspect auth",
          mountAccess: "ReadWrite",
        }).ok,
      ).toBe(false);
      expect(
        validateReadOnlySubagentSpec({
          mission: "inspect auth",
          allowedCapabilities: ["shell:exec"],
        }).ok,
      ).toBe(false);
      const valid = validateReadOnlySubagentSpec({
        mission: "inspect auth",
        allowedCapabilities: ["fs:read", "net:read"],
      });
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.value.mountAccess).toBe(READ_ONLY_SUBAGENT_MOUNT_ACCESS);
      }

      expect(
        promoteInboxArrival({
          recipientWorkspaceId: ROOT_WS,
          kind: "ReadOnlySubagentSettled",
        }),
      ).toEqual({ closesCorrelation: null, triggersReevaluation: false });

      const entries: Array<{ kind: string; entryKey: string }> = [];
      const settled = await runEffect(
        admitReadOnlySubagentSettlement(
          {
            subagentExecutionId: EXE_1,
            parentWorkspaceId: ROOT_WS,
            settlement: {
              _tag: "Completed",
              result: { _tag: "QueryCompleted" },
            },
            summary: "found 3 call sites",
            occurredAt: "2026-12-02T00:00:00.000Z",
          },
          {
            inbox: {
              countByKey: (_ws, key) =>
                Effect.succeed(
                  entries.filter((e) => e.entryKey === key).length,
                ),
              admitUpsert: (entry) =>
                Effect.sync(() => {
                  entries.push({ kind: entry.kind, entryKey: entry.entryKey });
                }),
            },
          },
        ),
      );

      expect(settled.deduplicated).toBe(false);
      expect(settled.entryKey).toBe(
        readOnlySubagentSettlementEntryKey(
          EXE_1,
          "_tag:Completed,result:_tag:QueryCompleted",
        ),
      );
      expect(entries[0]?.entryKey.startsWith("sub:")).toBe(true);
    });
  });

  describe("BE-P1-02: CreateProject rejects ConversationOnly and idempotently returns existing active Project", () => {
    it("idempotently returns existing active Project when isDirectoryLinked matches", async () => {
      let createCalls = 0;
      const handler = makeCreateProjectHandler({
        projects: {
          isDirectoryLinked: () => Effect.succeed(true),
          findActiveByDirectoryPath: () =>
            Effect.succeed(
              Option.some({
                projectId: PROJECT_1,
                rootWorkspaceId: ROOT_WS,
                primarySessionId: ROOT_SES,
              }),
            ),
          create: () =>
            Effect.sync(() => {
              createCalls += 1;
            }),
        } as never,
        workspaces: { create: () => Effect.void } as never,
        sessions: { create: () => Effect.void } as never,
        projectResourceProfiles: {
          list: () => Effect.succeed([]),
          resolve: (ref, version) =>
            Effect.succeed(
              Option.some({
                resourceProfileRef: ref,
                version,
                displayName: "repo",
                available: true as const,
                canonicalAddress: { _tag: "FileTree", path: "/repo/project" },
              }),
            ),
        },
        activations: { insertPending: () => Effect.void } as never,
      });

      const outcome = await runEffect(
        handler.execute(
          {
            commandType: "CreateProject",
            commandId: CMD_1,
            projectId: parse(ProjectId)(
              "prj_018f2b3c-4d5e-7abc-8def-012345678999",
            ),
            actor: HUMAN_ACTOR,
            issuedAt: "2026-12-02T00:00:00.000Z",
            payload: {
              name: "Arbor",
              revision: parse(Revision)(0),
              projectPolicy: makeProjectPolicy(),
              projectPolicyRevision: parse(Revision)(0),
              defaultConfiguration: {},
              environmentRef: "local",
              rootWorkspaceId: CHILD_WS,
              primarySession: {
                sessionId: CHILD_SES,
                contextEpoch: parse(ContextEpochNumber)(0),
              },
              rootWorkspace: {
                name: "root",
                responsibilityDefinition: baseResponsibility,
                responsibilityRevision: parse(ResponsibilityRevision)(0),
                resourceSelection: {
                  _tag: "Profile",
                  resourceProfileRef: "directory-abc123",
                  version: "1",
                },
                agentBinding: responsibilityBound(CHILD_WS),
                workspacePolicy: makeWorkspacePolicy(),
                workspacePolicyRevision: parse(Revision)(0),
                revision: parse(Revision)(0),
              },
            },
          },
          { _tag: "External", principal: HUMAN_PRINCIPAL },
        ),
      );

      expect(outcome.ok).toBe(true);
      expect(createCalls).toBe(0);
      if (outcome.ok) {
        expect(outcome.value.result).toEqual({
          projectId: PROJECT_1,
          rootWorkspaceId: ROOT_WS,
          primarySessionId: ROOT_SES,
          existingProject: true,
        });
        expect(outcome.value.events).toEqual([]);
      }
    });
  });
});
