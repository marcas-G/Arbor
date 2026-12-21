import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectId, parse } from "@arbor/domain";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GitSmartUpstreamRequestInput,
  openGitSmartHttpProxyServer,
  parseGitSmartHttpRoute,
} from "../src/transport/git-smart-http-proxy.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const sendOverSocket = (
  socketPath: string,
  options: {
    readonly method: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<{
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}> =>
  new Promise((resolve, reject) => {
    const bodyText = options.body ?? "";
    const headerEntries = Object.entries(options.headers ?? {})
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    const contentLenHeader =
      bodyText.length > 0
        ? `Content-Length: ${Buffer.byteLength(bodyText)}\r\n`
        : "";
    const rawRequest = `${options.method} ${options.path} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n${contentLenHeader}${headerEntries}\r\n${bodyText}`;
    const script =
      "import {createConnection} from 'node:net';" +
      "const s=createConnection({path:process.argv[1]});" +
      "const b=[];" +
      "s.on('data',d=>b.push(d));" +
      "s.on('end',()=>process.stdout.write(Buffer.concat(b)));" +
      "s.on('connect',()=>s.end(process.argv[2]));";
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script, socketPath, rawRequest],
      { encoding: "utf8" },
      (err, stdout) => {
        if (err !== null) {
          reject(err);
          return;
        }
        const splitIdx = stdout.indexOf("\r\n\r\n");
        const head = splitIdx >= 0 ? stdout.slice(0, splitIdx) : stdout;
        const body = splitIdx >= 0 ? stdout.slice(splitIdx + 4) : "";
        const [statusLine, ...headerLines] = head.split("\r\n");
        const status = Number.parseInt(
          /^HTTP\/1\.[01]\s+(\d{3})/u.exec(statusLine ?? "")?.[1] ?? "0",
          10,
        );
        const headers: Record<string, string> = {};
        for (const line of headerLines) {
          const colon = line.indexOf(":");
          if (colon > 0) {
            headers[line.slice(0, colon).trim().toLowerCase()] = line
              .slice(colon + 1)
              .trim();
          }
        }
        resolve({ status, headers, body });
      },
    );
  });

describe("DRP-5 non-MITM host HTTP->HTTPS git smart proxy", () => {
  it("whitelists strictly valid Git Smart HTTP routes and rejects REST/GraphQL/traversal paths", () => {
    expect(
      parseGitSmartHttpRoute(
        "GET",
        "/github.com/org/repo.git/info/refs?service=git-upload-pack",
        undefined,
      ),
    ).toEqual({
      host: "github.com",
      upstreamPath: "/org/repo.git/info/refs?service=git-upload-pack",
      method: "GET",
      service: "git-upload-pack",
      repoPath: "/org/repo.git",
      targetRepo: "https://github.com/org/repo.git",
      phase: "refs",
    });
    expect(
      parseGitSmartHttpRoute(
        "POST",
        "/gitlab.com/team/sub/repo.git/git-receive-pack",
        "application/x-git-receive-pack-request",
      ),
    ).toEqual({
      host: "gitlab.com",
      upstreamPath: "/team/sub/repo.git/git-receive-pack",
      method: "POST",
      service: "git-receive-pack",
      repoPath: "/team/sub/repo.git",
      targetRepo: "https://gitlab.com/team/sub/repo.git",
      phase: "pack",
    });

    for (const bad of [
      ["GET", "/github.com/api/v3/user", undefined],
      ["POST", "/github.com/graphql", "application/json"],
      [
        "GET",
        "/github.com/org/repo/info/refs?service=git-upload-pack&extra=1",
        undefined,
      ],
      ["GET", "/github.com/org/repo/info/refs", undefined],
      ["POST", "/github.com/org/repo/git-upload-pack", "application/json"],
      [
        "GET",
        "/github.com/../etc/passwd/info/refs?service=git-upload-pack",
        undefined,
      ],
      [
        "GET",
        "/github.com/org/%2e%2e/info/refs?service=git-upload-pack",
        undefined,
      ],
      [
        "GET",
        "/127.0.0.1/org/repo/info/refs?service=git-upload-pack",
        undefined,
      ],
      [
        "DELETE",
        "/github.com/org/repo/git-upload-pack",
        "application/x-git-upload-pack-request",
      ],
    ] as const) {
      expect(parseGitSmartHttpRoute(bad[0], bad[1], bad[2])).toBeNull();
    }
  });

  it("injects Basic auth only on upstream HTTPS, strips client Cookie/Auth and upstream Set-Cookie, and blocks redirects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arbor-git-smart-proxy-"));
    tempDirs.push(dir);
    const socketPath = join(dir, "git-proxy.sock");
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000099",
    );
    const seenUpstream: Array<{
      host: string;
      path: string;
      method: string;
      headers: GitSmartUpstreamRequestInput["headers"];
      body: string;
    }> = [];

    const proxy = await openGitSmartHttpProxyServer({
      socketPath,
      projectId,
      allowedHosts: ["github.com"],
      resolveCredential: async ({ host }) =>
        host === "github.com"
          ? { username: "x-access-token", password: "ghs_host_only_secret" }
          : null,
      upstreamRequest: async (input) => {
        const chunks: Buffer[] = [];
        for await (const chunk of input.requestStream) {
          chunks.push(Buffer.from(chunk));
        }
        seenUpstream.push({
          host: input.host,
          path: input.path,
          method: input.method,
          headers: input.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (input.path.includes("redirect-me")) {
          return {
            statusCode: 302,
            headers: { location: "https://evil.example/steal" },
            body: Buffer.from(""),
          };
        }
        return {
          statusCode: 200,
          headers: {
            "content-type": "application/x-git-upload-pack-result",
            "set-cookie": ["session=secret_cookie"],
            "www-authenticate": "Basic realm=GitHub",
          },
          body: Buffer.from("0008NAK\n"),
        };
      },
    });

    try {
      const refsRes = await sendOverSocket(socketPath, {
        method: "GET",
        path: "/github.com/org/app.git/info/refs?service=git-upload-pack",
        headers: {
          cookie: "leaked=1",
          authorization: "Bearer client-fake",
        },
      });
      expect(refsRes.status).toBe(200);
      expect(refsRes.body).toBe("0008NAK\n");
      expect(refsRes.headers["set-cookie"]).toBeUndefined();
      expect(refsRes.headers["www-authenticate"]).toBeUndefined();
      expect(seenUpstream[0]?.host).toBe("github.com");
      expect(seenUpstream[0]?.path).toBe(
        "/org/app.git/info/refs?service=git-upload-pack",
      );
      expect(seenUpstream[0]?.headers.authorization).toBe(
        `Basic ${Buffer.from("x-access-token:ghs_host_only_secret").toString("base64")}`,
      );
      expect(seenUpstream[0]?.headers.cookie).toBeUndefined();

      const packRes = await sendOverSocket(socketPath, {
        method: "POST",
        path: "/github.com/org/app.git/git-upload-pack",
        headers: {
          "content-type": "application/x-git-upload-pack-request",
        },
        body: "0000",
      });
      expect(packRes.status).toBe(200);
      expect(seenUpstream[1]?.body).toBe("0000");

      const redirectRes = await sendOverSocket(socketPath, {
        method: "GET",
        path: "/github.com/org/redirect-me.git/info/refs?service=git-upload-pack",
      });
      expect(redirectRes.status).toBe(502);

      // Non-git REST API & unconfigured host fail closed before upstream
      expect(
        (
          await sendOverSocket(socketPath, {
            method: "GET",
            path: "/github.com/repos/org/app",
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await sendOverSocket(socketPath, {
            method: "GET",
            path: "/evil.example/org/app.git/info/refs?service=git-upload-pack",
          })
        ).status,
      ).toBe(403);
      expect(seenUpstream).toHaveLength(3);
    } finally {
      await proxy.close();
    }
  });
});
