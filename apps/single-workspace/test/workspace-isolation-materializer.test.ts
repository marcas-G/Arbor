import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createWorkspace,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  WorkspaceId,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeIsolatedWorkspaceChangeset,
  makeProductionChangesetMergePort,
  makeProductionChildBaselineSynchronizer,
  makeProductionWorkspaceIsolationCleaner,
  makeProductionWorkspaceIsolationMaterializer,
} from "../src/sandbox/workspace-isolation-materializer.js";

const tempDirs: string[] = [];
const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("makeProductionWorkspaceIsolationMaterializer", () => {
  it("materializes an IsolatedGitWorktree for a git repository without duplicating baseline/, computes changeset, merges 3-way, and cleans up", async () => {
    const repoDir = makeTemp("arbor-iso-git-");
    const dataDir = makeTemp("arbor-iso-data-");
    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-000000000099",
    );
    const parentId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000097",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000099",
    );
    const expectedTreePath = workspaceIsolationTreePath(dataDir, workspaceId);

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@arbor.local"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    execFileSync("git", ["config", "user.name", "Arbor Test"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    writeFileSync(join(repoDir, "app.py"), "VALUE = 1\n");
    writeFileSync(join(repoDir, "remove-me.txt"), "old\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const expectedHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const root = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId,
        parentRootPath: repoDir,
        expectedTreePath,
      }),
    );

    expect(root._tag).toBe("IsolatedGitWorktree");
    if (root._tag === "IsolatedGitWorktree") {
      expect(root.worktreePath).toBe(expectedTreePath);
      expect(root.baseCommitSha).toBe(expectedHead);
    }
    expect(existsSync(join(dirname(expectedTreePath), "baseline"))).toBe(false);
    expect(readFileSync(join(expectedTreePath, "app.py"), "utf8")).toBe(
      "VALUE = 1\n",
    );

    // Modify, add, and delete files in child worktree without mutating parent
    writeFileSync(join(expectedTreePath, "app.py"), "VALUE = 2\n");
    writeFileSync(join(expectedTreePath, "added.py"), "NEW = True\n");
    unlinkSync(join(expectedTreePath, "remove-me.txt"));
    expect(readFileSync(join(repoDir, "app.py"), "utf8")).toBe("VALUE = 1\n");

    const changeset = computeIsolatedWorkspaceChangeset({
      childTreePath: expectedTreePath,
      baseCommitSha: expectedHead,
    });
    expect(changeset.changedPaths).toEqual([
      "added.py",
      "app.py",
      "remove-me.txt",
    ]);
    expect(changeset.diffText).toContain("+VALUE = 2");
    expect(changeset.diffText).toContain("+NEW = True");

    const parentWs = createWorkspace({
      workspaceId: parentId,
      projectId,
      parentWorkspaceId: null,
      name: "root",
      responsibilityDefinition: {
        purpose: "root",
        ownedResponsibilities: ["root"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: repoDir }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: parentId,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000095",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: repoDir },
    });
    const childWs = createWorkspace({
      workspaceId,
      projectId,
      parentWorkspaceId: parentId,
      name: "child-git",
      responsibilityDefinition: {
        purpose: "child",
        ownedResponsibilities: ["child"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: expectedTreePath }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000096",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: root,
    });

    const mergePort = makeProductionChangesetMergePort({
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === parentId
              ? Option.some(parentWs)
              : id === workspaceId
                ? Option.some(childWs)
                : Option.none(),
          ),
      } as never,
    });
    const merged = await Effect.runPromise(
      mergePort
        .applyChangeset({
          childWorkspaceId: workspaceId,
          parentWorkspaceId: parentId,
          changeset: {
            baseSnapshotRef: changeset.baseSnapshotDigest,
            headSnapshotRef: changeset.headSnapshotDigest,
            changedPaths: changeset.changedPaths,
            diffBlobRef: "blob:git-diff",
            withinResponsibilityScope: true,
            outOfScopePaths: [],
          },
        })
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );
    expect(merged._tag).toBe("Merged");
    expect(readFileSync(join(repoDir, "app.py"), "utf8")).toBe("VALUE = 2\n");
    expect(readFileSync(join(repoDir, "added.py"), "utf8")).toBe(
      "NEW = True\n",
    );
    expect(existsSync(join(repoDir, "remove-me.txt"))).toBe(false);

    // Clean up worktree cleanly
    const cleaner = makeProductionWorkspaceIsolationCleaner();
    await Effect.runPromise(
      cleaner.cleanup({ dataDir, workspaceId, isolationRoot: root }),
    );
    expect(existsSync(expectedTreePath)).toBe(false);
    const worktreeList = execFileSync("git", ["worktree", "list"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    expect(worktreeList).not.toContain(expectedTreePath);
  });

  it("enforces maxSnapshotFiles and maxSnapshotBytes budgets and cleans up partial directory on abort", async () => {
    const srcDir = makeTemp("arbor-iso-budget-");
    const dataDir = makeTemp("arbor-iso-budget-data-");
    const wsFiles = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000081",
    );
    const wsBytes = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000082",
    );
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(srcDir, `f${i}.txt`), "x".repeat(200));
    }

    const fileBudgetTree = workspaceIsolationTreePath(dataDir, wsFiles);
    const fileResult = await Effect.runPromise(
      Effect.match(
        makeProductionWorkspaceIsolationMaterializer({
          maxSnapshotFiles: 3,
        }).materialize({
          dataDir,
          workspaceId: wsFiles,
          parentRootPath: srcDir,
          expectedTreePath: fileBudgetTree,
        }),
        {
          onFailure: (error) => ({ _tag: "Failed" as const, error }),
          onSuccess: (value) => ({ _tag: "Ok" as const, value }),
        },
      ),
    );
    expect(fileResult._tag).toBe("Failed");
    if (fileResult._tag === "Failed") {
      expect(fileResult.error._tag).toBe(
        "WorkspaceIsolationMaterializationFailed",
      );
      expect(fileResult.error.reason).toContain("file budget");
    }
    expect(existsSync(dirname(fileBudgetTree))).toBe(false);

    const byteBudgetTree = workspaceIsolationTreePath(dataDir, wsBytes);
    const byteResult = await Effect.runPromise(
      Effect.match(
        makeProductionWorkspaceIsolationMaterializer({
          maxSnapshotBytes: 500,
        }).materialize({
          dataDir,
          workspaceId: wsBytes,
          parentRootPath: srcDir,
          expectedTreePath: byteBudgetTree,
        }),
        {
          onFailure: (error) => ({ _tag: "Failed" as const, error }),
          onSuccess: (value) => ({ _tag: "Ok" as const, value }),
        },
      ),
    );
    expect(byteResult._tag).toBe("Failed");
    if (byteResult._tag === "Failed") {
      expect(byteResult.error._tag).toBe(
        "WorkspaceIsolationMaterializationFailed",
      );
      expect(byteResult.error.reason).toContain("size budget");
    }
    expect(existsSync(dirname(byteBudgetTree))).toBe(false);
  });

  it("refuses dangerous host roots (homedir, /, /tmp) during materialization", async () => {
    const dataDir = makeTemp("arbor-iso-guard-data-");
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000083",
    );
    const expectedTreePath = workspaceIsolationTreePath(dataDir, workspaceId);
    const materializer = makeProductionWorkspaceIsolationMaterializer();

    for (const dangerousRoot of [homedir(), "/", "/tmp"]) {
      const result = await Effect.runPromise(
        Effect.match(
          materializer.materialize({
            dataDir,
            workspaceId,
            parentRootPath: dangerousRoot,
            expectedTreePath,
          }),
          {
            onFailure: (error) => ({ _tag: "Failed" as const, error }),
            onSuccess: (value) => ({ _tag: "Ok" as const, value }),
          },
        ),
      );
      expect(result._tag).toBe("Failed");
      if (result._tag === "Failed") {
        expect(result.error._tag).toBe(
          "WorkspaceIsolationMaterializationFailed",
        );
        expect(result.error.reason).toContain("dangerous root");
      }
      expect(existsSync(expectedTreePath)).toBe(false);
    }
  });

  it("materializes an IsolatedSnapshotCopy for a non-git directory", async () => {
    const srcDir = makeTemp("arbor-iso-nongit-");
    const dataDir = makeTemp("arbor-iso-data-");
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000098",
    );
    const expectedTreePath = workspaceIsolationTreePath(dataDir, workspaceId);
    writeFileSync(join(srcDir, "hello.txt"), "world\n");

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const root = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId,
        parentRootPath: srcDir,
        expectedTreePath,
      }),
    );

    expect(root._tag).toBe("IsolatedSnapshotCopy");
    if (root._tag === "IsolatedSnapshotCopy") {
      expect(root.copyPath).toBe(expectedTreePath);
      expect(root.baseSnapshotDigest).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(readFileSync(join(expectedTreePath, "hello.txt"), "utf8")).toBe(
      "world\n",
    );
  });

  it("computes ChangesetDeliverable diff & scope, merges cleanly into Parent, detects 3-way conflicts, and syncs Parent updates on subsequent Work", async () => {
    const parentDir = makeTemp("arbor-parent-merge-");
    const dataDir = makeTemp("arbor-data-merge-");
    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-000000000090",
    );
    const parentId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000091",
    );
    const childId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000092",
    );
    const childTreePath = workspaceIsolationTreePath(dataDir, childId);

    mkdirSync(join(parentDir, "src", "auth"), { recursive: true });
    mkdirSync(join(parentDir, "src", "billing"), { recursive: true });
    writeFileSync(
      join(parentDir, "src", "auth", "login.ts"),
      "export const v = 1;\n",
    );
    writeFileSync(
      join(parentDir, "src", "billing", "pay.ts"),
      "export const pay = 1;\n",
    );
    writeFileSync(join(parentDir, "package.json"), '{"name":"demo"}\n');

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const childRoot = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: childId,
        parentRootPath: parentDir,
        expectedTreePath: childTreePath,
      }),
    );

    // Child modifies src/auth/login.ts and adds src/auth/token.ts (in scope)
    writeFileSync(
      join(childTreePath, "src", "auth", "login.ts"),
      "export const v = 2;\n",
    );
    writeFileSync(
      join(childTreePath, "src", "auth", "token.ts"),
      "export const token = true;\n",
    );

    const computedInScope = computeIsolatedWorkspaceChangeset({
      childTreePath,
      scope: { allowedWriteGlobs: ["src/auth/**"] },
    });
    expect(computedInScope.changedPaths).toEqual([
      "src/auth/login.ts",
      "src/auth/token.ts",
    ]);
    expect(computedInScope.withinResponsibilityScope).toBe(true);
    expect(computedInScope.outOfScopePaths).toEqual([]);
    expect(computedInScope.diffText).toContain("--- a/src/auth/login.ts");
    expect(computedInScope.diffText).toContain("+export const v = 2;");

    // Out-of-scope check if child also touches package.json
    writeFileSync(join(childTreePath, "package.json"), '{"name":"tampered"}\n');
    const computedOutOfScope = computeIsolatedWorkspaceChangeset({
      childTreePath,
      scope: { allowedWriteGlobs: ["src/auth/**"] },
    });
    expect(computedOutOfScope.withinResponsibilityScope).toBe(false);
    expect(computedOutOfScope.outOfScopePaths).toEqual(["package.json"]);
    // Revert out-of-scope edit before merging valid in-scope deliverable
    writeFileSync(join(childTreePath, "package.json"), '{"name":"demo"}\n');

    const parentWorkspace = createWorkspace({
      workspaceId: parentId,
      projectId,
      parentWorkspaceId: null,
      name: "root",
      responsibilityDefinition: {
        purpose: "root",
        ownedResponsibilities: ["root"],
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
        workspaceId: parentId,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000093",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: parentDir },
    });
    const childWorkspace = createWorkspace({
      workspaceId: childId,
      projectId,
      parentWorkspaceId: parentId,
      name: "child-auth",
      responsibilityDefinition: {
        purpose: "auth",
        ownedResponsibilities: ["auth"],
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
        workspaceId: childId,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000094",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: childRoot,
      responsibilityScope: { allowedWriteGlobs: ["src/auth/**"] },
    });

    const mergePort = makeProductionChangesetMergePort({
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === parentId
              ? Option.some(parentWorkspace)
              : id === childId
                ? Option.some(childWorkspace)
                : Option.none(),
          ),
      } as never,
    });

    const merged = await Effect.runPromise(
      mergePort
        .applyChangeset({
          childWorkspaceId: childId,
          parentWorkspaceId: parentId,
          changeset: {
            baseSnapshotRef: computedInScope.baseSnapshotDigest,
            headSnapshotRef: computedInScope.headSnapshotDigest,
            changedPaths: computedInScope.changedPaths,
            diffBlobRef: "blob:diff",
            withinResponsibilityScope: true,
            outOfScopePaths: [],
          },
        })
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );
    expect(merged._tag).toBe("Merged");
    expect(
      readFileSync(join(parentDir, "src", "auth", "login.ts"), "utf8"),
    ).toBe("export const v = 2;\n");
    expect(
      readFileSync(join(parentDir, "src", "auth", "token.ts"), "utf8"),
    ).toBe("export const token = true;\n");

    // Sibling B updates src/billing/pay.ts in Parent; syncing Child A brings in Sibling B's change
    writeFileSync(
      join(parentDir, "src", "billing", "pay.ts"),
      "export const pay = 99;\n",
    );
    const synchronizer = makeProductionChildBaselineSynchronizer();
    await Effect.runPromise(
      synchronizer.syncFromParent({
        workspaceId: childId,
        parentRootPath: parentDir,
        childTreePath,
      }),
    );
    expect(
      readFileSync(join(childTreePath, "src", "billing", "pay.ts"), "utf8"),
    ).toBe("export const pay = 99;\n");

    // 3-way conflict check: Parent edits src/auth/login.ts while Child A also edits src/auth/login.ts differently
    writeFileSync(
      join(parentDir, "src", "auth", "login.ts"),
      "export const v = 300;\n",
    );
    writeFileSync(
      join(childTreePath, "src", "auth", "login.ts"),
      "export const v = 400;\n",
    );
    const conflictingChangeset = computeIsolatedWorkspaceChangeset({
      childTreePath,
      scope: { allowedWriteGlobs: ["src/auth/**"] },
    });
    const conflictOutcome = await Effect.runPromise(
      mergePort
        .applyChangeset({
          childWorkspaceId: childId,
          parentWorkspaceId: parentId,
          changeset: {
            baseSnapshotRef: conflictingChangeset.baseSnapshotDigest,
            headSnapshotRef: conflictingChangeset.headSnapshotDigest,
            changedPaths: conflictingChangeset.changedPaths,
            diffBlobRef: "blob:diff2",
            withinResponsibilityScope: true,
            outOfScopePaths: [],
          },
        })
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );
    expect(conflictOutcome).toEqual({
      _tag: "Conflict",
      reason: expect.stringContaining("Parent"),
      conflictedPaths: ["src/auth/login.ts"],
    });
    // Parent file remains untouched on conflict!
    expect(
      readFileSync(join(parentDir, "src", "auth", "login.ts"), "utf8"),
    ).toBe("export const v = 300;\n");
  });
});
