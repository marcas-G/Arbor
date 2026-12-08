import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeHostProjectDirectories,
  ProjectDirectoryError,
} from "../src/settings/project-directories.js";
import {
  makeTrustedProjectDirectories,
  TrustedProjectDirectoryError,
} from "../src/settings/trusted-project-directories.js";
import { discoverProjectInstructionsFromRoot } from "../src/settings/workspace-customization-loader.js";
import { makeStaticAuthenticator } from "../src/transport/auth.js";
import { makeTransportCore } from "../src/transport/core.js";
import { makeHttpShell } from "../src/transport/http.js";
import { startWebTransport } from "../src/transport/server.js";
import { makeWebSocketShell } from "../src/transport/websocket.js";

describe("DRP-1: TrustedProjectDirectories & sensitive directory denylist", () => {
  const tempDirs: string[] = [];

  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists trusted roots with 0600 atomic writes, canonicalizes symlinks, and rejects sensitive directories", () => {
    const root = makeTmp("arbor-drp1-store-");
    const dataDir = join(root, "data");
    const repo = join(root, "repo");
    const linkToRepo = join(root, "repo-link");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(repo, { recursive: true });
    symlinkSync(repo, linkToRepo);

    const store = makeTrustedProjectDirectories({
      registryPath: join(dataDir, "trusted-workspaces.json"),
      deniedRoots: [dataDir],
    });

    expect(store.list()).toEqual([]);
    expect(store.isTrusted(repo)).toBe(false);

    const trusted = store.trust(linkToRepo);
    expect(trusted.trustedRoots).toEqual([trusted.path]);
    expect(statSync(store.registryPath).mode & 0o777).toBe(0o600);
    expect(store.isTrusted(repo)).toBe(true);
    expect(store.isTrusted(linkToRepo)).toBe(true);

    // Reject sensitive system, credential, and Arbor data directories
    for (const bad of ["/", "/etc", join(homedir(), ".ssh"), dataDir]) {
      expect(() => store.trust(bad)).toThrowError(TrustedProjectDirectoryError);
    }

    // Revoke removes trust
    const revoked = store.revoke(repo);
    expect(revoked.trustedRoots).toEqual([]);
    expect(store.isTrusted(repo)).toBe(false);
  });

  it("blocks sensitive host directories in HostProjectDirectories prepare() and browse()", async () => {
    const root = makeTmp("arbor-drp1-hostdirs-");
    const dataDir = join(root, "arbor-data");
    const registryDir = join(root, "reg");
    mkdirSync(dataDir, { recursive: true });
    const hostDirs = makeHostProjectDirectories({
      registryDirectory: registryDir,
      deniedRoots: [dataDir],
    });

    await expect(hostDirs.prepare("/etc", false)).rejects.toThrowError(
      ProjectDirectoryError,
    );
    await expect(hostDirs.prepare(dataDir, false)).rejects.toThrowError(
      ProjectDirectoryError,
    );
    await expect(hostDirs.browse("/etc")).rejects.toThrowError(
      ProjectDirectoryError,
    );
    await expect(hostDirs.browse(dataDir)).rejects.toThrowError(
      ProjectDirectoryError,
    );

    const listed = await hostDirs.browse(root);
    expect(listed.entries.some((e) => e.path === dataDir)).toBe(false);
  });

  it("serves GET/POST/DELETE /api/v1/settings/trusted-directories and gates .arbor/rules/*.md", async () => {
    const root = makeTmp("arbor-drp1-http-");
    const dataDir = join(root, "data");
    const repo = join(root, "project-repo");
    mkdirSync(join(repo, ".arbor", "rules"), { recursive: true });
    writeFileSync(
      join(repo, ".arbor", "rules", "safety.md"),
      "Always verify invariants.\n",
    );
    const store = makeTrustedProjectDirectories({
      registryPath: join(dataDir, "trusted-workspaces.json"),
      deniedRoots: [dataDir],
    });

    const authenticator = makeStaticAuthenticator({
      tok_local: "user:local" as never,
      tok_other: "user:guest" as never,
    });
    const core = makeTransportCore({
      views: {
        query: () =>
          Effect.succeed({
            data: { nodes: [] },
            watermark: 1,
            freshness: "Fresh" as const,
          }),
      } as never,
      authenticator,
      submission: { submit: () => Effect.void } as never,
    });
    const transport = await startWebTransport({
      http: makeHttpShell(core),
      webSocket: makeWebSocketShell(core),
      authenticator,
      authenticatorConfigured: true,
      sql: { unsafe: () => Effect.succeed([]) } as unknown as SqlClient,
      projectDirectory: { list: () => Effect.succeed([]) },
      trustedProjectDirectories: store,
      host: "127.0.0.1",
      port: 0,
    });

    try {
      const baseUrl = `http://127.0.0.1:${transport.port}/api/v1/settings/trusted-directories`;
      const headers = {
        Authorization: "Bearer tok_local",
        "content-type": "application/json",
      };

      // Rejects unauthenticated and non-local callers
      expect((await fetch(baseUrl)).status).toBe(401);
      expect(
        (
          await fetch(baseUrl, {
            headers: { Authorization: "Bearer tok_other" },
          })
        ).status,
      ).toBe(403);

      // Initially untrusted: .arbor/rules/*.md is suppressed
      expect(
        discoverProjectInstructionsFromRoot(repo, {
          trustRegistryPath: store.registryPath,
        }),
      ).toEqual([]);

      const initialGet = await fetch(
        `${baseUrl}?path=${encodeURIComponent(repo)}`,
        { headers: { Authorization: "Bearer tok_local" } },
      );
      expect(initialGet.status).toBe(200);
      expect(await initialGet.json()).toMatchObject({
        ok: true,
        body: { trustedRoots: [], trusted: false },
      });

      // Sensitive directory rejected with 400
      const deniedPost = await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: dataDir }),
      });
      expect(deniedPost.status).toBe(400);

      // Trust succeeds and enables .arbor/rules/*.md discovery
      const postRes = await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: repo }),
      });
      expect(postRes.status).toBe(200);
      const postBody = (await postRes.json()) as {
        readonly body: {
          readonly trusted: boolean;
          readonly trustedRoots: string[];
        };
      };
      expect(postBody.body.trusted).toBe(true);
      expect(
        discoverProjectInstructionsFromRoot(repo, {
          trustRegistryPath: store.registryPath,
        }).some((d) => d.relativePath === ".arbor/rules/safety.md"),
      ).toBe(true);

      // Revoke via POST { action: "revoke" } stops .arbor/rules discovery
      const revokeRes = await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "revoke", path: repo }),
      });
      expect(revokeRes.status).toBe(200);
      expect(
        discoverProjectInstructionsFromRoot(repo, {
          trustRegistryPath: store.registryPath,
        }),
      ).toEqual([]);

      // Re-trust then DELETE endpoint works too
      await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ path: repo }),
      });
      const delRes = await fetch(
        `${baseUrl}?path=${encodeURIComponent(repo)}`,
        {
          method: "DELETE",
          headers: { Authorization: "Bearer tok_local" },
        },
      );
      expect(delRes.status).toBe(200);
      expect(store.isTrusted(repo)).toBe(false);
    } finally {
      await transport.close();
    }
  });
});
