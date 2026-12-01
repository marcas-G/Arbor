import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId, parse } from "@arbor/domain";
import { afterEach, describe, expect, it } from "vitest";
import {
  GIT_CREDENTIAL_HELPER_PATH,
  openGitHttpsCredentialServer,
} from "../src/transport/git-https-credential-helper.js";

const runNodeWithStdin = (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  stdinText: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { env });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.once("error", reject);
    child.once("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
    child.stdin.end(stdinText);
  });

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const queryRaw = async (
  socketPath: string,
  payload: string,
): Promise<string> => {
  const script =
    "import {createConnection} from 'node:net';" +
    "const c=createConnection({path:process.argv[1]});" +
    "const b=[];" +
    "c.on('data',d=>b.push(d));" +
    "c.on('close',()=>process.stdout.write(Buffer.concat(b)));" +
    "c.on('connect',()=>c.end(process.argv[2]+'\\n'));";
  const result = await runNodeWithStdin(
    ["--input-type=module", "-e", script, socketPath, payload],
    process.env,
    "",
  );
  return result.stdout;
};

describe("per-project git https credential helper", () => {
  it("returns credentials only for matching project, https protocol, and canonical host", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arbor-git-cred-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "git-cred.sock");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000010",
    );
    const calls: Array<{ projectId: string; host: string }> = [];
    const server = await openGitHttpsCredentialServer({
      socketPath,
      projectId,
      resolveCredential: async (req) => {
        calls.push(req);
        if (req.host === "github.com") {
          return { username: "x-access-token", password: "tok-github-only" };
        }
        return null;
      },
    });
    try {
      const matched = JSON.parse(
        await queryRaw(
          socketPath,
          JSON.stringify({ protocol: "https", host: "github.com" }),
        ),
      ) as Record<string, unknown>;
      expect(matched).toEqual({
        username: "x-access-token",
        password: "tok-github-only",
      });
      expect(calls).toEqual([{ projectId, host: "github.com" }]);

      for (const rejected of [
        { protocol: "http", host: "github.com" },
        { protocol: "ssh", host: "github.com" },
        { protocol: "https", host: "127.0.0.1" },
        { protocol: "https", host: "localhost" },
        { protocol: "https", host: "GitHub.com" },
        { protocol: "https", host: "evil.example.com" },
      ]) {
        const reply = JSON.parse(
          await queryRaw(socketPath, JSON.stringify(rejected)),
        ) as Record<string, unknown>;
        expect(reply).toEqual({});
      }
      expect(calls).toEqual([
        { projectId, host: "github.com" },
        { projectId, host: "evil.example.com" },
      ]);
    } finally {
      await server.close();
    }
  });

  it("runs git-credential-helper.mjs in get mode without reading host SSH material", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arbor-git-helper-cli-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "git-cred.sock");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000011",
    );
    const server = await openGitHttpsCredentialServer({
      socketPath,
      projectId,
      resolveCredential: async ({ host }) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return host === "gitlab.com"
          ? { username: "oauth2", password: "glpat_secret_value" }
          : null;
      },
    });
    try {
      const child = await runNodeWithStdin(
        [GIT_CREDENTIAL_HELPER_PATH, "get"],
        {
          ARBOR_GIT_CREDENTIAL_SOCKET: socketPath,
          HOME: "/nonexistent",
        },
        "protocol=https\nhost=gitlab.com\n\n",
      );
      expect(child.code).toBe(0);
      expect(child.stdout).toBe(
        "username=oauth2\npassword=glpat_secret_value\n",
      );
    } finally {
      await server.close();
    }
  });
});
