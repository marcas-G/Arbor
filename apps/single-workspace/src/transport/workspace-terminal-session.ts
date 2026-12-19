import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { posix, relative, resolve, sep } from "node:path";

/**
 * Per-workspace stateful terminal session tracker (Pillar 3B).
 *
 * Keeps a workspace-contained working directory (`cwd`), bounded custom session
 * environment variables (`export KEY=VAL` / `unset KEY`), and active foreground
 * run handle for real-time cancellation (`POST /terminal/cancel`).
 */

export interface ActiveTerminalRun {
  readonly runId: string;
  readonly command: string;
  readonly startedAt: string;
  readonly abortController: AbortController;
  processId: string | null;
}

export interface WorkspaceTerminalSessionState {
  readonly workspaceId: string;
  cwd: string;
  previousCwd: string;
  readonly env: Map<string, string>;
  activeRun: ActiveTerminalRun | null;
  lastUsedAt: number;
}

export interface TerminalBuiltinResult {
  readonly handled: true;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cwd: string;
}

const SESSION_IDLE_MS = 30 * 60_000;
const MAX_ENV_VARS = 32;
const MAX_ENV_VALUE_CHARS = 1024;
const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;

const normalizeRelPosix = (raw: string): string => {
  const cleaned = raw.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (cleaned === "" || cleaned === ".") return ".";
  return cleaned.startsWith("./") ? cleaned.slice(2) || "." : cleaned;
};

const isWithinRoot = (rootReal: string, candidateReal: string): boolean =>
  candidateReal === rootReal || candidateReal.startsWith(`${rootReal}${sep}`);

export const resolveContainedWorkspaceDir = (
  workspaceRoot: string | null,
  currentCwd: string,
  requestedTarget: string,
):
  | { readonly ok: true; readonly cwd: string }
  | { readonly ok: false; readonly error: string } => {
  const target = requestedTarget.trim();
  const basePosix = currentCwd === "." ? "" : currentCwd;

  if (workspaceRoot === null) {
    if (target === "" || target === "~" || target === ".") {
      return { ok: true, cwd: "." };
    }
    if (target.startsWith("/")) {
      return {
        ok: false,
        error: "cd: absolute paths outside workspace root are not allowed",
      };
    }
    const joined = posix.normalize(
      basePosix.length > 0 ? `${basePosix}/${target}` : target,
    );
    if (joined === ".." || joined.startsWith("../")) {
      return {
        ok: false,
        error: `cd: ${target}: escapes workspace boundary`,
      };
    }
    return { ok: true, cwd: normalizeRelPosix(joined) };
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return { ok: false, error: "cd: workspace root is unavailable" };
  }

  let candidate: string;
  if (target === "" || target === "~") {
    candidate = rootReal;
  } else if (target.startsWith("/")) {
    candidate = resolve(target);
  } else {
    const currentAbs =
      currentCwd === "." ? rootReal : resolve(rootReal, currentCwd);
    candidate = resolve(currentAbs, target);
  }

  if (!existsSync(candidate)) {
    return { ok: false, error: `cd: ${target}: No such directory` };
  }
  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidate);
  } catch {
    return { ok: false, error: `cd: ${target}: Cannot resolve directory` };
  }
  if (!isWithinRoot(rootReal, candidateReal)) {
    return {
      ok: false,
      error: `cd: ${target}: path escapes workspace root`,
    };
  }
  try {
    if (!statSync(candidateReal).isDirectory()) {
      return { ok: false, error: `cd: ${target}: Not a directory` };
    }
  } catch {
    return { ok: false, error: `cd: ${target}: Not accessible` };
  }
  const rel = relative(rootReal, candidateReal).replaceAll("\\", "/");
  return { ok: true, cwd: normalizeRelPosix(rel) };
};

const stripMatchingQuotes = (raw: string): string => {
  if (
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'")))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
};

const hasShellChainOperators = (cmd: string): boolean =>
  /[;&|<>`\n]/u.test(cmd);

export const tryApplyTerminalBuiltin = (
  session: WorkspaceTerminalSessionState,
  rawCommand: string,
  workspaceRoot: string | null,
): TerminalBuiltinResult | null => {
  const trimmed = rawCommand.trim();
  if (trimmed.length === 0 || hasShellChainOperators(trimmed)) {
    return null;
  }

  if (trimmed === "pwd") {
    const displayPath =
      workspaceRoot !== null
        ? session.cwd === "."
          ? workspaceRoot
          : resolve(workspaceRoot, session.cwd)
        : session.cwd === "."
          ? "/"
          : `/${session.cwd}`;
    return {
      handled: true,
      exitCode: 0,
      stdout: `${displayPath}\n`,
      stderr: "",
      cwd: session.cwd,
    };
  }

  if (trimmed === "cd" || /^cd\s+/u.test(trimmed)) {
    const argRaw = trimmed.slice(2).trim();
    const arg = stripMatchingQuotes(argRaw);
    const target = arg === "-" ? session.previousCwd : arg;
    const resolved = resolveContainedWorkspaceDir(
      workspaceRoot,
      session.cwd,
      target,
    );
    if (!resolved.ok) {
      return {
        handled: true,
        exitCode: 1,
        stdout: "",
        stderr: `${resolved.error}\n`,
        cwd: session.cwd,
      };
    }
    session.previousCwd = session.cwd;
    session.cwd = resolved.cwd;
    return {
      handled: true,
      exitCode: 0,
      stdout: arg === "-" ? `${session.cwd}\n` : "",
      stderr: "",
      cwd: session.cwd,
    };
  }

  if (trimmed === "export") {
    const lines = [...session.env.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `export ${k}=${JSON.stringify(v)}`);
    return {
      handled: true,
      exitCode: 0,
      stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
      stderr: "",
      cwd: session.cwd,
    };
  }

  const exportMatch = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(trimmed);
  if (exportMatch !== null) {
    const key = exportMatch[1] ?? "";
    const value = stripMatchingQuotes((exportMatch[2] ?? "").trim());
    if (!VALID_ENV_KEY.test(key)) {
      return {
        handled: true,
        exitCode: 1,
        stdout: "",
        stderr: `export: invalid variable name '${key}'\n`,
        cwd: session.cwd,
      };
    }
    if (!session.env.has(key) && session.env.size >= MAX_ENV_VARS) {
      return {
        handled: true,
        exitCode: 1,
        stdout: "",
        stderr: `export: maximum session env variables (${MAX_ENV_VARS}) reached\n`,
        cwd: session.cwd,
      };
    }
    session.env.set(key, value.slice(0, MAX_ENV_VALUE_CHARS));
    return {
      handled: true,
      exitCode: 0,
      stdout: "",
      stderr: "",
      cwd: session.cwd,
    };
  }

  const unsetMatch = /^unset\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(trimmed);
  if (unsetMatch !== null) {
    const key = unsetMatch[1] ?? "";
    session.env.delete(key);
    return {
      handled: true,
      exitCode: 0,
      stdout: "",
      stderr: "",
      cwd: session.cwd,
    };
  }

  return null;
};

export interface WorkspaceTerminalSessionManager {
  readonly getOrCreate: (workspaceId: string) => WorkspaceTerminalSessionState;
  readonly getSnapshot: (workspaceId: string) => {
    readonly workspaceId: string;
    readonly cwd: string;
    readonly envKeys: ReadonlyArray<string>;
    readonly running: boolean;
    readonly activeRunId: string | null;
    readonly activeCommand: string | null;
  };
  readonly beginRun: (
    workspaceId: string,
    command: string,
  ) => ActiveTerminalRun;
  readonly finishRun: (workspaceId: string, runId: string) => void;
  readonly cancelActiveRun: (
    workspaceId: string,
    runId?: string,
  ) => {
    readonly cancelled: boolean;
    readonly runId: string | null;
    readonly processId: string | null;
  };
  readonly clearAll: () => void;
}

export const makeWorkspaceTerminalSessionManager =
  (): WorkspaceTerminalSessionManager => {
    const sessions = new Map<string, WorkspaceTerminalSessionState>();

    const pruneIdle = (): void => {
      const now = Date.now();
      for (const [id, sess] of sessions) {
        if (
          sess.activeRun === null &&
          now - sess.lastUsedAt > SESSION_IDLE_MS
        ) {
          sessions.delete(id);
        }
      }
    };

    const getOrCreate = (
      workspaceId: string,
    ): WorkspaceTerminalSessionState => {
      pruneIdle();
      const existing = sessions.get(workspaceId);
      if (existing !== undefined) {
        existing.lastUsedAt = Date.now();
        return existing;
      }
      const created: WorkspaceTerminalSessionState = {
        workspaceId,
        cwd: ".",
        previousCwd: ".",
        env: new Map<string, string>(),
        activeRun: null,
        lastUsedAt: Date.now(),
      };
      sessions.set(workspaceId, created);
      return created;
    };

    return {
      getOrCreate,
      getSnapshot: (workspaceId) => {
        const sess = getOrCreate(workspaceId);
        return {
          workspaceId,
          cwd: sess.cwd,
          envKeys: [...sess.env.keys()].sort(),
          running: sess.activeRun !== null,
          activeRunId: sess.activeRun?.runId ?? null,
          activeCommand: sess.activeRun?.command ?? null,
        };
      },
      beginRun: (workspaceId, command) => {
        const sess = getOrCreate(workspaceId);
        const run: ActiveTerminalRun = {
          runId: `trun_${randomUUID().slice(0, 12)}`,
          command,
          startedAt: new Date().toISOString(),
          abortController: new AbortController(),
          processId: null,
        };
        sess.activeRun = run;
        sess.lastUsedAt = Date.now();
        return run;
      },
      finishRun: (workspaceId, runId) => {
        const sess = sessions.get(workspaceId);
        if (sess?.activeRun?.runId === runId) {
          sess.activeRun = null;
          sess.lastUsedAt = Date.now();
        }
      },
      cancelActiveRun: (workspaceId, runId) => {
        const sess = sessions.get(workspaceId);
        const active = sess?.activeRun ?? null;
        if (
          active === null ||
          (runId !== undefined && runId.length > 0 && active.runId !== runId)
        ) {
          return { cancelled: false, runId: null, processId: null };
        }
        active.abortController.abort();
        return {
          cancelled: true,
          runId: active.runId,
          processId: active.processId,
        };
      },
      clearAll: () => {
        for (const sess of sessions.values()) {
          sess.activeRun?.abortController.abort();
        }
        sessions.clear();
      },
    };
  };

export const sharedTerminalSessionManager: WorkspaceTerminalSessionManager =
  makeWorkspaceTerminalSessionManager();
