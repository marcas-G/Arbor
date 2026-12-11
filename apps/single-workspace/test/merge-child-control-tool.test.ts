import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ControlActionAuthorizer,
  makeControlToolRegistry,
} from "@arbor/agent-runtime";
import { CommandHandlerRegistry } from "@arbor/application";
import {
  Actor,
  ExecutionId,
  makeWorkspacePolicy,
  Principal,
  ProjectId,
  ProviderTurnId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  responsibilityBound,
  SessionId,
  type Workspace,
  WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import { makeTurnProfileResolver } from "@arbor/model-context";
import {
  Clock,
  CommandStore,
  type ControlApprovalRecord,
  ControlApprovalStore,
  InboxProjectionStore,
  PermissionGrantRepository,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ControlActionAuthorizerLive } from "../src/runtime/control-action-authorizer.js";
import { mergeChildHandler } from "../src/runtime/control-actions/w2w-merge-child.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000a101");
const PARENT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000a102");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000a103");
const OTHER_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000a104");
const EXEC_ID = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000a105");
const TURN_ID = parse(ProviderTurnId)(
  "ptn_01950000-0000-7000-8000-00000000a106",
);
const PRINCIPAL = parse(Principal)("user:local");
const ACTOR = parse(Actor)("user:local");

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbor-merge-child-")));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  rootPath: string,
  isolationRoot: Workspace["isolationRoot"],
  allowedWriteGlobs?: ReadonlyArray<string>,
): Workspace => ({
  workspaceId,
  projectId: PROJECT_ID,
  parentWorkspaceId,
  name: parentWorkspaceId === null ? "root" : "child",
  responsibilityDefinition: {
    purpose: "test",
    ownedResponsibilities: [],
    obligations: [],
    includes: [...(allowedWriteGlobs ?? [])],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: rootPath }],
  },
  ...(allowedWriteGlobs === undefined
    ? {}
    : { responsibilityScope: { allowedWriteGlobs } }),
  isolationRoot,
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(workspaceId),
  primarySessionId: parse(SessionId)(
    "ses_01950000-0000-7000-8000-00000000a109",
  ),
  currentWorkId: null,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy({}),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

describe("Parent merge_child control tool (Step 15 Q3)", () => {
  it("decodes merge_child invocations and exposes it only to parents outside Plan mode", async () => {
    const registry = makeControlToolRegistry([
      {
        action: "MergeChild",
        handle: () =>
          Effect.succeed({
            _tag: "Observation",
            source: "Runtime",
            observation: { text: "ok", truncated: false },
          }),
      },
    ]);

    const decoded = await Effect.runPromise(
      registry.decode({
        providerTurnId: TURN_ID,
        outputPosition: 0,
        callRef: "call-mc-1",
        toolName: "merge_child",
        argumentsJson: JSON.stringify({
          childWorkspaceId: CHILD_WS,
          allowOutOfScope: true,
        }),
      }),
    );
    expect(decoded.action).toEqual({
      _tag: "MergeChild",
      childWorkspaceId: CHILD_WS,
      allowOutOfScope: true,
    });

    const malformed = await Effect.runPromise(
      Effect.exit(
        registry.decode({
          providerTurnId: TURN_ID,
          outputPosition: 1,
          callRef: "call-mc-2",
          toolName: "merge_child",
          argumentsJson: JSON.stringify({ childWorkspaceId: "not-a-ws" }),
        }),
      ),
    );
    expect(malformed._tag).toBe("Failure");

    const resolver = makeTurnProfileResolver({
      toolCatalog: {
        visibleRefs: () => Effect.succeed([]),
        resolveForModel: () => Effect.die("unused"),
      } as never,
      controlCatalog: {
        visibleDefinitions: () => Effect.succeed(registry.definitions()),
      },
    });

    const baseExecution = {
      executionId: EXEC_ID,
      projectId: PROJECT_ID,
      workspaceId: PARENT_WS,
      binding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: PARENT_WS,
      },
      episode: {
        _tag: "ConversationResponseEpisode",
        messageId: "msg_01950000-0000-7000-8000-00000000a199",
        responseJobRevision: 1,
      },
    } as never;

    const parentAsk = await Effect.runPromise(
      resolver.resolve({
        execution: baseExecution,
        conversation: true,
        permissionMode: "Ask",
        isRootWorkspace: true,
        hasActiveChildren: true,
      }),
    );
    expect(parentAsk.controlTools.map((t) => t.name)).toContain("merge_child");

    const leafAsk = await Effect.runPromise(
      resolver.resolve({
        execution: baseExecution,
        conversation: true,
        permissionMode: "Ask",
        isRootWorkspace: false,
        hasActiveChildren: false,
      }),
    );
    expect(leafAsk.controlTools.map((t) => t.name)).not.toContain(
      "merge_child",
    );

    const parentPlan = await Effect.runPromise(
      resolver.resolve({
        execution: baseExecution,
        conversation: true,
        permissionMode: "Plan",
        isRootWorkspace: true,
        hasActiveChildren: true,
      }),
    );
    expect(parentPlan.controlTools.map((t) => t.name)).not.toContain(
      "merge_child",
    );
  });

  it("gates merge_child by Ask approval, auto-authorizes in Bypass, and denies in Plan", async () => {
    const parentWs = makeWorkspace(PARENT_WS, null, "/tmp/parent", {
      _tag: "ProjectRootDirect",
      hostRealPath: "/tmp/parent",
    });

    const authorizeWithMode = async (mode: WorkspacePermissionMode) => {
      const approvalsMap = new Map<string, ControlApprovalRecord>();
      const deps = Layer.mergeAll(
        Layer.succeed(TransactionPort, {
          transact: <A, E, R>(eff: Effect.Effect<A, E, R | TransactionScope>) =>
            Effect.provideService(eff, TransactionScope, {
              session: { id: "tx" },
            }),
        }),
        Layer.succeed(WorkspaceRepository, {
          findById: (id: WorkspaceId) =>
            Effect.succeed(
              id === PARENT_WS ? Option.some(parentWs) : Option.none(),
            ),
        } as never),
        Layer.succeed(PermissionGrantRepository, {
          activeGrants: () => Effect.succeed([]),
        } as never),
        Layer.succeed(CommandHandlerRegistry, {
          get: () => Option.none(),
        } as never),
        Layer.succeed(CommandStore, {
          findResolution: () => Effect.succeed(Option.none()),
        } as never),
        Layer.succeed(InboxProjectionStore, {
          admitUpsert: () => Effect.void,
          markConsumed: () => Effect.void,
        } as never),
        Layer.succeed(ControlApprovalStore, {
          findById: (id: string) => {
            const existing = approvalsMap.get(id);
            return Effect.succeed(
              existing === undefined ? Option.none() : Option.some(existing),
            );
          },
          putPending: (record: ControlApprovalRecord) => {
            approvalsMap.set(record.approvalId, record);
            return Effect.succeed(record);
          },
        } as never),
        Layer.succeed(WorkspacePermissionStore, {
          getMode: () =>
            Effect.succeed(
              Option.some({
                projectId: PROJECT_ID,
                workspaceId: PARENT_WS,
                mode,
                humanLocked: false,
                revision: 1,
                updatedAt: "2026-12-10T00:00:00.000Z",
                updatedBy: PRINCIPAL,
                reason: null,
              }),
            ),
          listModesByProject: () =>
            Effect.succeed([
              {
                projectId: PROJECT_ID,
                workspaceId: PARENT_WS,
                mode,
                humanLocked: false,
                revision: 1,
                updatedAt: "2026-12-10T00:00:00.000Z",
                updatedBy: PRINCIPAL,
                reason: null,
              },
            ]),
          setMode: () => Effect.succeed(Option.none()),
          listRules: () => Effect.succeed([]),
          findRuleById: () => Effect.succeed(Option.none()),
          putRule: (r) => Effect.succeed(r),
          revokeRule: () => Effect.succeed(Option.none()),
        }),
        Layer.succeed(Clock, {
          now: () => Effect.succeed("2026-12-10T00:00:00.000Z"),
        }),
      );

      const authorizerLayer = Layer.provideMerge(
        ControlActionAuthorizerLive,
        deps,
      );

      const callAuthorize = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const auth = yield* ControlActionAuthorizer;
            return yield* auth.authorize({
              execution: {
                executionId: EXEC_ID,
                projectId: PROJECT_ID,
                workspaceId: PARENT_WS,
              } as never,
              invocation: {
                providerTurnId: TURN_ID,
                outputPosition: 0,
                callRef: "call-auth-mc",
                toolName: "merge_child",
                argumentsJson: JSON.stringify({ childWorkspaceId: CHILD_WS }),
              },
              action: {
                _tag: "MergeChild",
                childWorkspaceId: CHILD_WS,
              },
              controlBasis: {
                controlBasisDigest: "digest-mc",
              } as never,
              context: {
                _tag: "ExecutionOrigin",
                principal: PRINCIPAL,
                executionId: EXEC_ID,
                fencingGeneration: 0 as never,
                workerId: "w",
                workerIncarnationId: "i",
              },
            });
          }).pipe(Effect.provide(authorizerLayer)),
        );

      return { callAuthorize, approvalsMap };
    };

    const planCase = await authorizeWithMode("Plan");
    expect((await planCase.callAuthorize())._tag).toBe("Denied");

    const askCase = await authorizeWithMode("Ask");
    const firstAsk = await askCase.callAuthorize();
    expect(firstAsk._tag).toBe("ApprovalRequired");
    if (firstAsk._tag === "ApprovalRequired") {
      const pending = askCase.approvalsMap.get(firstAsk.approvalId);
      expect(pending).toBeDefined();
      if (pending !== undefined) {
        askCase.approvalsMap.set(firstAsk.approvalId, {
          ...pending,
          state: "Approved",
          revision: 1,
          decidedAt: "2026-12-10T00:00:01.000Z",
          decidedBy: PRINCIPAL,
        });
      }
      const afterApprove = await askCase.callAuthorize();
      expect(afterApprove._tag).toBe("Authorized");
    }

    const bypassCase = await authorizeWithMode("Bypass");
    expect((await bypassCase.callAuthorize())._tag).toBe("Authorized");
  });

  it("executes mergeChildHandler with scope guard, direct-child check, and baseline sync", async () => {
    const dir = makeTempDir();
    const parentDir = join(dir, "repo");
    const childDir = join(dir, "wt-child");
    mkdirSync(join(parentDir, "src/backend"), { recursive: true });
    mkdirSync(join(parentDir, "src/frontend"), { recursive: true });
    git(parentDir, ["init"]);
    git(parentDir, ["config", "user.email", "test@arbor.dev"]);
    git(parentDir, ["config", "user.name", "Arbor Test"]);
    writeFileSync(join(parentDir, "src/backend/a.ts"), "export const a = 1;\n");
    writeFileSync(
      join(parentDir, "src/frontend/b.ts"),
      "export const b = 1;\n",
    );
    git(parentDir, ["add", "."]);
    git(parentDir, ["commit", "-m", "init"]);
    const initialSha = git(parentDir, ["rev-parse", "HEAD"]);
    git(parentDir, [
      "worktree",
      "add",
      "-b",
      "arbor/child-mc",
      childDir,
      initialSha,
    ]);

    const parentWs = makeWorkspace(PARENT_WS, null, parentDir, {
      _tag: "ProjectRootDirect",
      hostRealPath: parentDir,
    });
    let childWs = makeWorkspace(
      CHILD_WS,
      PARENT_WS,
      childDir,
      {
        _tag: "IsolatedGitWorktree",
        worktreePath: childDir,
        branchName: "arbor/child-mc",
        baseCommitSha: initialSha,
      },
      ["src/backend/**"],
    );
    const nonDirectWs = makeWorkspace(OTHER_WS, CHILD_WS, childDir, {
      _tag: "IsolatedGitWorktree",
      worktreePath: childDir,
      branchName: "arbor/other",
      baseCommitSha: initialSha,
    });

    const sql = {
      unsafe: (query: string, params: ReadonlyArray<unknown> = []) => {
        if (query.includes("SELECT resource_boundary FROM workspaces")) {
          return Effect.succeed([
            {
              resource_boundary: JSON.stringify({
                ...childWs.resourceBoundary,
                isolationRoot: childWs.isolationRoot,
              }),
            },
          ]);
        }
        if (query.includes("UPDATE workspaces SET resource_boundary")) {
          const parsed = JSON.parse(String(params[0] ?? "{}")) as {
            isolationRoot?: Workspace["isolationRoot"];
          };
          if (parsed.isolationRoot !== undefined) {
            childWs = { ...childWs, isolationRoot: parsed.isolationRoot };
          }
        }
        return Effect.succeed([]);
      },
    } as never;

    const handler = mergeChildHandler({
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === PARENT_WS
              ? Option.some(parentWs)
              : id === CHILD_WS
                ? Option.some(childWs)
                : id === OTHER_WS
                  ? Option.some(nonDirectWs)
                  : Option.none(),
          ),
      },
      tx: {
        transact: <A, E, R>(eff: Effect.Effect<A, E, R | TransactionScope>) =>
          Effect.provideService(eff, TransactionScope, {
            session: { id: "tx" },
          }),
      } as never,
      sql,
    });

    const invokeHandler = (
      childWorkspaceId: WorkspaceId,
      allowOutOfScope?: boolean,
    ) =>
      handler.handle({
        execution: {
          executionId: EXEC_ID,
          projectId: PROJECT_ID,
          workspaceId: PARENT_WS,
        } as never,
        invocation: {
          providerTurnId: TURN_ID,
          outputPosition: 0,
          callRef: "call-exec-mc",
          toolName: "merge_child",
          argumentsJson: JSON.stringify({ childWorkspaceId, allowOutOfScope }),
        },
        action: {
          _tag: "MergeChild",
          childWorkspaceId,
          ...(allowOutOfScope === undefined ? {} : { allowOutOfScope }),
        },
        context: {
          _tag: "ExecutionOrigin",
          principal: PRINCIPAL,
          actor: ACTOR,
        } as never,
      });

    // 1. Rejects non-direct child (grandchild)
    const rejected = await Effect.runPromise(
      Effect.flip(invokeHandler(OTHER_WS)),
    );
    expect(rejected).toMatchObject({ _tag: "AgentActionRejected" });

    // 2. Out-of-scope change is blocked unless allowOutOfScope=true
    writeFileSync(join(childDir, "src/backend/a.ts"), "export const a = 2;\n");
    writeFileSync(join(childDir, "src/frontend/b.ts"), "export const b = 2;\n");
    const outOfScope = await Effect.runPromise(invokeHandler(CHILD_WS, false));
    expect(outOfScope._tag).toBe("Observation");
    if (outOfScope._tag === "Observation") {
      expect(JSON.parse(outOfScope.observation.text)).toMatchObject({
        status: "OutOfScope",
        outOfScopePaths: ["src/frontend/b.ts"],
      });
    }

    // 3. allowOutOfScope=true merges & advances baseCommitSha
    const merged = await Effect.runPromise(invokeHandler(CHILD_WS, true));
    expect(merged._tag).toBe("Observation");
    if (merged._tag === "Observation") {
      expect(JSON.parse(merged.observation.text)).toMatchObject({
        status: "Merged",
      });
    }
    expect(readFileSync(join(parentDir, "src/backend/a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );
    expect(readFileSync(join(parentDir, "src/frontend/b.ts"), "utf8")).toBe(
      "export const b = 2;\n",
    );

    // 4. Subsequent merge_child reports Empty because baseline synced
    const repeat = await Effect.runPromise(invokeHandler(CHILD_WS, true));
    expect(repeat._tag).toBe("Observation");
    if (repeat._tag === "Observation") {
      expect(JSON.parse(repeat.observation.text)).toMatchObject({
        status: "Empty",
        changedPaths: [],
      });
    }
  });
});
