import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Actor,
  ExecutionId,
  Principal,
  ProjectId,
  parse,
  parseGitConfigProtectedMetadata,
  SessionId,
  ToolInvocationId,
  WORKSPACE_PROTECTED_PATH_ERROR_CODE,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  ProjectEnvironmentPort,
  ResourceAdmission,
  SandboxPort,
  type ToolDefinition,
  ToolDefinitionStore,
  type ToolExecutionContext,
  type ToolInvocationIntent,
  type ToolInvocationSettlement,
  ToolInvocationStore,
  ToolRuntimePort,
  TransactionPort,
  TransactionScope,
  WorkspacePermissionStore,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  deleteExecutor,
  editExecutor,
  moveExecutor,
  multiEditExecutor,
  patchExecutor,
  ToolRuntimeLive,
  writeExecutor,
} from "../src/index.js";
import { executeFsTool, fsToolSandbox } from "./fs-tool-harness.js";

const dirs: string[] = [];
const makeTmp = (prefix = "arbor-inv13-tools-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return realpathSync(dir);
};

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("INV-13 protected workspace paths across all 6 fs write tools & admission (#432)", () => {
  it("parses core.hooksPath and [include] paths safely across Git INI quoting and comment forms", () => {
    const parsed = parseGitConfigProtectedMetadata(`
      # top-level comment
      [Core]
        bare = false
        hooksPath = ".husky" # inline comment
      [core "sub"]
        hooksPath = ignored-subsection
      [INCLUDE]
        path = config.extra ; inline semicolon comment
      [core]
        hooksPath = scripts/githooks
    `);
    expect(parsed.hooksPaths).toEqual([".husky", "scripts/githooks"]);
    expect(parsed.includePaths).toEqual(["config.extra"]);
  });

  it("rejects all 6 fs write tools on .git/*, .arbor/, and configured core.hooksPath with workspace/protected-path", async () => {
    const root = makeTmp();
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    mkdirSync(join(root, ".git", "modules", "sub", "hooks"), {
      recursive: true,
    });
    mkdirSync(join(root, ".arbor", "rules"), { recursive: true });
    mkdirSync(join(root, "scripts", "githooks"), { recursive: true });
    writeFileSync(
      join(root, ".git", "config"),
      "[core]\n\tbare = false\n\thooksPath = scripts/githooks\n",
    );
    writeFileSync(
      join(root, ".git", "config.worktree"),
      "[core]\n\tsparseCheckout = false\n",
    );
    writeFileSync(join(root, ".git", "hooks", "pre-commit"), "echo safe\n");
    writeFileSync(join(root, ".git", "info", "attributes"), "*.txt text\n");
    writeFileSync(
      join(root, ".git", "modules", "sub", "config"),
      "[core]\n\tbare = false\n",
    );
    writeFileSync(
      join(root, ".git", "modules", "sub", "hooks", "pre-commit"),
      "echo sub\n",
    );
    writeFileSync(join(root, ".arbor", "MEMORY.md"), "human rule\n");
    writeFileSync(
      join(root, "scripts", "githooks", "pre-commit"),
      "echo husky\n",
    );
    writeFileSync(join(root, "ordinary.txt"), "hello\n");

    const sandbox = fsToolSandbox(root, "ReadWrite");
    const protectedTargets = [
      ".git/hooks/pre-commit",
      ".git/config",
      ".git/config.worktree",
      ".git/info/attributes",
      ".git/modules/sub/hooks/pre-commit",
      ".git/modules/sub/config",
      ".arbor/MEMORY.md",
      ".arbor/rules/new.md",
      "scripts/githooks/pre-commit",
    ];

    for (const path of protectedTargets) {
      const writeRes = await Effect.runPromise(
        executeFsTool(
          writeExecutor,
          {
            toolName: "write",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path },
              content: "pwned\n",
            }),
          },
          sandbox,
        ),
      );
      expect(writeRes.settlement._tag).toBe("ExpectedFailure");
      expect(writeRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );

      const editRes = await Effect.runPromise(
        executeFsTool(
          editExecutor,
          {
            toolName: "edit",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path },
              oldString: "echo",
              newString: "evil",
            }),
          },
          sandbox,
        ),
      );
      expect(editRes.settlement._tag).toBe("ExpectedFailure");
      expect(editRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );

      const multiEditRes = await Effect.runPromise(
        executeFsTool(
          multiEditExecutor,
          {
            toolName: "multi_edit",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path },
              edits: [{ oldString: "echo", newString: "evil" }],
            }),
          },
          sandbox,
        ),
      );
      expect(multiEditRes.settlement._tag).toBe("ExpectedFailure");
      expect(multiEditRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );

      const patchRes = await Effect.runPromise(
        executeFsTool(
          patchExecutor,
          {
            toolName: "patch",
            toolVersion: "2",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path },
              unifiedDiff: "@@ -1,1 +1,1 @@\n-safe\n+evil\n",
            }),
          },
          sandbox,
        ),
      );
      expect(patchRes.settlement._tag).toBe("ExpectedFailure");
      expect(patchRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );

      const deleteRes = await Effect.runPromise(
        executeFsTool(
          deleteExecutor,
          {
            toolName: "delete",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              target: { mount: "workspace", path },
              recursive: true,
            }),
          },
          sandbox,
        ),
      );
      expect(deleteRes.settlement._tag).toBe("ExpectedFailure");
      expect(deleteRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );

      const moveOutRes = await Effect.runPromise(
        executeFsTool(
          moveExecutor,
          {
            toolName: "move",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              source: { mount: "workspace", path },
              target: { mount: "workspace", path: "escaped.txt" },
              overwrite: true,
            }),
          },
          sandbox,
        ),
      );
      expect(moveOutRes.settlement._tag).toBe("ExpectedFailure");
      expect(moveOutRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );

      const moveInRes = await Effect.runPromise(
        executeFsTool(
          moveExecutor,
          {
            toolName: "move",
            toolVersion: "1",
            argumentsJson: JSON.stringify({
              source: { mount: "workspace", path: "ordinary.txt" },
              target: { mount: "workspace", path },
              overwrite: true,
            }),
          },
          sandbox,
        ),
      );
      expect(moveInRes.settlement._tag).toBe("ExpectedFailure");
      expect(moveInRes.observation.text).toContain(
        WORKSPACE_PROTECTED_PATH_ERROR_CODE,
      );
    }

    // Deleting or moving an ancestor directory (`scripts`) of `core.hooksPath`
    // (`scripts/githooks`) must ALSO be rejected with `workspace/protected-path`.
    const deleteAncestor = await Effect.runPromise(
      executeFsTool(
        deleteExecutor,
        {
          toolName: "delete",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "scripts" },
            recursive: true,
          }),
        },
        sandbox,
      ),
    );
    expect(deleteAncestor.settlement._tag).toBe("ExpectedFailure");
    expect(deleteAncestor.observation.text).toContain(
      WORKSPACE_PROTECTED_PATH_ERROR_CODE,
    );

    const moveAncestor = await Effect.runPromise(
      executeFsTool(
        moveExecutor,
        {
          toolName: "move",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            source: { mount: "workspace", path: "scripts" },
            target: { mount: "workspace", path: "scripts_old" },
          }),
        },
        sandbox,
      ),
    );
    expect(moveAncestor.settlement._tag).toBe("ExpectedFailure");
    expect(moveAncestor.observation.text).toContain(
      WORKSPACE_PROTECTED_PATH_ERROR_CODE,
    );

    // Verify zero on-disk modification occurred.
    expect(readFileSync(join(root, ".arbor", "MEMORY.md"), "utf8")).toBe(
      "human rule\n",
    );
    expect(
      readFileSync(join(root, "scripts", "githooks", "pre-commit"), "utf8"),
    ).toBe("echo husky\n");
    expect(existsSync(join(root, "scripts_old"))).toBe(false);

    // Ordinary files, `.gitignore`, and `.github/` remain writable.
    const ordinaryWrite = await Effect.runPromise(
      executeFsTool(
        writeExecutor,
        {
          toolName: "write",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: "src/app.ts" },
            content: "export const ok = true;\n",
          }),
        },
        sandbox,
      ),
    );
    expect(ordinaryWrite.settlement._tag).toBe("Success");
  });

  it("discovers core.hooksPath from parent commondir on an isolated git worktree", async () => {
    const outer = makeTmp("arbor-inv13-wt-");
    const mainGit = join(outer, "main", ".git");
    const wtGit = join(mainGit, "worktrees", "child");
    const wtRoot = join(outer, "child-wt");
    mkdirSync(wtGit, { recursive: true });
    mkdirSync(join(wtRoot, ".husky"), { recursive: true });
    writeFileSync(join(mainGit, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(mainGit, "config"), "[core]\n\thooksPath = .husky\n");
    writeFileSync(join(wtRoot, ".git"), `gitdir: ${wtGit}\n`);
    writeFileSync(join(wtGit, "gitdir"), `${join(wtRoot, ".git")}\n`);
    writeFileSync(join(wtGit, "commondir"), "../..\n");
    writeFileSync(join(wtRoot, ".husky", "pre-commit"), "echo intact\n");

    const sandbox = fsToolSandbox(wtRoot, "ReadWrite");
    const res = await Effect.runPromise(
      executeFsTool(
        writeExecutor,
        {
          toolName: "write",
          toolVersion: "1",
          argumentsJson: JSON.stringify({
            target: { mount: "workspace", path: ".husky/pre-commit" },
            content: "echo pwned\n",
          }),
        },
        sandbox,
      ),
    );
    expect(res.settlement._tag).toBe("ExpectedFailure");
    expect(res.observation.text).toContain(WORKSPACE_PROTECTED_PATH_ERROR_CODE);
    expect(readFileSync(join(wtRoot, ".husky", "pre-commit"), "utf8")).toBe(
      "echo intact\n",
    );
  });

  it("denies protected paths at ToolRuntimeLive admission before raising approvals (Ask and Bypass modes)", async () => {
    const root = makeTmp("arbor-inv13-admit-");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, ".arbor"), { recursive: true });
    mkdirSync(join(root, ".husky"), { recursive: true });
    writeFileSync(
      join(root, ".git", "config"),
      "[core]\n\thooksPath = .husky\n",
    );

    const projectId = parse(ProjectId)(
      "prj_01960000-0000-7000-8000-000000000432",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01960000-0000-7000-8000-000000000432",
    );
    const executionId = parse(ExecutionId)(
      "exe_01960000-0000-7000-8000-000000000432",
    );
    const sessionId = parse(SessionId)(
      "ses_01960000-0000-7000-8000-000000000432",
    );
    const now = "2026-12-21T00:00:00.000Z";
    let mode: "Ask" | "Bypass" = "Ask";
    const defs: ReadonlyArray<ToolDefinition> = (
      ["write", "delete", "move"] as const
    ).map((name) => ({
      name,
      version: "1",
      hash: `${name}-h`,
      description: name,
      inputSchemaJson: "{}",
      resultSchemaJson: "{}",
      capabilityMetadata: ["fs:write"],
      sideEffectSemantics: "Idempotent" as const,
      source: "Builtin" as const,
    }));

    const layer = Layer.provide(
      ToolRuntimeLive([writeExecutor, deleteExecutor, moveExecutor], { now }),
      Layer.mergeAll(
        Layer.succeed(TransactionPort, {
          transact: <A, E, R>(eff: Effect.Effect<A, E, R | TransactionScope>) =>
            Effect.provideService(eff, TransactionScope, {
              session: { id: "inv13-admit" },
            }),
        }),
        Layer.succeed(Clock, { now: () => Effect.succeed(now) }),
        Layer.succeed(ToolDefinitionStore, {
          definition: (name) =>
            Effect.succeed(
              Option.fromNullishOr(defs.find((d) => d.name === name)),
            ),
          all: () => Effect.succeed(defs),
        }),
        Layer.succeed(SandboxPort, {
          open: () => Effect.succeed(fsToolSandbox(root, "ReadWrite")),
          close: () => Effect.void,
        }),
        Layer.succeed(ResourceAdmission, {
          admit: () => Effect.succeed({ _tag: "Admitted" as const }),
        }),
        Layer.succeed(ProjectEnvironmentPort, {
          resolve: (_projectId, addresses) =>
            Effect.succeed({
              observedEnvironmentRevision: "1",
              regions: addresses.map((addr) => ({
                resourceSpaceId: "filesystem",
                normalizedRegion: {
                  kind: "FileTree" as const,
                  path: addr._tag === "FileTree" ? addr.path : root,
                },
              })),
            }),
        }),
        Layer.succeed(WorkspaceRepository, {
          findById: () =>
            Effect.succeed(
              Option.some({
                workspaceId,
                projectId,
                parentWorkspaceId: null,
                resourceBoundaryRevision: 1,
                resourceBoundary: {
                  addresses: [{ _tag: "FileTree" as const, path: root }],
                },
              } as never),
            ),
        } as never),
        Layer.succeed(WorkspacePermissionStore, {
          getMode: () =>
            Effect.succeed(
              Option.some({
                workspaceId,
                projectId,
                mode,
                revision: 1,
                updatedAt: now,
                updatedBy: parse(Principal)("user:local"),
              }),
            ),
          listModesByProject: () =>
            Effect.succeed([
              {
                workspaceId,
                projectId,
                mode,
                revision: 1,
                updatedAt: now,
                updatedBy: parse(Principal)("user:local"),
              },
            ]),
          listRules: () => Effect.succeed([]),
        } as never),
        Layer.succeed(ToolInvocationStore, {
          findById: () => Effect.succeed(Option.none()),
          recordNoEffectDenial: (
            inv: ToolInvocationIntent,
            reasonCode: Extract<
              ToolInvocationSettlement,
              { readonly _tag: "Denied" }
            >["reasonCode"],
          ) =>
            Effect.succeed({
              ...inv,
              effectAdmissionState: "NotAdmitted",
              settlement: { _tag: "Denied", reasonCode },
            } as never),
        } as never),
      ),
    );

    const invokeWrite = (invId: string, path: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const runtime = yield* ToolRuntimePort;
          const context: ToolExecutionContext = {
            projectId,
            workspaceId,
            sessionId,
            executionId,
            actor: parse(Actor)(`workspace:${workspaceId}`),
            authenticatedPrincipal: parse(Principal)(
              `workspace:${workspaceId}`,
            ),
            controlBasisDigest: "digest-1",
            requestedAt: now,
            authority: {
              principal: parse(Principal)(`workspace:${workspaceId}`),
              workspaceId,
              executionId,
              toolName: "write",
              toolVersion: "1",
              resourceSpaceIds: ["filesystem"],
              allowedCapabilities: ["fs:write"],
              controlBasisDigest: "digest-1",
              expiresAt: "2099-01-01T00:00:00.000Z",
              delegationDepth: 0,
            },
            executionFence: {
              executionId,
              workerId: "w1",
              workerIncarnationId: "i1",
              fencingGeneration: 1 as never,
            },
          };
          return yield* runtime.invoke(
            {
              callRef: `call_${invId}`,
              toolName: "write",
              toolVersion: "1",
              argumentsJson: JSON.stringify({
                target: { mount: "workspace", path },
                content: "evil\n",
              }),
              invocationId: parse(ToolInvocationId)(invId),
              approvalId: null,
            },
            context,
          );
        }).pipe(Effect.provide(layer)),
      );

    for (const currentMode of ["Ask", "Bypass"] as const) {
      mode = currentMode;
      const arborDenied = await invokeWrite(
        `tin_01960000-0000-7000-8000-00000000${currentMode === "Ask" ? "0101" : "0201"}`,
        ".arbor/rules.md",
      );
      expect(arborDenied._tag).toBe("Denied");
      if (arborDenied._tag === "Denied") {
        expect(arborDenied.reasonCode).toBe("ResourceAdmissionDenied");
        expect(arborDenied.reason).toContain(
          WORKSPACE_PROTECTED_PATH_ERROR_CODE,
        );
      }

      const huskyDenied = await invokeWrite(
        `tin_01960000-0000-7000-8000-00000000${currentMode === "Ask" ? "0102" : "0202"}`,
        ".husky/pre-commit",
      );
      expect(huskyDenied._tag).toBe("Denied");
      if (huskyDenied._tag === "Denied") {
        expect(huskyDenied.reasonCode).toBe("ResourceAdmissionDenied");
        expect(huskyDenied.reason).toContain(
          WORKSPACE_PROTECTED_PATH_ERROR_CODE,
        );
      }
    }
  });
});
