import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildBwrapPlanWithRuntime } from "../src/policy-plan.js";
import {
  handleFor,
  makeRoot,
  policyFor,
} from "./native-posix-policy/support.js";

describe("Wave 6A — read-only dependency overlay mounts in bwrap plan", () => {
  it("emits --ro-bind args for valid node_modules and .venv overlays", () => {
    const workspaceRoot = makeRoot();
    writeFileSync(join(workspaceRoot, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const hostDepsRoot = makeRoot();
    const nm = join(hostDepsRoot, "node_modules");
    const venv = join(hostDepsRoot, "packages", "py", ".venv");
    mkdirSync(nm, { recursive: true });
    mkdirSync(venv, { recursive: true });
    const realNm = realpathSync.native(nm);
    const realVenv = realpathSync.native(venv);

    const base = policyFor(workspaceRoot);
    const plan = buildBwrapPlanWithRuntime(
      {
        policy: {
          ...base,
          readOnlyDependencyOverlays: [
            {
              mountRef: "workspace",
              relativePath: "packages/py/.venv",
              hostPath: realVenv,
            },
            {
              mountRef: "workspace",
              relativePath: "node_modules",
              hostPath: realNm,
            },
          ],
        },
        handle: handleFor(workspaceRoot),
        executable: join(workspaceRoot, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      "/usr/bin/setpriv",
    );

    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;
    const roIdx1 = plan.argv.indexOf(realNm);
    expect(roIdx1).toBeGreaterThan(0);
    expect(plan.argv[roIdx1 - 1]).toBe("--ro-bind");
    expect(plan.argv[roIdx1 + 1]).toBe("/arbor/mounts/workspace/node_modules");
    const roIdx2 = plan.argv.indexOf(realVenv);
    expect(roIdx2).toBeGreaterThan(0);
    expect(plan.argv[roIdx2 - 1]).toBe("--ro-bind");
    expect(plan.argv[roIdx2 + 1]).toBe(
      "/arbor/mounts/workspace/packages/py/.venv",
    );
    // Parent directory bind comes before nested overlay bind.
    expect(roIdx1).toBeLessThan(roIdx2);
  });

  it("rejects non-dependency relative paths and symlink host paths fail-closed", () => {
    const workspaceRoot = makeRoot();
    writeFileSync(join(workspaceRoot, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const hostRoot = makeRoot();
    const realDir = join(hostRoot, "actual_dir");
    const symDir = join(hostRoot, "node_modules");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, symDir);
    const base = policyFor(workspaceRoot);

    const badRel = buildBwrapPlanWithRuntime(
      {
        policy: {
          ...base,
          readOnlyDependencyOverlays: [
            {
              mountRef: "workspace",
              relativePath: "src/secret",
              hostPath: realpathSync.native(realDir),
            },
          ],
        },
        handle: handleFor(workspaceRoot),
        executable: join(workspaceRoot, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      "/usr/bin/setpriv",
    );
    expect(badRel).toEqual({
      _tag: "Unavailable",
      failureCode: "InvalidDependencyOverlay",
    });

    const badSym = buildBwrapPlanWithRuntime(
      {
        policy: {
          ...base,
          readOnlyDependencyOverlays: [
            {
              mountRef: "workspace",
              relativePath: "node_modules",
              hostPath: symDir,
            },
          ],
        },
        handle: handleFor(workspaceRoot),
        executable: join(workspaceRoot, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      "/usr/bin/setpriv",
    );
    expect(badSym).toEqual({
      _tag: "Unavailable",
      failureCode: "InvalidDependencyOverlay",
    });
  });

  it("rejects dependency overlays containing Unix domain sockets fail-closed", () => {
    const workspaceRoot = makeRoot();
    writeFileSync(join(workspaceRoot, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const hostRoot = makeRoot();
    const nm = join(hostRoot, "node_modules");
    mkdirSync(nm, { recursive: true });
    const sockPath = join(nm, "daemon.sock");
    execFileSync("python3", [
      "-c",
      "import os,socket,sys; p=sys.argv[1]; os.chdir(os.path.dirname(p)); s=socket.socket(socket.AF_UNIX); s.bind(os.path.basename(p))",
      sockPath,
    ]);
    const base = policyFor(workspaceRoot);
    const res = buildBwrapPlanWithRuntime(
      {
        policy: {
          ...base,
          readOnlyDependencyOverlays: [
            {
              mountRef: "workspace",
              relativePath: "node_modules",
              hostPath: realpathSync.native(nm),
            },
          ],
        },
        handle: handleFor(workspaceRoot),
        executable: join(workspaceRoot, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      "/usr/bin/setpriv",
    );
    expect(res).toEqual({
      _tag: "Unavailable",
      failureCode: "HostSocketInMount",
    });
  });
});
