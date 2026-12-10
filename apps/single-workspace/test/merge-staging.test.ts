import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  disposeStagedMerge,
  inspectStagedMerge,
  promoteStagedMerge,
  stageThreeWayMergeConflict,
} from "../src/sandbox/merge-staging.js";
import {
  hasConflictMarkers,
  mergeThreeWayTextWithConflicts,
} from "../src/sandbox/text-diff-merge.js";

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

describe("B2-1: 3-way conflict rendering & isolated merge-staging", () => {
  it("renders standard conflict markers on overlapping edits while cleanly merging non-overlapping regions", () => {
    const base = "line1\nline2\nline3\nline4\nline5\n";
    const parent = "line1-parent\nline2\nline3-parent\nline4\nline5\n";
    const child = "line1\nline2\nline3-child\nline4\nline5-child\n";

    const res = mergeThreeWayTextWithConflicts(base, parent, child);
    expect(res._tag).toBe("Conflict");
    if (res._tag === "Conflict") {
      expect(res.conflictCount).toBe(1);
      expect(hasConflictMarkers(res.markedText)).toBe(true);
      expect(res.markedText).toContain("line1-parent");
      expect(res.markedText).toContain("line5-child");
      expect(res.markedText).toContain(
        "<<<<<<< parent\nline3-parent\n=======\nline3-child\n>>>>>>> child",
      );
    }
  });

  it("stages conflicts without mutating parent, rejects promotion with markers, and promotes cleanly once resolved", () => {
    const baseDir = makeTemp("arbor-merge-base-");
    const parentDir = makeTemp("arbor-merge-parent-");
    const childDir = makeTemp("arbor-merge-child-");
    const stagingRoot = join(makeTemp("arbor-merge-stage-"), "staged");

    mkdirSync(join(baseDir, "src"), { recursive: true });
    mkdirSync(join(parentDir, "src"), { recursive: true });
    mkdirSync(join(childDir, "src"), { recursive: true });

    writeFileSync(join(baseDir, "src/core.py"), "def f():\n    return 0\n");
    writeFileSync(join(parentDir, "src/core.py"), "def f():\n    return 1\n");
    writeFileSync(join(childDir, "src/core.py"), "def f():\n    return 2\n");
    writeFileSync(join(baseDir, "src/clean.py"), "a = 1\n");
    writeFileSync(join(parentDir, "src/clean.py"), "a = 1\n");
    writeFileSync(join(childDir, "src/clean.py"), "a = 2\n");

    const staged = stageThreeWayMergeConflict({
      stagingRoot,
      baseDir,
      parentDir,
      childDir,
      changedPaths: ["src/core.py", "src/clean.py"],
    });

    expect(staged.cleanMergedPaths).toEqual(["src/clean.py"]);
    expect(staged.conflictedFiles.map((f) => f.path)).toEqual(["src/core.py"]);
    const beforeInspect = inspectStagedMerge(stagingRoot);
    expect(beforeInspect.staged).toBe(true);
    expect(beforeInspect.unresolvedPaths).toEqual(["src/core.py"]);
    // Parent working tree untouched!
    expect(readFileSync(join(parentDir, "src/core.py"), "utf8")).toBe(
      "def f():\n    return 1\n",
    );
    expect(readFileSync(join(parentDir, "src/clean.py"), "utf8")).toBe(
      "a = 1\n",
    );

    // Promotion fails closed while markers remain
    const rejected = promoteStagedMerge({
      stagingRoot,
      parentDir,
      targetPaths: staged.targetPaths,
    });
    expect(rejected._tag).toBe("Rejected");

    // Resolve conflict markers in stagingRoot and promote
    writeFileSync(
      join(stagingRoot, "src/core.py"),
      "def f():\n    return 1 + 2\n",
    );
    const promoted = promoteStagedMerge({
      stagingRoot,
      parentDir,
      targetPaths: staged.targetPaths,
    });
    expect(promoted._tag).toBe("Promoted");
    expect(readFileSync(join(parentDir, "src/core.py"), "utf8")).toBe(
      "def f():\n    return 1 + 2\n",
    );
    expect(readFileSync(join(parentDir, "src/clean.py"), "utf8")).toBe(
      "a = 2\n",
    );

    disposeStagedMerge(stagingRoot);
    expect(inspectStagedMerge(stagingRoot).staged).toBe(false);
  });
});
