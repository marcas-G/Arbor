import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkBrokerControlsV2ForMode } from "@arbor/domain";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildBwrapPlan,
  buildBwrapPlanWithRuntime,
  evaluateLinuxAbstractUnixIsolation,
  LANDLOCK_ABSTRACT_UNIX_LAUNCHER_SCRIPT,
  LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
  LINUX_SANDBOX_EXECUTABLES,
  parseLandlockAbiOutput,
  parseLinuxKernelVersion,
  probeLinuxBwrap,
  probeLinuxBwrapHost,
} from "../src/index.js";
import {
  handleFor,
  makeRoot,
  policyFor,
} from "./native-posix-policy/support.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const hostLandlockAbiVersion = (): number | null => {
  if (
    process.platform !== "linux" ||
    !existsSync(LINUX_LANDLOCK_LAUNCHER_EXECUTABLE)
  ) {
    return null;
  }
  try {
    const stdout = execFileSync(
      LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
      [
        "-I",
        "-S",
        "-c",
        "import ctypes;l=ctypes.CDLL(None);l.syscall.restype=ctypes.c_long;print(l.syscall(444,ctypes.c_void_p(0),ctypes.c_size_t(0),ctypes.c_uint32(1)))",
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    return parseLandlockAbiOutput(stdout);
  } catch {
    return null;
  }
};

const canRunLiveBwrapLandlock = (): boolean => {
  if (process.platform !== "linux") return false;
  if (
    !existsSync(LINUX_SANDBOX_EXECUTABLES.bwrap) ||
    !existsSync(LINUX_SANDBOX_EXECUTABLES.setpriv) ||
    !existsSync(LINUX_LANDLOCK_LAUNCHER_EXECUTABLE)
  ) {
    return false;
  }
  const abi = hostLandlockAbiVersion();
  if (abi === null || abi < 6) return false;
  try {
    execFileSync(
      LINUX_SANDBOX_EXECUTABLES.bwrap,
      [
        "--unshare-user",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--proc",
        "/proc",
        "--",
        "/bin/true",
      ],
      { timeout: 5_000, stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
};

describe("Linux Enabled-mode abstract AF_UNIX isolation via Landlock ABI v6 (#429)", () => {
  it("parses Linux kernel versions and Landlock ABI probe output cleanly", () => {
    expect(parseLinuxKernelVersion("6.12.115+deb13.1-amd64")).toEqual({
      major: 6,
      minor: 12,
    });
    expect(parseLinuxKernelVersion("6.8.0-49-generic")).toEqual({
      major: 6,
      minor: 8,
    });
    expect(parseLinuxKernelVersion("invalid")).toBeUndefined();
    expect(parseLandlockAbiOutput("6\n")).toBe(6);
    expect(parseLandlockAbiOutput("-1\n")).toBeNull();
    expect(parseLandlockAbiOutput(undefined)).toBeNull();
  });

  it("evaluates Enforced on Linux 6.12+ ABI v6 and gracefully Degraded on older kernels or missing launcher", () => {
    const enforced = evaluateLinuxAbstractUnixIsolation({
      platform: "linux",
      osRelease: "6.12.115+deb13.1-amd64",
      launcherAvailable: true,
      probedLandlockAbiVersion: 6,
    });
    expect(enforced).toMatchObject({
      status: "Enforced",
      mechanism: "landlock-abi-v6",
      landlockAbiVersion: 6,
    });

    const oldKernel = evaluateLinuxAbstractUnixIsolation({
      platform: "linux",
      osRelease: "6.8.0-49-generic",
      launcherAvailable: true,
      probedLandlockAbiVersion: 4,
    });
    expect(oldKernel).toMatchObject({
      status: "Degraded",
      mechanism: "none",
      landlockAbiVersion: 4,
      reason: "KernelBelow6_12",
    });
    expect(oldKernel.notice).toContain("Restricted");

    const disabledLsm = evaluateLinuxAbstractUnixIsolation({
      platform: "linux",
      osRelease: "6.12.1",
      lsmList: "capability,yama,apparmor",
      launcherAvailable: true,
    });
    expect(disabledLsm).toMatchObject({
      status: "Degraded",
      mechanism: "none",
      landlockAbiVersion: null,
      reason: "LandlockDisabled",
    });

    const missingLauncher = evaluateLinuxAbstractUnixIsolation({
      platform: "linux",
      osRelease: "6.12.1",
      launcherAvailable: false,
      probedLandlockAbiVersion: 6,
    });
    expect(missingLauncher).toMatchObject({
      status: "Degraded",
      mechanism: "none",
      reason: "LauncherUnavailable",
    });

    const nonLinux = evaluateLinuxAbstractUnixIsolation({
      platform: "darwin",
    });
    expect(nonLinux).toMatchObject({
      status: "NotApplicable",
      mechanism: "none",
      reason: "NonLinuxPlatform",
    });
  });

  it("wraps Enabled bwrap plans with isolated python3 -I -S Landlock launcher before setpriv, omits wrapper in Restricted/Disabled, and degrades cleanly without launcher", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const enabledPolicy = {
      ...policyFor(root),
      kind: "OsEnforcedProcessPolicyV2" as const,
      networkPolicy: {
        version: 1 as const,
        mode: "Enabled" as const,
        destinations: [],
      },
      networkBrokerControls: networkBrokerControlsV2ForMode("Enabled"),
    };
    const disabledPolicy = {
      ...policyFor(root),
      kind: "OsEnforcedProcessPolicyV2" as const,
      networkPolicy: {
        version: 1 as const,
        mode: "Disabled" as const,
        destinations: [],
      },
      networkBrokerControls: networkBrokerControlsV2ForMode("Disabled"),
    };

    const wrapped = buildBwrapPlanWithRuntime(
      {
        policy: enabledPolicy,
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: ["--flag"],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      LINUX_SANDBOX_EXECUTABLES.setpriv,
      LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
    );
    expect(wrapped._tag).toBe("Ready");
    if (wrapped._tag === "Ready") {
      expect(wrapped.argv).not.toContain("--unshare-net");
      const launcherIndex = wrapped.argv.indexOf(
        LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
      );
      const setprivIndex = wrapped.argv.indexOf(
        LINUX_SANDBOX_EXECUTABLES.setpriv,
      );
      expect(launcherIndex).toBeGreaterThan(0);
      expect(setprivIndex).toBe(launcherIndex + 5);
      expect(wrapped.argv.slice(launcherIndex, setprivIndex)).toEqual([
        LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
        "-I",
        "-S",
        "-c",
        LANDLOCK_ABSTRACT_UNIX_LAUNCHER_SCRIPT,
      ]);
    }

    // Without launcher executable, Enabled gracefully degrades to setpriv directly
    const degraded = buildBwrapPlanWithRuntime(
      {
        policy: enabledPolicy,
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      LINUX_SANDBOX_EXECUTABLES.setpriv,
      undefined,
    );
    expect(degraded._tag).toBe("Ready");
    if (degraded._tag === "Ready") {
      expect(degraded.argv).not.toContain(LINUX_LANDLOCK_LAUNCHER_EXECUTABLE);
      expect(degraded.argv).toContain(LINUX_SANDBOX_EXECUTABLES.setpriv);
    }

    // Disabled/Restricted modes already use --unshare-net and must NOT add Landlock wrapper overhead
    const isolatedNetPlan = buildBwrapPlanWithRuntime(
      {
        policy: disabledPolicy,
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      },
      "AAAA",
      LINUX_SANDBOX_EXECUTABLES.setpriv,
      LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
    );
    expect(isolatedNetPlan._tag).toBe("Ready");
    if (isolatedNetPlan._tag === "Ready") {
      expect(isolatedNetPlan.argv).toContain("--unshare-net");
      expect(isolatedNetPlan.argv).not.toContain(
        LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
      );
    }
  });

  it("surfaces non-blocking abstractUnixIsolation diagnostic in probeLinuxBwrap without failing older kernels", async () => {
    const capOldKernel = await probeLinuxBwrap({
      platform: "linux",
      osRelease: "6.8.0-49-generic",
      landlockAbiVersion: 4,
      landlockLauncherAvailable: true,
      run: async (command, args) => {
        if (args[0] === "--version") return "bubblewrap 0.8.0";
        if (args[0] === "--help")
          return command === "/usr/bin/setpriv"
            ? "--seccomp-filter"
            : "--seccomp --disable-userns --assert-userns-disabled";
        return "ok";
      },
      readFile: async (path) =>
        path.endsWith("cgroup.controllers")
          ? "cpu memory pids"
          : path.endsWith("lsm")
            ? "capability,landlock"
            : "kill trap errno",
    });
    expect(capOldKernel.abstractUnixIsolation).toMatchObject({
      status: "Degraded",
      reason: "KernelBelow6_12",
      landlockAbiVersion: 4,
    });
    // Required prerequisites remain unaffected (graceful degradation, never blocks Enabled)
    expect(capOldKernel.prerequisites.bwrapExecutable).toBe(
      "PrerequisiteDetected",
    );
    expect(capOldKernel.prerequisites.seccompInterface).toBe(
      "PrerequisiteDetected",
    );
  });

  it.runIf(canRunLiveBwrapLandlock())(
    "live Linux 6.12+: blocks host abstract AF_UNIX (EPERM) in Enabled mode while keeping pathname AF_UNIX, SSH_AUTH_SOCK, and -I isolation working",
    async () => {
      // Probe reports real Enforced Landlock ABI v6+ on this host
      const hostCap = await probeLinuxBwrapHost();
      expect(hostCap.abstractUnixIsolation).toMatchObject({
        status: "Enforced",
        mechanism: "landlock-abi-v6",
      });
      expect(
        hostCap.abstractUnixIsolation?.landlockAbiVersion ?? 0,
      ).toBeGreaterThanOrEqual(6);

      const wsRoot = makeTempDir("arbor-landlock-live-ws-");
      const sockDir = makeTempDir("arbor-landlock-live-sock-");
      const workDir = join(wsRoot, "work");
      mkdirSync(workDir, { recursive: true });
      // Hostile ctypes.py inside workspace cwd must be completely ignored by `python3 -I -S`
      writeFileSync(
        join(workDir, "ctypes.py"),
        "raise RuntimeError('WORKSPACE_CTYPES_HIJACK_SHOULD_NEVER_RUN')\n",
      );

      const abstractName = `arbor-landlock-test-${process.pid}-${randomBytes(6).toString("hex")}`;
      const sshAgentSockPath = join(sockDir, "agent.sock");
      const hostResultPath = join(sockDir, "host-server-state.txt");

      // Start host-side abstract AF_UNIX listener AND host-side pathname SSH agent mock
      const hostServer = spawn(
        LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
        [
          "-I",
          "-c",
          [
            "import selectors, socket, sys",
            "abs_name, path_sock, state_file = sys.argv[1], sys.argv[2], sys.argv[3]",
            "s_abs = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
            "s_abs.bind('\\0' + abs_name)",
            "s_abs.listen(5)",
            "s_abs.setblocking(False)",
            "s_path = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
            "s_path.bind(path_sock)",
            "s_path.listen(5)",
            "s_path.setblocking(False)",
            "sel = selectors.DefaultSelector()",
            "sel.register(s_abs, selectors.EVENT_READ, 'abs')",
            "sel.register(s_path, selectors.EVENT_READ, 'path')",
            "abs_hits = 0",
            "path_hits = 0",
            "sys.stdout.write('READY\\n'); sys.stdout.flush()",
            "import time",
            "deadline = time.monotonic() + 15",
            "while time.monotonic() < deadline:",
            "  for key, _ in sel.select(timeout=0.05):",
            "    conn, _ = key.fileobj.accept()",
            "    if key.data == 'abs':",
            "      abs_hits += 1",
            "      conn.sendall(b'HOST_ABSTRACT_LEAK')",
            "    else:",
            "      path_hits += 1",
            "      conn.sendall(b'SSH_AGENT_PATH_OK')",
            "    conn.close()",
            "    if path_hits >= 1:",
            "      with open(state_file, 'w') as f: f.write(f'{abs_hits},{path_hits}')",
            "      sys.exit(0)",
            "with open(state_file, 'w') as f: f.write(f'{abs_hits},{path_hits}')",
          ].join("\n"),
          abstractName,
          sshAgentSockPath,
          hostResultPath,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );

      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          let buf = "";
          const onData = (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            if (buf.includes("READY")) {
              hostServer.stdout.off("data", onData);
              resolveReady();
            }
          };
          hostServer.stdout.on("data", onData);
          hostServer.once("exit", (code) => {
            rejectReady(
              new Error(`host server exited early with code ${code}`),
            );
          });
        });

        const basePolicy = policyFor(wsRoot);
        const plan = buildBwrapPlan({
          policy: {
            ...basePolicy,
            kind: "OsEnforcedProcessPolicyV2" as const,
            admittedMounts: [
              { ref: "workspace", rootPath: wsRoot, access: "ReadWrite" },
            ],
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            networkBrokerControls: networkBrokerControlsV2ForMode("Enabled"),
            sshAgentForwarding: true,
          },
          handle: {
            handleId: basePolicy.sandboxHandleId,
            rootPath: wsRoot,
            mounts: [
              {
                ref: "workspace",
                rootPath: wsRoot,
                access: "ReadWrite",
                region: {} as never,
              },
            ],
            writableRegions: [],
          },
          executable: LINUX_LANDLOCK_LAUNCHER_EXECUTABLE,
          args: [
            "-I",
            "-c",
            [
              "import errno, os, socket, sys",
              "abs_name = sys.argv[1]",
              "# 1. Host abstract AF_UNIX socket MUST fail with EPERM under Landlock ABI v6",
              "c_abs = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
              "try:",
              "  c_abs.connect('\\0' + abs_name)",
              "  sys.stderr.write('UNEXPECTED_ABSTRACT_CONNECT\\n')",
              "  sys.exit(10)",
              "except PermissionError as e:",
              "  assert e.errno == errno.EPERM, f'expected EPERM, got {e}'",
              "finally:",
              "  c_abs.close()",
              "# 2. Intra-sandbox pathname AF_UNIX in /tmp MUST work",
              "srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
              "srv.bind('/tmp/in-sandbox.sock')",
              "srv.listen(1)",
              "cli = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
              "cli.connect('/tmp/in-sandbox.sock')",
              "acc, _ = srv.accept()",
              "acc.sendall(b'LOCAL_PATH_OK')",
              "assert cli.recv(64) == b'LOCAL_PATH_OK'",
              "cli.close(); acc.close(); srv.close()",
              "# 3. Authorized mounted pathname SSH_AUTH_SOCK MUST still work",
              "ssh_sock = os.environ['SSH_AUTH_SOCK']",
              "c_ssh = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)",
              "c_ssh.connect(ssh_sock)",
              "assert c_ssh.recv(64) == b'SSH_AGENT_PATH_OK'",
              "c_ssh.close()",
              "print('LANDLOCK_LIVE_VERIFIED')",
            ].join("\n"),
            abstractName,
          ],
          cwd: { mount: "workspace", path: "work" },
          ambientEnvironment: {
            SSH_AUTH_SOCK: sshAgentSockPath,
          },
        });
        expect(plan._tag).toBe("Ready");
        if (plan._tag !== "Ready") return;

        const stdout = execFileSync(
          LINUX_SANDBOX_EXECUTABLES.bwrap,
          [...plan.argv],
          { encoding: "utf8", timeout: 10_000 },
        );
        expect(stdout).toContain("LANDLOCK_LIVE_VERIFIED");

        // Wait briefly for host server to record hits and exit cleanly
        await new Promise<void>((resolveExit) => {
          if (hostServer.exitCode !== null) {
            resolveExit();
            return;
          }
          hostServer.once("exit", () => resolveExit());
        });
        const stateText = existsSync(hostResultPath)
          ? execFileSync("cat", [hostResultPath], { encoding: "utf8" }).trim()
          : "";
        expect(stateText).toBe("0,1");
      } finally {
        if (hostServer.exitCode === null) {
          hostServer.kill("SIGKILL");
        }
      }
    },
    20_000,
  );
});
