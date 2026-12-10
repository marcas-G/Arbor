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
});
