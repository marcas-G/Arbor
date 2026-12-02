import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { preparePrimaryDatabasePath } from "@arbor/persistence-sqlite";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseArgs,
  usage,
  verifyOfflineWriterExclusion,
} from "../src/runtime/resource-boundary-shrink-ops.js";

const TARGET_WORKSPACE_ID = "ws_01a12e7b-6329-79bc-960f-d2364b70e683";

describe("resource-boundary-shrink-ops", () => {
  const tempDirs: string[] = [];

  const createProtectedTempDir = (): string => {
    const artifactsRoot = join(process.cwd(), ".arbor-artifacts");
    mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(artifactsRoot, "shrink-ops-"));
    chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes Node CLI usage without PowerShell references", () => {
    expect(usage).toContain(
      "node apps/single-workspace/dist/runtime/resource-boundary-shrink-ops.js",
    );
    expect(usage).not.toMatch(/powershell|\.ps1/iu);
  });

  it("parses valid preview and apply arguments and rejects invalid flags", () => {
    expect(
      parseArgs(["--preview", "--workspace", TARGET_WORKSPACE_ID]),
    ).toEqual({
      mode: "preview",
      workspaceId: TARGET_WORKSPACE_ID,
    });
    expect(
      parseArgs([
        "--apply",
        "--workspace",
        TARGET_WORKSPACE_ID,
        "--expected-revision",
        "12",
      ]),
    ).toEqual({
      mode: "apply",
      workspaceId: TARGET_WORKSPACE_ID,
      expectedRevision: 12,
    });

    expect(() => parseArgs(["--workspace", TARGET_WORKSPACE_ID])).toThrow(
      "choose exactly one of --preview or --apply",
    );
    expect(() =>
      parseArgs(["--preview", "--apply", "--workspace", TARGET_WORKSPACE_ID]),
    ).toThrow("choose exactly one of --preview or --apply");
    expect(() => parseArgs(["--preview", "--workspace", "ws_other"])).toThrow(
      "hardcoded acceptance Workspace",
    );
    expect(() =>
      parseArgs(["--apply", "--workspace", TARGET_WORKSPACE_ID]),
    ).toThrow("--apply requires --expected-revision");
    expect(() =>
      parseArgs([
        "--apply",
        "--workspace",
        TARGET_WORKSPACE_ID,
        "--expected-revision",
        "-1",
      ]),
    ).toThrow("non-negative integer");
    expect(() => parseArgs(["--unknown"])).toThrow("unsupported argument");
  });

  it("rejects non-file database paths during offline writer-lock preflight", async () => {
    await expect(
      Effect.runPromise(verifyOfflineWriterExclusion(":memory:", 50)),
    ).rejects.toThrow("offline writer lock check failed");
  });

  it("succeeds on an unlocked database and fails closed while another SQLite reader holds the writer lock", async () => {
    const dir = createProtectedTempDir();
    const dbPath = join(dir, "acceptance.db");

    await expect(
      Effect.runPromise(verifyOfflineWriterExclusion(dbPath, 2000)),
    ).resolves.toBeUndefined();

    const prepared = preparePrimaryDatabasePath(dbPath);
    if (!("writerLockFilename" in prepared)) {
      throw new Error(`unexpected lock path failure: ${prepared.code}`);
    }

    const holderScript = [
      "import { DatabaseSync } from 'node:sqlite';",
      "const db = new DatabaseSync(process.argv[1]);",
      "db.exec('BEGIN; SELECT lock_id FROM p39_writer_lock;');",
      "process.stdout.write('LOCKED\\n');",
      "process.stdin.once('data', () => { db.exec('ROLLBACK;'); db.close(); process.exit(0); });",
    ].join(" ");

    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", holderScript, prepared.writerLockFilename],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.stdout.on("data", (chunk: string) => {
          if (chunk.includes("LOCKED")) resolveReady();
        });
        child.once("exit", (code) => {
          rejectReady(
            new Error(`lock holder exited early (${code}): ${stderr}`),
          );
        });
      });

      await expect(
        Effect.runPromise(verifyOfflineWriterExclusion(dbPath, 250)),
      ).rejects.toThrow("offline writer lock preflight failed");
    } finally {
      child.stdin.write("release\n");
      child.stdin.end();
      await once(child, "exit");
    }

    await expect(
      Effect.runPromise(verifyOfflineWriterExclusion(dbPath, 2000)),
    ).resolves.toBeUndefined();
  });
});
