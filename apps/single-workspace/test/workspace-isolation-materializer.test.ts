import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, WorkspaceId, workspaceIsolationTreePath } from "@arbor/domain";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeProductionWorkspaceIsolationMaterializer } from "../src/sandbox/workspace-isolation-materializer.js";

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
  it("materializes an isolated snapshot copy for a git repository preserving .git and .venv without mutating parent", async () => {
    const repoDir = makeTemp("arbor-iso-git-");
    const dataDir = makeTemp("arbor-iso-data-");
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
    writeFileSync(join(repoDir, ".gitignore"), ".venv/\n");
    writeFileSync(join(repoDir, "app.py"), "VALUE = 1\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    mkdirSync(join(repoDir, ".venv", "bin"), { recursive: true });
    symlinkSync("/usr/bin/python3", join(repoDir, ".venv", "bin", "python"));

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const root = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId,
        parentRootPath: repoDir,
        expectedTreePath,
      }),
    );

    expect(root._tag).toBe("IsolatedSnapshotCopy");
    if (root._tag === "IsolatedSnapshotCopy") {
      expect(root.copyPath).toBe(expectedTreePath);
      expect(root.baseSnapshotDigest).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(readFileSync(join(expectedTreePath, "app.py"), "utf8")).toBe(
      "VALUE = 1\n",
    );
    expect(existsSync(join(expectedTreePath, ".venv", "bin", "python"))).toBe(
      true,
    );

    // Editing child snapshot does not mutate parent repo, and git diff works
    writeFileSync(join(expectedTreePath, "app.py"), "VALUE = 2\n");
    expect(readFileSync(join(repoDir, "app.py"), "utf8")).toBe("VALUE = 1\n");
    const childDiff = execFileSync("git", ["-C", expectedTreePath, "diff"], {
      encoding: "utf8",
    });
    expect(childDiff).toContain("VALUE = 2");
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
});
