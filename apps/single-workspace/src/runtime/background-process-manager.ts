import { randomUUID } from "node:crypto";
import type { BackgroundProcessDto } from "@arbor/api-contracts";
import type { SandboxProcessRunner } from "@arbor/ports";
import { Effect } from "effect";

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
}

const MAX_OUTPUT_TAIL_CHARS = 16_000;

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
    readonly background?: boolean;
    readonly timeoutMs?: number;
    readonly runner?: SandboxProcessRunner;
  }) => Promise<{
    readonly processId: string;
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
    readonly background: boolean;
  }>;
  readonly stopProcess: (
    workspaceId: string,
    processId: string,
  ) => BackgroundProcessDto | null;
  readonly stopAllForWorkspace: (workspaceId: string) => number;
}

export const makeWorkspaceBackgroundProcessManager =
  (): WorkspaceBackgroundProcessManager => {
    const entries = new Map<string, TrackedProcessEntry>();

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
        const processId = `proc_${randomUUID().slice(0, 12)}`;
        const cwd = input.cwd?.trim() || ".";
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
        };
        entries.set(processId, entry);

        if (input.runner === undefined) {
          entry.status = "exited";
          entry.exitCode = 126;
          entry.endedAt = new Date().toISOString();
          const msg =
            "Sandbox process runner is not bound for direct terminal execution in this host profile.";
          entry.outputTail = appendTail(entry.outputTail, msg);
          return {
            processId,
            exitCode: 126,
            stdout: "",
            stderr: msg,
            truncated: false,
            background: input.background === true,
          };
        }

        const executePromise = Effect.runPromise(
          input.runner({
            executable: "/bin/sh",
            args: ["-c", input.command],
            cwd: { mount: "workspace", path: cwd },
            ambientEnvironment: {},
            requestedTimeoutMs: input.timeoutMs ?? 30_000,
          }),
        );

        if (input.background === true) {
          void executePromise
            .then((outcome) => {
              if (entry.status === "stopped") return;
              entry.status = "exited";
              entry.endedAt = new Date().toISOString();
              if (outcome._tag === "Completed") {
                entry.exitCode = outcome.exitCode;
                entry.outputTail = appendTail(
                  entry.outputTail,
                  [outcome.stdout, outcome.stderr].filter(Boolean).join("\n"),
                );
              } else {
                entry.exitCode = 1;
                entry.outputTail = appendTail(
                  entry.outputTail,
                  `Process ${outcome._tag}`,
                );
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
        entry.status = "exited";
        entry.endedAt = new Date().toISOString();
        if (outcome._tag === "Completed") {
          entry.exitCode = outcome.exitCode;
          entry.outputTail = appendTail(
            entry.outputTail,
            [outcome.stdout, outcome.stderr].filter(Boolean).join("\n"),
          );
          return {
            processId,
            exitCode: outcome.exitCode,
            stdout: outcome.stdout,
            stderr: outcome.stderr,
            truncated: outcome.truncated,
            background: false,
          };
        }
        const errMsg = `Sandbox process did not complete (${outcome._tag})`;
        entry.exitCode = 1;
        entry.outputTail = appendTail(entry.outputTail, errMsg);
        return {
          processId,
          exitCode: 1,
          stdout: "",
          stderr: errMsg,
          truncated: false,
          background: false,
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
            count += 1;
          }
        }
        return count;
      },
    };
  };
