import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SandboxHandle } from "@arbor/ports";
import { Effect } from "effect";
import { boundedJsonObservation, truncateHeadTail } from "../runtime/errors.js";
import { bounded, type ToolExecutor } from "../runtime.js";
import {
  classifyShellCommand,
  type ShellPolicyDecision,
} from "../shell-risk-classifier.js";

export type { ShellPolicyDecision };

const workspaceMountRoot = (sandbox: SandboxHandle): string => {
  const workspace = sandbox.mounts?.find((mount) => mount.ref === "workspace");
  return resolve(workspace?.rootPath ?? sandbox.rootPath);
};

/**
 * Older/third-party model turns may still contain the trusted host path as a
 * shell cwd.  Convert it only when it is lexically inside the already-open
 * workspace mount.  An outside path is left untouched so the native sandbox
 * can fail closed with PathOutsideAdmittedMount; this helper never widens a
 * mount or authorizes a new resource.
 */
const normalizeWorkspaceCwd = (
  sandbox: SandboxHandle,
  cwd: { readonly mount: string; readonly path: string },
): { readonly mount: string; readonly path: string } => {
  if (cwd.mount !== "workspace" || !isAbsolute(cwd.path)) return cwd;
  const root = workspaceMountRoot(sandbox);
  const candidate = resolve(cwd.path);
  const within = relative(root, candidate);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    return cwd;
  }
  return { mount: "workspace", path: within.length === 0 ? "." : within };
};

export const shellPolicy = (command: string): ShellPolicyDecision =>
  classifyShellCommand(command, { mode: "Ask" }).decision;

const parseShellArgs = (
  argumentsJson: string,
):
  | {
      readonly ok: true;
      readonly command: string;
      readonly cwd: { readonly mount: string; readonly path: string };
      readonly timeoutMs?: number;
    }
  | { readonly ok: false; readonly reason: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return { ok: false, reason: "shell arguments are not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "shell arguments must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.command !== "string" || record.command.length === 0) {
    return { ok: false, reason: "shell command must be a non-empty string" };
  }
  const cwd = record.cwd;
  if (typeof cwd !== "object" || cwd === null || Array.isArray(cwd)) {
    return { ok: false, reason: "shell cwd must be an object" };
  }
  const cwdRecord = cwd as Record<string, unknown>;
  if (
    typeof cwdRecord.mount !== "string" ||
    typeof cwdRecord.path !== "string"
  ) {
    return { ok: false, reason: "shell cwd requires string mount and path" };
  }
  if (
    record.timeoutMs !== undefined &&
    (typeof record.timeoutMs !== "number" ||
      !Number.isFinite(record.timeoutMs) ||
      record.timeoutMs <= 0)
  ) {
    return { ok: false, reason: "shell timeoutMs must be a positive number" };
  }
  return {
    ok: true,
    command: record.command,
    cwd: { mount: cwdRecord.mount, path: cwdRecord.path },
    ...(record.timeoutMs === undefined ? {} : { timeoutMs: record.timeoutMs }),
  };
};

const destructive = (intent: { readonly argumentsJson: string }): boolean => {
  const parsed = parseShellArgs(intent.argumentsJson);
  if (!parsed.ok) return true;
  return shellPolicy(parsed.command) === "RequireApproval";
};

/** P4 `08` §4. Reconcilable: reconcile before replay on ambiguity. */
export const createShellExecutor = (): ToolExecutor => ({
  name: "shell",
  write: true,
  processCapability: "SandboxProcess",
  requiresApproval: destructive,
  execute: (input) => {
    const { intent, runProcess, sandbox } = input;
    return Effect.gen(function* () {
      const parsed = parseShellArgs(intent.argumentsJson);
      if (!parsed.ok) {
        return {
          settlement: { _tag: "ExpectedFailure" },
          observation: bounded(parsed.reason),
          resultRef: null,
        };
      }
      const decision = shellPolicy(parsed.command);
      if (decision === "Deny") {
        return {
          settlement: { _tag: "ExpectedFailure" },
          observation: bounded("command denied by shell policy"),
          resultRef: null,
        };
      }
      const executable = process.platform === "win32" ? "pwsh" : "bash";
      const shellArgs =
        process.platform === "win32"
          ? ["-NoProfile", "-NonInteractive", "-Command", parsed.command]
          : ["-lc", parsed.command];
      let cwd: { readonly mount: string; readonly path: string };
      try {
        cwd = normalizeWorkspaceCwd(sandbox, parsed.cwd);
      } catch (error) {
        return {
          settlement: { _tag: "ExpectedFailure" },
          observation: bounded(
            error instanceof Error
              ? error.message
              : "invalid shell working directory",
          ),
          resultRef: null,
        };
      }
      const result =
        runProcess === undefined
          ? {
              _tag: "Rejected" as const,
              failureCode: "ProcessCapabilityNotBound",
            }
          : yield* runProcess({
              executable,
              args: shellArgs,
              cwd,
              ...(parsed.timeoutMs === undefined
                ? {}
                : { requestedTimeoutMs: parsed.timeoutMs }),
              ambientEnvironment: process.env,
            });
      if (result._tag === "SandboxProviderUnavailable") {
        return {
          settlement: {
            _tag: "ExpectedFailure",
          },
          observation: bounded(
            "required sandbox capability was unavailable or could not be verified; execution did not start",
          ),
          resultRef: null,
          sandboxProviderUnavailable: result,
        };
      }
      if (result._tag === "Rejected") {
        return {
          settlement: {
            _tag: "RuntimeFailure",
            cause: "sandbox process request rejected",
          },
          observation: bounded("sandbox process request rejected"),
          resultRef: null,
        };
      }
      const exitCode = result.exitCode;
      const isReadOnlyTimeout =
        result.timedOut &&
        (() => {
          const classified = classifyShellCommand(parsed.command, {
            mode: "Ask",
          });
          return (
            classified.decision === "Allow" &&
            classified.riskTags.includes("ReadOnly")
          );
        })();
      const fullPayload = JSON.stringify({
        exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        ...(result.timedOut ? { timedOut: true } : {}),
        stdoutRef: "",
        stderrRef: "",
        truncated: result.truncated,
      });
      const observation = boundedJsonObservation(
        (budget) => {
          let stdoutBudget: number;
          let stderrBudget: number;
          if (result.stdout.length === 0) {
            stdoutBudget = 0;
            stderrBudget = budget;
          } else if (result.stderr.length === 0) {
            stdoutBudget = budget;
            stderrBudget = 0;
          } else {
            const total = result.stdout.length + result.stderr.length;
            const minShare = Math.min(Math.floor(budget * 0.25), 2048);
            const proportionalStdout = Math.floor(
              (budget * result.stdout.length) / total,
            );
            stdoutBudget = Math.min(
              budget - minShare,
              Math.max(minShare, proportionalStdout),
            );
            stderrBudget = Math.max(0, budget - stdoutBudget);
          }
          const boundedStdout = truncateHeadTail(result.stdout, stdoutBudget, {
            headRatio: 0.25,
          });
          const boundedStderr = truncateHeadTail(result.stderr, stderrBudget, {
            headRatio: 0.25,
          });
          const truncated =
            result.truncated ||
            boundedStdout.truncated ||
            boundedStderr.truncated;
          return {
            value: {
              exitCode,
              stdout: boundedStdout.text,
              stderr: boundedStderr.text,
              ...(result.timedOut ? { timedOut: true } : {}),
              stdoutRef: "",
              stderrRef: "",
              truncated,
            },
            truncated,
          };
        },
        { fullRawText: fullPayload },
      );
      return {
        settlement: result.timedOut
          ? isReadOnlyTimeout
            ? { _tag: "ExpectedFailure" }
            : {
                _tag: "OutcomeUnknown",
                reconciliationRefs: [String(intent.invocationId)],
              }
          : exitCode === 0
            ? { _tag: "Success" }
            : { _tag: "ExpectedFailure" },
        observation,
        resultRef: null,
      };
    });
  },
});

export const shellExecutor = createShellExecutor();
