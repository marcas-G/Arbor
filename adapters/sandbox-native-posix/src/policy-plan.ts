import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  decodeNetworkBrokerControlsV2,
  decodeNetworkPolicyV1,
} from "@arbor/domain";
import {
  type OsEnforcedSandboxProcessPolicy,
  type OsEnforcedSandboxProcessPolicyAny,
  projectSandboxEnvironment,
  SANDBOX_ENV_ALLOWLIST,
  type SandboxHandle,
  sandboxEnvironment,
} from "@arbor/ports";
import { resolveValidatedDependencyOverlays } from "./dependency-overlay-mounts.js";
import {
  brokerEnvironmentVariables,
  findHostSocketInDirectories,
  findHostSocketInMounts,
  hostNetworkProxyEnvironmentVariables,
  resolveAuthorizedSshAgentSocket,
  resolveHostDnsConfigMounts,
  resolveReadOnlyKnownHostsFile,
  SANDBOX_SSH_AGENT_SOCKET_PATH,
  SANDBOX_SSH_KNOWN_HOSTS_PATH,
  validateBrokerExtraSockets,
} from "./host-mount-socket-guard.js";
import { resolveHostNodeToolchainMounts } from "./host-toolchain-mounts.js";
import {
  LINUX_BWRAP_PROVIDER_ID,
  MACOS_SEATBELT_PROVIDER_ID,
  type PlanInput,
  type PolicyPlan,
  type SandboxNetworkBrokerBindingAny,
  type SeatbeltProfile,
} from "./types.js";

const safeRef = /^[a-z][a-z0-9_-]{0,63}$/u;
const safeEnvName = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const hostToolchainRoots = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/usr/local",
  // Debian-family tool selectors (cc, c++, java, ...) point through here.
  // The fixed symlink catalog is read-only; their targets must still exist
  // within the mounted toolchain.
  "/etc/alternatives",
  // V2 keeps TLS end-to-end and deliberately does not mount a generated CA.
  // Public clients therefore need the host's system trust store, read-only.
  "/etc/ssl",
  "/etc/pki",
  "/etc/ca-certificates",
  // Standard read-only NSS and host-resolver tables needed by git, curl, and
  // language runtimes inside --unshare-user / --unshare-net.
  "/etc/passwd",
  "/etc/hosts",
] as const;

const hostExecutableRoots = ["/usr/bin", "/bin", "/usr/local/bin"] as const;

const pathDepth = (targetPath: string): number =>
  normalize(targetPath)
    .split(/[/\\]+/u)
    .filter((segment) => segment.length > 0).length;

const within = (root: string, candidate: string): boolean => {
  const path = relative(root, candidate);
  return (
    path === "" ||
    (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
  );
};

const resolveHostExecutable = (executable: string): string | undefined => {
  // Shell executors submit a bare name (for example "bash"). Resolve it only
  // against the fixed toolchain mounts, never the inherited PATH or cwd.
  const candidates = isAbsolute(executable)
    ? [executable]
    : /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u.test(executable)
      ? hostExecutableRoots.map((root) => resolve(root, executable))
      : [];
  for (const candidate of candidates) {
    try {
      const canonical = realpathSync.native(candidate);
      if (hostExecutableRoots.some((root) => within(root, canonical)))
        return canonical;
    } catch {
      // A missing fixed toolchain root/name does not enable a PATH fallback.
    }
  }
  return undefined;
};

interface CanonicalMountRoot {
  readonly ref: string;
  readonly root: string;
  readonly access: "ReadOnly" | "ReadWrite";
}

const canonicalRoots = (
  policy: OsEnforcedSandboxProcessPolicyAny,
  handle: SandboxHandle,
): ReadonlyArray<CanonicalMountRoot> | undefined => {
  const boundMounts = handle.mounts;
  if (
    boundMounts === undefined ||
    boundMounts.length === 0 ||
    policy.admittedMounts.length !== boundMounts.length
  )
    return undefined;
  const roots: CanonicalMountRoot[] = [];
  for (const mount of policy.admittedMounts) {
    if (!safeRef.test(mount.ref) || !isAbsolute(mount.rootPath))
      return undefined;
    const bound = boundMounts.find((candidate) => candidate.ref === mount.ref);
    if (bound === undefined || bound.access !== mount.access) return undefined;
    let root: string;
    let boundRoot: string;
    try {
      root = realpathSync.native(mount.rootPath);
      boundRoot = realpathSync.native(bound.rootPath);
    } catch {
      return undefined;
    }
    if (root !== mount.rootPath || boundRoot !== root) return undefined;
    if (policy.profile === "ReadOnly" && mount.access !== "ReadOnly")
      return undefined;
    roots.push({ ref: mount.ref, root, access: mount.access });
  }
  if (new Set(roots.map((mount) => mount.ref)).size !== roots.length)
    return undefined;
  return roots;
};

const resolveInMount = (
  root: string,
  relativePath: string,
): string | undefined => {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    isAbsolute(relativePath)
  )
    return undefined;
  const segments = relativePath.split(/[\\/]/u);
  if (segments.some((segment) => segment === "..")) return undefined;
  const candidate = resolve(root, relativePath);
  try {
    const canonical = realpathSync.native(candidate);
    return within(root, canonical) ? canonical : undefined;
  } catch {
    return undefined;
  }
};

const mappedPath = (
  roots: ReadonlyArray<{ readonly ref: string; readonly root: string }>,
  hostPath: string,
): string | undefined => {
  if (!isAbsolute(hostPath)) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync.native(hostPath);
  } catch {
    return undefined;
  }
  const root = roots.find((candidate) => within(candidate.root, canonical));
  if (root === undefined) return undefined;
  const subpath = relative(root.root, canonical).split(sep).join("/");
  return subpath.length === 0
    ? `/arbor/mounts/${root.ref}`
    : `/arbor/mounts/${root.ref}/${subpath}`;
};

const inferBrokerProtocol = (
  binding: SandboxNetworkBrokerBindingAny,
): "V1" | "V2" =>
  binding.protocol ?? (binding.certificatePath === undefined ? "V2" : "V1");

const validateNetworkPolicyAndProtocol = (
  input: PlanInput,
):
  | { readonly _tag: "Unavailable"; readonly failureCode: string }
  | undefined => {
  if (decodeNetworkPolicyV1(input.policy.networkPolicy) === undefined)
    return {
      _tag: "Unavailable",
      failureCode: "InvalidNetworkPolicy",
    };
  if (
    input.policy.networkPolicy.mode === "Restricted" &&
    input.networkBroker === undefined
  )
    return {
      _tag: "Unavailable",
      failureCode: "NetworkBrokerUnavailable",
    };
  if (
    input.policy.networkPolicy.mode === "Disabled" &&
    input.networkBroker !== undefined
  )
    return {
      _tag: "Unavailable",
      failureCode: "InvalidNetworkPolicy",
    };
  if (
    input.policy.kind === "OsEnforcedProcessPolicyV2" ||
    input.policy.kind === "IndependentVerificationProcessPolicyV1"
  ) {
    if (
      decodeNetworkBrokerControlsV2(input.policy.networkBrokerControls) ===
        undefined ||
      input.policy.networkBrokerControls.mode !==
        input.policy.networkPolicy.mode
    )
      return {
        _tag: "Unavailable",
        failureCode: "InvalidNetworkBrokerControls",
      };
    const brokerProtocol =
      input.networkBroker === undefined
        ? undefined
        : inferBrokerProtocol(input.networkBroker);
    if (
      input.policy.providerId !== LINUX_BWRAP_PROVIDER_ID ||
      (input.networkBroker !== undefined && brokerProtocol !== "V2")
    )
      return {
        _tag: "Unavailable",
        failureCode: "NetworkBrokerProtocolMismatch",
      };
  } else if (
    input.networkBroker !== undefined &&
    inferBrokerProtocol(input.networkBroker) !== "V1"
  ) {
    return {
      _tag: "Unavailable",
      failureCode: "NetworkBrokerProtocolMismatch",
    };
  }
  return undefined;
};

const validateNetworkBrokerBinding = (
  binding: SandboxNetworkBrokerBindingAny,
):
  | { readonly _tag: "Unavailable"; readonly failureCode: string }
  | undefined => {
  const protocol = inferBrokerProtocol(binding);
  try {
    const paths = [
      binding.socketDirectory,
      binding.socketPath,
      binding.helperPath,
      ...(protocol === "V1" && binding.certificatePath !== undefined
        ? [binding.certificatePath]
        : []),
    ];
    if (
      !paths.every(
        (path) => isAbsolute(path) && realpathSync.native(path) === path,
      ) ||
      binding.socketPath !== resolve(binding.socketDirectory, "egress.sock") ||
      !Number.isSafeInteger(binding.proxyPort) ||
      binding.proxyPort < 1024 ||
      binding.proxyPort > 65535 ||
      !lstatSync(binding.socketDirectory).isDirectory() ||
      !lstatSync(binding.socketPath).isSocket() ||
      (protocol === "V1" &&
        (binding.certificatePath === undefined ||
          !lstatSync(binding.certificatePath).isFile())) ||
      !lstatSync(binding.helperPath).isFile() ||
      !validateBrokerExtraSockets(binding)
    )
      throw new Error("invalid broker binding");
    return undefined;
  } catch {
    return {
      _tag: "Unavailable",
      failureCode: "NetworkBrokerBindingInvalid",
    };
  }
};

const validatePlanInput = (input: PlanInput) => {
  if (input.policy.providerId !== LINUX_BWRAP_PROVIDER_ID)
    return {
      _tag: "Unavailable" as const,
      failureCode: "ProviderBindingMismatch",
    };
  if (input.policy.sandboxHandleId !== input.handle.handleId)
    return {
      _tag: "Unavailable" as const,
      failureCode: "HandleBindingMismatch",
    };
  if (
    !Object.values(input.policy.limits).every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    return { _tag: "Unavailable" as const, failureCode: "InvalidLimits" };
  const roots = canonicalRoots(input.policy, input.handle);
  if (roots === undefined)
    return { _tag: "Unavailable" as const, failureCode: "MountBindingInvalid" };
  if (findHostSocketInMounts(roots) !== undefined)
    return { _tag: "Unavailable" as const, failureCode: "HostSocketInMount" };
  const networkPolicyError = validateNetworkPolicyAndProtocol(input);
  if (networkPolicyError !== undefined) return networkPolicyError;
  if (input.networkBroker !== undefined) {
    const brokerBindingError = validateNetworkBrokerBinding(
      input.networkBroker,
    );
    if (brokerBindingError !== undefined) return brokerBindingError;
  }
  if (input.args.some((arg) => arg.includes("\0")))
    return { _tag: "Unavailable" as const, failureCode: "InvalidArgument" };
  const cwdMount = roots.find((mount) => mount.ref === input.cwd.mount);
  if (cwdMount === undefined)
    return { _tag: "Unavailable" as const, failureCode: "CwdMountNotAdmitted" };
  const cwd = resolveInMount(cwdMount.root, input.cwd.path);
  if (cwd === undefined)
    return {
      _tag: "Unavailable" as const,
      failureCode: "PathOutsideAdmittedMount",
    };
  const mappedCwd = mappedPath(roots, cwd);
  const mappedExecutable = mappedPath(roots, input.executable);
  const hostExecutable = resolveHostExecutable(input.executable);
  if (
    mappedCwd === undefined ||
    (mappedExecutable === undefined && hostExecutable === undefined)
  )
    return {
      _tag: "Unavailable" as const,
      failureCode: "ExecutableOutsideAdmittedMount",
    };
  const env = projectSandboxEnvironment(
    sandboxEnvironment(input.ambientEnvironment),
    input.policy.environmentAllowlist.filter((name) =>
      SANDBOX_ENV_ALLOWLIST.includes(name),
    ),
  );
  if (Object.values(env).some((value) => value?.includes("\0")))
    return {
      _tag: "Unavailable" as const,
      failureCode: "InvalidEnvironmentValue",
    };
  if (input.policy.environmentAllowlist.some((name) => !safeEnvName.test(name)))
    return {
      _tag: "Unavailable" as const,
      failureCode: "InvalidEnvironmentAllowlist",
    };
  return {
    _tag: "Ready" as const,
    roots,
    cwd: mappedCwd,
    executable: mappedExecutable ?? (hostExecutable as string),
    env,
  };
};

const appendNetworkBrokerMounts = (
  argv: string[],
  networkBroker: SandboxNetworkBrokerBindingAny,
  protocol: "V1" | "V2",
  networkNodeHost: string | undefined,
): string | undefined => {
  if (networkNodeHost === undefined) return undefined;
  argv.push(
    "--ro-bind",
    networkBroker.socketDirectory,
    "/arbor/network",
    "--ro-bind",
    networkBroker.helperPath,
    "/arbor/runtime/network-proxy-helper.mjs",
  );
  if (protocol === "V1" && networkBroker.certificatePath !== undefined) {
    argv.push(
      "--ro-bind",
      networkBroker.certificatePath,
      "/arbor/runtime/network-authority.pem",
    );
  }
  return networkNodeHost;
};

const readRegularTextNoFollow = (
  filePath: string,
  maxBytes = 4096,
): string | undefined => {
  const fd = openSync(
    filePath,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
};

const resolveWorktreeGitDirs = (
  mountRoot: string,
): ReadonlyArray<{
  readonly path: string;
  readonly access: "ReadWrite" | "ReadOnly";
}> => {
  const dotGitPath = resolve(mountRoot, ".git");
  try {
    const raw = readRegularTextNoFollow(dotGitPath);
    if (raw === undefined) return [];
    const canonicalDotGit = realpathSync.native(dotGitPath);
    const match = /^gitdir:\s*(.+)$/mu.exec(raw);
    if (match === null) return [];
    const target = match[1]?.trim();
    if (target === undefined || target.length === 0) return [];
    const canonicalGitDir = realpathSync.native(resolve(mountRoot, target));
    if (!lstatSync(canonicalGitDir).isDirectory()) return [];
    // Mutual validation: genuine `git worktree` admin dirs live at
    // `<repo>/.git/worktrees/<name>`, point back to `<worktree>/.git` via a
    // `gitdir` file, and belong to a real `<repo>/.git` containing `HEAD`.
    const worktreesParent = dirname(canonicalGitDir);
    if (basename(worktreesParent) !== "worktrees") return [];
    const backPointerFile = resolve(canonicalGitDir, "gitdir");
    const backPointerRaw = readRegularTextNoFollow(backPointerFile)?.trim();
    if (backPointerRaw === undefined || backPointerRaw.length === 0) return [];
    const resolvedBackPointer = realpathSync.native(
      resolve(canonicalGitDir, backPointerRaw),
    );
    if (resolvedBackPointer !== canonicalDotGit) return [];
    const parentGitDir = realpathSync.native(dirname(worktreesParent));
    if (
      !lstatSync(parentGitDir).isDirectory() ||
      !lstatSync(resolve(parentGitDir, "HEAD")).isFile()
    ) {
      return [];
    }
    const resolvedDirs: Array<{
      readonly path: string;
      readonly access: "ReadWrite" | "ReadOnly";
    }> = [{ path: canonicalGitDir, access: "ReadWrite" }];
    const commonDirPath = resolve(canonicalGitDir, "commondir");
    try {
      const commonRel = readRegularTextNoFollow(commonDirPath)?.trim();
      if (commonRel !== undefined && commonRel.length > 0) {
        const canonicalCommonDir = realpathSync.native(
          resolve(canonicalGitDir, commonRel),
        );
        if (canonicalCommonDir === parentGitDir) {
          // Mount the shared parent `.git` strictly ReadOnly so a child
          // worktree cannot overwrite `.git/hooks/*` or `.git/config`.
          resolvedDirs.push({ path: canonicalCommonDir, access: "ReadOnly" });
        }
      }
    } catch {
      // Optional commondir file absent or unreadable; still bind gitdir.
    }
    return resolvedDirs;
  } catch {
    return [];
  }
};

/** Build the closed bubblewrap argv. It never spawns. */
export const buildBwrapPlanWithRuntime = (
  input: PlanInput,
  commandFilter: string | undefined,
  setprivExecutable: string,
): PolicyPlan => {
  // A normal WorkspaceWrite tuple is not proof for this new binding/mount
  // combination. Keep it unavailable until the actual qualification reader
  // and production environment lifecycle are connected.
  const validated = validatePlanInput(input);
  if (validated._tag !== "Ready") return validated;
  if (commandFilter === undefined)
    return { _tag: "Unavailable", failureCode: "CommandFilterUnavailable" };
  const filterOctal = Array.from(
    Buffer.from(commandFilter, "base64"),
    (byte) => `\\0${byte.toString(8).padStart(3, "0")}`,
  ).join("");
  const isHostNetwork = input.policy.networkPolicy.mode === "Enabled";
  const argv = [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    ...(isHostNetwork ? [] : ["--unshare-net"]),
    "--disable-userns",
    "--assert-userns-disabled",
    "--cap-drop",
    "ALL",
    "--clearenv",
    "--tmpfs",
    "/",
    "--dir",
    "/arbor",
    "--dir",
    "/arbor/runtime",
    "--dir",
    "/arbor/mounts",
    "--proc",
    "/proc",
    // The trusted relay shares this PID namespace. Denying ptrace alone does
    // not prevent writes through /proc/<relay>/mem by a same-user command.
    "--remount-ro",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
  ];
  for (const mount of validated.roots) {
    argv.push(
      mount.access === "ReadWrite" ? "--bind" : "--ro-bind",
      mount.root,
      `/arbor/mounts/${mount.ref}`,
    );
  }
  const dependencyOverlays = resolveValidatedDependencyOverlays({
    overlays: input.policy.readOnlyDependencyOverlays,
    roots: validated.roots,
  });
  if (dependencyOverlays._tag === "Unavailable") {
    return dependencyOverlays;
  }
  argv.push(...dependencyOverlays.argvArgs);
  const extraGitDirAccess = new Map<string, "ReadOnly" | "ReadWrite">();
  for (const mount of validated.roots) {
    for (const gitEntry of resolveWorktreeGitDirs(mount.root)) {
      if (
        validated.roots.some((rootMount) =>
          within(rootMount.root, gitEntry.path),
        )
      ) {
        continue;
      }
      const effectiveAccess =
        mount.access === "ReadWrite" && gitEntry.access === "ReadWrite"
          ? "ReadWrite"
          : "ReadOnly";
      const prev = extraGitDirAccess.get(gitEntry.path);
      if (prev === undefined || effectiveAccess === "ReadWrite") {
        extraGitDirAccess.set(gitEntry.path, effectiveAccess);
      }
    }
  }
  const sortedExtraGitDirs = [...extraGitDirAccess.entries()].sort(
    ([leftPath], [rightPath]) =>
      pathDepth(leftPath) - pathDepth(rightPath) ||
      leftPath.length - rightPath.length ||
      leftPath.localeCompare(rightPath),
  );
  for (const [gitDir, access] of sortedExtraGitDirs) {
    if (
      findHostSocketInDirectories([gitDir], {
        failClosedOnUnreadable: true,
      }) !== undefined
    ) {
      return { _tag: "Unavailable", failureCode: "HostSocketInMount" };
    }
    argv.push(access === "ReadWrite" ? "--bind" : "--ro-bind", gitDir, gitDir);
  }
  // The project mounts are the only writable user resources. A process still
  // needs the host's read-only ELF loader and ordinary developer tools such as
  // bash, git and the system compiler. These fixed roots are never derived
  // from a request and are mounted read-only inside the private root.
  for (const root of hostToolchainRoots) {
    if (existsSync(root)) argv.push("--ro-bind", root, root);
  }
  let hostNodeExecutable: string | undefined;
  try {
    hostNodeExecutable = realpathSync.native(process.execPath);
  } catch {
    hostNodeExecutable = undefined;
  }
  if (hostNodeExecutable !== undefined) {
    argv.push("--ro-bind", hostNodeExecutable, "/arbor/runtime/node");
  }
  const hostNodeToolchain = resolveHostNodeToolchainMounts();
  argv.push(...hostNodeToolchain.argvArgs);
  let networkNodeHost: string | undefined;
  const protocol =
    input.networkBroker === undefined
      ? undefined
      : inferBrokerProtocol(input.networkBroker);
  if (input.networkBroker !== undefined) {
    networkNodeHost = appendNetworkBrokerMounts(
      argv,
      input.networkBroker,
      protocol ?? "V2",
      hostNodeExecutable,
    );
    if (networkNodeHost === undefined) {
      return {
        _tag: "Unavailable",
        failureCode: "NetworkRuntimeUnavailable",
      };
    }
  }
  let authorizedSshAgentSocket: string | undefined;
  if (isHostNetwork) {
    for (const dnsMount of resolveHostDnsConfigMounts()) {
      argv.push("--ro-bind", dnsMount.hostPath, dnsMount.sandboxPath);
    }
    authorizedSshAgentSocket = resolveAuthorizedSshAgentSocket(
      input.ambientEnvironment,
    );
    if (authorizedSshAgentSocket !== undefined) {
      argv.push(
        "--ro-bind",
        authorizedSshAgentSocket,
        SANDBOX_SSH_AGENT_SOCKET_PATH,
      );
    }
    const knownHostsFile = resolveReadOnlyKnownHostsFile(
      input.ambientEnvironment,
    );
    if (knownHostsFile !== undefined) {
      argv.push(
        "--dir",
        "/tmp/.ssh",
        "--ro-bind",
        knownHostsFile,
        SANDBOX_SSH_KNOWN_HOSTS_PATH,
      );
    }
  }
  const safePath = [
    ...hostNodeToolchain.pathPrefixes,
    "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  ].join(":");
  const env: NodeJS.ProcessEnv = {
    ...validated.env,
    ...hostNodeToolchain.env,
    PATH: safePath,
    HOME: "/tmp",
    TMPDIR: "/tmp",
    ...(input.networkBroker !== undefined
      ? brokerEnvironmentVariables(input.networkBroker, protocol ?? "V2")
      : isHostNetwork
        ? hostNetworkProxyEnvironmentVariables(input.ambientEnvironment)
        : {}),
    ...(authorizedSshAgentSocket !== undefined
      ? { SSH_AUTH_SOCK: SANDBOX_SSH_AGENT_SOCKET_PATH }
      : {}),
  };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) argv.push("--setenv", key, value);
  }
  const launch = [
    "set -euo pipefail",
    "umask 077",
    "set -C",
    // The private /tmp is initially empty. No project process runs before
    // setpriv loads this filter, and descendants cannot remove an inherited
    // seccomp filter by replacing the file or executing setpriv again.
    `printf '%b' '${filterOctal}' > /tmp/arbor-command-filter.bpf`,
  ];
  if (input.networkBroker !== undefined && networkNodeHost !== undefined) {
    launch.push(
      // A command must not be able to signal the unfiltered relay into
      // opening Node's inspector and executing arbitrary relay-side code.
      '"/arbor/runtime/node" --disable-sigusr1 /arbor/runtime/network-proxy-helper.mjs /arbor/network/egress.sock "$1" /tmp/arbor-network-ready &',
      "proxy_pid=$!",
      'trap \'kill "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" 2>/dev/null || true\' EXIT',
      "shift",
      "for attempt in {1..250}; do",
      "  test -f /tmp/arbor-network-ready && break",
      '  kill -0 "$proxy_pid" 2>/dev/null || exit 127',
      "  sleep 0.02",
      "done",
      "test -f /tmp/arbor-network-ready || exit 127",
    );
  }
  launch.push(input.networkBroker === undefined ? 'exec "$@"' : '"$@"');
  argv.push(
    "--chdir",
    validated.cwd,
    "--",
    "/bin/bash",
    "--noprofile",
    "--norc",
    "-c",
    launch.join("\n"),
    "arbor-command-launch",
    ...(input.networkBroker === undefined
      ? []
      : [String(input.networkBroker.proxyPort)]),
    setprivExecutable,
    "--no-new-privs",
    "--seccomp-filter",
    "/tmp/arbor-command-filter.bpf",
    // End-of-options: everything after is positional. Without this the
    // boundary relies on the running util-linux build being compiled for
    // POSIXLY_CORRECT-style parsing, which is a build choice, not a
    // contract; a model-controlled executable named like an option must
    // never be re-parsed as one.
    "--",
    validated.executable,
    ...input.args,
  );
  return {
    _tag: "Ready",
    argv,
    cwd: "/",
    env,
    requestedLimits: input.policy.limits,
  };
};

const seatbeltQuote = (value: string): string | undefined => {
  if (!isAbsolute(value) || value.includes("\0") || /[\r\n]/u.test(value))
    return undefined;
  return JSON.stringify(value);
};

/** Generate a deny-default macOS Seatbelt profile for the exact admitted roots. */
export const buildSeatbeltProfile = (input: {
  readonly policy: OsEnforcedSandboxProcessPolicy;
  readonly handle: SandboxHandle;
  readonly executable: string;
}): SeatbeltProfile => {
  const policy = input.policy;
  if (policy.providerId !== MACOS_SEATBELT_PROVIDER_ID)
    return { _tag: "Unavailable", failureCode: "ProviderBindingMismatch" };
  if (policy.sandboxHandleId !== input.handle.handleId)
    return { _tag: "Unavailable", failureCode: "HandleBindingMismatch" };
  if (
    !Object.values(policy.limits).every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    return { _tag: "Unavailable", failureCode: "InvalidLimits" };
  if (policy.networkPolicy.mode !== "Disabled")
    return { _tag: "Unavailable", failureCode: "NetworkBrokerUnavailable" };
  if (policy.networkPolicy.destinations.length !== 0)
    return { _tag: "Unavailable", failureCode: "InvalidNetworkPolicy" };
  const roots = canonicalRoots(policy, input.handle);
  if (roots === undefined)
    return { _tag: "Unavailable", failureCode: "MountBindingInvalid" };
  const executable = mappedPath(roots, input.executable);
  if (executable === undefined)
    return {
      _tag: "Unavailable",
      failureCode: "ExecutableOutsideAdmittedMount",
    };
  const quotedExecutable = seatbeltQuote(realpathSync.native(input.executable));
  if (quotedExecutable === undefined)
    return { _tag: "Unavailable", failureCode: "InvalidExecutablePath" };
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    `(allow process-exec (literal ${quotedExecutable}))`,
  ];
  for (const mount of roots) {
    const quoted = seatbeltQuote(mount.root);
    if (quoted === undefined)
      return { _tag: "Unavailable", failureCode: "InvalidMountPath" };
    lines.push(`(allow file-read* (subpath ${quoted}))`);
    if (mount.access === "ReadWrite")
      lines.push(`(allow file-write* (subpath ${quoted}))`);
  }
  lines.push("(deny network*)");
  return {
    _tag: "Ready",
    source: `${lines.join("\n")}\n`,
    requestedLimits: policy.limits,
  };
};
