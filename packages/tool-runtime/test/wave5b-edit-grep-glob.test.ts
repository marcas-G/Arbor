import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  editExecutor,
  globExecutor,
  grepExecutor,
  multiEditExecutor,
} from "../src/index.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-wave5b-tools-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 5B — edit/multi_edit tolerances & diagnostics, grep & glob upgrades", () => {
  it("applies edit via safe trailing-whitespace-normalized fallback when exact match fails", async () => {
    const root = makeTempDir();
    writeFileSync(
      join(root, "sample.ts"),
      "export function greet() {   \n  const x = 1;   \n  return x;\n}\n",
      "utf8",
    );
    const sandbox = fsToolSandbox(root, "ReadWrite");
    const res = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "sample.ts" },
            oldString: "export function greet() {\n  const x = 1;\n  return x;",
            newString:
              "export function greet() {\n  const x = 42;\n  return x;",
          }),
        },
        sandbox,
      ),
    );
    expect(res.settlement._tag).toBe("Success");
    const payload = JSON.parse(res.observation.text) as Record<string, unknown>;
    expect(payload.replaced).toBe(true);
    expect(payload.matchMode).toBe("trailing-whitespace-normalized");
    expect(readFileSync(join(root, "sample.ts"), "utf8")).toContain(
      "const x = 42;",
    );
  });

  it("reports line numbers on ambiguous edit and nearest candidate on not-found for edit and multi_edit", async () => {
    const root = makeTempDir();
    writeFileSync(
      join(root, "diag.ts"),
      [
        "const a = 1;",
        "const target = 'dup';",
        "const b = 2;",
        "const c = 3;",
        "const target = 'dup';",
        "export function uniqueAnchor(value: number) {",
        "  return value + 1;",
        "}",
      ].join("\n"),
      "utf8",
    );
    const sandbox = fsToolSandbox(root, "ReadWrite");

    const ambiguousRes = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "diag.ts" },
            oldString: "const target = 'dup';",
            newString: "const target = 'fixed';",
          }),
        },
        sandbox,
      ),
    );
    expect(ambiguousRes.settlement._tag).toBe("ExpectedFailure");
    expect(ambiguousRes.observation.text).toContain("at lines 2, 5");

    const notFoundRes = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "diag.ts" },
            oldString:
              "export function uniqueAnchor(value: number) {\n  return value + 999;\n}",
            newString: "noop",
          }),
        },
        sandbox,
      ),
    );
    expect(notFoundRes.settlement._tag).toBe("ExpectedFailure");
    expect(notFoundRes.observation.text).toContain(
      "nearest candidate around line 6",
    );

    const multiNotFound = await Effect.runPromise(
      executeFsTool(
        multiEditExecutor,
        {
          toolName: "multi_edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "diag.ts" },
            edits: [
              {
                oldString:
                  "export function uniqueAnchor(value: number) {\n  return value + 2;\n}",
                newString: "noop",
              },
            ],
          }),
        },
        sandbox,
      ),
    );
    expect(multiNotFound.settlement._tag).toBe("ExpectedFailure");
    expect(multiNotFound.observation.text).toContain(
      "nearest candidate around line 6",
    );
  });

  it("supports grep excludeGlobs, fixedStrings, outputMode=files_with_matches, and outputMode=count", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "gen"), { recursive: true });
    writeFileSync(
      join(root, "src", "a.ts"),
      "foo.bar(a[0])\nother\nfoo.bar(a[0])\n",
      "utf8",
    );
    writeFileSync(
      join(root, "src", "b.ts"),
      "fooXbarXaX0X\nfoo.bar(a[0])\n",
      "utf8",
    );
    writeFileSync(join(root, "gen", "c.ts"), "foo.bar(a[0])\n", "utf8");
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const filesRes = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "foo.bar(a[0])",
            fixedStrings: true,
            excludeGlobs: ["gen/**"],
            outputMode: "files_with_matches",
          }),
        },
        sandbox,
      ),
    );
    expect(filesRes.settlement._tag).toBe("Success");
    const filesJson = JSON.parse(filesRes.observation.text) as {
      matches: string[];
    };
    expect(filesJson.matches.sort()).toEqual(["src/a.ts", "src/b.ts"]);

    const countRes = await Effect.runPromise(
      executeFsTool(
        grepExecutor,
        {
          toolName: "grep",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            query: "foo.bar(a[0])",
            fixedStrings: true,
            excludeGlobs: ["gen/**"],
            outputMode: "count",
          }),
        },
        sandbox,
      ),
    );
    expect(countRes.settlement._tag).toBe("Success");
    const countJson = JSON.parse(countRes.observation.text) as {
      matches: Array<{ path: string; count: number }>;
    };
    const byPath = new Map(countJson.matches.map((m) => [m.path, m.count]));
    expect(byPath.get("src/a.ts")).toBe(2);
    expect(byPath.get("src/b.ts")).toBe(1);
    expect(byPath.has("gen/c.ts")).toBe(false);
  });

  it("supports glob excludeGlobs, respectGitignore, and sortBy=mtime", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "ignored.ts\n", "utf8");
    writeFileSync(join(root, "old.ts"), "old", "utf8");
    writeFileSync(join(root, "newer.ts"), "new", "utf8");
    writeFileSync(join(root, "ignored.ts"), "ign", "utf8");
    writeFileSync(join(root, "sub", "skip.test.ts"), "test", "utf8");
    utimesSync(
      join(root, "old.ts"),
      new Date(1_700_000_000_000),
      new Date(1_700_000_000_000),
    );
    utimesSync(
      join(root, "newer.ts"),
      new Date(1_710_000_000_000),
      new Date(1_710_000_000_000),
    );
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const res = await Effect.runPromise(
      executeFsTool(
        globExecutor,
        {
          toolName: "glob",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "." },
            pattern: "**/*.ts",
            respectGitignore: true,
            excludeGlobs: ["**/*.test.ts"],
            sortBy: "mtime",
          }),
        },
        sandbox,
      ),
    );
    expect(res.settlement._tag).toBe("Success");
    const json = JSON.parse(res.observation.text) as { matches: string[] };
    expect(json.matches).toEqual(["newer.ts", "old.ts"]);
  });
});
