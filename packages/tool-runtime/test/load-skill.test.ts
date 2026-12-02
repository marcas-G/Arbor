import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_TOOLS,
  LOAD_SKILL_DEFINITION,
  makeLoadSkillExecutor,
} from "../src/index.js";

describe("Batch 1 (#209): load_skill@1 built-in read-only tool", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-load-skill-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers load_skill@1 as a ReadOnly fs:read builtin tool", () => {
    const def = BUILTIN_TOOLS.find((t) => t.name === "load_skill");
    expect(def).toEqual(LOAD_SKILL_DEFINITION);
    expect(def?.sideEffectSemantics).toBe("ReadOnly");
    expect(def?.capabilityMetadata).toEqual(["fs:read"]);
  });

  it("loads SKILL.md body & reference files from workspace .arbor/skills and rejects path traversal", async () => {
    const root = makeTmp();
    const skillDir = join(root, ".arbor", "skills", "grill-me");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: Grill Me",
        "description: Interactive design interview",
        "---",
        "",
        "Interview the user relentlessly until every decision branch is resolved.",
      ].join("\n"),
    );
    writeFileSync(join(skillDir, "references", "checklist.md"), "# Checklist");

    const executor = makeLoadSkillExecutor({ extraSkillRoots: [] });
    const sandbox = {
      rootPath: root,
      mounts: [
        {
          ref: "workspace",
          rootPath: root,
          access: "ReadOnly" as const,
        },
      ],
    } as never;

    const okRes = await Effect.runPromise(
      executor.execute({
        intent: {
          argumentsJson: JSON.stringify({ skillId: "grill-me" }),
        } as never,
        sandbox,
      } as never),
    );
    const parsed = JSON.parse(okRes.observation.text) as {
      skillId: string;
      name: string;
      description: string;
      content: string;
      references: string[];
      truncated: boolean;
    };
    expect(parsed.skillId).toBe("grill-me");
    expect(parsed.name).toBe("Grill Me");
    expect(parsed.description).toBe("Interactive design interview");
    expect(parsed.content).toContain("Interview the user relentlessly");
    expect(parsed.references).toEqual(["references/checklist.md"]);
    expect(parsed.truncated).toBe(false);

    const traversalRes = await Effect.runPromise(
      executor.execute({
        intent: {
          argumentsJson: JSON.stringify({ skillId: "../etc/passwd" }),
        } as never,
        sandbox,
      } as never),
    );
    expect(traversalRes.observation.text).toContain("invalid skillId");
  });
});
