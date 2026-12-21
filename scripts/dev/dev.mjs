#!/usr/bin/env node
/**
 * Incremental development mode: build backend with the TypeScript project
 * graph (no --force), start the daemon, and serve the web client through
 * the Vite dev server with hot reload. The Vite proxy (P13 contract)
 * forwards /views, /commands and /ws to the daemon — no production web
 * build is involved.
 *
 * Usage: pnpm dev [--db <path>]
 *   ARBOR_HTTP_PORT   daemon port (default 8787)
 *   --db <path>       development database (default: .dev-data/arbor-dev.db
 *                     under the repository root, git-ignored, disposable)
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveUserRuntimeContext } from "../cli/user-runtime.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const rawPort = process.env.ARBOR_HTTP_PORT ?? "8787";
const parsedPort = Number.parseInt(rawPort, 10);
if (
  !/^[0-9]+$/u.test(rawPort) ||
  !Number.isInteger(parsedPort) ||
  parsedPort < 1 ||
  parsedPort > 65535
) {
  throw new Error(
    `Invalid ARBOR_HTTP_PORT "${rawPort}": expected an integer port in 1..65535`,
  );
}
const port = `${parsedPort}`;

const args = process.argv.slice(2);
const dbIndex = args.indexOf("--db");
const devDataDir = resolve(root, ".dev-data");
const db =
  dbIndex !== -1 && args[dbIndex + 1]
    ? resolve(args[dbIndex + 1])
    : resolve(devDataDir, "arbor-dev.db");
mkdirSync(dirname(db), { recursive: true });
// The P39 writer lock requires the database directory to carry no
// group/other write bits; a default umask of 002 would produce 0o775 and
// the daemon would fail closed with P39_WRITER_LOCK_UNSUPPORTED_DEPLOYMENT.
try {
  chmodSync(dirname(db), 0o700);
} catch {
  // Existing non-owned directory: surfaced by the daemon on startup.
}

const children = [];

const start = (command, commandArgs, env = process.env, cwd = root) => {
  const child = spawn(command, commandArgs, {
    cwd,
    env,
    stdio: "inherit",
    detached: true,
    shell: false,
  });
  children.push(child);
  return child;
};

const shutdown = (signal) => {
  for (const child of children) {
    if (child.exitCode === null) {
      try {
        // Negative pid targets the whole process group (detached), so
        // grandchildren started by wrappers do not survive the signal.
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    }
  }
  process.exitCode = 0;
};
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

const run = (command, commandArgs) =>
  new Promise((resolveRun, rejectRun) => {
    const child = start(command, commandArgs);
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else
        rejectRun(
          new Error(
            `${command} ${commandArgs.join(" ")} ${
              signal === null
                ? `exited with code ${code}`
                : `was terminated by ${signal}`
            }`,
          ),
        );
    });
  });

// Incremental backend build: reuses the project-reference graph, rebuilds
// only changed projects. This is the same tsc -b the full build uses, minus
// the production web bundling.
await run(process.execPath, [
  resolve(root, "node_modules/typescript/bin/tsc"),
  "-b",
]);

// Offline fresh schema initialization: the daemon refuses to open a
// user_version-0 database online; the schema operator creates schema 57
// before first start (same step the user launcher performs).
if (!existsSync(db)) {
  await run(process.execPath, [
    resolve(root, "apps/single-workspace/dist/schema-upgrade.js"),
    "--mode",
    "fresh",
    "--database",
    db,
    "--p39-report-db",
    `${db}.initialization-report.db`,
    "--copy-manifest",
    `${db}.initialization-manifest.jsonl`,
  ]);
}

process.stdout.write(
  [
    `Arbor dev mode`,
    `  daemon:     http://127.0.0.1:${port}`,
    `  web (HMR):  http://127.0.0.1:5173  (proxies to the daemon)`,
    `  dev db:     ${db}  (disposable; delete to reset)`,
    ``,
  ].join("\n"),
);

const ensureDevLinuxSandboxAuthority = async ({
  rootDir,
  databasePath,
  sandboxAuthorityDir,
}) => {
  if (process.platform !== "linux") return;
  const bwrapCheck = spawnSync("bwrap", ["--version"], { stdio: "ignore" });
  if (bwrapCheck.status !== 0) {
    process.stderr.write(
      "  sandbox:    bwrap not found on PATH; blocking dev startup (Linux sandbox required, no fallback)\n",
    );
    process.exit(3);
  }
  const previousAuthorityDir = process.env.ARBOR_SANDBOX_AUTHORITY_DIR;
  process.env.ARBOR_SANDBOX_AUTHORITY_DIR = sandboxAuthorityDir;
  try {
    const authorityParent = dirname(sandboxAuthorityDir);
    mkdirSync(authorityParent, { recursive: true, mode: 0o700 });
    try {
      chmodSync(authorityParent, 0o700);
    } catch {
      // Non-owned directory is surfaced by qualification/daemon checks.
    }
    const { probeInstalledLinuxSandbox } = await import(
      pathToFileURL(
        resolve(
          rootDir,
          "apps/single-workspace/dist/sandbox/sandbox-linux-capability.js",
        ),
      ).href
    );
    const { defaultSandboxAuthoritySource } = await import(
      pathToFileURL(
        resolve(
          rootDir,
          "apps/single-workspace/dist/sandbox/sandbox-authority-default.js",
        ),
      ).href
    );
    const bundlePath = join(sandboxAuthorityDir, "authority-bundle.json");
    if (existsSync(bundlePath)) {
      const capability = await probeInstalledLinuxSandbox(
        defaultSandboxAuthoritySource(),
      );
      if (
        capability.status === "Supported" &&
        capability.networkModes.includes("Restricted")
      ) {
        process.stdout.write(
          `  sandbox:    ready (NativeOsSupportedOnly, ${sandboxAuthorityDir})\n`,
        );
        return;
      }
    }
    const requalify = existsSync(sandboxAuthorityDir);
    process.stdout.write(
      requalify
        ? "  sandbox:    existing authority is stale/unqualified; auto-requalifying linux-bwrap...\n"
        : "  sandbox:    auto-qualifying local linux-bwrap sandbox authority (one-time)...\n",
    );
    const installModule = await import(
      pathToFileURL(
        resolve(
          rootDir,
          "apps/single-workspace/dist/transport/linux-environment-install.js",
        ),
      ).href
    );
    const runProvision = requalify
      ? installModule.reinstallLinuxSandboxEnvironment
      : installModule.installLinuxSandboxEnvironment;
    const report = await runProvision({
      outputDirectory: resolve(dirname(databasePath), "environment-checks"),
      onProgress: (caseId, state) => {
        if (state !== "running") {
          const symbol = state === "PASS" ? "✓" : "!";
          process.stdout.write(`    ${symbol} ${caseId}\n`);
        }
      },
    });
    if (report.installed) {
      process.stdout.write(
        `  sandbox:    qualified (NativeOsSupportedOnly, ${sandboxAuthorityDir})\n`,
      );
    } else {
      process.stderr.write(
        `  sandbox:    auto-qualification did not reach Supported (${report.status}); blocking dev startup (no fallback)\n`,
      );
      process.exit(3);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `  sandbox:    auto-qualification failed (${detail}); blocking dev startup (no fallback)\n`,
    );
    process.exit(3);
  } finally {
    if (previousAuthorityDir === undefined) {
      delete process.env.ARBOR_SANDBOX_AUTHORITY_DIR;
    } else {
      process.env.ARBOR_SANDBOX_AUTHORITY_DIR = previousAuthorityDir;
    }
  }
};

const devEnvInput = { ...process.env };
delete devEnvInput.ARBOR_DATA_DIR;
devEnvInput.ARBOR_DB = db;
if (
  !devEnvInput.ARBOR_CONFIG &&
  existsSync(resolve(root, "arbor.config.json"))
) {
  devEnvInput.ARBOR_CONFIG = resolve(root, "arbor.config.json");
}
const runtimeContext = resolveUserRuntimeContext({
  root,
  argv: args,
  env: devEnvInput,
});
await ensureDevLinuxSandboxAuthority({
  rootDir: root,
  databasePath: db,
  sandboxAuthorityDir: runtimeContext.sandboxAuthorityDir,
});
const daemonEnv = {
  ...devEnvInput,
  ...runtimeContext.envBindings,
  ARBOR_HTTP_PORT: port,
};
const daemon = start(
  process.execPath,
  ["apps/single-workspace/dist/main.js"],
  daemonEnv,
);
daemon.once("exit", (code) => {
  if (code !== 0 && code !== null) {
    process.stderr.write(`daemon exited with code ${code}\n`);
    shutdown("SIGTERM");
  }
});

// Vite runs directly (no pnpm wrapper): the wrapper does not forward
// signals to grandchildren, leaving orphaned dev servers behind.
start(
  process.execPath,
  [
    resolve(root, "apps/web/node_modules/vite/bin/vite.js"),
    "--host",
    "127.0.0.1",
  ],
  process.env,
  resolve(root, "apps/web"),
);
