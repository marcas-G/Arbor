/**
 * Landlock ABI v6 (`LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET`) enforcement and
 * host diagnostic helpers for Linux `Enabled` (shared host network) mode.
 *
 * Background (#429 / Owner pragmatic hybrid policy):
 * - Default `Restricted` and `Disabled` modes pass `--unshare-net` to bwrap,
 *   which isolates host abstract `AF_UNIX` sockets on every Linux kernel.
 * - Classic seccomp cBPF cannot dereference `struct sockaddr_un *` pointers
 *   to distinguish abstract (`sun_path[0] === '\0'`) from pathname `AF_UNIX`
 *   sockets without breaking intra-sandbox pathname IPC and `SSH_AUTH_SOCK`.
 * - Linux 6.12+ ships Landlock ABI v6 with `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET`
 *   (`1 << 0`), which blocks connecting to out-of-domain abstract `AF_UNIX`
 *   sockets (host D-Bus, X11, etc.) with `EPERM` and zero TOCTOU while keeping
 *   pathname `AF_UNIX` sockets (`SSH_AUTH_SOCK`, `/tmp/*.sock`, `/run/*.sock`)
 *   and intra-sandbox abstract sockets working.
 * - On kernels older than 6.12 (Landlock ABI < 6) or hosts without the
 *   launcher, `Enabled` mode gracefully degrades with a clear diagnostic
 *   notice instead of disabling `Enabled` or requiring `pasta`.
 */

export const LINUX_LANDLOCK_LAUNCHER_EXECUTABLE = "/usr/bin/python3";
export const LANDLOCK_ABSTRACT_UNIX_MIN_ABI = 6;

/**
 * Isolated read-only probe script (`python3 -I -S -c`) that queries the
 * running Linux kernel's Landlock ABI version via
 * `landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)`.
 * Syscall number 444 is identical on x86_64 and aarch64.
 */
export const LANDLOCK_ABI_PROBE_SCRIPT =
  "import ctypes;l=ctypes.CDLL(None);l.syscall.restype=ctypes.c_long;print(l.syscall(444,ctypes.c_void_p(0),ctypes.c_size_t(0),ctypes.c_uint32(1)))";

/**
 * Isolated pre-exec wrapper (`python3 -I -S -c`) executed inside `bwrap` in
 * `Enabled` mode immediately before `setpriv --no-new-privs --seccomp-filter`.
 *
 * - Runs with `-I -S` so `PYTHONPATH`, `PYTHONHOME`, user site, and workspace
 *   `cwd` modules (e.g. a hostile `./ctypes.py`) are completely ignored.
 * - On Landlock ABI >= 6: fails closed if creating or restricting the ruleset
 *   errors, locking the process and all descendants into a Landlock domain
 *   scoped with `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET = 1 << 0`.
 * - On Landlock ABI < 6 (or disabled Landlock): gracefully skips Landlock and
 *   execs `setpriv` directly.
 */
export const LANDLOCK_ABSTRACT_UNIX_LAUNCHER_SCRIPT = [
  "import ctypes,os,struct,sys",
  "l=ctypes.CDLL(None,use_errno=True)",
  "l.syscall.restype=ctypes.c_long",
  "l.prctl.restype=ctypes.c_int",
  "abi=l.syscall(444,ctypes.c_void_p(0),ctypes.c_size_t(0),ctypes.c_uint32(1))",
  "if abi>=6:",
  " a=ctypes.create_string_buffer(struct.pack('=QQQ',0,0,1),24)",
  " fd=l.syscall(444,ctypes.byref(a),ctypes.c_size_t(24),ctypes.c_uint32(0))",
  " if fd<0:raise OSError(ctypes.get_errno(),'landlock_create_ruleset')",
  " if l.prctl(ctypes.c_int(38),ctypes.c_ulong(1),ctypes.c_ulong(0),ctypes.c_ulong(0),ctypes.c_ulong(0))!=0:raise OSError(ctypes.get_errno(),'PR_SET_NO_NEW_PRIVS')",
  " if l.syscall(446,ctypes.c_int(fd),ctypes.c_uint32(0))!=0:raise OSError(ctypes.get_errno(),'landlock_restrict_self')",
  " os.close(fd)",
  "os.execv(sys.argv[1],sys.argv[1:])",
].join("\n");

export interface LinuxAbstractUnixIsolationDiagnostic {
  readonly status: "Enforced" | "Degraded" | "NotApplicable";
  readonly mechanism: "landlock-abi-v6" | "none";
  readonly landlockAbiVersion: number | null;
  readonly reason?:
    | "KernelBelow6_12"
    | "LandlockDisabled"
    | "LauncherUnavailable"
    | "NonLinuxPlatform";
  readonly notice: string;
}

export const parseLinuxKernelVersion = (
  osRelease: string,
): { readonly major: number; readonly minor: number } | undefined => {
  const match = /^(\d+)\.(\d+)/u.exec(osRelease.trim());
  if (match === null) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    return undefined;
  }
  return { major, minor };
};

export const isLinuxKernelAtLeast6_12 = (osRelease: string): boolean => {
  const parsed = parseLinuxKernelVersion(osRelease);
  if (parsed === undefined) return false;
  return parsed.major > 6 || (parsed.major === 6 && parsed.minor >= 12);
};

export const parseLandlockAbiOutput = (
  stdout: string | undefined,
): number | null => {
  if (stdout === undefined) return null;
  const trimmed = stdout.trim();
  if (!/^-?\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

export const buildLandlockAbstractUnixArgvPrefix = (
  launcherExecutable: string,
): ReadonlyArray<string> => [
  launcherExecutable,
  "-I",
  "-S",
  "-c",
  LANDLOCK_ABSTRACT_UNIX_LAUNCHER_SCRIPT,
];

export const evaluateLinuxAbstractUnixIsolation = (input: {
  readonly platform: string;
  readonly osRelease?: string;
  readonly lsmList?: string;
  readonly launcherAvailable?: boolean;
  readonly probedLandlockAbiVersion?: number | null;
}): LinuxAbstractUnixIsolationDiagnostic => {
  if (input.platform !== "linux") {
    return {
      status: "NotApplicable",
      mechanism: "none",
      landlockAbiVersion: null,
      reason: "NonLinuxPlatform",
      notice: "Linux Landlock abstract AF_UNIX isolation is Linux-only.",
    };
  }
  const launcherAvailable = input.launcherAvailable ?? true;
  if (!launcherAvailable) {
    return {
      status: "Degraded",
      mechanism: "none",
      landlockAbiVersion: input.probedLandlockAbiVersion ?? null,
      reason: "LauncherUnavailable",
      notice:
        "Enabled (host-network) mode cannot enforce Landlock abstract AF_UNIX isolation because /usr/bin/python3 is absent. Default Restricted mode (--unshare-net) still isolates host abstract sockets.",
    };
  }
  if (input.probedLandlockAbiVersion !== undefined) {
    if (
      input.probedLandlockAbiVersion !== null &&
      input.probedLandlockAbiVersion >= LANDLOCK_ABSTRACT_UNIX_MIN_ABI
    ) {
      return {
        status: "Enforced",
        mechanism: "landlock-abi-v6",
        landlockAbiVersion: input.probedLandlockAbiVersion,
        notice: `Enabled mode enforces Landlock ABI v${input.probedLandlockAbiVersion} abstract AF_UNIX isolation (LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET).`,
      };
    }
    if (input.probedLandlockAbiVersion === null) {
      return {
        status: "Degraded",
        mechanism: "none",
        landlockAbiVersion: null,
        reason: "LandlockDisabled",
        notice:
          "Landlock LSM is unavailable on this kernel; Enabled (host-network) mode runs without abstract AF_UNIX scoping. Default Restricted mode (--unshare-net) still isolates host abstract sockets.",
      };
    }
    return {
      status: "Degraded",
      mechanism: "none",
      landlockAbiVersion: input.probedLandlockAbiVersion,
      reason: "KernelBelow6_12",
      notice: `Kernel Landlock ABI is v${input.probedLandlockAbiVersion} (< v${LANDLOCK_ABSTRACT_UNIX_MIN_ABI}, Linux 6.12+); Enabled (host-network) mode runs without abstract AF_UNIX scoping. Default Restricted mode (--unshare-net) still isolates host abstract sockets.`,
    };
  }
  const lsmTokens = (input.lsmList ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (lsmTokens.length > 0 && !lsmTokens.includes("landlock")) {
    return {
      status: "Degraded",
      mechanism: "none",
      landlockAbiVersion: null,
      reason: "LandlockDisabled",
      notice:
        "Landlock LSM is not active in /sys/kernel/security/lsm; Enabled (host-network) mode runs without abstract AF_UNIX scoping. Default Restricted mode (--unshare-net) still isolates host abstract sockets.",
    };
  }
  if (
    input.osRelease !== undefined &&
    isLinuxKernelAtLeast6_12(input.osRelease) &&
    lsmTokens.includes("landlock")
  ) {
    return {
      status: "Enforced",
      mechanism: "landlock-abi-v6",
      landlockAbiVersion: LANDLOCK_ABSTRACT_UNIX_MIN_ABI,
      notice:
        "Enabled mode enforces Landlock ABI v6+ abstract AF_UNIX isolation (LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET).",
    };
  }
  return {
    status: "Degraded",
    mechanism: "none",
    landlockAbiVersion: null,
    reason: "KernelBelow6_12",
    notice:
      "Linux 6.12+ (Landlock ABI v6) is required for abstract AF_UNIX scoping in Enabled (host-network) mode. Default Restricted mode (--unshare-net) still isolates host abstract sockets.",
  };
};
