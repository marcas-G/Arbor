import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, responsibilityBound, WorkspaceId } from "@arbor/domain";
import { SkillRegistry } from "@arbor/ports";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildFilesystemSkillRegistryLayer,
  discoverCustomSlashCommandsFromRoots,
  discoverProjectInstructionsFromRoot,
  discoverSkillsFromRoots,
  discoverSubagentProfilesFromRoots,
} from "../src/settings/workspace-customization-loader.js";

describe("Batch 1 (#209): workspace customization loader", () => {
  const dirs: string[] = [];
  const makeTmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "arbor-custom-"));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers AGENTS.md, CLAUDE.md, and path-scoped .arbor/rules/*.md", () => {
    const root = makeTmp();
    writeFileSync(join(root, "AGENTS.md"), "# Repo Rules\nRun pnpm test.");
    writeFileSync(join(root, "CLAUDE.md"), "# Claude Notes\nUse Effect v4.");
    mkdirSync(join(root, ".arbor", "rules"), { recursive: true });
    writeFileSync(
      join(root, ".arbor", "rules", "web.md"),
      [
        "---",
        "paths:",
        "  - apps/web/**",
        "  - packages/api-contracts/**",
        "---",
        "Use Tailwind v4 utilities only.",
      ].join("\n"),
    );

    const docs = discoverProjectInstructionsFromRoot(root, { trusted: true });
    expect(docs.map((d) => d.relativePath)).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      ".arbor/rules/web.md",
    ]);
    expect(docs[2]?.sourceKind).toBe("ScopedRule");
    expect(docs[2]?.paths).toEqual([
      "apps/web/**",
      "packages/api-contracts/**",
    ]);
    expect(docs[2]?.content).toContain("Use Tailwind v4 utilities only.");
  });

  it("discovers skills with workspace precedence over global and wires SkillRegistry", async () => {
    const globalRoot = makeTmp();
    const workspaceRoot = makeTmp();
    mkdirSync(join(globalRoot, "review"), { recursive: true });
    writeFileSync(
      join(globalRoot, "review", "SKILL.md"),
      "---\nname: Global Review\ndescription: Global desc\n---\nGlobal body",
    );
    mkdirSync(join(workspaceRoot, ".arbor", "skills", "review"), {
      recursive: true,
    });
    writeFileSync(
      join(workspaceRoot, ".arbor", "skills", "review", "SKILL.md"),
      "---\nname: Workspace Review\ndescription: Workspace desc\n---\nWorkspace body",
    );
    mkdirSync(join(workspaceRoot, ".claude", "skills", "tdd"), {
      recursive: true,
    });
    writeFileSync(
      join(workspaceRoot, ".claude", "skills", "tdd", "SKILL.md"),
      "---\nname: TDD\ndescription: Write failing tests first\n---\nAlways TDD.",
    );

    const discovered = discoverSkillsFromRoots([
      { rootDir: globalRoot, scope: "global" },
      { rootDir: join(workspaceRoot, ".claude", "skills"), scope: "workspace" },
      { rootDir: join(workspaceRoot, ".arbor", "skills"), scope: "workspace" },
    ]);
    expect(discovered.map((s) => s.skillId)).toEqual(["review", "tdd"]);
    expect(discovered[0]?.name).toBe("Workspace Review");
    expect(discovered[0]?.scope).toBe("workspace");

    const wsId = parse(WorkspaceId)("ws_01936c25-e1e6-7000-8000-000000000002");
    const layer = buildFilesystemSkillRegistryLayer({
      globalSkillRoots: [globalRoot],
      resolveWorkspaceRoot: () => Effect.succeed(workspaceRoot),
      trusted: true,
    });

    const { available, loaded } = await Effect.runPromise(
      Effect.gen(function* () {
        const reg = yield* SkillRegistry;
        const avail = yield* reg.available(responsibilityBound(wsId), wsId);
        const body = yield* reg.load("review", "Body");
        return { available: avail, loaded: body };
      }).pipe(Effect.provide(layer)),
    );
    expect(available.map((s) => s.skillId)).toEqual(["review", "tdd"]);
    expect(loaded.content).toBe("Workspace body");
  });

  it("discovers custom subagent profiles (.arbor/agents/*.md) and slash commands (.arbor/commands/*.md)", () => {
    const root = makeTmp();
    mkdirSync(join(root, ".arbor", "agents"), { recursive: true });
    writeFileSync(
      join(root, ".arbor", "agents", "security-auditor.md"),
      "---\nname: security-auditor\ndescription: Audits auth and boundaries\n---\nFocus on SSRF and path traversal.",
    );
    mkdirSync(join(root, ".arbor", "commands"), { recursive: true });
    writeFileSync(
      join(root, ".arbor", "commands", "audit-pr.md"),
      "---\ndescription: Audit current PR diff\n---\nReview the diff carefully: $ARGUMENTS",
    );

    const agents = discoverSubagentProfilesFromRoots([
      join(root, ".arbor", "agents"),
    ]);
    expect(agents).toHaveLength(1);
    expect(agents[0]?.name).toBe("security-auditor");
    expect(agents[0]?.instructions).toContain("SSRF");

    const commands = discoverCustomSlashCommandsFromRoots([
      { rootDir: join(root, ".arbor", "commands"), scope: "workspace" },
    ]);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.name).toBe("audit-pr");
    expect(commands[0]?.template).toContain("$ARGUMENTS");
  });
});
