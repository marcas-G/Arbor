import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBwrapPlan, LINUX_SANDBOX_EXECUTABLES } from "../src/index.js";
import { handleFor, policyFor } from "./native-posix-policy/support.js";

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

const probeRealBwrapSupported = (): boolean => {
  if (process.platform !== "linux") return false;
  if (
    !existsSync(LINUX_SANDBOX_EXECUTABLES.bwrap) ||
    !existsSync(LINUX_SANDBOX_EXECUTABLES.setpriv) ||
    !existsSync("/usr/bin/node")
  ) {
    return false;
  }
  const res = spawnSync(
    LINUX_SANDBOX_EXECUTABLES.bwrap,
    [
      "--die-with-parent",
      "--unshare-user",
      "--unshare-net",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "/bin/true",
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  return res.status === 0;
};

const realBwrapSupported = probeRealBwrapSupported();

describe("Real Linux bwrap execution with pnpm symlink overlays and netns isolation", () => {
  it.skipIf(!realBwrapSupported)(
    "executes Child workspace inside real bwrap with pnpm symlinks resolving to parent deps + child workspace code and enforces EROFS on overlays",
    () => {
      const parentRoot = realpathSync(makeTempDir("arbor-bwrap-parent-"));
      const childRoot = realpathSync(makeTempDir("arbor-bwrap-child-"));

      // Build pnpm-like monorepo layout in parent (including root + subpackage node_modules)
      mkdirSync(
        join(
          parentRoot,
          "node_modules",
          ".pnpm",
          "helper@1.0.0",
          "node_modules",
          "helper",
        ),
        { recursive: true },
      );
      writeFileSync(
        join(
          parentRoot,
          "node_modules",
          ".pnpm",
          "helper@1.0.0",
          "node_modules",
          "helper",
          "package.json",
        ),
        '{"name":"helper","main":"./index.cjs"}\n',
      );
      writeFileSync(
        join(
          parentRoot,
          "node_modules",
          ".pnpm",
          "helper@1.0.0",
          "node_modules",
          "helper",
          "index.cjs",
        ),
        'module.exports = () => "from-pnpm-store";\n',
      );
      symlinkSync(
        ".pnpm/helper@1.0.0/node_modules/helper",
        join(parentRoot, "node_modules", "helper"),
      );

      mkdirSync(join(parentRoot, "packages", "core"), { recursive: true });
      writeFileSync(
        join(parentRoot, "packages", "core", "package.json"),
        '{"name":"@mono/core","main":"./index.cjs"}\n',
      );
      writeFileSync(
        join(parentRoot, "packages", "core", "index.cjs"),
        'module.exports = () => "parent-core";\n',
      );

      mkdirSync(join(parentRoot, "packages", "app", "node_modules", "@mono"), {
        recursive: true,
      });
      symlinkSync(
        "../../../node_modules/.pnpm/helper@1.0.0/node_modules/helper",
        join(parentRoot, "packages", "app", "node_modules", "helper"),
      );
      symlinkSync(
        "../../../../packages/core",
        join(parentRoot, "packages", "app", "node_modules", "@mono", "core"),
      );
      const runScript = [
        'const helper = require("helper");',
        'const core = require("@mono/core");',
        'const fs = require("node:fs");',
        "let roError = null;",
        "try {",
        '  fs.writeFileSync("/arbor/mounts/workspace/node_modules/escape.txt", "bad");',
        "} catch (err) {",
        "  roError = err.code;",
        "}",
        'fs.writeFileSync("/arbor/mounts/workspace/output.txt", "child-wrote");',
        "console.log(JSON.stringify({ helper: helper(), core: core(), roError }));",
      ].join("\n");
      writeFileSync(
        join(parentRoot, "packages", "app", "run.cjs"),
        `${runScript}\n`,
      );

      // Populate child tree WITHOUT node_modules and edit packages/core inside child
      mkdirSync(join(childRoot, "packages", "core"), { recursive: true });
      mkdirSync(join(childRoot, "packages", "app"), { recursive: true });
      writeFileSync(
        join(childRoot, "packages", "core", "package.json"),
        '{"name":"@mono/core","main":"./index.cjs"}\n',
      );
      writeFileSync(
        join(childRoot, "packages", "core", "index.cjs"),
        'module.exports = () => "child-core-edited";\n',
      );
      writeFileSync(
        join(childRoot, "packages", "app", "run.cjs"),
        `${runScript}\n`,
      );

      const overlays = [
        {
          mountRef: "workspace",
          relativePath: "node_modules",
          hostPath: realpathSync.native(join(parentRoot, "node_modules")),
        },
        {
          mountRef: "workspace",
          relativePath: "packages/app/node_modules",
          hostPath: realpathSync.native(
            join(parentRoot, "packages", "app", "node_modules"),
          ),
        },
      ];

      const runInsideBwrap = () => {
        const base = policyFor(childRoot);
        const plan = buildBwrapPlan({
          policy: {
            ...base,
            readOnlyDependencyOverlays: overlays,
          },
          handle: handleFor(childRoot),
          executable: "/usr/bin/node",
          args: ["/arbor/mounts/workspace/packages/app/run.cjs"],
          cwd: { mount: "workspace", path: "packages/app" },
          ambientEnvironment: {},
        });
        expect(plan._tag).toBe("Ready");
        if (plan._tag !== "Ready") {
          throw new Error(`Expected Ready plan, got ${plan.failureCode}`);
        }
        return execFileSync(LINUX_SANDBOX_EXECUTABLES.bwrap, [...plan.argv], {
          cwd: plan.cwd,
          env: plan.env,
          encoding: "utf8",
          timeout: 10_000,
        });
      };

      const firstStdout = runInsideBwrap().trim();
      expect(JSON.parse(firstStdout)).toEqual({
        helper: "from-pnpm-store",
        core: "child-core-edited",
        roError: "EROFS",
      });
      expect(existsSync(join(parentRoot, "node_modules", "escape.txt"))).toBe(
        false,
      );
      expect(readFileSync(join(childRoot, "output.txt"), "utf8")).toBe(
        "child-wrote",
      );

      // Re-run after bwrap created empty node_modules mountpoints inside childRoot
      const secondStdout = runInsideBwrap().trim();
      expect(JSON.parse(secondStdout)).toEqual({
        helper: "from-pnpm-store",
        core: "child-core-edited",
        roError: "EROFS",
      });
    },
  );

  it.skipIf(!realBwrapSupported)(
    "blocks host loopback TCP access when networkPolicy.mode is Disabled (--unshare-net)",
    async () => {
      const workspaceRoot = realpathSync(makeTempDir("arbor-bwrap-net-"));
      mkdirSync(join(workspaceRoot, "work"), { recursive: true });

      const listener = spawn(
        process.execPath,
        [
          "-e",
          'const s=require("node:net").createServer(c=>c.end("HOST_SECRET"));s.listen(0,"127.0.0.1",()=>console.log("PORT:"+s.address().port));setInterval(()=>{},60000);',
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        let buf = "";
        const timer = setTimeout(
          () => rejectPort(new Error("listener timeout")),
          5_000,
        );
        listener.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const match = /^PORT:(\d+)/mu.exec(buf);
          if (match?.[1] !== undefined) {
            clearTimeout(timer);
            resolvePort(Number(match[1]));
          }
        });
        listener.once("error", (err) => {
          clearTimeout(timer);
          rejectPort(err);
        });
      });

      try {
        const script = [
          'const net = require("node:net");',
          `const s = net.connect(${port}, "127.0.0.1");`,
          's.on("connect", () => { console.log("CONNECTED"); process.exit(2); });',
          's.on("error", (err) => { console.log("BLOCKED:" + err.code); process.exit(0); });',
        ].join("\n");
        writeFileSync(join(workspaceRoot, "work", "probe.cjs"), `${script}\n`);

        const base = policyFor(workspaceRoot);
        const plan = buildBwrapPlan({
          policy: base,
          handle: handleFor(workspaceRoot),
          executable: "/usr/bin/node",
          args: ["/arbor/mounts/workspace/work/probe.cjs"],
          cwd: { mount: "workspace", path: "work" },
          ambientEnvironment: {},
        });
        expect(plan._tag).toBe("Ready");
        if (plan._tag !== "Ready") return;

        const out = execFileSync(
          LINUX_SANDBOX_EXECUTABLES.bwrap,
          [...plan.argv],
          {
            cwd: plan.cwd,
            env: plan.env,
            encoding: "utf8",
            timeout: 10_000,
          },
        ).trim();
        expect(out).toMatch(
          /^BLOCKED:(ECONNREFUSED|ENETUNREACH|EHOSTUNREACH)$/u,
        );
      } finally {
        listener.kill("SIGKILL");
      }
    },
  );
});
