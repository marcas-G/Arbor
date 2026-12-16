import { describe, expect, it } from "vitest";
import {
  isSystemdLaunchError,
  stripSystemdSupervisorStderr,
} from "../src/index.js";

describe("stripSystemdSupervisorStderr (P0-4)", () => {
  it("completely strips real Linux systemd 255 supervisor lines on success", () => {
    const raw = [
      "Running as unit: arbor-sandbox-12345-1765450000000-abcd1234.service; invocation ID: 9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d",
      "Finished with result: success",
      "Main processes terminated with: code=exited, status=0/SUCCESS",
      "Service runtime: 18ms",
      "CPU time consumed: 14ms",
      "Memory peak: 3.1M (swap: 0B)",
      "",
    ].join("\n");

    expect(stripSystemdSupervisorStderr(raw)).toBe("");
  });

  it("strips systemd 255 exit-code and legacy slash formats while preserving fatal signal/oom-kill lines", () => {
    const normalExit = [
      "Running as unit: arbor-sandbox-99-1.service",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited, status=1/FAILURE",
      "Main processes terminated with: code=exited/status=0",
      "Service runtime: 1.002s",
      "CPU time consumed: 42ms",
      "Memory peak: 12.4M",
    ].join("\r\n");

    expect(stripSystemdSupervisorStderr(normalExit)).toBe("");

    const fatalKill = [
      "Running as unit: arbor-sandbox-99-2.service; invocation ID: abc123",
      "Finished with result: oom-kill",
      "Main processes terminated with: code=killed, status=9/KILL",
      "Service runtime: 2.3s",
    ].join("\n");

    expect(stripSystemdSupervisorStderr(fatalKill)).toBe(
      "Finished with result: oom-kill\nMain processes terminated with: code=killed, status=9/KILL",
    );
  });

  it("preserves real user stderr lines intact while stripping surrounding systemd lines", () => {
    const raw = [
      "Running as unit: arbor-sandbox-42-1.service",
      "",
      "error TS2322: Type 'string' is not assignable to type 'number'.",
      "  at src/index.ts:12:5",
      "",
      "Finished with result: exit-code",
      "Main processes terminated with: code=exited, status=2/INVALIDARGUMENT",
      "Service runtime: 120ms",
      "CPU time consumed: 95ms",
      "Memory peak: 48.0M",
    ].join("\n");

    expect(stripSystemdSupervisorStderr(raw)).toBe(
      [
        "error TS2322: Type 'string' is not assignable to type 'number'.",
        "  at src/index.ts:12:5",
      ].join("\n"),
    );
  });

  it("returns empty string for empty input", () => {
    expect(stripSystemdSupervisorStderr("")).toBe("");
  });
});

describe("isSystemdLaunchError", () => {
  it("does not misclassify systemd RuntimeMaxSec timeouts with non-numeric error codes as launch errors", () => {
    expect(
      isSystemdLaunchError({
        error: Object.assign(new Error("Command failed"), {
          code: null,
          signal: "SIGTERM",
        }),
        effectiveTimedOut: true,
        aborted: false,
        truncated: false,
      }),
    ).toBe(false);
  });

  it("ignores normal numeric exit codes, aborts, truncations, and null errors", () => {
    expect(
      isSystemdLaunchError({
        error: null,
        effectiveTimedOut: false,
        aborted: false,
        truncated: false,
      }),
    ).toBe(false);
    expect(
      isSystemdLaunchError({
        error: { code: 1 },
        effectiveTimedOut: false,
        aborted: false,
        truncated: false,
      }),
    ).toBe(false);
    expect(
      isSystemdLaunchError({
        error: { code: "SIGTERM" },
        effectiveTimedOut: false,
        aborted: true,
        truncated: false,
      }),
    ).toBe(false);
    expect(
      isSystemdLaunchError({
        error: { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
        effectiveTimedOut: false,
        aborted: false,
        truncated: true,
      }),
    ).toBe(false);
  });

  it("flags genuine non-timeout supervisor spawn failures", () => {
    expect(
      isSystemdLaunchError({
        error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
        effectiveTimedOut: false,
        aborted: false,
        truncated: false,
      }),
    ).toBe(true);
  });
});
