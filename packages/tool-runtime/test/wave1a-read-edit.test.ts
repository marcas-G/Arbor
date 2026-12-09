import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_TOOLS,
  editExecutor,
  multiEditExecutor,
  readExecutor,
} from "../src/index.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "arbor-wave1a-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 1A — read startLine/endLine & edit diagnostic + diffPreview", () => {
  it("exposes startLine/endLine on read@2 schema and slices by 1-based inclusive line range", async () => {
    const readDef = BUILTIN_TOOLS.find((tool) => tool.name === "read");
    expect(readDef).toBeDefined();
    const schema = JSON.parse(readDef?.inputSchemaJson ?? "{}") as {
      properties?: Record<string, unknown>;
    };
    expect(schema.properties?.startLine).toEqual({
      type: "integer",
      minimum: 1,
    });
    expect(schema.properties?.endLine).toEqual({
      type: "integer",
      minimum: 1,
    });

    const root = makeTempDir();
    const fileLines = Array.from({ length: 12 }, (_, idx) => `line-${idx + 1}`);
    writeFileSync(join(root, "sample.txt"), fileLines.join("\n"), "utf8");
    const sandbox = fsToolSandbox(root, "ReadOnly");

    const mid = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "sample.txt" },
            startLine: 4,
            endLine: 7,
          }),
        },
        sandbox,
      ),
    );
    expect(mid.settlement._tag).toBe("Success");
    const midJson = JSON.parse(mid.observation.text) as Record<string, unknown>;
    expect(midJson.text).toBeUndefined();
    expect(midJson.numberedText).toBe(
      "4: line-4\n5: line-5\n6: line-6\n7: line-7",
    );
    expect(midJson.startLine).toBe(4);
    expect(midJson.endLine).toBe(7);
    expect(midJson.totalLines).toBe(12);
    expect(midJson.truncated).toBe(true);
    expect(midJson.nextLine).toBe(8);
    expect(String(midJson.paginationHint)).toContain("startLine=8");

    const tail = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "sample.txt" },
            startLine: 10,
          }),
        },
        sandbox,
      ),
    );
    const tailJson = JSON.parse(tail.observation.text) as Record<
      string,
      unknown
    >;
    expect(tailJson.text).toBeUndefined();
    expect(tailJson.numberedText).toBe("10: line-10\n11: line-11\n12: line-12");
    expect(tailJson.startLine).toBe(10);
    expect(tailJson.endLine).toBe(12);
    expect(tailJson.truncated).toBe(false);
    expect(tailJson.nextLine).toBeUndefined();

    const oob = await Effect.runPromise(
      executeFsTool(
        readExecutor,
        {
          toolName: "read",
          toolVersion: "2",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "sample.txt" },
            startLine: 99,
            endLine: 110,
          }),
        },
        sandbox,
      ),
    );
    const oobJson = JSON.parse(oob.observation.text) as Record<string, unknown>;
    expect(oobJson.text).toBeUndefined();
    expect(oobJson.numberedText).toBe("");
    expect(oobJson.truncated).toBe(false);
    expect(oobJson.totalLines).toBe(12);
  });

  it("distinguishes not-found vs ambiguous match counts and emits unified diffPreview on edit & multi_edit", async () => {
    const root = makeTempDir();
    writeFileSync(
      join(root, "code.ts"),
      ["const a = 1;", "const b = 2;", "const a = 1;", "const d = 4;"].join(
        "\n",
      ),
      "utf8",
    );
    const sandbox = fsToolSandbox(root, "ReadWrite");

    const notFound = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "code.ts" },
            oldString: "const z = 99;",
            newString: "const z = 100;",
          }),
        },
        sandbox,
      ),
    );
    expect(notFound.settlement._tag).toBe("ExpectedFailure");
    expect(notFound.observation.text).toContain("not found");

    const ambiguous = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "code.ts" },
            oldString: "const a = 1;",
            newString: "const a = 10;",
          }),
        },
        sandbox,
      ),
    );
    expect(ambiguous.settlement._tag).toBe("ExpectedFailure");
    expect(ambiguous.observation.text).toContain("matched 2 times");

    const okEdit = await Effect.runPromise(
      executeFsTool(
        editExecutor,
        {
          toolName: "edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "code.ts" },
            oldString: "const b = 2;",
            newString: "const b = 20;",
          }),
        },
        sandbox,
      ),
    );
    expect(okEdit.settlement._tag).toBe("Success");
    const okJson = JSON.parse(okEdit.observation.text) as Record<
      string,
      unknown
    >;
    expect(okJson.replaced).toBe(true);
    expect(String(okJson.diffPreview)).toContain("@@");
    expect(String(okJson.diffPreview)).toContain("-const b = 2;");
    expect(String(okJson.diffPreview)).toContain("+const b = 20;");

    const okMulti = await Effect.runPromise(
      executeFsTool(
        multiEditExecutor,
        {
          toolName: "multi_edit",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "code.ts" },
            edits: [
              { oldString: "const b = 20;", newString: "const b = 21;" },
              { oldString: "const d = 4;", newString: "const d = 40;" },
            ],
          }),
        },
        sandbox,
      ),
    );
    expect(okMulti.settlement._tag).toBe("Success");
    const multiJson = JSON.parse(okMulti.observation.text) as Record<
      string,
      unknown
    >;
    expect(multiJson.applied).toBe(true);
    expect(String(multiJson.diffPreview)).toContain("-const b = 20;");
    expect(String(multiJson.diffPreview)).toContain("+const b = 21;");
    expect(String(multiJson.diffPreview)).toContain("-const d = 4;");
    expect(String(multiJson.diffPreview)).toContain("+const d = 40;");
  });
});
