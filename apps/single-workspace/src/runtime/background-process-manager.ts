import { randomUUID } from "node:crypto";
import type { BackgroundProcessDto } from "@arbor/api-contracts";
import type {
  SandboxProcessRunner,
  SandboxProcessRunnerOutcome,
} from "@arbor/ports";
import { Effect, Exit, Fiber } from "effect";

/**
 * Managed Background Process & Interactive Terminal registry (Issue 216).
 *
 * Routes command execution through an injected `SandboxProcessRunner` (never
 * direct `node:child_process`), tracks bounded ring-buffered output tails per
 * workspace, and cleanly marks/terminates tracked entries when a workspace
 * stops.
 */

interface TrackedProcessEntry {
  readonly processId: string;
  readonly workspaceId: string;
  readonly command: string;
  readonly cwd: string;
  status: "running" | "exited" | "stopped";
  exitCode: number | null;
  readonly startedAt: string;
  endedAt: string | null;
  outputTail: string;
  readonly abortController: AbortController;
}

const MAX_OUTPUT_TAIL_CHARS = 16_000;
const MAX_RETAINED_FINISHED_PER_WORKSPACE = 100;
const MAX_ACTIVE_PROCESSES_PER_WORKSPACE = 16;
export const DEFAULT_FOREGROUND_TERMINAL_TIMEOUT_MS = 120_000;
export const DEFAULT_BACKGROUND_PROCESS_TIMEOUT_MS = 900_000;

export interface BackgroundProcessExitEvent {
  readonly processId: string;
  readonly workspaceId: string;
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly outputTail: string;
  readonly endedAt: string;
}

const appendTail = (current: string, chunk: string): string => {
  const combined = current + chunk;
  return combined.length <= MAX_OUTPUT_TAIL_CHARS
    ? combined
    : combined.slice(combined.length - MAX_OUTPUT_TAIL_CHARS);
};

export interface WorkspaceBackgroundProcessManager {
  readonly listForWorkspace: (
    workspaceId: string,
  ) => ReadonlyArray<BackgroundProcessDto>;
  readonly runCommand: (input: {
    readonly workspaceId: string;
    readonly command: string;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly background?: boolean;
    readonly timeoutMs?: number;
    readonly runner?: SandboxProcessRunner;
    readonly onOutputChunk?: (
      stream: "stdout" | "stderr",
      chunk: string,
    ) => void;
    readonly onStarted?: (processId: string) => void;
    readonly signal?: AbortSignal;
    readonly onProcessExited?: (event: BackgroundProcessExitEvent) => void;
  }) => Promise<{
    readonly processId: string;
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
    readonly background: boolean;
    readonly unavailable?: boolean;
  }>;
  readonly stopProcess: (
    workspaceId: string,
    processId: string,
  ) => BackgroundProcessDto | null;
  readonly stopAllForWorkspace: (workspaceId: string) => number;
  readonly stopAll: () => number;
}

export const makeWorkspaceBackgroundProcessManager =
  (): WorkspaceBackgroundProcessManager => {
    const entries = new Map<string, TrackedProcessEntry>();

    const pruneFinishedForWorkspace = (workspaceId: string): void => {
      const finished = [...entries.values()]
        .filter((e) => e.workspaceId === workspaceId && e.status !== "running")
        .sort((a, b) =>
          (a.endedAt ?? a.startedAt).localeCompare(b.endedAt ?? b.startedAt),
        );
      while (finished.length > MAX_RETAINED_FINISHED_PER_WORKSPACE) {
        const oldest = finished.shift();
        if (oldest !== undefined) entries.delete(oldest.processId);
      }
    };

    const toDto = (entry: TrackedProcessEntry): BackgroundProcessDto => ({
      processId: entry.processId,
      workspaceId: entry.workspaceId,
      command: entry.command,
      cwd: entry.cwd,
      status: entry.status,
      exitCode: entry.exitCode,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      outputTail: entry.outputTail,
    });

    return {
      listForWorkspace: (workspaceId) =>
        [...entries.values()]
          .filter((e) => e.workspaceId === workspaceId)
          .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
          .map(toDto),

      runCommand: async (input) => {
        const runningCount = [...entries.values()].filter(
          (e) => e.workspaceId === input.workspaceId && e.status === "running",
        ).length;
        if (runningCount >= MAX_ACTIVE_PROCESSES_PER_WORKSPACE) {
          throw new Error(
            `Maximum concurrent background processes (${MAX_ACTIVE_PROCESSES_PER_WORKSPACE}) reached for workspace ${input.workspaceId}`,
          );
        }
        const processId = `proc_${randomUUID().slice(0, 12)}`;
        const cwd = input.cwd?.trim() || ".";
        const abortController = new AbortController();
        const entry: TrackedProcessEntry = {
          processId,
          workspaceId: input.workspaceId,
          command: input.command,
          cwd,
          status: "running",
          exitCode: null,
          startedAt: new Date().toISOString(),
          endedAt: null,
          outputTail: "",
          abortController,
        };
        entries.set(processId, entry);

        if (input.runner === undefined) {
          entry.status = "exited";
          entry.exitCode = 126;
          entry.endedAt = new Date().toISOString();
          const msg =
            "Sandbox process runner is not bound for direct terminal execution in this host profile.";
          entry.outputTail = appendTail(entry.outputTail, msg);
          pruneFinishedForWorkspace(input.workspaceId);
          return {
            processId,
            exitCode: 126,
            stdout: "",
            stderr: msg,
            truncated: false,
            background: input.background === true,
            unavailable: true,
          };
        }

        let streamedChunks = 0;
        const requestedTimeoutMs =
          input.timeoutMs ??
          (input.background === true
            ? DEFAULT_BACKGROUND_PROCESS_TIMEOUT_MS
            : DEFAULT_FOREGROUND_TERMINAL_TIMEOUT_MS);
        try {
          input.onStarted?.(processId);
        } catch {
          // Ignore callback error.
        }
        const fiber = Effect.runFork(
          input.runner({
            executable: "/bin/sh",
            args: ["-c", input.command],
            cwd: { mount: "workspace", path: cwd },
            ambientEnvironment: input.env ?? {},
            requestedTimeoutMs,
            onOutputChunk: (stream, chunk) => {
              if (chunk.length === 0) return;
              streamedChunks += 1;
              entry.outputTail = appendTail(entry.outputTail, chunk);
              try {
                input.onOutputChunk?.(stream, chunk);
              } catch {
                // Ignore stream observer failure.
              }
            },
          }),
        );
        const onAbort = () => {
          if (entry.status === "running") {
            entry.status = "stopped";
            entry.endedAt = new Date().toISOString();
          }
          void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
        };
        const onExternalAbort = () => {
          abortController.abort();
        };
        abortController.signal.addEventListener("abort", onAbort, {
          once: true,
        });
        if (input.signal !== undefined) {
          if (input.signal.aborted) {
            abortController.abort();
          } else {
            input.signal.addEventListener("abort", onExternalAbort, {
              once: true,
            });
          }
        }

        const executePromise: Promise<SandboxProcessRunnerOutcome> =
          Effect.runPromise(Fiber.await(fiber)).then((exit) => {
            abortController.signal.removeEventListener("abort", onAbort);
            input.signal?.removeEventListener("abort", onExternalAbort);
            if (Exit.isSuccess(exit)) {
              return exit.value;
            }
            return {
              _tag: "Rejected" as const,
              failureCode: "ExecutionBindingMismatch" as const,
            };
          });

        if (input.background === true) {
          void executePromise
            .then((outcome) => {
              if (entry.status === "stopped") return;
              entry.status = "exited";
              entry.endedAt = new Date().toISOString();
              if (outcome._tag === "Completed") {
                entry.exitCode = outcome.exitCode;
                if (streamedChunks === 0) {
                  entry.outputTail = appendTail(
                    entry.outputTail,
                    [outcome.stdout, outcome.stderr].filter(Boolean).join("\n"),
                  );
                }
              } else {
                entry.exitCode = 126;
                entry.outputTail = appendTail(
                  entry.outputTail,
                  `Process ${outcome._tag}`,
                );
              }
              pruneFinishedForWorkspace(input.workspaceId);
              try {
                input.onProcessExited?.({
                  processId: entry.processId,
                  workspaceId: entry.workspaceId,
                  command: entry.command,
                  cwd: entry.cwd,
                  exitCode: entry.exitCode,
                  outputTail: entry.outputTail,
                  endedAt: entry.endedAt,
                });
              } catch {
                // Exit notification must never throw unhandled rejections.
              }
            })
            .catch((error) => {
              if (entry.status === "stopped") return;
              entry.status = "exited";
              entry.exitCode = 1;
              entry.endedAt = new Date().toISOString();
              entry.outputTail = appendTail(
                entry.outputTail,
                error instanceof Error ? error.message : String(error),
              );
              try {
                input.onProcessExited?.({
                  processId: entry.processId,
                  workspaceId: entry.workspaceId,
                  command: entry.command,
                  cwd: entry.cwd,
                  exitCode: entry.exitCode,
                  outputTail: entry.outputTail,
                  endedAt: entry.endedAt,
                });
              } catch {
                // Exit notification must never throw unhandled rejections.
              }
            });

          return {
            processId,
            exitCode: null,
            stdout: "",
            stderr: "",
            truncated: false,
            background: true,
          };
        }

        const outcome = await executePromise;
        if ((entry.status as TrackedProcessEntry["status"]) !== "stopped") {
          entry.status = "exited";
          entry.endedAt = new Date().toISOString();
        }
        pruneFinishedForWorkspace(input.workspaceId);
        if ((entry.status as TrackedProcessEntry["status"]) === "stopped") {
          return {
            processId,
            exitCode: 143,
            stdout: "",
            stderr: "Process stopped",
            truncated: false,
            background: false,
          };
        }
        if (outcome._tag === "Completed") {
          entry.exitCode = outcome.exitCode;
          if (streamedChunks === 0) {
            entry.outputTail = appendTail(
              entry.outputTail,
              [outcome.stdout, outcome.stderr].filter(Boolean).join("\n"),
            );
          }
          return {
            processId,
            exitCode: outcome.exitCode,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            truncated: outcome.truncated,
            background: false,
          };
        }
        const errMsg = `Sandbox process unavailable or rejected (${outcome._tag})`;
        entry.exitCode = 126;
        entry.outputTail = appendTail(entry.outputTail, errMsg);
        return {
          processId,
          exitCode: 126,
          stdout: "",
          stderr: errMsg,
          truncated: false,
          background: false,
          unavailable: true,
        };
      },

      stopProcess: (workspaceId, processId) => {
        const entry = entries.get(processId);
        if (entry === undefined || entry.workspaceId !== workspaceId) {
          return null;
        }
        if (entry.status === "running") {
          entry.status = "stopped";
          entry.endedAt = new Date().toISOString();
          entry.abortController.abort();
        }
        return toDto(entry);
      },

      stopAllForWorkspace: (workspaceId) => {
        let count = 0;
        const now = new Date().toISOString();
        for (const entry of entries.values()) {
          if (entry.workspaceId === workspaceId && entry.status === "running") {
            entry.status = "stopped";
            entry.endedAt = now;
            entry.abortController.abort();
            count += 1;
          }
        }
        return count;
      },

      stopAll: () => {
        let count = 0;
        const now = new Date().toISOString();
        for (const entry of entries.values()) {
          if (entry.status === "running") {
            entry.status = "stopped";
            entry.endedAt = now;
            entry.abortController.abort();
            count += 1;
          }
        }
        return count;
      },
    };
  };

export const sharedBackgroundProcessManager =
  makeWorkspaceBackgroundProcessManager();

export const stopAllSharedBackgroundProcesses = (): number =>
  sharedBackgroundProcessManager.stopAll();
