import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  buildAgentPreferenceFragments,
  type ResolvedAgentPreferences,
} from "@arbor/agent-runtime";
import { newUuid7 } from "@arbor/application";
import { ProviderTurnId, parse, type WorkspaceId } from "@arbor/domain";
import type {
  PortableInputItem,
  PortableModelRequestV2,
  PortableToolDefinition,
  ProviderAdmissionService,
  ProviderPortService,
  SandboxProcessPortService,
  SecretRef,
  SecretStorePortService,
} from "@arbor/ports";
import { Effect } from "effect";
import { collectProviderPortWithAdmission } from "../runtime/provider-port-admission.js";
import {
  runCommandInSandboxCopy,
  type WorkspaceVerifyCommandResult,
} from "../transport/v1-workspace-verify-sandbox.js";

export type WorkspaceVerifySummaryCode =
  | "Passed"
  | "Failed"
  | "NoCheckConfigured"
  | "PreparationFailed"
  | "Timeout"
  | "Unavailable"
  | "NotRun";

export interface WorkspaceVerifyAgentResult {
  readonly status: "Pass" | "Fail" | "Unknown";
  readonly summaryCode: WorkspaceVerifySummaryCode;
  readonly summary: string;
  readonly output: string;
  readonly exitCode?: number | null;
}

export type WorkspaceVerifyAgentRunner = (input: {
  readonly workspaceId: WorkspaceId;
  readonly workspaceName: string;
  readonly purpose: string;
  readonly copyRootPath: string;
  readonly sourceRoots: ReadonlyArray<string>;
  readonly changedPaths: ReadonlyArray<string>;
  readonly timeoutMs: number;
}) => Promise<WorkspaceVerifyAgentResult | null>;

export const MAX_VERIFIER_TURNS = 24;
export const VERIFIER_TIME_WRAPUP_THRESHOLD_MS = 90_000;
const MAX_READ_BYTES = 32_768;
const MAX_LIST_ENTRIES = 200;
const MAX_TOOL_OUTPUT_CHARS = 8_000;

const VERIFIER_TOOL_DEFINITIONS: ReadonlyArray<PortableToolDefinition> = [
  {
    name: "read",
    description:
      "Read a UTF-8 file inside the isolated verification copy (read-only).",
    schemaJson: JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", minLength: 1 },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
    }),
  },
  {
    name: "list",
    description:
      "List entries in a directory inside the isolated verification copy (read-only).",
    schemaJson: JSON.stringify({
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string" },
      },
    }),
  },
  {
    name: "shell",
    description:
      "Run a build, typecheck, lint, or test command inside the isolated verification temporary copy sandbox (never touches live workspace files).",
    schemaJson: JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1, maxLength: 2000 },
      },
    }),
  },
  {
    name: "conclude_verification",
    description:
      "Conclude independent verification with Pass, Fail, or Unknown based strictly on observed files and test/check command outputs.",
    schemaJson: JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["verdict", "summary"],
      properties: {
        verdict: { type: "string", enum: ["Pass", "Fail", "Unknown"] },
        summary: { type: "string", minLength: 1, maxLength: 2000 },
      },
    }),
  },
];

const resolveSafeCopyPath = (
  copyRootReal: string,
  relPath: string,
): string | null => {
  if (relPath.includes("\0") || isAbsolute(relPath)) return null;
  const candidate = resolve(copyRootReal, relPath);
  const rel = relative(copyRootReal, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  try {
    const canonical = realpathSync.native(candidate);
    const canonicalRel = relative(copyRootReal, canonical);
    if (
      canonicalRel === ".." ||
      canonicalRel.startsWith(`..${sep}`) ||
      isAbsolute(canonicalRel)
    ) {
      return null;
    }
    return canonical;
  } catch {
    return null;
  }
};

const clip = (value: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string =>
  value.length <= maxChars
    ? value
    : `${value.slice(0, maxChars)}\n...[truncated]`;

const runReadOnlyTool = (
  copyRootReal: string,
  toolName: string,
  args: Record<string, unknown>,
): { readonly ok: boolean; readonly output: string } => {
  if (toolName === "read") {
    const rawPath = typeof args.path === "string" ? args.path.trim() : "";
    const resolved = resolveSafeCopyPath(copyRootReal, rawPath);
    if (resolved === null) {
      return {
        ok: false,
        output: "Path not found or outside verification copy.",
      };
    }
    let fd: number | undefined;
    try {
      const openFlags =
        constants.O_RDONLY |
        (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      fd = openSync(resolved, openFlags);
      const st = fstatSync(fd);
      if (!st.isFile()) {
        return { ok: false, output: "Target is not a regular file." };
      }
      const toRead = Math.min(st.size, MAX_READ_BYTES);
      const buffer = Buffer.alloc(toRead);
      const bytesRead = toRead > 0 ? readSync(fd, buffer, 0, toRead, 0) : 0;
      const raw = buffer.subarray(0, bytesRead).toString("utf8");
      const lines = raw.split(/\r?\n/u);
      const start =
        typeof args.startLine === "number" && args.startLine >= 1
          ? Math.floor(args.startLine)
          : 1;
      const end =
        typeof args.endLine === "number" && args.endLine >= start
          ? Math.floor(args.endLine)
          : Math.min(lines.length, start + 250);
      const slice = lines
        .slice(start - 1, end)
        .map((line, idx) => `${start + idx}: ${line}`)
        .join("\n");
      return { ok: true, output: clip(slice) };
    } catch (error) {
      return {
        ok: false,
        output: `Read failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }
  if (toolName === "list") {
    const rawPath =
      typeof args.path === "string" && args.path.trim().length > 0
        ? args.path.trim()
        : ".";
    const resolved = resolveSafeCopyPath(copyRootReal, rawPath);
    if (resolved === null) {
      return {
        ok: false,
        output: "Directory not found or outside verification copy.",
      };
    }
    try {
      const entries = readdirSync(resolved, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, MAX_LIST_ENTRIES)
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
      return { ok: true, output: entries.join("\n") || "(empty directory)" };
    } catch (error) {
      return {
        ok: false,
        output: `List failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return {
    ok: false,
    output: `Tool "${toolName}" is not permitted in independent verification (read-only + test shell only).`,
  };
};

export interface WorkspaceVerifyAgentDeps {
  readonly getProvider: () => {
    readonly provider: ProviderPortService;
    readonly modelRef: string;
    readonly secretRef?: SecretRef | undefined;
    readonly secretStore?: SecretStorePortService | undefined;
    readonly deploymentKey?: string | undefined;
    readonly isLocalEndpoint?: boolean | undefined;
  } | null;
  readonly admission?: ProviderAdmissionService | undefined;
  readonly sandboxProcessPort?: SandboxProcessPortService | undefined;
  readonly loadAgentPreferences?:
    | (() => ResolvedAgentPreferences | undefined)
    | undefined;
  readonly runShellCommand?:
    | ((input: {
        readonly workspaceId: WorkspaceId;
        readonly copyRootPath: string;
        readonly command: string;
        readonly timeoutMs: number;
        readonly sourceRoots?: ReadonlyArray<string>;
      }) => Promise<WorkspaceVerifyCommandResult>)
    | undefined;
}

/**
 * Production Independent Verification agent runner for `POST /api/v1/workspaces/:id/verify`
 * when no explicit shell command is specified (`mode: "agent"`).
 *
 * Strictly confined to the isolated temporary copy with read-only filesystem
 * tools (`read`, `list`) + sandboxed test `shell` only (never source-write
 * tools). Never reports `"Pass"` unless at least one verification shell check
 * actually executed and succeeded (exitCode 0).
 */
export const makeWorkspaceVerifyAgentRunner = (
  deps: WorkspaceVerifyAgentDeps,
): WorkspaceVerifyAgentRunner => {
  return async (input): Promise<WorkspaceVerifyAgentResult> => {
    const active = deps.getProvider();
    if (active === null) {
      return {
        status: "Unknown",
        summaryCode: "NoCheckConfigured",
        summary:
          "No verification command or configured verification model is available; no checks were executed.",
        output: "",
        exitCode: null,
      };
    }

    const copyRootReal = realpathSync.native(input.copyRootPath);
    const deadlineMs = Date.now() + input.timeoutMs;
    const shellLogs: string[] = [];
    let executedChecks = 0;
    let passedChecks = 0;
    let lastExitCode: number | null = null;

    let secretMaterial: import("@arbor/ports").SecretMaterial | undefined;
    if (active.secretRef !== undefined && active.secretStore !== undefined) {
      const resolved = await Effect.runPromise(
        Effect.result(active.secretStore.resolve(active.secretRef)),
      );
      if (resolved._tag === "Success") {
        secretMaterial = resolved.success;
      }
    }

    const items: PortableInputItem[] = [
      {
        _tag: "Message",
        role: "user",
        text: [
          `Independently verify workspace "${input.workspaceName}" (${input.workspaceId}) inside this isolated temporary copy.`,
          `Workspace purpose: ${input.purpose}`,
          input.changedPaths.length === 0
            ? "Changed files: none detected."
            : `Changed files (${input.changedPaths.length}):\n${input.changedPaths
                .slice(0, 60)
                .map((p) => `- ${p}`)
                .join("\n")}`,
          "",
          "Instructions:",
          "1. Inspect package.json / project configuration and changed files with `list` and `read`.",
          "2. Run the most relevant targeted build, typecheck, lint, or unit tests with `shell` inside this isolated copy.",
          "3. Call `conclude_verification` with verdict `Pass` ONLY when real verification checks executed and passed, `Fail` when checks failed or defects were found, or `Unknown` when no runnable check exists.",
        ].join("\n"),
      },
    ];

    let wrapupNudged = false;
    for (let turn = 0; turn < MAX_VERIFIER_TURNS; turn += 1) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 1_000) {
        return {
          status: "Fail",
          summaryCode: "Timeout",
          summary: `Independent verification timed out after ${input.timeoutMs}ms.`,
          output: shellLogs.join("\n\n"),
          exitCode: lastExitCode,
        };
      }

      if (
        !wrapupNudged &&
        (turn === MAX_VERIFIER_TURNS - 2 ||
          (turn > 0 && remainingMs <= VERIFIER_TIME_WRAPUP_THRESHOLD_MS))
      ) {
        wrapupNudged = true;
        items.push({
          _tag: "Message",
          role: "user",
          text: "Verification turn or time budget is nearly exhausted. Call `conclude_verification` now with your verdict (`Pass`, `Fail`, or `Unknown`) based on the checks you already executed.",
        });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remainingMs);
      const turnId = parse(ProviderTurnId)(
        `ptn_${newUuid7("ws-verify-agent", `${input.workspaceId}:${turn}:${randomUUID()}`)}`,
      );
      const preferenceFragments = buildAgentPreferenceFragments(
        deps.loadAgentPreferences?.(),
      );
      const preferenceInstructions = preferenceFragments.fragments.map(
        (fragment) => ({
          slotId: fragment.scope,
          authorityRole: fragment.authorityRole,
          text:
            preferenceFragments.contents.get(fragment.contentRef) ??
            fragment.contentRef,
          trust: "CanonicalInstruction" as const,
          cacheClass: fragment.cacheClass,
        }),
      );
      const request: PortableModelRequestV2 = {
        requestVersion: 2,
        operationKind: "Inference",
        modelRef: active.modelRef,
        instructions: [
          {
            slotId: "independent-verifier-system",
            authorityRole: "A0",
            text: "You are an Independent Verifier running inside an isolated temporary copy of a Workspace. You have read-only inspection tools (`read`, `list`), sandboxed test `shell`, and `conclude_verification`. Never attempt to edit source files or fabricate test passes. Report Pass only after executing real checks that exit 0.",
            trust: "CanonicalInstruction",
            cacheClass: "Stable",
          },
          ...preferenceInstructions,
        ],
        inputItems: items,
        toolDefinitions: VERIFIER_TOOL_DEFINITIONS,
        outputContractRef: "tool-invocation-v1",
        budget: { maxOutputTokens: 4096 },
        cacheHints: [{ cacheClass: "Stable" }],
      };

      let events: ReadonlyArray<import("@arbor/ports").ProviderPortEvent>;
      try {
        const collected = await Effect.runPromise(
          collectProviderPortWithAdmission({
            admission: deps.admission,
            deploymentKey: active.deploymentKey ?? active.modelRef,
            isLocalEndpoint: active.isLocalEndpoint ?? false,
            lane: "delegated",
            fairKey: String(input.workspaceId),
            cancellationSignal: controller.signal,
            runStream: () =>
              active.provider.runTurn({
                request,
                context: {
                  providerTurnId: turnId,
                  attemptNo: 0,
                  ...(active.secretRef === undefined
                    ? {}
                    : { secretRef: active.secretRef }),
                  ...(secretMaterial === undefined ? {} : { secretMaterial }),
                  cancellationSignal: controller.signal,
                  turnDeadlineAt: new Date(deadlineMs).toISOString(),
                },
              }),
          }).pipe(Effect.result),
        );
        clearTimeout(timer);
        if (collected._tag === "Failure") {
          if (controller.signal.aborted) {
            return {
              status: "Fail",
              summaryCode: "Timeout",
              summary: `Independent verification timed out after ${input.timeoutMs}ms.`,
              output: shellLogs.join("\n\n"),
              exitCode: lastExitCode,
            };
          }
          return {
            status: "Unknown",
            summaryCode: "Unavailable",
            summary: `Independent verification model turn failed (${collected.failure.kind}).`,
            output: shellLogs.join("\n\n"),
            exitCode: lastExitCode,
          };
        }
        events = collected.success;
      } catch (error) {
        clearTimeout(timer);
        return {
          status: "Unknown",
          summaryCode: "Unavailable",
          summary: `Independent verification failed: ${error instanceof Error ? error.message : String(error)}`,
          output: shellLogs.join("\n\n"),
          exitCode: lastExitCode,
        };
      }

      const textParts: string[] = [];
      const toolCalls: Array<{
        readonly callRef: string;
        readonly toolName: string;
        readonly argumentsJson: string;
      }> = [];
      for (const ev of events) {
        if (ev._tag !== "Canonical") continue;
        const canonical = ev.event;
        if (canonical._tag === "TextDelta") {
          textParts.push(canonical.text);
        } else if (canonical._tag === "ToolCallProposed") {
          toolCalls.push({
            callRef: canonical.callRef,
            toolName: canonical.toolName,
            argumentsJson: canonical.argumentsJson,
          });
        }
      }

      if (toolCalls.length === 0) {
        const finalText = textParts.join("").trim();
        return {
          status: "Unknown",
          summaryCode:
            executedChecks === 0 ? "NoCheckConfigured" : "Unavailable",
          summary:
            finalText.length > 0
              ? clip(finalText, 500)
              : "Independent verifier ended without concluding a verification verdict.",
          output: shellLogs.join("\n\n"),
          exitCode: lastExitCode,
        };
      }

      for (const call of toolCalls) {
        items.push({
          _tag: "ToolCall",
          callRef: call.callRef,
          toolName: call.toolName,
          argumentsJson: call.argumentsJson,
        });
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(call.argumentsJson);
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed)
          ) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          args = {};
        }

        if (call.toolName === "conclude_verification") {
          const rawVerdict = args.verdict;
          const summary =
            typeof args.summary === "string" && args.summary.trim().length > 0
              ? args.summary.trim()
              : "Independent verification concluded.";
          if (rawVerdict === "Pass") {
            if (executedChecks === 0 || passedChecks === 0) {
              return {
                status: "Unknown",
                summaryCode: "NoCheckConfigured",
                summary:
                  "Verifier proposed Pass without executing any passing verification command; marking Unknown.",
                output: shellLogs.join("\n\n"),
                exitCode: lastExitCode,
              };
            }
            return {
              status: "Pass",
              summaryCode: "Passed",
              summary,
              output: shellLogs.join("\n\n"),
              exitCode: lastExitCode ?? 0,
            };
          }
          if (rawVerdict === "Fail") {
            return {
              status: "Fail",
              summaryCode: "Failed",
              summary,
              output: shellLogs.join("\n\n"),
              exitCode: lastExitCode,
            };
          }
          return {
            status: "Unknown",
            summaryCode:
              executedChecks === 0 ? "NoCheckConfigured" : "Unavailable",
            summary,
            output: shellLogs.join("\n\n"),
            exitCode: lastExitCode,
          };
        }

        if (call.toolName === "shell") {
          const command =
            typeof args.command === "string" ? args.command.trim() : "";
          const shellRemaining = Math.max(1_000, deadlineMs - Date.now());
          const shellRes: WorkspaceVerifyCommandResult =
            command.length === 0
              ? {
                  status: "Unavailable",
                  exitCode: null,
                  timedOut: false,
                  stdout: "",
                  stderr: "command must be a non-empty string",
                  reason: "Invalid verification command",
                }
              : deps.runShellCommand !== undefined
                ? await deps.runShellCommand({
                    workspaceId: input.workspaceId,
                    copyRootPath: copyRootReal,
                    command,
                    timeoutMs: shellRemaining,
                    sourceRoots: input.sourceRoots,
                  })
                : deps.sandboxProcessPort !== undefined
                  ? await runCommandInSandboxCopy({
                      sandboxProcessPort: deps.sandboxProcessPort,
                      workspaceId: input.workspaceId,
                      copyRootPath: copyRootReal,
                      command,
                      timeoutMs: shellRemaining,
                      sourceRoots: input.sourceRoots,
                    })
                  : {
                      status: "Unavailable",
                      exitCode: null,
                      timedOut: false,
                      stdout: "",
                      stderr: "",
                      reason:
                        "Isolated sandbox command runner is unavailable on this host",
                    };

          if (shellRes.status === "Completed") {
            executedChecks += 1;
            lastExitCode = shellRes.exitCode;
            if (!shellRes.timedOut && shellRes.exitCode === 0) {
              passedChecks += 1;
            }
          }
          const combined = [shellRes.stdout, shellRes.stderr]
            .filter((part) => part.trim().length > 0)
            .join("\n");
          shellLogs.push(
            [
              `$ ${command}`,
              `exit=${String(shellRes.exitCode)}${shellRes.timedOut ? " (timed out)" : ""}${shellRes.status === "Unavailable" ? ` (unavailable: ${shellRes.reason ?? "unknown"})` : ""}`,
              combined.length > 0 ? clip(combined, 4000) : "",
            ]
              .filter((line) => line.length > 0)
              .join("\n"),
          );
          items.push({
            _tag: "ToolResult",
            callRef: call.callRef,
            toolName: "shell",
            status:
              shellRes.status === "Completed" &&
              !shellRes.timedOut &&
              shellRes.exitCode === 0
                ? "Succeeded"
                : "Failed",
            outputText: clip(
              JSON.stringify({
                status: shellRes.status,
                exitCode: shellRes.exitCode,
                timedOut: shellRes.timedOut,
                stdout: clip(shellRes.stdout, 3500),
                stderr: clip(shellRes.stderr, 3500),
                ...(shellRes.reason === undefined
                  ? {}
                  : { reason: shellRes.reason }),
              }),
            ),
            observationRef: `obs_verify_${turn}_${call.callRef}`,
            artifactRefs: [],
            truncated: false,
          });
          continue;
        }

        const ro = runReadOnlyTool(copyRootReal, call.toolName, args);
        items.push({
          _tag: "ToolResult",
          callRef: call.callRef,
          toolName: call.toolName,
          status: ro.ok ? "Succeeded" : "Failed",
          outputText: ro.output,
          observationRef: `obs_verify_${turn}_${call.callRef}`,
          artifactRefs: [],
          truncated: false,
        });
      }
    }

    return {
      status: "Unknown",
      summaryCode: executedChecks === 0 ? "NoCheckConfigured" : "Unavailable",
      summary: `Independent verifier reached maximum turn budget (${MAX_VERIFIER_TURNS}) without concluding.`,
      output: shellLogs.join("\n\n"),
      exitCode: lastExitCode,
    };
  };
};
