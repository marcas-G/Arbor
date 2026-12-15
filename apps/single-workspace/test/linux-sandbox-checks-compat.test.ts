import { describe, expect, it } from "vitest";
import {
  LINUX_SETUP_LIMITS,
  matchesCpuLimitTerminationStderr,
  resolveLinuxSetupLimits,
} from "../src/transport/linux-sandbox-checks.js";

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

    // 1.6 GiB VPS (1717 MiB): must stay safely below physical RAM to avoid swap thrashing
    const vps16 = resolveLinuxSetupLimits(Math.round(1.6 * GiB));
    expect(vps16.memoryBytes).toBeGreaterThanOrEqual(512 * MiB);
    expect(vps16.memoryBytes).toBeLessThanOrEqual(1 * GiB);
    expect(vps16.memoryBytes % (256 * MiB)).toBe(0);
    expect(vps16.cpuTimeMs).toBeLessThanOrEqual(60_000);
    expect(vps16.wallTimeMs).toBeGreaterThan(vps16.cpuTimeMs);

    // 2 GiB VPS: <= 1 GiB
    const vps2 = resolveLinuxSetupLimits(2 * GiB);
    expect(vps2.memoryBytes).toBeGreaterThanOrEqual(512 * MiB);
    expect(vps2.memoryBytes).toBeLessThanOrEqual(1280 * MiB);
  });
});
