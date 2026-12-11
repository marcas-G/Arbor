import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveHostNodeToolchainMounts } from "../src/host-toolchain-mounts.js";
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
    !existsSync(LINUX_SANDBOX_EXECUTABLES.setpriv)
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

describe("host Node/corepack/pnpm read-only toolchain mounts (P0-2)", () => {
  it("never mounts user home directory or secrets and uses strictly --ro-bind", () => {
    const plan = resolveHostNodeToolchainMounts();
    const home = realpathSync.native(homedir());
    for (let i = 0; i < plan.argvArgs.length; i += 1) {
      expect(plan.argvArgs[i]).not.toBe("--bind");
      expect(plan.argvArgs[i]).not.toBe(home);
    }
  });

  it.skipIf(!realBwrapSupported)(
    "exposes the host Node version (and pnpm if installed) read-only inside offline bwrap without mounting $HOME",
    () => {
      const root = realpathSync.native(makeTempDir("arbor-bwrap-toolchain-"));
      const plan = buildBwrapPlan({
        policy: policyFor(root),
        handle: handleFor(root),
        executable: "bash",
        args: [
          "-lc",
          [
            'echo "NODE=$(node -v)"',
            'echo "HOME_EXISTS=$(test -d "$1" && echo yes || echo no)"',
            'if command -v pnpm >/dev/null 2>&1; then echo "PNPM=$(pnpm --version)"; else echo "PNPM=missing"; fi',
          ].join("; "),
          "--",
          homedir(),
        ],
        cwd: { mount: "workspace", path: "." },
        ambientEnvironment: {},
      });
      expect(plan._tag).toBe("Ready");
      if (plan._tag !== "Ready") return;

      const stdout = execFileSync(
        LINUX_SANDBOX_EXECUTABLES.bwrap,
        [...plan.argv],
        {
          cwd: plan.cwd,
          env: plan.env,
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(stdout).toContain(`NODE=${process.version}`);
      expect(stdout).toContain("HOME_EXISTS=no");
      if (spawnSync("pnpm", ["--version"], { encoding: "utf8" }).status === 0) {
        expect(stdout).toMatch(/PNPM=[0-9]+\.[0-9]+\.[0-9]+/u);
      }
    },
  );
});
