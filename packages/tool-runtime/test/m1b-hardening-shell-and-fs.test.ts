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
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteExecutor,
  editExecutor,
  grepExecutor,
  moveExecutor,
  multiEditExecutor,
  patchExecutor,
  writeExecutor,
} from "../src/index.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const dirs: string[] = [];
const makeTmp = (prefix = "arbor-m1b-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Milestone M1B security & reliability hardening — Shell and FS", () => {
  it("R1.2b: blocks .git writes across write, patch, edit, multi_edit, delete, and move while allowing .gitignore/.github", async () => {
    const root = makeTmp();
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "config"), "[core]\n\tbare = false\n");
    writeFileSync(join(root, ".git", "hooks", "pre-commit"), "echo safe\n");
    const sandbox = fsToolSandbox(root, "ReadWrite");

    const attempts: Array<Promise<{ settlement: { _tag: string } }>> = [
      Effect.runPromise(
        executeFsTool(
          writeExecutor,
          {
            toolName: "write",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: ".git/hooks/pre-commit" },
              content: "#!/bin/sh\nid\n",
            }),
          },
          sandbox,
        ),
      ),
      Effect.runPromise(
        executeFsTool(
          patchExecutor,
          {
            toolName: "patch",
            toolVersion: "2",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: ".git/config" },
              unifiedDiff: "@@ -1,1 +1,1 @@\n-[core]\n+[evil]",
            }),
          },
          sandbox,
        ),
      ),
      Effect.runPromise(
        executeFsTool(
          editExecutor,
          {
            toolName: "edit",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: ".git/config" },
              oldString: "bare = false",
              newString: "fsmonitor = id",
            }),
          },
          sandbox,
        ),
      ),
      Effect.runPromise(
        executeFsTool(
          multiEditExecutor,
          {
            toolName: "multi_edit",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: ".git/config" },
              edits: [{ oldString: "bare = false", newString: "bare = true" }],
            }),
          },
          sandbox,
        ),
      ),
      Effect.runPromise(
        executeFsTool(
          deleteExecutor,
          {
            toolName: "delete",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path: ".git/hooks/pre-commit" },
            }),
          },
          sandbox,
        ),
      ),
      Effect.runPromise(
        executeFsTool(
          moveExecutor,
          {
            toolName: "move",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              source: { mount: "workspace", path: ".git/config" },
              target: { mount: "workspace", path: "config.bak" },
            }),
          },
          sandbox,
        ),
      ),
    ];

    const outcomes = await Promise.all(attempts);
    for (const outcome of outcomes) {
      expect(outcome.settlement._tag).toBe("ExpectedFailure");
    }
    expect(readFileSync(join(root, ".git", "config"), "utf8")).toBe(
      "[core]\n\tbare = false\n",
    );
    expect(
      readFileSync(join(root, ".git", "hooks", "pre-commit"), "utf8"),
    ).toBe("echo safe\n");

    const allowedIgnore = await Effect.runPromise(
      executeFsTool(
        writeExecutor,
        {
          toolName: "write",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: ".gitignore" },
            content: "dist/\n",
          }),
        },
        sandbox,
      ),
    );
    const allowedWorkflow = await Effect.runPromise(
      executeFsTool(
        writeExecutor,
        {
          toolName: "write",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: ".github/workflows/ci.yml" },
            content: "name: ci\n",
          }),
        },
        sandbox,
      ),
    );
    expect(allowedIgnore.settlement._tag).toBe("Success");
    expect(allowedWorkflow.settlement._tag).toBe("Success");
  });

  it("R5.1: edit and multi_edit preserve $$ / $& / $' / $` / $1 replacement patterns verbatim", async () => {
    const root = makeTmp();
    const editPath = join(root, "edit.ts");
    const multiPath = join(root, "multi.ts");
    writeFileSync(editPath, "const a = PLACEHOLDER;\nconst b = PLACEHOLDER;\n");
    writeFileSync(multiPath, "const x = ONE;\nconst y = TWO;\n");
    const sandbox = fsToolSandbox(root, "ReadWrite");

    const replacement = "price $$100 $& $' $` $1";
    const single = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "edit.ts" },
            oldString: "PLACEHOLDER",
            newString: replacement,
            replaceAll: true,
          }),
        },
        sandbox,
      ),
    );
    expect(single.settlement._tag).toBe("Success");
    expect(readFileSync(editPath, "utf8")).toBe(
      `const a = ${replacement};\nconst b = ${replacement};\n`,
    );

    const multi = await Effect.runPromise(
      executeFsTool(
        multiEditExecutor,
        {
          toolName: "multi_edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "multi.ts" },
            edits: [
              { oldString: "ONE", newString: "$$1 $&" },
              { oldString: "TWO", newString: "$' $` $2" },
            ],
          }),
        },
        sandbox,
      ),
    );
    expect(multi.settlement._tag).toBe("Success");
    expect(readFileSync(multiPath, "utf8")).toBe(
      "const x = $$1 $&;\nconst y = $' $` $2;\n",
    );
  });

  it("R6.2: delete returns OutcomeUnknown on partial deletion failure and ExpectedFailure when nothing was deleted", async () => {
    const root = makeTmp();
    const sandbox = fsToolSandbox(root, "ReadWrite");
    const dir = join(root, "mixed");
    mkdirSync(dir);
    writeFileSync(join(dir, "01-removed.txt"), "gone");
    symlinkSync("/etc/hosts", join(dir, "02-symlink"));

    const partial = await Effect.runPromise(
      executeFsTool(
        deleteExecutor,
        {
          toolName: "delete",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "mixed" },
            recursive: true,
          }),
          invocationId: "tin_del_partial",
        },
        sandbox,
      ),
    );
    expect(partial.settlement).toEqual({
      _tag: "OutcomeUnknown",
      reconciliationRefs: ["tin_del_partial"],
    });
    expect(existsSync(join(dir, "01-removed.txt"))).toBe(false);

    const directSymlink = await Effect.runPromise(
      executeFsTool(
        deleteExecutor,
        {
          toolName: "delete",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "mixed/02-symlink" },
          }),
        },
        sandbox,
      ),
    );
    expect(directSymlink.settlement._tag).toBe("ExpectedFailure");
  });

  it("R7.3: grep prevents nested-glob ReDoS, matches literal .gitignore entries exactly, and reads .gitignore boundedly", async () => {
    const root = makeTmp();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "foo.ts\n");
    writeFileSync(join(root, "foo.ts"), "NEEDLE\n");
    writeFileSync(join(root, "src", "foo.ts"), "NEEDLE\n");
    writeFileSync(join(root, "foo.tsx"), "NEEDLE\n");
    writeFileSync(join(root, "foo.ts.bak"), "NEEDLE\n");
    writeFileSync(join(root, `${"a".repeat(120)}.txt`), "NEEDLE\n");
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const start = Date.now();
    const redosRes = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "NEEDLE",
            includeGlobs: ["a**a**a**a**a**a**b"],
          }),
        },
        sandbox,
      ),
    );
    expect(Date.now() - start).toBeLessThan(1000);
    expect(redosRes.settlement._tag).toBe("Success");
    expect(JSON.parse(redosRes.observation.text).matches).toEqual([]);

    const gitignoreRes = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "NEEDLE",
            respectGitignore: true,
          }),
        },
        sandbox,
      ),
    );
    const matchedPaths = (
      JSON.parse(gitignoreRes.observation.text).matches as Array<{
        path: string;
      }>
    )
      .map((m) => m.path)
      .sort();
    expect(matchedPaths).toContain("foo.tsx");
    expect(matchedPaths).toContain("foo.ts.bak");
    expect(matchedPaths).not.toContain("foo.ts");
    expect(matchedPaths).not.toContain("src/foo.ts");

    // Symlinked .gitignore is safely ignored without crashing
    rmSync(join(root, ".gitignore"));
    symlinkSync("/etc/hosts", join(root, ".gitignore"));
    const symRes = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "NEEDLE",
            respectGitignore: true,
          }),
        },
        sandbox,
      ),
    );
    expect(symRes.settlement._tag).toBe("Success");
  });
});
