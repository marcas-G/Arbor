import { spawn } from "node:child_process";
import { relative, resolve, sep } from "node:path";
import {
  projectSandboxEnvironment,
  TrustedLocalProcessPort,
  type TrustedLocalProcessRequest,
} from "@arbor/ports";
import { Effect, Layer } from "effect";

const SIGKILL_ESCALATION_MS = 250;
const POST_EXIT_STDIO_GRACE_MS = 250;

const insideRoot = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
};

const killProcessGroup = (
  pid: number | undefined,
  sig: NodeJS.Signals,
): void => {
  if (pid === undefined || pid <= 0) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to killing the direct PID if PGID is already gone.
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
};

const executeTrustedLocal = (request: TrustedLocalProcessRequest) =>
  Effect.gen(function* () {
    const mount = request.handle.mounts?.find(
      (candidate) => candidate.ref === request.cwd.mount,
    );
    if (mount === undefined || mount.access !== "ReadWrite") {
      return yield* Effect.fail(new Error("trusted-local cwd mount rejected"));
    }
    const cwd = resolve(mount.rootPath, request.cwd.path);
    if (!insideRoot(mount.rootPath, cwd)) {
      return yield* Effect.fail(new Error("trusted-local cwd escapes mount"));
    }
    const environment = projectSandboxEnvironment(
      request.ambientEnvironment,
      request.policy.environmentAllowlist,
    );
    const maxTotalBytes =
      request.policy.limits.stdoutBytes + request.policy.limits.stderrBytes;

    return yield* Effect.callback<
      {
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
        readonly timedOut: boolean;
        readonly truncated: boolean;
      },
      unknown
    >((resume, signal) => {
      if (signal.aborted) {
        resume(Effect.fail(new Error("trusted-local aborted")));
        return;
      }

      const child = spawn(request.executable, [...request.args], {
        cwd,
        env: environment,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let settled = false;
      let exited = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let timedOut = false;
      let truncated = false;
      let terminating = false;
      let totalBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
      let postExitStdioTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimers = () => {
        clearTimeout(timeoutTimer);
        if (killEscalationTimer !== undefined) {
          clearTimeout(killEscalationTimer);
          killEscalationTimer = undefined;
        }
        if (postExitStdioTimer !== undefined) {
          clearTimeout(postExitStdioTimer);
          postExitStdioTimer = undefined;
        }
      };

      const settle = (
        code: number | null,
        signalName: NodeJS.Signals | null,
      ) => {
        if (settled) return;
        settled = true;
        if (terminating || timedOut || truncated) {
          killProcessGroup(child.pid, "SIGKILL");
        }
        clearTimers();
        signal.removeEventListener("abort", onAbort);
        const output = Buffer.concat(stdoutChunks);
        const errors = Buffer.concat(stderrChunks);
        resume(
          Effect.succeed({
            exitCode:
              code ?? (timedOut || truncated || signalName !== null ? 1 : 0),
            stdout: output
              .subarray(0, request.policy.limits.stdoutBytes)
              .toString("utf8"),
            stderr: errors
              .subarray(0, request.policy.limits.stderrBytes)
              .toString("utf8"),
            timedOut,
            truncated:
              truncated ||
              output.byteLength > request.policy.limits.stdoutBytes ||
              errors.byteLength > request.policy.limits.stderrBytes,
          }),
        );
      };

      const terminateProcessTree = () => {
        if (terminating || child.pid === undefined) return;
        terminating = true;
        killProcessGroup(child.pid, "SIGTERM");
        killEscalationTimer = setTimeout(() => {
          killProcessGroup(child.pid, "SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (exited) {
            settle(exitCode, exitSignal);
          }
        }, SIGKILL_ESCALATION_MS);
        killEscalationTimer.unref();
      };

      const onAbort = () => {
        terminateProcessTree();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        if (settled || exited) return;
        timedOut = true;
        terminateProcessTree();
      }, request.timeoutMs);

      const collectChunk = (chunks: Buffer[], chunk: Buffer) => {
        if (settled) return;
        const nextTotal = totalBytes + chunk.byteLength;
        if (nextTotal > maxTotalBytes) {
          const remaining = Math.max(0, maxTotalBytes - totalBytes);
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
          }
          totalBytes = nextTotal;
          truncated = true;
          if (exited) {
            child.stdout?.destroy();
            child.stderr?.destroy();
            settle(exitCode, exitSignal);
          } else {
            terminateProcessTree();
          }
          return;
        }
        totalBytes = nextTotal;
        chunks.push(chunk);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        collectChunk(stdoutChunks, chunk);
        try {
          request.onOutputChunk?.("stdout", chunk.toString("utf8"));
        } catch {
          // Live stream observer must never disrupt process execution.
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (settled) return;
        collectChunk(stderrChunks, chunk);
        try {
          request.onOutputChunk?.("stderr", chunk.toString("utf8"));
        } catch {
          // Live stream observer must never disrupt process execution.
        }
      });

      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        signal.removeEventListener("abort", onAbort);
        terminateProcessTree();
        resume(Effect.fail(error));
      });

      child.once("exit", (code, signalName) => {
        exited = true;
        exitCode = code;
        exitSignal = signalName;
        clearTimeout(timeoutTimer);
        if (settled || terminating || postExitStdioTimer !== undefined) return;
        // Let buffered stdout/stderr from the exited child flush naturally; if
        // a detached descendant still holds the pipe write-ends open after the
        // grace window, close our read-ends and settle with the child's real
        // exit status instead of hanging until timeoutMs.
        postExitStdioTimer = setTimeout(() => {
          postExitStdioTimer = undefined;
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(exitCode, exitSignal);
        }, POST_EXIT_STDIO_GRACE_MS);
        postExitStdioTimer.unref();
      });

      child.once("close", (code, signalName) => {
        settle(code ?? exitCode, signalName ?? exitSignal);
      });

      return Effect.sync(() => {
        clearTimers();
        signal.removeEventListener("abort", onAbort);
        if (exited) {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
        terminateProcessTree();
      });
    });
  });

/** Explicit TrustedLocal execution. This is an unconfined local process, not
 * an OS sandbox; policy limits are disclosure/best-effort only. */
export const TrustedLocalProcessPortLive = Layer.effect(
  TrustedLocalProcessPort,
  Effect.succeed(
    TrustedLocalProcessPort.of({
      run: (request) =>
        executeTrustedLocal(request).pipe(
          Effect.map((result) => ({ _tag: "Completed" as const, ...result })),
          Effect.catch(() =>
            Effect.succeed({
              _tag: "Rejected" as const,
              failureCode: "ProcessCapabilityNotBound" as const,
            }),
          ),
        ),
    }),
  ),
);
