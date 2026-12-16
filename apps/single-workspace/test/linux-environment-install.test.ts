import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installLinuxSandboxEnvironment,
  reinstallLinuxSandboxEnvironment,
} from "../src/transport/linux-environment-install.js";
import {
  LINUX_SETUP_LIMITS,
  matchesCpuLimitTerminationStderr,
  resolveLinuxSetupLimits,
} from "../src/transport/linux-sandbox-checks.js";

let root: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});
const prepare = async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "arbor-install-guard-")));
  vi.stubEnv("XDG_DATA_HOME", root);
  const parent = join(root, "Arbor");
  await mkdir(parent, { mode: 0o700 });
  return {
    parent,
    authority: join(parent, "sandbox-authority"),
    outputDirectory: join(root, "checks"),
  };
};

describe.runIf(process.platform === "linux")(
  "Linux first-install guards",
  () => {
    it("preserves an existing authority and does not start qualification", async () => {
      const { parent, authority, outputDirectory } = await prepare();
      await mkdir(authority, { mode: 0o700 });
      await writeFile(
        join(authority, "authority-bundle.json"),
        "preserve-exactly",
      );
      await expect(
        installLinuxSandboxEnvironment({ outputDirectory }),
      ).rejects.toThrow("already exists");
      expect(
        await readFile(join(authority, "authority-bundle.json"), "utf8"),
      ).toBe("preserve-exactly");
      expect(await readdir(parent)).toEqual(["sandbox-authority"]);
      await expect(
        readFile(join(outputDirectory, "result.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });
    it("preserves a concurrent install lock instead of removing or replacing it", async () => {
      const { parent, outputDirectory } = await prepare();
      const lock = join(parent, ".sandbox-authority-install.lock");
      await writeFile(lock, "other-installer", { flag: "wx", mode: 0o600 });
      await expect(
        installLinuxSandboxEnvironment({ outputDirectory }),
      ).rejects.toMatchObject({ code: "ELOCKED" });
      expect(await readFile(lock, "utf8")).toBe("other-installer");
      expect(await readdir(parent)).toEqual([
        ".sandbox-authority-install.lock",
      ]);
    });
    it("recovers an abandoned installer lock without replacing existing authority", async () => {
      const { parent, authority, outputDirectory } = await prepare();
      const lock = join(parent, ".sandbox-authority-install.lock");
      await mkdir(lock);
      const abandonedAt = new Date(Date.now() - 60_000);
      await utimes(lock, abandonedAt, abandonedAt);
      await mkdir(authority, { mode: 0o700 });
      await writeFile(join(authority, "sentinel"), "preserved");
      await expect(
        installLinuxSandboxEnvironment({ outputDirectory }),
      ).rejects.toThrow("already exists");
      expect(await readFile(join(authority, "sentinel"), "utf8")).toBe(
        "preserved",
      );
      expect(await readdir(parent)).toEqual(["sandbox-authority"]);
    });
    it("does not follow an authority-directory symlink", async () => {
      const { parent, authority, outputDirectory } = await prepare();
      const external = join(root as string, "external");
      await mkdir(external);
      await writeFile(join(external, "sentinel"), "unchanged");
      await symlink(external, authority);
      await expect(
        installLinuxSandboxEnvironment({ outputDirectory }),
      ).rejects.toThrow("already exists");
      expect(await readFile(join(external, "sentinel"), "utf8")).toBe(
        "unchanged",
      );
      expect(await readdir(parent)).toEqual(["sandbox-authority"]);
    });

    it("does not move an authority-directory symlink during requalification", async () => {
      const { parent, authority, outputDirectory } = await prepare();
      const external = join(root as string, "external-reinstall");
      await mkdir(external);
      await writeFile(join(external, "sentinel"), "unchanged");
      await symlink(external, authority);
      await expect(
        reinstallLinuxSandboxEnvironment({ outputDirectory }),
      ).rejects.toThrow("not a regular directory");
      expect(await readFile(join(external, "sentinel"), "utf8")).toBe(
        "unchanged",
      );
      expect(await readdir(parent)).toEqual(["sandbox-authority"]);
    });
  },
);

const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

describe("linux-sandbox-checks host compatibility", () => {
  it("accepts systemd 249 (Ubuntu 22.04) and systemd 255+ CPU-limit termination stderr formats", () => {
    expect(
      matchesCpuLimitTerminationStderr(
        "Running as unit: run-r123.scope\nMain process exited, code=killed, status=137",
      ),
    ).toBe(true);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=killed, status=152\n",
      ),
    ).toBe(true);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=killed, status=137/n/a",
      ),
    ).toBe(true);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=killed, status=152/n/a",
      ),
    ).toBe(true);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=killed, status=9/KILL",
      ),
    ).toBe(true);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=killed, status=24/XCPU",
      ),
    ).toBe(true);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=exited, status=0/SUCCESS",
      ),
    ).toBe(false);
    expect(
      matchesCpuLimitTerminationStderr(
        "Main process exited, code=exited, status=1370",
      ),
    ).toBe(false);
  });

  it("keeps default 4 GiB setup memory limit on high-RAM hosts and bounds it cleanly on low-RAM Linux hosts", () => {
    const highRam = resolveLinuxSetupLimits(16 * GiB);
    expect(highRam).toEqual(LINUX_SETUP_LIMITS);

    const vps16 = resolveLinuxSetupLimits(Math.round(1.6 * GiB));
    expect(vps16.memoryBytes).toBeGreaterThanOrEqual(512 * MiB);
    expect(vps16.memoryBytes).toBeLessThanOrEqual(1 * GiB);
    expect(vps16.memoryBytes % (256 * MiB)).toBe(0);
    expect(vps16.cpuTimeMs).toBeLessThanOrEqual(60_000);
    expect(vps16.wallTimeMs).toBeGreaterThan(vps16.cpuTimeMs);

    const vps2 = resolveLinuxSetupLimits(2 * GiB);
    expect(vps2.memoryBytes).toBeGreaterThanOrEqual(512 * MiB);
    expect(vps2.memoryBytes).toBeLessThanOrEqual(1280 * MiB);
  });
});
