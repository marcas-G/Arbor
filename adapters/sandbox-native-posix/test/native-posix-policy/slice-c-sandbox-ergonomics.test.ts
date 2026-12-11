import { describe, expect, it } from "vitest";
import { brokerEnvironmentVariables } from "../../src/host-mount-socket-guard.js";
import { stripSystemdSupervisorStderr } from "../../src/index.js";

describe("Slice C native-posix sandbox ergonomics", () => {
  it("sets NO_PROXY and no_proxy for loopback inside --unshare-net", () => {
    const vars = brokerEnvironmentVariables(
      { proxyPort: 3128, gitProxyPort: 3129, gitProxyHosts: ["github.com"] },
      "V2",
    );
    expect(vars.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(vars.no_proxy).toBe("127.0.0.1,localhost,::1");
  });

  it("strips systemd supervisor status lines from stderr while keeping real command errors", () => {
    const raw = [
      "Running as unit: arbor-sandbox-12345.scope",
      "actual command stderr line 1",
      "actual command stderr line 2",
      "Finished with result: success",
      "Main processes terminated with: code=exited/status=1",
      "Service runtime: 1.234s",
      "CPU time consumed: 500ms",
      "Memory peak: 42.0M",
    ].join("\n");
    expect(stripSystemdSupervisorStderr(raw)).toBe(
      "actual command stderr line 1\nactual command stderr line 2",
    );
  });

  it("preserves fatal resource-limit termination lines (oom-kill and killed signals) and strips invocation ID headers", () => {
    const oomRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835016523.service; invocation ID: 1e013e1eba22423b870888c92d6cd8d8",
      "Finished with result: oom-kill",
      "Main processes terminated with: code=killed/status=9/KILL",
      "Service runtime: 2.398s",
      "Memory peak: 4.0G",
    ].join("\n");
    expect(stripSystemdSupervisorStderr(oomRaw)).toBe(
      "Finished with result: oom-kill\nMain processes terminated with: code=killed/status=9/KILL",
    );

    const xcpuRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835018918.service; invocation ID: abc123",
      "Finished with result: signal",
      "Main processes terminated with: code=killed/status=24/XCPU",
      "CPU time consumed: 2min",
    ].join("\n");
    expect(stripSystemdSupervisorStderr(xcpuRaw)).toBe(
      "Finished with result: signal\nMain processes terminated with: code=killed/status=24/XCPU",
    );
  });

  it("strips normal code=exited statuses (0..127) while preserving signal-derived exit statuses (>=128)", () => {
    const normalExits = [
      "Running as unit: arbor-sandbox-9001-1.service; invocation ID: deadbeef",
      "Finished with result: success",
      "Main processes terminated with: code=exited/status=0",
      "Main processes terminated with: code=exited/status=1",
      "Main processes terminated with: code=exited, status=0/SUCCESS",
      "Main processes terminated with: code=exited, status=1/FAILURE",
      "Main processes terminated with: code=exited, status=127/n/a",
      "Finished with result: exit-code",
      "Service runtime: 12ms",
      "CPU time consumed: 8ms",
      "Memory peak: 4.0M",
    ].join("\n");
    expect(stripSystemdSupervisorStderr(normalExits)).toBe("");

    const resourceCpuPattern =
      /status=(?:9\/KILL|24\/XCPU|137\/n\/a|152\/n\/a)/u;

    const bwrapSigkillRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835020001.service; invocation ID: sigkill1",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited, status=137/n/a",
      "Service runtime: 2min 10ms",
      "CPU time consumed: 2min",
    ].join("\n");
    const bwrapSigkill = stripSystemdSupervisorStderr(bwrapSigkillRaw);
    expect(bwrapSigkill).toBe(
      "Main processes terminated with: code=exited, status=137/n/a",
    );
    expect(bwrapSigkill).toMatch(resourceCpuPattern);

    const bwrapSigxcpuRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835020002.service; invocation ID: sigxcpu1",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited, status=152/n/a",
      "CPU time consumed: 2min",
    ].join("\n");
    const bwrapSigxcpu = stripSystemdSupervisorStderr(bwrapSigxcpuRaw);
    expect(bwrapSigxcpu).toBe(
      "Main processes terminated with: code=exited, status=152/n/a",
    );
    expect(bwrapSigxcpu).toMatch(resourceCpuPattern);

    const bwrapSlashSigkillRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835020003.service",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited/status=137/n/a",
      "Service runtime: 2min",
    ].join("\n");
    const bwrapSlashSigkill =
      stripSystemdSupervisorStderr(bwrapSlashSigkillRaw);
    expect(bwrapSlashSigkill).toBe(
      "Main processes terminated with: code=exited/status=137/n/a",
    );
    expect(bwrapSlashSigkill).toMatch(resourceCpuPattern);

    const bwrapSigtermRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835020004.service",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited, status=143/n/a",
    ].join("\n");
    expect(stripSystemdSupervisorStderr(bwrapSigtermRaw)).toBe(
      "Main processes terminated with: code=exited, status=143/n/a",
    );

    const boundaryRaw = [
      "Running as unit: arbor-sandbox-3029039-1796835020005.service",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited, status=128/n/a",
    ].join("\n");
    expect(stripSystemdSupervisorStderr(boundaryRaw)).toBe(
      "Main processes terminated with: code=exited, status=128/n/a",
    );
  });
});
