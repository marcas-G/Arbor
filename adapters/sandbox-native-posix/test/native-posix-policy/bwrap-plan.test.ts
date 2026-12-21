import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

const createUnixSocketInode = (socketPath: string): void => {
  execFileSync("python3", [
    "-c",
    "import os,socket,sys; p=sys.argv[1]; os.chdir(os.path.dirname(p)); s=socket.socket(socket.AF_UNIX); s.bind(os.path.basename(p))",
    socketPath,
  ]);
};

import { join } from "node:path";
import { networkBrokerControlsV2ForMode } from "@arbor/domain";
import { describe, expect, it } from "vitest";
import { buildBwrapPlan, buildSeatbeltProfile } from "../../src/index.js";
import { handleFor, makeRoot, policyFor, roots } from "./support.js";

describe("native POSIX sandbox policy plans", () => {
  it("builds closed bwrap argv with private network, exact mount roots, scrubbed env and bounded cwd", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const policy = policyFor(root);
    const plan = buildBwrapPlan({
      policy,
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
      args: ["--safe"],
      cwd: { mount: "workspace", path: "work" },
      ambientEnvironment: { PATH: "/host/bin", LANG: "C", SECRET_KEY: "never" },
    });
    expect(plan._tag).toBe("Ready");
    if (plan._tag !== "Ready") return;
    expect(plan.argv).toContain("--unshare-user");
    expect(plan.argv).toContain("--unshare-pid");
    expect(plan.argv).toContain("--unshare-net");
    expect(plan.argv).toContain("--bind");
    expect(plan.argv).not.toContain("--share-net");
    const runTmpfsIndex = plan.argv.indexOf("/run");
    expect(runTmpfsIndex).toBeGreaterThan(0);
    expect(plan.argv[runTmpfsIndex - 1]).toBe("--tmpfs");
    for (const hostPath of [
      "/etc/ssl",
      "/etc/pki",
      "/etc/ca-certificates",
      "/etc/passwd",
      "/etc/hosts",
    ]) {
      if (existsSync(hostPath)) {
        const idx = plan.argv.indexOf(hostPath);
        expect(plan.argv.slice(idx - 1, idx + 2)).toEqual([
          "--ro-bind",
          hostPath,
          hostPath,
        ]);
      }
    }
    const safePathSuffix = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    expect(plan.env.PATH).toBeDefined();
    expect(plan.env.PATH?.endsWith(safePathSuffix)).toBe(true);
    expect(plan.env.PATH?.includes("/host/bin")).toBe(false);
    expect(plan.env.LANG).toBe("C");
    expect(plan.env.HOME).toBe("/tmp");
    expect(plan.env.TMPDIR).toBe("/tmp");
    expect(plan.env).not.toHaveProperty("SECRET_KEY");
    expect(plan.requestedLimits).toEqual(policy.limits);
    expect(
      plan.argv.slice(
        plan.argv.indexOf("--chdir"),
        plan.argv.indexOf("--chdir") + 2,
      ),
    ).toEqual(["--chdir", "/arbor/mounts/workspace/work"]);
    expect(plan.argv.some((arg) => arg.includes("SECRET_KEY"))).toBe(false);
  });

  it.each(["../outside", "/etc", "work/../../etc"])(
    "rejects cwd escape %s",
    (path) => {
      const root = makeRoot();
      writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
      const plan = buildBwrapPlan({
        policy: policyFor(root),
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path },
        ambientEnvironment: {},
      });
      expect(plan).toMatchObject({
        _tag: "Unavailable",
        failureCode: "PathOutsideAdmittedMount",
      });
    },
  );

  it("rejects symlinked cwd escapes after realpath resolution", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const outside = mkdtempSync(join(tmpdir(), "arbor-native-posix-outside-"));
    roots.push(outside);
    symlinkSync(outside, join(root, "work", "escape"), "junction");
    const plan = buildBwrapPlan({
      policy: policyFor(root),
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "work/escape" },
      ambientEnvironment: {},
    });
    expect(plan).toMatchObject({
      _tag: "Unavailable",
      failureCode: "PathOutsideAdmittedMount",
    });
  });

  it("builds deny-default Seatbelt profile with exact read/write roots and network denied", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const profile = buildSeatbeltProfile({
      policy: { ...policyFor(root), providerId: "macos-seatbelt" },
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
    });
    expect(profile._tag).toBe("Ready");
    if (profile._tag !== "Ready") return;
    expect(profile.source).toContain("(deny default)");
    expect(profile.source).toContain('(allow file-read* (subpath "');
    expect(profile.source).toContain('(allow file-write* (subpath "');
    expect(profile.source).toContain("(deny network*)");
    expect(profile.source).not.toContain("allow network");
  });

  it.each([
    { version: 2, mode: "Disabled", destinations: [] },
    { version: 1, mode: "Disabled", destinations: ["https://example.com"] },
    { version: 1, mode: "Enabled", destinations: ["https://example.com"] },
    {
      version: 1,
      mode: "Restricted",
      destinations: ["https://example.com:443"],
    },
  ])(
    "rejects malformed network policy before planning: %j",
    (networkPolicy) => {
      const root = makeRoot();
      expect(
        buildBwrapPlan({
          policy: { ...policyFor(root), networkPolicy: networkPolicy as never },
          handle: handleFor(root),
          executable: "bash",
          args: [],
          cwd: { mount: "workspace", path: "work" },
          ambientEnvironment: {},
        }),
      ).toMatchObject({
        _tag: "Unavailable",
        failureCode: "InvalidNetworkPolicy",
      });
    },
  );

  it("rejects Restricted networking without an installed broker", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const policy = {
      ...policyFor(root),
      networkPolicy: {
        version: 1 as const,
        mode: "Restricted" as const,
        destinations: ["https://example.com"],
      },
    };
    expect(
      buildBwrapPlan({
        policy,
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      }),
    ).toMatchObject({
      _tag: "Unavailable",
      failureCode: "NetworkBrokerUnavailable",
    });
  });

  it("rejects a regular file masquerading as the broker socket", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const brokerDirectory = mkdtempSync(
      join(tmpdir(), "arbor-native-network-binding-"),
    );
    roots.push(brokerDirectory);
    const socketPath = join(brokerDirectory, "egress.sock");
    writeFileSync(socketPath, "not a socket");
    const certificatePath = join(root, "authority.pem");
    writeFileSync(certificatePath, "certificate");
    const plan = buildBwrapPlan({
      policy: {
        ...policyFor(root),
        networkPolicy: {
          version: 1,
          mode: "Enabled",
          destinations: [],
        },
      },
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "work" },
      ambientEnvironment: {},
      networkBroker: {
        socketDirectory: realpathSync(brokerDirectory),
        socketPath: realpathSync(socketPath),
        certificatePath: realpathSync(certificatePath),
        helperPath: realpathSync(certificatePath),
        proxyPort: 3128,
        close: async () => undefined,
      },
    });
    expect(plan).toMatchObject({
      _tag: "Unavailable",
      failureCode: "NetworkBrokerBindingInvalid",
    });
  });

  it("drops environment variables outside the shared sandbox allowlist even when policy names them", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    const policy = {
      ...policyFor(root),
      environmentAllowlist: ["PATH", "AWS_SECRET_ACCESS_KEY"],
    };
    const plan = buildBwrapPlan({
      policy,
      handle: handleFor(root),
      executable: join(root, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "work" },
      ambientEnvironment: {
        PATH: "/host/bin",
        AWS_SECRET_ACCESS_KEY: "secret",
      },
    });
    expect(plan._tag).toBe("Ready");
    if (plan._tag === "Ready") {
      expect(
        plan.env.PATH?.endsWith("/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"),
      ).toBe(true);
      expect(plan.env.PATH?.includes("/host/bin")).toBe(false);
      expect(plan.env).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    }
  });

  it.skipIf(process.platform !== "linux")(
    "resolves the shell executor's bare bash name without using ambient PATH",
    () => {
      const root = makeRoot();
      writeFileSync(join(root, "bin", "bash"), "#!/bin/sh\nexit 42\n");
      const plan = buildBwrapPlan({
        policy: policyFor(root),
        handle: handleFor(root),
        executable: "bash",
        args: ["-lc", "printf bare-shell-ok"],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: { PATH: join(root, "bin") },
      });
      expect(plan._tag).toBe("Ready");
      if (plan._tag !== "Ready") return;
      expect(plan.argv.slice(-3)).toEqual([
        realpathSync("/usr/bin/bash"),
        "-lc",
        "printf bare-shell-ok",
      ]);
    },
  );

  it("rejects pre-existing host S_IFSOCK inside a ReadOnly admitted mount", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    createUnixSocketInode(join(root, "work", "host.sock"));
    const base = policyFor(root);
    const handle = handleFor(root);
    const plan = buildBwrapPlan({
      policy: {
        ...base,
        profile: "ReadOnly",
        admittedMounts: base.admittedMounts.map((mount) => ({
          ...mount,
          access: "ReadOnly" as const,
        })),
      },
      handle: {
        ...handle,
        mounts: handle.mounts.map((mount) => ({
          ...mount,
          access: "ReadOnly" as const,
        })),
      },
      executable: join(root, "bin", "tool"),
      args: [],
      cwd: { mount: "workspace", path: "work" },
      ambientEnvironment: {},
    });
    expect(plan).toMatchObject({
      _tag: "Unavailable",
      failureCode: "HostSocketInMount",
    });
  });

  it("does not block ReadWrite workspace mounts on stray sockets or chmod 000 subdirectories (BE-P1-09)", () => {
    const root = makeRoot();
    writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
    createUnixSocketInode(join(root, "work", "stray.sock"));
    const locked = join(root, "work", "unreadable");
    mkdirSync(locked, { mode: 0o000 });
    try {
      const plan = buildBwrapPlan({
        policy: policyFor(root),
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
      });
      expect(plan._tag).toBe("Ready");
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it.skipIf(process.platform !== "linux")(
    "accepts declared git-proxy.sock and configures non-MITM url.insteadOf env while rejecting undeclared socket directory entries",
    () => {
      const root = makeRoot();
      writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
      const brokerDir = mkdtempSync(
        join(tmpdir(), "arbor-native-extra-sockets-"),
      );
      roots.push(brokerDir);
      createUnixSocketInode(join(brokerDir, "egress.sock"));
      createUnixSocketInode(join(brokerDir, "git-proxy.sock"));
      const helperPath = join(root, "bin", "net-helper.mjs");
      writeFileSync(helperPath, "export {};\n");
      const base = policyFor(root);
      const v2Policy = {
        ...base,
        kind: "OsEnforcedProcessPolicyV2" as const,
        networkPolicy: {
          version: 1 as const,
          mode: "Enabled" as const,
          destinations: [],
        },
        networkBrokerControls: networkBrokerControlsV2ForMode("Enabled"),
      };
      const ready = buildBwrapPlan({
        policy: v2Policy,
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
        networkBroker: {
          protocol: "V2",
          socketDirectory: realpathSync(brokerDir),
          socketPath: realpathSync(join(brokerDir, "egress.sock")),
          helperPath: realpathSync(helperPath),
          extraSocketNames: ["git-proxy.sock"],
          gitProxyPort: 3129,
          gitProxyHosts: ["github.com", "gitlab.com"],
          proxyPort: 3128,
          close: async () => undefined,
        } as never,
      });
      expect(ready._tag).toBe("Ready");
      if (ready._tag === "Ready") {
        expect(ready.argv).not.toContain(
          "/arbor/runtime/git-credential-helper.mjs",
        );
        expect(ready.env.GIT_TERMINAL_PROMPT).toBe("0");
        expect(ready.env.GIT_CONFIG_COUNT).toBe("3");
        expect(ready.env.GIT_CONFIG_KEY_0).toBe(
          "http.http://127.0.0.1:3129/.proxy",
        );
        expect(ready.env.GIT_CONFIG_VALUE_0).toBe("");
        expect(ready.env.GIT_CONFIG_KEY_1).toBe(
          "url.http://127.0.0.1:3129/github.com/.insteadOf",
        );
        expect(ready.env.GIT_CONFIG_VALUE_1).toBe("https://github.com/");
        expect(ready.env.GIT_CONFIG_KEY_2).toBe(
          "url.http://127.0.0.1:3129/gitlab.com/.insteadOf",
        );
        expect(ready.env.GIT_CONFIG_VALUE_2).toBe("https://gitlab.com/");
      }

      mkdirSync(join(brokerDir, "unexpected"));
      const rejected = buildBwrapPlan({
        policy: v2Policy,
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {},
        networkBroker: {
          protocol: "V2",
          socketDirectory: realpathSync(brokerDir),
          socketPath: realpathSync(join(brokerDir, "egress.sock")),
          helperPath: realpathSync(helperPath),
          extraSocketNames: ["git-proxy.sock"],
          proxyPort: 3128,
          close: async () => undefined,
        } as never,
      });
      expect(rejected).toMatchObject({
        _tag: "Unavailable",
        failureCode: "NetworkBrokerBindingInvalid",
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "never mounts SSH_AUTH_SOCK or known_hosts in Enabled mode unless sshAgentForwarding is explicitly true",
    () => {
      const root = makeRoot();
      writeFileSync(join(root, "bin", "tool"), "#!/bin/sh\nexit 0\n");
      const fakeHome = mkdtempSync(join(tmpdir(), "arbor-ssh-home-"));
      roots.push(fakeHome);
      mkdirSync(join(fakeHome, ".ssh"), { mode: 0o700 });
      const knownHosts = join(fakeHome, ".ssh", "known_hosts");
      const privateKey = join(fakeHome, ".ssh", "id_ed25519");
      writeFileSync(knownHosts, "github.com ssh-ed25519 AAAA\n");
      writeFileSync(privateKey, "PRIVATE-KEY-MUST-NOT-MOUNT\n");
      const sshSock = join(fakeHome, "agent.sock");
      createUnixSocketInode(sshSock);

      const base = policyFor(root);
      const ambientEnvironment = {
        HOME: fakeHome,
        SSH_AUTH_SOCK: sshSock,
        HTTPS_PROXY: "http://proxy.corp.local:8080",
        no_proxy: "localhost,127.0.0.1",
        SECRET_API_KEY: "must-not-leak",
      };
      const enabledBase = {
        ...base,
        kind: "OsEnforcedProcessPolicyV2" as const,
        networkPolicy: {
          version: 1 as const,
          mode: "Enabled" as const,
          destinations: [],
        },
        networkBrokerControls: networkBrokerControlsV2ForMode("Enabled"),
      };

      // Enabled without sshAgentForwarding (omitted AND explicit false) MUST NOT mount SSH or known_hosts.
      for (const enabledNoSsh of [
        enabledBase,
        { ...enabledBase, sshAgentForwarding: false as const },
      ]) {
        const plan = buildBwrapPlan({
          policy: enabledNoSsh,
          handle: handleFor(root),
          executable: join(root, "bin", "tool"),
          args: [],
          cwd: { mount: "workspace", path: "work" },
          ambientEnvironment,
        });
        expect(plan._tag).toBe("Ready");
        if (plan._tag === "Ready") {
          expect(plan.argv).not.toContain("--unshare-net");
          expect(plan.argv).toContain("--unshare-user");
          expect(plan.argv).toContain("--unshare-pid");
          expect(plan.argv).toContain("--unshare-ipc");
          expect(plan.argv).toContain("--unshare-uts");
          expect(plan.argv).not.toContain("/run/arbor-ssh-agent.sock");
          expect(plan.argv).not.toContain("/tmp/.ssh/known_hosts");
          expect(plan.argv).not.toContain(sshSock);
          expect(plan.argv).not.toContain(knownHosts);
          expect(plan.argv).not.toContain(privateKey);
          expect(plan.argv).not.toContain(join(fakeHome, ".ssh"));
          expect(plan.argv).not.toContain(
            "/arbor/runtime/network-proxy-helper.mjs",
          );
          expect(plan.env.SSH_AUTH_SOCK).toBeUndefined();
          expect(plan.env.HTTPS_PROXY).toBe("http://proxy.corp.local:8080");
          expect(plan.env.no_proxy).toBe("localhost,127.0.0.1");
          expect(plan.env.SECRET_API_KEY).toBeUndefined();
        }
      }

      // Enabled with explicit sshAgentForwarding: true mounts ONLY validated SSH_AUTH_SOCK and read-only known_hosts.
      const enabledWithSshPlan = buildBwrapPlan({
        policy: { ...enabledBase, sshAgentForwarding: true },
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment,
      });
      expect(enabledWithSshPlan._tag).toBe("Ready");
      if (enabledWithSshPlan._tag === "Ready") {
        expect(enabledWithSshPlan.argv).not.toContain("--unshare-net");
        expect(enabledWithSshPlan.argv).toContain("/run/arbor-ssh-agent.sock");
        expect(enabledWithSshPlan.argv).toContain("/tmp/.ssh/known_hosts");
        expect(enabledWithSshPlan.argv).not.toContain(privateKey);
        expect(enabledWithSshPlan.argv).not.toContain(join(fakeHome, ".ssh"));
        expect(enabledWithSshPlan.env.SSH_AUTH_SOCK).toBe(
          "/run/arbor-ssh-agent.sock",
        );
        expect(enabledWithSshPlan.env.HTTPS_PROXY).toBe(
          "http://proxy.corp.local:8080",
        );
        expect(enabledWithSshPlan.env.SECRET_API_KEY).toBeUndefined();
      }

      // Independent verification copies NEVER inherit SSH agent forwarding even if the flag is set.
      const verificationPlan = buildBwrapPlan({
        policy: {
          ...enabledBase,
          kind: "IndependentVerificationProcessPolicyV1" as const,
          networkPolicy: {
            version: 1 as const,
            mode: "Disabled" as const,
            destinations: [],
          },
          networkBrokerControls: networkBrokerControlsV2ForMode("Disabled"),
          sshAgentForwarding: true,
          verificationBinding: {} as never,
          verificationMountQualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
        },
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment,
      });
      expect(verificationPlan._tag).toBe("Ready");
      if (verificationPlan._tag === "Ready") {
        expect(verificationPlan.argv).toContain("--unshare-net");
        expect(verificationPlan.argv).not.toContain(
          "/run/arbor-ssh-agent.sock",
        );
        expect(verificationPlan.argv).not.toContain("/tmp/.ssh/known_hosts");
        expect(verificationPlan.env.SSH_AUTH_SOCK).toBeUndefined();
      }

      // Disabled mode without sshAgentForwarding must still pass --unshare-net and never mount SSH or host proxy env.
      const disabledPlan = buildBwrapPlan({
        policy: {
          ...base,
          kind: "OsEnforcedProcessPolicyV2" as const,
          networkPolicy: {
            version: 1 as const,
            mode: "Disabled" as const,
            destinations: [],
          },
          networkBrokerControls: networkBrokerControlsV2ForMode("Disabled"),
        },
        handle: handleFor(root),
        executable: join(root, "bin", "tool"),
        args: [],
        cwd: { mount: "workspace", path: "work" },
        ambientEnvironment: {
          HOME: fakeHome,
          SSH_AUTH_SOCK: sshSock,
          HTTPS_PROXY: "http://proxy.corp.local:8080",
        },
      });
      expect(disabledPlan._tag).toBe("Ready");
      if (disabledPlan._tag === "Ready") {
        expect(disabledPlan.argv).toContain("--unshare-net");
        expect(disabledPlan.argv).not.toContain("/run/arbor-ssh-agent.sock");
        expect(disabledPlan.argv).not.toContain("/tmp/.ssh/known_hosts");
        expect(disabledPlan.env.SSH_AUTH_SOCK).toBeUndefined();
        expect(disabledPlan.env.HTTPS_PROXY).toBeUndefined();
      }
    },
  );
});
