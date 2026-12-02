import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveUserRuntimeContext } from "../cli/user-runtime.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

const run = (command, args, env = process.env) =>
  new Promise((resolveRun, rejectRun) => {
    const options = {
      cwd: root,
      env,
      stdio: "inherit",
    };
    const child =
      process.platform === "win32" && command === pnpm
        ? spawn(
            process.env.ComSpec ?? "cmd.exe",
            ["/d", "/s", "/c", [command, ...args].join(" ")],
            options,
          )
        : spawn(command, args, options);
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      rejectRun(
        new Error(
          `${command} ${args.join(" ")} ${
            signal === null
              ? `exited with code ${code}`
              : `was terminated by ${signal}`
          }`,
        ),
      );
    });
  });

await run(pnpm, ["build"]);
await run(pnpm, ["--filter", "@arbor/web", "build"]);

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
const localEnv = { ...process.env };
if (!localEnv.ARBOR_DATA_DIR && !localEnv.ARBOR_DB) {
  localEnv.ARBOR_DATA_DIR = resolve(root, ".arbor-local");
}
if (!localEnv.ARBOR_CONFIG && existsSync(resolve(root, "arbor.config.json"))) {
  localEnv.ARBOR_CONFIG = resolve(root, "arbor.config.json");
}
const runtimeContext = resolveUserRuntimeContext({
  root,
  argv: process.argv.slice(2),
  env: localEnv,
});
mkdirSync(runtimeContext.dataDir, { recursive: true });
try {
  chmodSync(runtimeContext.dataDir, 0o700);
} catch {
  // Existing non-owned directory: surfaced by the daemon on startup.
}
if (!existsSync(runtimeContext.databaseFile)) {
  await run(process.execPath, [
    resolve(root, "apps/single-workspace/dist/schema-upgrade.js"),
    "--mode",
    "fresh",
    "--database",
    runtimeContext.databaseFile,
    "--p39-report-db",
    `${runtimeContext.databaseFile}.initialization-report.db`,
    "--copy-manifest",
    `${runtimeContext.databaseFile}.initialization-manifest.jsonl`,
  ]);
}
const env = {
  ...localEnv,
  ...runtimeContext.envBindings,
  ARBOR_HTTP_PORT: port,
  ARBOR_WEB_DIST: resolve(root, "apps/web/dist"),
};

process.stdout.write(`Arbor is starting at http://127.0.0.1:${port}\n`);
await run(process.execPath, ["apps/single-workspace/dist/main.js"], env);
