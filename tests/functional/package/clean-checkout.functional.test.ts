import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  normalizeResponsesProviderCall,
  sendTextResponse,
} from "../support/production-fixture-provider.js";

const repositoryRoot = resolve(import.meta.dirname, "..", "..", "..");

const run = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeout = 300_000,
  environment: NodeJS.ProcessEnv = process.env,
) => {
  const result = spawnSync(command, args, {
    cwd,
    env: environment,
    encoding: "utf8",
    timeout,
    maxBuffer: 20 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const stdout = result.stdout?.slice(-8_000) ?? "";
    const stderr = result.stderr?.slice(-8_000) ?? "";
    throw new Error(
      `${command} ${args.join(" ")} failed status=${String(result.status)} signal=${String(result.signal)}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return result.stdout ?? "";
};

const makeTimeOrderedUuid = (): string => {
  const chars = randomUUID().replaceAll("-", "").split("");
  chars[12] = "7";
  chars[16] = "8";
  return [
    chars.slice(0, 8).join(""),
    chars.slice(8, 12).join(""),
    chars.slice(12, 16).join(""),
    chars.slice(16, 20).join(""),
    chars.slice(20).join(""),
  ].join("-");
};

const makeEntityId = (prefix: string): string =>
  `${prefix}_${makeTimeOrderedUuid()}`;

const reserveLoopbackPort = () =>
  new Promise<number>((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port =
        typeof address === "object" && address !== null ? address.port : -1;
      probe.close((closeError) => {
        if (closeError) rejectPort(closeError);
        else resolvePort(port);
      });
    });
  });

const startSmokeProvider = () =>
  new Promise<{
    server: Server;
    port: number;
    calls: Array<{
      messages: ReadonlyArray<{ role?: string; content?: string }>;
    }>;
  }>((resolveStart, rejectStart) => {
    const calls: Array<{
      messages: ReadonlyArray<{ role?: string; content?: string }>;
    }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
        } catch {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "invalid-json" }));
          return;
        }
        const normalized = normalizeResponsesProviderCall(parsed);
        const messages = normalized.messages;
        calls.push({ messages });
        const serialized = JSON.stringify(messages);
        const marker =
          serialized.match(/INSTALLED-SMOKE-[A-Z0-9-]+/u)?.[0] ??
          "INSTALLED-SMOKE-ACK";
        sendTextResponse(response, `Verified installed smoke ${marker}.`);
      });
    });
    server.once("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolveStart({
        server,
        port:
          typeof address === "object" && address !== null ? address.port : -1,
        calls,
      });
    });
  });

const closeServer = (server: Server | undefined) =>
  new Promise<void>((resolveClose) => {
    if (server === undefined) {
      resolveClose();
      return;
    }
    server.close(() => resolveClose());
  });

const pollUntil = async <Value>(
  read: () => Promise<Value>,
  predicate: (value: Value) => boolean,
  timeoutMs = 30_000,
): Promise<Value> => {
  const deadline = Date.now() + timeoutMs;
  let last: Value | undefined;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch {
      // Transient HTTP read race while the background daemon settles.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  throw new Error(
    `installed smoke poll timed out; last=${JSON.stringify(last)}`,
  );
};

const supportsLinuxArchiveQualification =
  process.platform === "linux" &&
  (process.arch === "x64" || process.arch === "arm64");

describe("release-functional clean committed checkout", () => {
  let temporaryRoot = "";
  let checkout = "";
  const storeDir =
    process.env.pnpm_config_store_dir ??
    process.env.PNPM_STORE_DIR ??
    process.env.npm_config_store_dir;
  const cacheDir = process.env.pnpm_config_cache_dir;
  const pnpmEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(storeDir
      ? {
          pnpm_config_store_dir: storeDir,
          npm_config_store_dir: storeDir,
        }
      : {}),
    ...(cacheDir ? { pnpm_config_cache_dir: cacheDir } : {}),
  };

  beforeAll(() => {
    // P39 deliberately requires a supported local filesystem for SQLite
    // durability and writer-lock qualification. The default OS temp
    // directory is tmpfs on some Linux developer machines, so placing the
    // disposable checkout there makes the release test fail before it tests
    // the release. Keep the temporary clone beside the repository so it
    // inherits the filesystem selected for the checkout itself.
    temporaryRoot = mkdtempSync(
      join(dirname(repositoryRoot), ".arbor-clean-checkout-"),
    );
    checkout = join(temporaryRoot, "repo");
    run(
      "git",
      [
        "clone",
        "--quiet",
        "--no-hardlinks",
        "--local",
        repositoryRoot,
        checkout,
      ],
      temporaryRoot,
    );
    run(
      "pnpm",
      [
        "install",
        "--frozen-lockfile",
        "--offline",
        ...(storeDir ? ["--store-dir", storeDir] : []),
      ],
      checkout,
      300_000,
      pnpmEnv,
    );
    run("pnpm", ["build"], checkout, 300_000, pnpmEnv);
    run(
      "pnpm",
      ["--filter", "@arbor/web", "build"],
      checkout,
      300_000,
      pnpmEnv,
    );
  }, 300_000);

  afterAll(() => {
    if (temporaryRoot.length > 0) {
      rmSync(temporaryRoot, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  }, 60_000);

  it("F20 installs, builds, starts and runs the public black-box from HEAD", () => {
    const output = run(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--config",
        "tests/configs/vitest.functional.config.ts",
        "tests/capability/black-box/s1-s4-public-api.test.ts",
      ],
      checkout,
    );
    expect(output).toContain("4 passed");
  }, 600_000);

  it.runIf(supportsLinuxArchiveQualification)(
    "packages, installs into an isolated directory without dev tools, and runs a smoke journey on the installed artifact",
    async () => {
      const archiveOutputDir = join(temporaryRoot, "archives");
      const installParentDir = join(temporaryRoot, "installed");
      const isolatedHomeDir = join(temporaryRoot, "isolated-home");
      const xdgDataHome = join(isolatedHomeDir, ".local", "share");
      const dataDirectory = join(temporaryRoot, "arbor-user-data");
      const projectDirectory = join(temporaryRoot, "smoke-project");
      for (const directory of [
        archiveOutputDir,
        installParentDir,
        xdgDataHome,
        dataDirectory,
        projectDirectory,
      ]) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      }
      writeFileSync(
        join(projectDirectory, "README.md"),
        "# Installed Artifact Smoke Project\n",
        "utf8",
      );

      // Ensure full npm metadata (`v11/metadata-full/`) is populated for the
      // 50 deployed runtime entries before `build-linux-preview.mjs` invokes
      // `pnpm deploy --offline` (`pnpm install` only fetches abbreviated
      // metadata on cold cache misses).
      const warmDeployDir = join(temporaryRoot, "deploy-metadata-warm");
      run(
        "pnpm",
        [
          "--filter",
          "@arbor/single-workspace",
          "deploy",
          "--prod",
          "--frozen-lockfile",
          "--prefer-offline",
          "--ignore-scripts",
          warmDeployDir,
        ],
        checkout,
        300_000,
        pnpmEnv,
      );
      rmSync(warmDeployDir, { recursive: true, force: true });

      const packageStdout = run(
        process.execPath,
        [
          "scripts/release/build-linux-preview.mjs",
          "--output",
          archiveOutputDir,
        ],
        checkout,
        300_000,
        pnpmEnv,
      );
      const summaryLine = packageStdout
        .trim()
        .split(/\r?\n/u)
        .filter((line) => line.trim().startsWith("{"))
        .at(-1);
      expect(summaryLine).toBeDefined();
      const packaged = JSON.parse(summaryLine ?? "{}") as {
        readonly artifact: string;
        readonly sha256: string;
        readonly buildId: string;
      };
      expect(packaged.artifact.endsWith(".tar.gz")).toBe(true);
      const computedSha256 = createHash("sha256")
        .update(readFileSync(packaged.artifact))
        .digest("hex");
      expect(computedSha256).toBe(packaged.sha256);
      expect(readFileSync(`${packaged.artifact}.sha256`, "utf8")).toContain(
        packaged.sha256,
      );

      run(
        "tar",
        ["-xzf", packaged.artifact, "-C", installParentDir],
        temporaryRoot,
      );
      const extractedEntries = readdirSync(installParentDir);
      expect(extractedEntries).toHaveLength(1);
      const installedRoot = join(installParentDir, extractedEntries[0] ?? "");
      const installedLauncher = join(installedRoot, "bin", "arbor");

      // Confirm the extracted artifact is a self-contained runtime bundle and
      // does not carry the dev tree, TypeScript sources, or workspace lockfile.
      const rootEntries = readdirSync(installedRoot);
      expect(rootEntries).not.toContain("tsconfig.json");
      expect(rootEntries).not.toContain("pnpm-lock.yaml");
      expect(readdirSync(join(installedRoot, "bin"))).toContain("arbor");
      expect(readdirSync(join(installedRoot, "runtime", "bin"))).toContain(
        "node",
      );
      expect(
        readdirSync(join(installedRoot, "apps", "single-workspace", "dist")),
      ).toContain("main.js");
      expect(readdirSync(join(installedRoot, "apps", "web", "dist"))).toContain(
        "index.html",
      );
      expect(
        readdirSync(join(installedRoot, "apps", "single-workspace", "src")),
      ).not.toContain("main.ts");

      const previewManifest = JSON.parse(
        readFileSync(join(installedRoot, "preview-manifest.json"), "utf8"),
      ) as {
        readonly buildId: string;
        readonly sourceDirty: boolean;
      };
      expect(previewManifest.buildId).toBe(packaged.buildId);
      expect(previewManifest.sourceDirty).toBe(false);

      const provider = await startSmokeProvider();
      const arborPort = await reserveLoopbackPort();
      const baseUrl = `http://127.0.0.1:${String(arborPort)}`;

      // Packaged smoke runs under /tmp on GitHub-hosted Linux runners (no
      // systemd --user cgroup session), so explicitly opt out of Linux sandbox
      // enforcement while testing tarball packaging, auth, HTTP, and SQLite.
      writeFileSync(
        join(dataDirectory, "arbor.config.json"),
        JSON.stringify({
          runtime: {
            overrideMode: "Disabled",
          },
          provider: {
            deploymentId: "dep-installed-smoke",
            modelRef: "model-openai-responses",
            endpoint: `http://127.0.0.1:${String(provider.port)}/v1`,
            wireModelName: "installed-smoke-model",
            secret: {
              kind: "inline",
              value: "installed-smoke-secret",
            },
          },
        }),
        { mode: 0o600 },
      );

      // Strip host dev tools (`pnpm`, `tsc`, host `node` in `/usr/local/bin` or
      // toolcaches) and proxy vars so the installed artifact proves standalone
      // execution through its bundled `runtime/bin/node`.
      const installedEnv: NodeJS.ProcessEnv = {
        HOME: isolatedHomeDir,
        XDG_DATA_HOME: xdgDataHome,
        PATH: "/usr/bin:/bin",
        LANG: process.env.LANG ?? "C.UTF-8",
        NO_PROXY: "127.0.0.1,localhost",
        ...(process.env.XDG_RUNTIME_DIR === undefined
          ? {}
          : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
        ...(process.env.DBUS_SESSION_BUS_ADDRESS === undefined
          ? {}
          : {
              DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
            }),
      };

      try {
        const versionOut = run(
          installedLauncher,
          ["--version"],
          projectDirectory,
          30_000,
          installedEnv,
        );
        expect(versionOut.trim()).toMatch(/^Arbor\s+/u);

        const startOut = run(
          installedLauncher,
          [
            "start",
            "--port",
            String(arborPort),
            "--data-dir",
            dataDirectory,
            "--project-root",
            projectDirectory,
          ],
          projectDirectory,
          240_000,
          installedEnv,
        );
        expect(startOut).toContain("正在初始化 Arbor 本地数据库");
        expect(startOut).toContain("Arbor 已启动");

        const daemonTokenPath = join(dataDirectory, "daemon.token");
        const HEX_DIGITS = "0123456789abcdef";
        const readDaemonToken = (): string => {
          const fd = openSync(
            daemonTokenPath,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
          );
          let raw: string;
          try {
            const st = fstatSync(fd);
            expect(st.mode & 0o077).toBe(0);
            raw = readFileSync(fd, "utf8").trim();
          } finally {
            closeSync(fd);
          }
          expect(raw).toMatch(/^[a-f0-9]{64}$/u);
          let clean = "";
          for (let i = 0; i < raw.length; i += 1) {
            const idx = HEX_DIGITS.indexOf(raw[i] ?? "");
            if (idx < 0) throw new Error("invalid hex char in daemon.token");
            clean += HEX_DIGITS[idx] ?? "";
          }
          return clean;
        };
        const initialToken = readDaemonToken();

        const webResponse = await fetch(`${baseUrl}/`);
        expect(webResponse.status).toBe(200);
        expect(await webResponse.text()).toContain('<div id="root"');

        const runtimeResponse = await fetch(`${baseUrl}/runtime`);
        expect(runtimeResponse.status).toBe(200);
        const runtimeInfo = (await runtimeResponse.json()) as {
          readonly product: string;
          readonly buildId: string;
        };
        expect(runtimeInfo.product).toBe("Arbor");
        expect(runtimeInfo.buildId).toBe(packaged.buildId);

        const unauthenticatedProfiles = await fetch(
          `${baseUrl}/project-resources`,
        );
        expect(unauthenticatedProfiles.status).toBe(401);

        const profilesResponse = await fetch(`${baseUrl}/project-resources`, {
          headers: { Authorization: `Bearer ${initialToken}` },
        });
        expect(profilesResponse.status).toBe(200);
        const profilesPayload = (await profilesResponse.json()) as {
          readonly ok: boolean;
          readonly body?: {
            readonly profiles?: ReadonlyArray<{
              readonly resourceProfileRef: string;
              readonly version: string;
              readonly available: boolean;
            }>;
          };
        };
        const availableProfile = profilesPayload.body?.profiles?.find(
          (entry) => entry.available,
        );
        expect(availableProfile).toBeDefined();

        const projectId = makeEntityId("prj");
        const rootWorkspaceId = makeEntityId("ws");
        const rootSessionId = makeEntityId("ses");
        const smokeMarker = `INSTALLED-SMOKE-${randomUUID().slice(0, 8).toUpperCase()}`;

        const unauthenticatedCommand = await fetch(`${baseUrl}/commands`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(unauthenticatedCommand.status).toBe(401);

        const sendCommand = async (commandType: string, payload: unknown) => {
          const response = await fetch(`${baseUrl}/commands`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              Authorization: `Bearer ${readDaemonToken()}`,
            },
            body: JSON.stringify({
              commandType,
              commandId: makeEntityId("cmd"),
              projectId,
              actor: "user:local",
              issuedAt: new Date().toISOString(),
              payload,
            }),
          });
          const body = (await response.json()) as {
            readonly ok: boolean;
            readonly body?: { readonly resolution?: string };
          };
          expect(response.status).toBe(200);
          expect(body.body?.resolution).toBe("Committed");
        };

        await sendCommand("CreateProject", {
          name: "Installed Artifact Smoke",
          revision: 0,
          projectPolicy: { delegationCeiling: 1 },
          projectPolicyRevision: 0,
          defaultConfiguration: {},
          environmentRef: "local",
          rootWorkspaceId,
          primarySession: { sessionId: rootSessionId, contextEpoch: 0 },
          rootWorkspace: {
            name: "root",
            responsibilityDefinition: {
              purpose: "installed artifact smoke verification",
              ownedResponsibilities: [],
              obligations: [],
              includes: [],
              excludes: [],
              interfaces: [],
            },
            responsibilityRevision: 0,
            resourceSelection: {
              _tag: "Profile",
              resourceProfileRef: availableProfile?.resourceProfileRef ?? "",
              version: availableProfile?.version ?? "",
            },
            agentBinding: {
              _tag: "ResponsibilityBoundAgentBinding",
              workspaceId: rootWorkspaceId,
            },
            workspacePolicy: { delegationCeiling: 1 },
            workspacePolicyRevision: 0,
            revision: 0,
          },
        });

        await sendCommand("SubmitHumanMessage", {
          messageId: makeEntityId("msg"),
          targetWorkspaceId: rootWorkspaceId,
          bodyRef: `Verify installed artifact round-trip ${smokeMarker}.`,
        });

        const readTranscript = async () => {
          const response = await fetch(`${baseUrl}/views/transcript`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              Authorization: `Bearer ${readDaemonToken()}`,
            },
            body: JSON.stringify({ workspaceId: rootWorkspaceId, limit: 20 }),
          });
          if (!response.ok) {
            throw new Error(`transcript HTTP ${String(response.status)}`);
          }
          const payload = (await response.json()) as {
            readonly body: {
              readonly value: {
                readonly entries: ReadonlyArray<{
                  readonly kind: string;
                  readonly body?: string;
                }>;
              };
            };
          };
          return payload.body.value;
        };

        const transcriptBeforeRestart = await pollUntil(
          readTranscript,
          (page) =>
            page.entries.some(
              (entry) =>
                entry.kind === "AssistantConversationTurn" &&
                entry.body?.includes(smokeMarker) === true,
            ),
        );
        expect(transcriptBeforeRestart.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "HumanConversationTurn",
              body: `Verify installed artifact round-trip ${smokeMarker}.`,
            }),
            expect.objectContaining({
              kind: "AssistantConversationTurn",
              body: expect.stringContaining(smokeMarker),
            }),
          ]),
        );

        const callsBeforeRestart = provider.calls.length;
        expect(callsBeforeRestart).toBeGreaterThanOrEqual(1);

        expect(
          run(
            installedLauncher,
            [
              "status",
              "--port",
              String(arborPort),
              "--data-dir",
              dataDirectory,
            ],
            projectDirectory,
            30_000,
            installedEnv,
          ).trim(),
        ).toMatch(/Arbor 正在运行|Arbor is running/u);

        expect(
          run(
            installedLauncher,
            ["stop", "--port", String(arborPort), "--data-dir", dataDirectory],
            projectDirectory,
            30_000,
            installedEnv,
          ).trim(),
        ).toBe("Arbor 已停止");
        expect(existsSync(daemonTokenPath)).toBe(false);

        expect(
          run(
            installedLauncher,
            [
              "status",
              "--port",
              String(arborPort),
              "--data-dir",
              dataDirectory,
            ],
            projectDirectory,
            30_000,
            installedEnv,
          ).trim(),
        ).toMatch(/Arbor 当前未运行|Arbor is not running/u);

        const restartOut = run(
          installedLauncher,
          [
            "start",
            "--port",
            String(arborPort),
            "--data-dir",
            dataDirectory,
            "--project-root",
            projectDirectory,
          ],
          projectDirectory,
          60_000,
          installedEnv,
        );
        expect(restartOut).not.toContain("正在初始化 Arbor 本地数据库");
        expect(restartOut).toContain("Arbor 已启动");

        const transcriptAfterRestart = await pollUntil(readTranscript, (page) =>
          page.entries.some(
            (entry) =>
              entry.kind === "AssistantConversationTurn" &&
              entry.body?.includes(smokeMarker) === true,
          ),
        );
        expect(transcriptAfterRestart.entries).toHaveLength(
          transcriptBeforeRestart.entries.length,
        );
        expect(provider.calls.length).toBe(callsBeforeRestart);
      } finally {
        spawnSync(
          installedLauncher,
          ["stop", "--port", String(arborPort), "--data-dir", dataDirectory],
          {
            cwd: projectDirectory,
            env: installedEnv,
            encoding: "utf8",
            timeout: 30_000,
            shell: false,
          },
        );
        await closeServer(provider.server);
      }
    },
    360_000,
  );
});
