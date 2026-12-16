import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parse, WorkspaceId } from "@arbor/domain";
import { makeFetchExecutor, websearchExecutor } from "@arbor/tool-runtime";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY } from "../src/composition.js";
import { makeProductionWorkspaceIsolationMaterializer } from "../src/sandbox/workspace-isolation-materializer.js";
import {
  MAX_VERIFIER_TURNS,
  VERIFIER_TIME_WRAPUP_THRESHOLD_MS,
} from "../src/sandbox/workspace-verify-agent.js";
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
} from "../src/transport/server.js";
import { extractWorkspaceBoundaryPath } from "../src/transport/v1-transport-common.js";
import { createTarGzBuffer } from "../src/transport/v1-workspace-files-io.js";
import {
  DEFAULT_AGENT_VERIFY_TIMEOUT_MS,
  MAX_VERIFY_TIMEOUT_MS,
} from "../src/transport/v1-workspace-merge-verify-handlers.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Slice C runtime, isolation, provider policy, and tar fixes", () => {
  it("extractWorkspaceBoundaryPath prioritizes isolationRoot over parent resourceBoundary addresses", () => {
    const childWorktreeBoundary = JSON.stringify({
      isolationRoot: {
        _tag: "IsolatedGitWorktree",
        worktreePath: "/tmp/arbor-child-worktree",
      },
      addresses: [{ _tag: "FileTree", path: "/tmp/arbor-parent-root" }],
    });
    expect(extractWorkspaceBoundaryPath(childWorktreeBoundary)).toBe(
      "/tmp/arbor-child-worktree",
    );

    const snapshotCopyBoundary = JSON.stringify({
      isolationRoot: {
        _tag: "IsolatedSnapshotCopy",
        copyPath: "/tmp/arbor-child-snapshot",
      },
      addresses: [{ _tag: "FileTree", path: "/tmp/arbor-parent-root" }],
    });
    expect(extractWorkspaceBoundaryPath(snapshotCopyBoundary)).toBe(
      "/tmp/arbor-child-snapshot",
    );

    const directBoundary = JSON.stringify({
      addresses: [{ _tag: "FileTree", path: "/tmp/arbor-root" }],
    });
    expect(extractWorkspaceBoundaryPath(directBoundary)).toBe(
      "/tmp/arbor-root",
    );
  });

  it("createTarGzBuffer encodes paths exceeding 99 bytes via ustar prefix without truncation", () => {
    const longPath =
      "apps/web/src/components/deeply/nested/workspace/subdirectory/very-long-component-filename-over-100-bytes.ts";
    expect(Buffer.byteLength(longPath, "utf8")).toBeGreaterThan(100);
    const gz = createTarGzBuffer([
      {
        name: longPath,
        content: Buffer.from("export const ok = true;\n", "utf8"),
      },
    ]);
    const tar = gunzipSync(gz);
    const rawName = tar.subarray(0, 100).toString("utf8").replace(/\0+$/u, "");
    const rawPrefix = tar
      .subarray(345, 500)
      .toString("utf8")
      .replace(/\0+$/u, "");
    expect(`${rawPrefix}/${rawName}`).toBe(longPath);
  });

  it("workspace isolation materializer skips node_modules, dist, coverage, and tsbuildinfo during snapshot copy", async () => {
    const srcDir = makeTempDir("arbor-slice-c-src-");
    const dataDir = makeTempDir("arbor-slice-c-data-");
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000105",
    );
    mkdirSync(join(srcDir, "src"), { recursive: true });
    writeFileSync(join(srcDir, "src", "index.ts"), "export const x = 1;\n");
    mkdirSync(join(srcDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(srcDir, "node_modules", "pkg", "index.js"), "junk\n");
    mkdirSync(join(srcDir, "dist"), { recursive: true });
    writeFileSync(join(srcDir, "dist", "out.js"), "build\n");
    mkdirSync(join(srcDir, "coverage"), { recursive: true });
    writeFileSync(join(srcDir, "coverage", "lcov.info"), "cov\n");
    writeFileSync(join(srcDir, "tsconfig.tsbuildinfo"), "{}\n");

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const expectedTreePath = join(
      dataDir,
      "workspaces",
      String(workspaceId),
      "tree",
    );
    const root = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId,
        parentRootPath: srcDir,
        expectedTreePath,
      }),
    );
    expect(root._tag).toBe("IsolatedSnapshotCopy");
    expect(() =>
      lstatSync(join(expectedTreePath, "src", "index.ts")),
    ).not.toThrow();
    expect(() => lstatSync(join(expectedTreePath, "node_modules"))).toThrow();
    expect(() => lstatSync(join(expectedTreePath, "dist"))).toThrow();
    expect(() => lstatSync(join(expectedTreePath, "coverage"))).toThrow();
    expect(() =>
      lstatSync(join(expectedTreePath, "tsconfig.tsbuildinfo")),
    ).toThrow();
  });

  it("raises single-workspace provider timeouts to avoid aborting long prefills and reasoning turns", () => {
    expect(
      SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY.connectTimeoutMs,
    ).toBeGreaterThanOrEqual(45_000);
    expect(
      SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY.firstEventTimeoutMs,
    ).toBeGreaterThanOrEqual(180_000);
    expect(
      SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY.streamIdleTimeoutMs,
    ).toBeGreaterThanOrEqual(90_000);
    expect(
      SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY.turnTimeoutMs,
    ).toBeGreaterThanOrEqual(900_000);
    expect(
      SINGLE_WORKSPACE_PROVIDER_EXECUTION_POLICY.retryBackoffMs,
    ).toBeGreaterThanOrEqual(500);
    expect(MAX_VERIFIER_TURNS).toBeGreaterThanOrEqual(24);
    expect(VERIFIER_TIME_WRAPUP_THRESHOLD_MS).toBeGreaterThanOrEqual(60_000);
    expect(DEFAULT_AGENT_VERIFY_TIMEOUT_MS).toBeGreaterThanOrEqual(480_000);
    expect(MAX_VERIFY_TIMEOUT_MS).toBeGreaterThanOrEqual(600_000);
    expect(HTTP_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(HTTP_HEADERS_TIMEOUT_MS).toBeGreaterThan(HTTP_KEEP_ALIVE_TIMEOUT_MS);
    expect(typeof makeFetchExecutor).toBe("function");
    expect(typeof websearchExecutor.execute).toBe("function");
  });
});
