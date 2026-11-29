import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SandboxHandle } from "@arbor/ports";
import { Effect } from "effect";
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

const destructive = (intent: { readonly argumentsJson: string }): boolean => {
  try {
    const parsed = JSON.parse(intent.argumentsJson) as { command?: string };
    return shellPolicy(parsed.command ?? "") === "RequireApproval";
  } catch {
    return true;
  }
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
      const args = JSON.parse(intent.argumentsJson) as {
        command: string;
        cwd: { mount: string; path: string };
        timeoutMs?: number;
      };
      const decision = shellPolicy(args.command);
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
          ? ["-NoProfile", "-NonInteractive", "-Command", args.command]
          : ["-lc", args.command];
      const cwd = normalizeWorkspaceCwd(sandbox, args.cwd);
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
              ...(args.timeoutMs === undefined
                ? {}
                : { requestedTimeoutMs: args.timeoutMs }),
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
      const payload = JSON.stringify({
        exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutRef: "",
        stderrRef: "",
        truncated: result.truncated,
      });
      return {
        settlement: result.timedOut
          ? {
              _tag: "OutcomeUnknown",
              reconciliationRefs: [String(intent.invocationId)],
            }
          : exitCode === 0
            ? { _tag: "Success" }
            : { _tag: "ExpectedFailure" },
        observation: bounded(payload),
        resultRef: null,
      };
    });
  },
});

export const shellExecutor = createShellExecutor();
