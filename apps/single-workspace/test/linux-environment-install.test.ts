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
  ensureInternalLinuxSandboxReady,
  installLinuxSandboxEnvironment,
  reinstallLinuxSandboxEnvironment,
} from "../src/transport/linux-environment-install.js";
import {
  LINUX_SETUP_LIMITS,
  LINUX_SETUP_PROBE_CPU_TIME_MS,
  LINUX_SETUP_PROBE_WALL_TIME_MS,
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

  it("uses short second-scale probe limits while preserving full production validatedLimits", () => {
    expect(LINUX_SETUP_PROBE_CPU_TIME_MS).toBeGreaterThanOrEqual(1_000);
    expect(LINUX_SETUP_PROBE_CPU_TIME_MS).toBeLessThanOrEqual(5_000);
    expect(LINUX_SETUP_PROBE_WALL_TIME_MS).toBeGreaterThanOrEqual(1_000);
    expect(LINUX_SETUP_PROBE_WALL_TIME_MS).toBeLessThanOrEqual(5_000);
    expect(LINUX_SETUP_LIMITS.wallTimeMs).toBe(300_000);
    expect(LINUX_SETUP_LIMITS.cpuTimeMs).toBe(120_000);
  });
});

describe("ensureInternalLinuxSandboxReady", () => {
  it("fast-paths immediately when sandbox is already Supported", async () => {
    const { authority } = await prepare();
    const installSpy = vi.fn();
    const reinstallSpy = vi.fn();
    const res = await ensureInternalLinuxSandboxReady({
      platform: "linux",
      deps: {
        findConfig: () => undefined,
        isDisabledOverride: () => false,
        getPaths: () => ({
          protectedRoot: authority,
          sourceFile: join(authority, "authority-bundle.json"),
          highWaterFile: join(authority, "authority-high-water.json"),
          forensicDirectory: join(authority, "forensic"),
          sourceIdentity: "host:test",
        }),
        getSource: () => undefined,
        probe: async () =>
          ({ status: "Supported", failureCode: null }) as never,
        install: installSpy as never,
        reinstall: reinstallSpy as never,
      },
    });
    expect(res).toEqual({
      status: "ready",
      refreshed: false,
      authorityDirectory: authority,
    });
    expect(installSpy).not.toHaveBeenCalled();
    expect(reinstallSpy).not.toHaveBeenCalled();
  });

  it("auto-installs when missing and auto-refreshes when a regular authority directory drifted", async () => {
    const { authority } = await prepare();
    let probeCount = 0;
    const installSpy = vi.fn(async () => ({
      installed: true,
      status: "QualifiedCandidate",
      checks: [],
    }));
    const reinstallSpy = vi.fn(async () => ({
      installed: true,
      status: "QualifiedCandidate",
      checks: [],
    }));
    const paths = {
      protectedRoot: authority,
      sourceFile: join(authority, "authority-bundle.json"),
      highWaterFile: join(authority, "authority-high-water.json"),
      forensicDirectory: join(authority, "forensic"),
      sourceIdentity: "host:test",
    };

    const first = await ensureInternalLinuxSandboxReady({
      platform: "linux",
      deps: {
        findConfig: () => undefined,
        isDisabledOverride: () => false,
        getPaths: () => paths,
        getSource: () => undefined,
        probe: async () => {
          probeCount += 1;
          return {
            status: probeCount === 1 ? "Experimental" : "Supported",
            failureCode:
              probeCount === 1 ? "QualificationMaterialMismatch" : null,
          } as never;
        },
        install: installSpy as never,
        reinstall: reinstallSpy as never,
      },
    });
    expect(first).toEqual({
      status: "ready",
      refreshed: true,
      authorityDirectory: authority,
    });
    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(reinstallSpy).not.toHaveBeenCalled();

    // Simulate existing regular authority directory after an upgrade -> auto-refreshes via reinstall.
    await mkdir(authority, { mode: 0o700 });
    probeCount = 0;
    const second = await ensureInternalLinuxSandboxReady({
      platform: "linux",
      deps: {
        findConfig: () => undefined,
        isDisabledOverride: () => false,
        getPaths: () => paths,
        getSource: () => undefined,
        probe: async () => {
          probeCount += 1;
          return {
            status: probeCount === 1 ? "Experimental" : "Supported",
            failureCode:
              probeCount === 1 ? "QualificationMaterialMismatch" : null,
          } as never;
        },
        install: installSpy as never,
        reinstall: reinstallSpy as never,
      },
    });
    expect(second).toEqual({
      status: "ready",
      refreshed: true,
      authorityDirectory: authority,
    });
    expect(reinstallSpy).toHaveBeenCalledTimes(1);
  });

  it("auto-refreshes an existing Enabled-only authority missing the default Restricted tuple", async () => {
    const { authority } = await prepare();
    await mkdir(authority, { mode: 0o700 });
    let probeCount = 0;
    const reinstallSpy = vi.fn(async () => ({
      installed: true,
      status: "QualifiedCandidate",
      checks: [],
    }));
    const paths = {
      protectedRoot: authority,
      sourceFile: join(authority, "authority-bundle.json"),
      highWaterFile: join(authority, "authority-high-water.json"),
      forensicDirectory: join(authority, "forensic"),
      sourceIdentity: "host:test",
    };

    const res = await ensureInternalLinuxSandboxReady({
      platform: "linux",
      deps: {
        findConfig: () => undefined,
        isDisabledOverride: () => false,
        getPaths: () => paths,
        getSource: () => undefined,
        probe: async () => {
          probeCount += 1;
          return {
            status: "Supported",
            failureCode: null,
            networkModes:
              probeCount === 1 ? ["Enabled"] : ["Restricted", "Enabled"],
          } as never;
        },
        reinstall: reinstallSpy as never,
      },
    });
    expect(res).toEqual({
      status: "ready",
      refreshed: true,
      authorityDirectory: authority,
    });
    expect(reinstallSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks startup fail-closed (no fallback) on symlink authority or failed qualification", async () => {
    const { authority } = await prepare();
    const external = join(root as string, "ext-target");
    await mkdir(external);
    await symlink(external, authority);
    const paths = {
      protectedRoot: authority,
      sourceFile: join(authority, "authority-bundle.json"),
      highWaterFile: join(authority, "authority-high-water.json"),
      forensicDirectory: join(authority, "forensic"),
      sourceIdentity: "host:test",
    };

    const symlinkRes = await ensureInternalLinuxSandboxReady({
      platform: "linux",
      deps: {
        findConfig: () => undefined,
        isDisabledOverride: () => false,
        getPaths: () => paths,
        getSource: () => undefined,
        probe: async () =>
          ({
            status: "Experimental",
            failureCode: "QualificationMaterialMismatch",
          }) as never,
      },
    });
    expect(symlinkRes.status).toBe("blocked");

    await rm(authority, { force: true });
    const failedRes = await ensureInternalLinuxSandboxReady({
      platform: "linux",
      deps: {
        findConfig: () => undefined,
        isDisabledOverride: () => false,
        getPaths: () => paths,
        getSource: () => undefined,
        probe: async () =>
          ({
            status: "Unavailable",
            failureCode: "PrerequisitesMissing",
          }) as never,
        install: (async () => ({
          installed: false,
          status: "Failed",
          checks: [{ caseId: "file-rw", verdict: "FAIL" }],
        })) as never,
      },
    });
    expect(failedRes.status).toBe("blocked");
    if (failedRes.status === "blocked") {
      expect(failedRes.reason).toContain("file-rw");
    }
  });
});
