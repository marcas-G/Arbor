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
import { makeControlToolRegistry } from "@arbor/agent-runtime";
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
  VerificationId,
  type Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { type TransactionPortService, TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { computeWorkspaceChangesetDigest } from "../src/production/delivery-gate-snapshot.js";
import { mergeChildHandler } from "../src/runtime/control-actions/w2w-merge-child.js";
import {
  computeChildChangesetForWorkspace,
  makeProductionChangesetMergePort,
} from "../src/sandbox/workspace-isolation-materializer.js";

const PROJECT_ID = parse(ProjectId)("prj_01950000-0000-7000-8000-00000000b401");
const PARENT_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000b402");
const CHILD_WS = parse(WorkspaceId)("ws_01950000-0000-7000-8000-00000000b403");
const EXEC_ID = parse(ExecutionId)("exe_01950000-0000-7000-8000-00000000b404");
const TURN_ID = parse(ProviderTurnId)(
  "ptn_01950000-0000-7000-8000-00000000b405",
);
const VER_ID = parse(VerificationId)(
  "ver_01950000-0000-7000-8000-00000000b406",
);
const PRINCIPAL = parse(Principal)("user:local");
const ACTOR = parse(Actor)("user:local");

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "arbor-v31-stage3b-")));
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

const fakeTx: TransactionPortService = {
  transact: <A, E, R>(eff: Effect.Effect<A, E, R | TransactionScope>) =>
    Effect.provideService(eff, TransactionScope, {
      session: { id: "tx-stage3b" },
    }),
};

const makeWorkspace = (
  workspaceId: WorkspaceId,
  parentWorkspaceId: WorkspaceId | null,
  rootPath: string,
  isolationRoot: Workspace["isolationRoot"],
  options?: {
    readonly allowedWriteGlobs?: ReadonlyArray<string>;
    readonly requireVerification?: boolean;
  },
): Workspace => ({
  workspaceId,
  projectId: PROJECT_ID,
  parentWorkspaceId,
  name: parentWorkspaceId === null ? "root" : "child",
  responsibilityDefinition: {
    purpose: "stage3b merge test",
    ownedResponsibilities: [],
    obligations: [],
    includes: [...(options?.allowedWriteGlobs ?? ["src/**"])],
    excludes: [],
    interfaces: [],
  },
  responsibilityRevision: parse(ResponsibilityRevision)(0),
  resourceBoundary: {
    basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
    addresses: [{ _tag: "FileTree", path: rootPath }],
  },
  ...(options?.allowedWriteGlobs === undefined
    ? {}
    : {
        responsibilityScope: { allowedWriteGlobs: options.allowedWriteGlobs },
      }),
  isolationRoot,
  resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
  agentBinding: responsibilityBound(workspaceId),
  primarySessionId: parse(SessionId)(
    "ses_01950000-0000-7000-8000-00000000b409",
  ),
  currentWorkId: null,
  lifecycle: "Active",
  workspacePolicy: makeWorkspacePolicy(
    options?.requireVerification === true ? { requireVerification: true } : {},
  ),
  workspacePolicyRevision: parse(Revision)(0),
  revision: parse(Revision)(0),
});

describe("Arbor v3.1 Stage 3B — merge_child wref/verification/conflict & baseCommitSha sync", () => {
  it("decodes merge_child with childWorkspaceRef (wref_...) and optional verification flags", async () => {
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
        callRef: "call-mc-wref",
        toolName: "merge_child",
        argumentsJson: JSON.stringify({
          childWorkspaceRef: "wref_child_alpha",
          requireVerification: true,
          overrideUnverified: false,
        }),
      }),
    );
    expect(decoded.action).toEqual({
      _tag: "MergeChild",
      childWorkspaceRef: "wref_child_alpha",
      requireVerification: true,
      overrideUnverified: false,
    });
  });

  it("enforces child requireVerification against canonical changesetDigest PASS, accepts wref_, and emits conflictResolutionGuidance on Staged", async () => {
    const baseDir = makeTempDir();
    const repoDir = join(baseDir, "repo");
    const childWorktree = join(baseDir, "child-wt");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Arbor Test"]);
    git(repoDir, ["config", "user.email", "test@arbor.local"]);
    writeFileSync(join(repoDir, "src", "feature.ts"), "export const v = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, [
      "worktree",
      "add",
      "-b",
      "arbor/child-s3b",
      childWorktree,
      baseSha,
    ]);

    // Child modifies src/feature.ts
    writeFileSync(
      join(childWorktree, "src", "feature.ts"),
      "export const v = 2;\n",
    );
    const currentDigest = computeWorkspaceChangesetDigest(childWorktree);

    const parentWs = makeWorkspace(PARENT_WS, null, repoDir, {
      _tag: "ProjectRootDirect",
      hostRealPath: repoDir,
    });
    const childWs = makeWorkspace(
      CHILD_WS,
      PARENT_WS,
      repoDir,
      {
        _tag: "IsolatedGitWorktree",
        worktreePath: childWorktree,
        branchName: "arbor/child-s3b",
        baseCommitSha: baseSha,
      },
      {
        allowedWriteGlobs: ["src/**"],
        requireVerification: true,
      },
    );

    let passAvailable = false;
    const handler = mergeChildHandler({
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === PARENT_WS
              ? Option.some(parentWs)
              : id === CHILD_WS
                ? Option.some(childWs)
                : Option.none(),
          ),
      },
      placement: {
        resolveChildRef: (_parentId, ref) =>
          Effect.succeed(
            ref === "wref_child_s3b"
              ? Option.some({
                  targetWorkspaceId: CHILD_WS,
                  workspaceRef: ref,
                  name: "child",
                } as never)
              : Option.none(),
          ),
      },
      verifications: {
        findLatestPassedByWorkspaceAndDigest: (wsId, digest) =>
          Effect.succeed(
            passAvailable && wsId === CHILD_WS && digest === currentDigest
              ? Option.some({ verificationId: VER_ID } as never)
              : Option.none(),
          ),
      },
      tx: fakeTx,
    });

    const callMerge = (extra: Record<string, unknown> = {}) =>
      Effect.runPromise(
        handler.handle({
          execution: {
            executionId: EXEC_ID,
            projectId: PROJECT_ID,
            workspaceId: PARENT_WS,
            binding: { _tag: "WorkspaceExecution", workspaceId: PARENT_WS },
          } as never,
          context: {
            _tag: "ExecutionOrigin",
            principal: PRINCIPAL,
            actor: ACTOR,
            causationRef: "caus:s3b",
          } as never,
          action: {
            _tag: "MergeChild",
            childWorkspaceRef: "wref_child_s3b",
            ...extra,
          },
          invocation: {
            providerTurnId: TURN_ID,
            outputPosition: 0,
            callRef: "call-mc",
            toolName: "merge_child",
            argumentsJson: "{}",
          },
        } as never),
      );

    // 1. Without a canonical PASS for currentDigest, merge_child fails closed with VerificationRequired!
    const blocked = await callMerge();
    expect(blocked._tag).toBe("Observation");
    if (blocked._tag !== "Observation") return;
    const blockedBody = JSON.parse(blocked.observation.text) as Record<
      string,
      unknown
    >;
    expect(blockedBody.status).toBe("VerificationRequired");
    expect(blockedBody.changesetDigest).toBe(currentDigest);
    expect(readFileSync(join(repoDir, "src", "feature.ts"), "utf8")).toBe(
      "export const v = 1;\n",
    );

    // 2. Introduce conflicting edit in Parent -> with canonical PASS available, merge stages conflict + guidance!
    writeFileSync(
      join(repoDir, "src", "feature.ts"),
      "export const v = 999;\n",
    );
    passAvailable = true;
    const staged = await callMerge();
    expect(staged._tag).toBe("Observation");
    if (staged._tag !== "Observation") return;
    const stagedBody = JSON.parse(staged.observation.text) as Record<
      string,
      unknown
    >;
    expect(stagedBody.status).toBe("Staged");
    expect(stagedBody.stagedConflictPaths).toEqual(["src/feature.ts"]);
    expect(String(stagedBody.conflictResolutionGuidance)).toContain(
      "guide_child",
    );

    // 3. Resolve parent conflict back to base, merge succeeds cleanly!
    writeFileSync(join(repoDir, "src", "feature.ts"), "export const v = 1;\n");
    const merged = await callMerge();
    expect(merged._tag).toBe("Observation");
    if (merged._tag !== "Observation") return;
    const mergedBody = JSON.parse(merged.observation.text) as Record<
      string,
      unknown
    >;
    expect(mergedBody.status).toBe("Merged");
    expect(readFileSync(join(repoDir, "src", "feature.ts"), "utf8")).toBe(
      "export const v = 2;\n",
    );
  });

  it("synchronizes git worktree baseCommitSha into SQLite during AcceptWorkOutcome (makeProductionChangesetMergePort)", async () => {
    const baseDir = makeTempDir();
    const repoDir = join(baseDir, "repo-accept");
    const childWorktree = join(baseDir, "child-accept-wt");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.name", "Arbor Test"]);
    git(repoDir, ["config", "user.email", "test@arbor.local"]);
    writeFileSync(join(repoDir, "src", "app.ts"), "export const a = 1;\n");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "initial"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, [
      "worktree",
      "add",
      "-b",
      "arbor/child-accept",
      childWorktree,
      baseSha,
    ]);
    writeFileSync(
      join(childWorktree, "src", "app.ts"),
      "export const a = 42;\n",
    );

    const parentWs = makeWorkspace(PARENT_WS, null, repoDir, {
      _tag: "ProjectRootDirect",
      hostRealPath: repoDir,
    });
    const childWs = makeWorkspace(
      CHILD_WS,
      PARENT_WS,
      repoDir,
      {
        _tag: "IsolatedGitWorktree",
        worktreePath: childWorktree,
        branchName: "arbor/child-accept",
        baseCommitSha: baseSha,
      },
      { allowedWriteGlobs: ["src/**"] },
    );

    let storedBoundaryJson = JSON.stringify({
      ...childWs.resourceBoundary,
      isolationRoot: childWs.isolationRoot,
    });
    const mockSql = {
      unsafe: (query: string, params?: ReadonlyArray<unknown>) => {
        if (query.startsWith("SELECT")) {
          return Effect.succeed([{ resource_boundary: storedBoundaryJson }]);
        }
        if (query.startsWith("UPDATE") && typeof params?.[0] === "string") {
          storedBoundaryJson = params[0];
        }
        return Effect.succeed([]);
      },
    } as never;

    const changeset = await Effect.runPromise(
      computeChildChangesetForWorkspace({ childWorkspace: childWs }),
    );
    expect(changeset).toBeDefined();
    if (changeset === undefined) return;

    const mergePort = makeProductionChangesetMergePort({
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === PARENT_WS
              ? Option.some(parentWs)
              : id === CHILD_WS
                ? Option.some(childWs)
                : Option.none(),
          ),
      },
      sql: mockSql,
    });

    const outcome = await Effect.runPromise(
      fakeTx.transact(
        mergePort.applyChangeset({
          childWorkspaceId: CHILD_WS,
          parentWorkspaceId: PARENT_WS,
          changeset,
        }),
      ),
    );
    expect(outcome._tag).toBe("Merged");
    expect(readFileSync(join(repoDir, "src", "app.ts"), "utf8")).toBe(
      "export const a = 42;\n",
    );

    const persisted = JSON.parse(storedBoundaryJson) as {
      isolationRoot?: { baseCommitSha?: string };
    };
    const newHeadSha = git(childWorktree, ["rev-parse", "HEAD"]);
    expect(newHeadSha).not.toBe(baseSha);
    expect(persisted.isolationRoot?.baseCommitSha).toBe(newHeadSha);
  });
});
