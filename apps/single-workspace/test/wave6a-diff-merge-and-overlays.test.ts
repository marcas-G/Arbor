import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId, parse, WorkspaceId } from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { discoverReadOnlyDependencyOverlays } from "../src/sandbox/dependency-overlays.js";
import { mergeThreeWayText } from "../src/sandbox/text-diff-merge.js";
import {
  computeIsolatedWorkspaceChangeset,
  makeProductionChangesetMergePort,
  makeProductionWorkspaceIsolationMaterializer,
} from "../src/sandbox/workspace-isolation-materializer.js";

const tempDirs: string[] = [];
const makeTempDir = (prefix = "arbor-wave6a-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 6A — dependency overlays, concise unified diff, and 3-way merge", () => {
  it("discovers ancestor node_modules & .venv while skipping symlinks and non-empty target dirs", () => {
    const parentRoot = makeTempDir("arbor-w6a-parent-");
    const childRoot = makeTempDir("arbor-w6a-child-");
    mkdirSync(join(parentRoot, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(parentRoot, "node_modules", "pkg", "index.js"), "ok\n");
    mkdirSync(join(parentRoot, "packages", "web", "node_modules", "vite"), {
      recursive: true,
    });
    writeFileSync(
      join(parentRoot, "packages", "web", "node_modules", "vite", "a.js"),
      "v\n",
    );
    mkdirSync(join(parentRoot, ".venv", "bin"), { recursive: true });
    writeFileSync(join(parentRoot, ".venv", "bin", "python"), "py\n");
    mkdirSync(join(parentRoot, "packages", "web"), { recursive: true });

    // Create child directory structure with local `.venv` already populated -> should NOT shadow child's .venv.
    mkdirSync(join(childRoot, "packages", "web"), { recursive: true });
    mkdirSync(join(childRoot, ".venv", "bin"), { recursive: true });
    writeFileSync(join(childRoot, ".venv", "bin", "python"), "child-venv\n");

    const realOutside = makeTempDir("arbor-w6a-outside-");
    mkdirSync(join(parentRoot, "pkgs"), { recursive: true });
    symlinkSync(realOutside, join(parentRoot, "pkgs", "target"));

    const overlays = discoverReadOnlyDependencyOverlays({
      mountRef: "workspace",
      targetMountRoot: childRoot,
      sourceRoots: [parentRoot],
    });
    expect(overlays.map((o) => o.relativePath)).toEqual([
      "node_modules",
      "packages/web/node_modules",
    ]);
  });

  it("produces concise LCS unified diffs on isolated workspaces instead of dumping entire files", async () => {
    const dataDir = makeTempDir("arbor-w6a-data-");
    const parentRoot = makeTempDir("arbor-w6a-parent-");
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(parentRoot, "long.ts"), `${lines.join("\n")}\n`, "utf8");

    const childTreePath = join(dataDir, "workspaces", "child", "tree");
    const materializer = makeProductionWorkspaceIsolationMaterializer();
    await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: parse(WorkspaceId)(
          "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
        ),
        parentRootPath: parentRoot,
        expectedTreePath: childTreePath,
      }),
    );

    const edited = [...lines];
    edited[24] = "line 25 UPDATED";
    writeFileSync(
      join(childTreePath, "long.ts"),
      `${edited.join("\n")}\n`,
      "utf8",
    );

    const cs = computeIsolatedWorkspaceChangeset({ childTreePath });
    expect(cs.changedPaths).toEqual(["long.ts"]);
    expect(cs.diffText).toContain("-line 25");
    expect(cs.diffText).toContain("+line 25 UPDATED");
    expect(cs.diffText).not.toContain("line 1\n");
    expect(cs.diffText).not.toContain("line 40\n");
  });

  it("merges non-overlapping and convergent edits via 3-way merge and fails closed on overlapping conflicts", async () => {
    const base = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`).join(
      "\n",
    );
    const parentEdit = Array.from({ length: 20 }, (_, i) =>
      i === 1 ? "row-2-PARENT" : `row-${i + 1}`,
    ).join("\n");
    const childEdit = Array.from({ length: 20 }, (_, i) =>
      i === 17 ? "row-18-CHILD" : `row-${i + 1}`,
    ).join("\n");

    const merged = mergeThreeWayText(base, parentEdit, childEdit);
    expect(merged._tag).toBe("Merged");
    if (merged._tag === "Merged") {
      expect(merged.text).toContain("row-2-PARENT");
      expect(merged.text).toContain("row-18-CHILD");
    }

    const convergent = mergeThreeWayText(base, parentEdit, parentEdit);
    expect(convergent).toEqual({ _tag: "Merged", text: parentEdit });

    const overlappingChild = Array.from({ length: 20 }, (_, i) =>
      i === 1 ? "row-2-CHILD-CONFLICT" : `row-${i + 1}`,
    ).join("\n");
    expect(mergeThreeWayText(base, parentEdit, overlappingChild)).toEqual({
      _tag: "Conflict",
    });

    // End-to-end ChangesetMergePort check on isolated directories
    const dataDir = makeTempDir("arbor-w6a-merge-data-");
    const parentRoot = makeTempDir("arbor-w6a-merge-parent-");
    writeFileSync(join(parentRoot, "shared.txt"), `${base}\n`, "utf8");

    const childTreePath = join(dataDir, "workspaces", "child", "tree");
    const materializer = makeProductionWorkspaceIsolationMaterializer();
    await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: parse(WorkspaceId)(
          "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
        ),
        parentRootPath: parentRoot,
        expectedTreePath: childTreePath,
      }),
    );
    writeFileSync(join(parentRoot, "shared.txt"), `${parentEdit}\n`, "utf8");
    writeFileSync(join(childTreePath, "shared.txt"), `${childEdit}\n`, "utf8");

    const parentId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789a0",
    );
    const childId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-0123456789a1",
    );
    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-0123456789a0",
    );
    const makeWs = (workspaceId: WorkspaceId, treePath: string) => ({
      workspaceId,
      projectId,
      parentWorkspaceId: workspaceId === parentId ? null : parentId,
      name: workspaceId === parentId ? "Root" : "Child",
      lifecycle: "Active" as const,
      revision: 1,
      resourceBoundaryRevision: 1,
      workspacePolicyRevision: 1,
      responsibilityRevision: 1,
      isolationRoot: {
        _tag: "IsolatedSnapshotCopy" as const,
        copyPath: treePath,
        baseSnapshotDigest: "d",
      },
      resourceBoundary: { addresses: [] },
    });

    const mergePort = makeProductionChangesetMergePort({
      workspaces: {
        findById: (id) =>
          Effect.succeed(
            id === parentId
              ? Option.some(makeWs(parentId, parentRoot) as never)
              : id === childId
                ? Option.some(makeWs(childId, childTreePath) as never)
                : Option.none(),
          ),
      },
    });

    const cs = computeIsolatedWorkspaceChangeset({ childTreePath });
    const mergeOutcome = await Effect.runPromise(
      mergePort
        .applyChangeset({
          parentWorkspaceId: parentId,
          childWorkspaceId: childId,
          changeset: {
            baseSnapshotRef: cs.baseSnapshotDigest,
            headSnapshotRef: cs.headSnapshotDigest,
            changedPaths: cs.changedPaths,
            diffBlobRef: "blob:d",
            withinResponsibilityScope: true,
            outOfScopePaths: [],
          },
        })
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );
    expect(mergeOutcome).toEqual({ _tag: "Merged" });
    const finalParentText = readFileSync(
      join(parentRoot, "shared.txt"),
      "utf8",
    );
    expect(finalParentText).toContain("row-2-PARENT");
    expect(finalParentText).toContain("row-18-CHILD");
  });
});
