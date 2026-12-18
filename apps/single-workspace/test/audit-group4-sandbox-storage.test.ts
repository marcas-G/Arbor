import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createWorkspace,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  WorkspaceId,
  workspaceIsolationTreePath,
} from "@arbor/domain";
import { TransactionScope } from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { createProjectGitCredentialConfig } from "../src/composition/provider-and-repos.js";
import { makeDaemonWorkDiffProvider } from "../src/runtime/work-diff-provider.js";
import {
  makeProductionChangesetMergePort,
  makeProductionWorkspaceIsolationMaterializer,
} from "../src/sandbox/workspace-isolation-materializer.js";
import { makeExternalServiceSettings } from "../src/settings/external-service-settings.js";
import { resolveDaemonRuntimePaths } from "../src/settings/runtime-context.js";
import {
  openNetworkProxyBrokerV2,
  resolveEgressTargetsV2,
  resolveNetworkProxyHostV2,
} from "../src/transport/network-proxy-broker-v2.js";

describe("Group 4 sandbox, network broker, isolation materializer, and storage regressions", () => {
  const dirs: string[] = [];
  const savedEnv = new Map<string, string | undefined>();
  const makeTemp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  const setEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  afterEach(() => {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns IPv4 answers when IPv6 DNS fails with SERVFAIL", async () => {
    const server = createSocket("udp4");
    await new Promise<void>((resolveBind) => {
      server.bind(0, "127.0.0.1", () => resolveBind());
    });
    server.on("message", (msg, rinfo) => {
      let offset = 12;
      while (offset < msg.length && msg[offset] !== 0) {
        offset += (msg[offset] ?? 0) + 1;
      }
      offset += 1;
      const qtype = msg.readUInt16BE(offset);
      const questionEnd = offset + 4;
      const base = Buffer.from(msg.subarray(0, questionEnd));
      base.writeUInt16BE(msg.readUInt16BE(0), 0);
      if (qtype === 28) {
        // SERVFAIL (RCODE = 2) on AAAA query
        base.writeUInt16BE(0x8182, 2);
        base.writeUInt16BE(0, 6);
        server.send(base, rinfo.port, rinfo.address);
        return;
      }
      base.writeUInt16BE(0x8180, 2);
      base.writeUInt16BE(1, 6);
      const answer = Buffer.from([
        0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04,
        1, 1, 1, 1,
      ]);
      server.send(Buffer.concat([base, answer]), rinfo.port, rinfo.address);
    });

    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const result = await resolveNetworkProxyHostV2(
        "api.example.com",
        new AbortController().signal,
        [`127.0.0.1:${port}`],
      );
      expect(result).toContain("1.1.1.1");
    } finally {
      await new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
    }
  });

  it("canonicalizes broker socket directory and passes through split-DNS empty targets under upstreamProxy", async () => {
    const outer = makeTemp("arbor-nb-sym-");
    const realBase = join(outer, "real-base");
    const symBase = join(outer, "sym-base");
    mkdirSync(realBase, { recursive: true });
    symlinkSync(realBase, symBase);

    const broker = await openNetworkProxyBrokerV2(
      { version: 1, mode: "Enabled", destinations: ["api.example.com"] },
      { socketBaseDirectory: symBase },
    );
    try {
      expect(broker.socketDirectory).toBe(realpathSync(broker.socketDirectory));
      expect(broker.socketDirectory.startsWith(realpathSync(realBase))).toBe(
        true,
      );
    } finally {
      await broker.close();
    }

    const emptyForProxy = await resolveEgressTargetsV2(
      "nonexistent.invalid",
      new AbortController().signal,
      {},
      true,
    );
    expect(emptyForProxy).toEqual([]);

    await expect(
      resolveEgressTargetsV2(
        "localhost",
        new AbortController().signal,
        {},
        true,
      ),
    ).rejects.toThrow("sandbox/network-denied");
    await expect(
      resolveEgressTargetsV2(
        "169.254.169.254",
        new AbortController().signal,
        {},
        true,
      ),
    ).rejects.toThrow("sandbox/network-denied");
  });

  it("scopes Git HTTPS credentials strictly to the execution's project without cross-project fallback", async () => {
    const dir = makeTemp("arbor-gitcred-");
    const configPath = join(dir, "config.json");
    const settings = makeExternalServiceSettings({ configPath });
    settings.upsertGitCredential({
      projectId: "prj_01950000-0000-7000-8000-000000000901",
      host: "github.com",
      username: "alice",
      token: "secret-a",
    });

    const projectBExec = "exe_01950000-0000-7000-8000-000000000902";
    const fakeSql = {
      unsafe: (_sql: string, params?: ReadonlyArray<unknown>) =>
        Effect.succeed(
          params?.[0] === projectBExec
            ? [{ project_id: "prj_01950000-0000-7000-8000-000000000909" }]
            : [{ project_id: "prj_01950000-0000-7000-8000-000000000901" }],
        ),
    } as never;

    const deniedForB = await createProjectGitCredentialConfig({
      configPath,
      executionId: projectBExec,
      sql: fakeSql,
    });
    expect(deniedForB).toBeUndefined();

    const allowedForA = await createProjectGitCredentialConfig({
      configPath,
      executionId: "exe_a",
      sql: fakeSql,
    });
    expect(allowedForA).toBeDefined();
    expect(
      await allowedForA?.resolveCredential({
        projectId: parse(ProjectId)("prj_01950000-0000-7000-8000-000000000909"),
        host: "github.com",
      }),
    ).toBeNull();
    expect(
      await allowedForA?.resolveCredential({
        projectId: parse(ProjectId)("prj_01950000-0000-7000-8000-000000000901"),
        host: "github.com",
      }),
    ).toEqual({ username: "alice", password: "secret-a" });
  });

  it("filters Unix sockets during snapshot copy, preserves executable modes across merge, and returns Conflict on missing tree", async () => {
    const parentDir = makeTemp("arbor-mat-parent-");
    const dataDir = makeTemp("arbor-mat-data-");
    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-000000000801",
    );
    const parentId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000802",
    );
    const childId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-000000000803",
    );
    const childTreePath = workspaceIsolationTreePath(dataDir, childId);

    writeFileSync(join(parentDir, "run.sh"), "#!/bin/sh\necho v1\n");
    chmodSync(join(parentDir, "run.sh"), 0o755);
    execFileSync("python3", [
      "-c",
      "import os,socket,sys; p=sys.argv[1]; os.chdir(os.path.dirname(p)); s=socket.socket(socket.AF_UNIX); s.bind(os.path.basename(p))",
      join(parentDir, "dev.sock"),
    ]);

    const materializer = makeProductionWorkspaceIsolationMaterializer();
    const root = await Effect.runPromise(
      materializer.materialize({
        dataDir,
        workspaceId: childId,
        parentRootPath: parentDir,
        expectedTreePath: childTreePath,
      }),
    );
    expect(root._tag).toBe("IsolatedSnapshotCopy");
    expect(existsSync(join(childTreePath, "dev.sock"))).toBe(false);
    expect(statSync(join(childTreePath, "run.sh")).mode & 0o777).toBe(0o755);

    writeFileSync(join(childTreePath, "script.sh"), "#!/bin/sh\necho new\n");
    chmodSync(join(childTreePath, "script.sh"), 0o755);

    const parentWs = createWorkspace({
      workspaceId: parentId,
      projectId,
      parentWorkspaceId: null,
      name: "root",
      responsibilityDefinition: {
        purpose: "root",
        ownedResponsibilities: ["root"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: parentDir }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: parentId,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000804",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: { _tag: "ProjectRootDirect", hostRealPath: parentDir },
    });
    const childWs = createWorkspace({
      workspaceId: childId,
      projectId,
      parentWorkspaceId: parentId,
      name: "child",
      responsibilityDefinition: {
        purpose: "child",
        ownedResponsibilities: ["child"],
        obligations: [],
        includes: ["script.sh"],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: childTreePath }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: childId,
      },
      primarySessionId: parse(SessionId)(
        "ses_01950000-0000-7000-8000-000000000805",
      ),
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
      isolationRoot: root,
    });

    const mergePort = makeProductionChangesetMergePort({
      workspaces: {
        findById: (id: WorkspaceId) =>
          Effect.succeed(
            id === parentId
              ? Option.some(parentWs)
              : id === childId
                ? Option.some(childWs)
                : Option.none(),
          ),
      } as never,
    });
    const merged = await Effect.runPromise(
      mergePort
        .applyChangeset({
          childWorkspaceId: childId,
          parentWorkspaceId: parentId,
          changeset: {
            baseSnapshotRef: "a".repeat(64) as never,
            headSnapshotRef: "b".repeat(64) as never,
            changedPaths: ["script.sh"],
            diffBlobRef: "blob:script",
            withinResponsibilityScope: true,
            outOfScopePaths: [],
          },
        })
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );
    expect(merged._tag).toBe("Merged");
    expect(readFileSync(join(parentDir, "script.sh"), "utf8")).toContain(
      "echo new",
    );
    expect(statSync(join(parentDir, "script.sh")).mode & 0o777).toBe(0o755);

    rmSync(childTreePath, { recursive: true, force: true });
    const missingOutcome = await Effect.runPromise(
      mergePort
        .applyChangeset({
          childWorkspaceId: childId,
          parentWorkspaceId: parentId,
          changeset: {
            baseSnapshotRef: "a".repeat(64) as never,
            headSnapshotRef: "b".repeat(64) as never,
            changedPaths: ["script.sh"],
            diffBlobRef: "blob:script",
            withinResponsibilityScope: true,
            outOfScopePaths: [],
          },
        })
        .pipe(Effect.provideService(TransactionScope, {} as never)),
    );
    expect(missingOutcome._tag).toBe("Conflict");
  });

  it("falls back to <databaseFile>.blobs and lists backup.json manifests in CLI", async () => {
    const dataDir = makeTemp("arbor-blobs-cli-");
    const dbFile = join(dataDir, "arbor.db");
    const dotBlobs = `${dbFile}.blobs`;
    mkdirSync(dotBlobs, { recursive: true });
    setEnv("ARBOR_DATA_DIR", undefined);
    setEnv("ARBOR_DB", undefined);
    setEnv("ARBOR_BLOB_DIR", undefined);

    const resolved = resolveDaemonRuntimePaths(dbFile);
    expect(resolved.blobRoot).toBe(dotBlobs);

    const backupDir = join(dataDir, "backups", "manual", "bk_1");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(
      join(backupDir, "backup.json"),
      JSON.stringify({
        schema: 59,
        createdAt: "2026-12-06T00:00:00.000Z",
        files: [{ path: "arbor.db", bytes: 128 }],
      }),
    );

    const upgradeCliHref = pathToFileURL(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../scripts/cli/upgrade-cli.mjs",
      ),
    ).href;
    const { runBackupCli } = (await import(upgradeCliHref)) as {
      readonly runBackupCli: (opts: {
        readonly root: string;
        readonly command: string;
        readonly databaseFile: string;
        readonly json?: boolean;
        readonly stdout?: (text: string) => void;
        readonly stderr?: (text: string) => void;
      }) => Promise<number>;
    };
    let out = "";
    const code = await runBackupCli({
      root: dataDir,
      command: "list",
      databaseFile: dbFile,
      json: true,
      stdout: (text: string) => {
        out += text;
      },
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as {
      ok: boolean;
      snapshots: Array<{
        id: string;
        schemaVersion: number | null;
        fileCount: number;
      }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.snapshots).toHaveLength(1);
    expect(parsed.snapshots[0]).toMatchObject({
      id: "bk_1",
      schemaVersion: 59,
      fileCount: 1,
    });
  });

  it("reads git objects from packed packfiles after git gc and prefers baseline/ for snapshot copies", async () => {
    const repoDir = makeTemp("arbor-packed-diff-");
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir });
    writeFileSync(join(repoDir, "alpha.txt"), "one\ntwo\n");
    writeFileSync(join(repoDir, "ignored.log"), "initial log\n");
    writeFileSync(join(repoDir, ".gitignore"), "*.log\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
    execFileSync("git", ["gc", "--prune=now", "-q"], { cwd: repoDir });

    writeFileSync(join(repoDir, "alpha.txt"), "one\ntwo-edited\n");
    writeFileSync(join(repoDir, ".env.local"), "SECRET_TOKEN=do_not_leak\n");
    writeFileSync(join(repoDir, "untracked.log"), "noise\n");

    const fakeSqlForRoot = (rootPath: string) =>
      ({
        unsafe: (query: string) => {
          if (query.includes("FROM works ")) {
            return Effect.succeed([
              {
                work_id: "wrk_1",
                project_id: "prj_1",
                workspace_id: "ws_1",
                revision: 1,
              },
            ]);
          }
          if (query.includes("FROM workspaces")) {
            return Effect.succeed([
              {
                resource_boundary: JSON.stringify({
                  addresses: [{ _tag: "FileTree", path: rootPath }],
                }),
                root_resource_boundary: null,
              },
            ]);
          }
          return Effect.succeed([]);
        },
      }) as never;

    const gitDiff = await makeDaemonWorkDiffProvider(fakeSqlForRoot(repoDir))(
      "wrk_1" as never,
    );
    expect(gitDiff).not.toBeNull();
    expect(gitDiff?.files.map((f) => f.path)).toEqual(["alpha.txt"]);
    expect(gitDiff?.files[0]?.unifiedDiff).toContain("+two-edited");

    const snapContainer = makeTemp("arbor-snap-diff-");
    const baselineDir = join(snapContainer, "baseline");
    const treeDir = join(snapContainer, "tree");
    mkdirSync(baselineDir, { recursive: true });
    mkdirSync(treeDir, { recursive: true });
    writeFileSync(join(baselineDir, "file.txt"), "base line\n");
    writeFileSync(join(treeDir, "file.txt"), "modified line\n");
    execFileSync("git", ["init", "-q"], { cwd: treeDir });
    writeFileSync(join(treeDir, "git-only.txt"), "other\n");
    execFileSync("git", ["add", "."], { cwd: treeDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: treeDir,
    });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: treeDir });
    execFileSync("git", ["commit", "-q", "-m", "snap-git"], { cwd: treeDir });

    const snapDiff = await makeDaemonWorkDiffProvider(fakeSqlForRoot(treeDir))(
      "wrk_1" as never,
    );
    expect(snapDiff?.files.map((f) => f.path)).toEqual([
      "file.txt",
      "git-only.txt",
    ]);
    expect(
      snapDiff?.files.find((f) => f.path === "file.txt")?.unifiedDiff,
    ).toContain("+modified line");
  });
});
