import type { ToolProposalDetails } from "@arbor/api-contracts";
import { recordValue } from "./types-and-helpers.js";

export const MAX_REASONING_CHARS = 8_000;
const MAX_SUMMARY_CHARS = 88;
const MAX_ARGS_PREVIEW_CHARS = 1_200;
const MAX_RESULT_PREVIEW_CHARS = 1_200;
const MAX_EXECUTOR_HANDOFF_PREVIEW_CHARS = 4_500;

const FILE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "read",
  "list",
  "glob",
  "grep",
]);

const CONTENT_EXCLUDED_FALLBACK_KEYS = new Set([
  "content",
  "oldString",
  "newString",
  "unifiedDiff",
  "edits",
  "patch",
  "base64Data",
]);

const SUMMARY_PRIORITY_KEYS = [
  "command",
  "cmd",
  "CommandLine",
  "path",
  "filePath",
  "file_path",
  "target_file",
  "pattern",
  "query",
  "name",
  "workspaceName",
  "objective",
  "goal",
  "title",
  "key",
  "slug",
  "reason",
  "role",
  "url",
  "targetWorkspaceRef",
  "workId",
  "workspaceId",
] as const;

export const redactSecrets = (input: string): string =>
  input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/gu, "sk-[REDACTED]");

const boundText = (text: string, maxChars: number): string =>
  text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;

const readTrimmedString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? redactSecrets(trimmed) : undefined;
};

const readStringArray = (value: unknown): ReadonlyArray<string> | undefined => {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((entry) => readTrimmedString(entry))
    .filter((entry): entry is string => entry !== undefined);
  return items.length > 0 ? items : undefined;
};

export const extractReadableReasoningChunk = (
  raw: string,
): { readonly hasReasoning: boolean; readonly text: string } => {
  if (raw.length === 0) {
    return { hasReasoning: false, text: "" };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const lines = trimmed
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length > 0) {
      let allStructured = true;
      let hasReasoning = false;
      const parts: string[] = [];
      for (const line of lines) {
        try {
          const obj = recordValue(JSON.parse(line));
          if (obj === null) {
            allStructured = false;
            break;
          }
          if (obj.type === "thinking" || obj.type === "unsigned_thinking") {
            hasReasoning = true;
            if (typeof obj.thinking === "string" && obj.thinking.length > 0) {
              parts.push(obj.thinking);
            }
          } else if (obj.type === "redacted_thinking") {
            hasReasoning = true;
          } else if (obj.thought === true) {
            hasReasoning = true;
            if (typeof obj.text === "string" && obj.text.length > 0) {
              parts.push(obj.text);
            }
          } else if (obj.type === "reasoning") {
            hasReasoning = true;
            for (const list of [obj.summary, obj.content]) {
              if (!Array.isArray(list)) continue;
              for (const item of list) {
                if (typeof item === "string" && item.length > 0) {
                  parts.push(item);
                } else {
                  const rec = recordValue(item);
                  if (typeof rec?.text === "string" && rec.text.length > 0) {
                    parts.push(rec.text);
                  }
                }
              }
            }
          } else if ("callSignature" in obj) {
            // Signature-only metadata for tool call replay; not human reasoning.
          } else {
            allStructured = false;
            break;
          }
        } catch {
          allStructured = false;
          break;
        }
      }
      if (allStructured) {
        return {
          hasReasoning,
          text: redactSecrets(parts.join("\n\n")),
        };
      }
    }
  }
  return {
    hasReasoning: true,
    text: redactSecrets(raw),
  };
};

export const extractToolFilePath = (
  toolName: string,
  argumentsJson: string,
): string | undefined => {
  if (argumentsJson.trim().length === 0) return undefined;
  try {
    const parsed = recordValue(JSON.parse(argumentsJson));
    if (parsed === null) return undefined;
    const directCandidates = [
      parsed.path,
      parsed.filePath,
      parsed.file_path,
      parsed.target_file,
    ];
    for (const candidate of directCandidates) {
      const value = readTrimmedString(candidate);
      if (value !== undefined) return value;
    }
    const target = recordValue(parsed.target);
    const targetPath = readTrimmedString(target?.path);
    if (targetPath !== undefined) return targetPath;
    if (FILE_TOOL_NAMES.has(toolName)) {
      const cwdTarget = recordValue(parsed.cwd);
      const cwdPath = readTrimmedString(cwdTarget?.path);
      if (cwdPath !== undefined) return cwdPath;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const summarizeToolArguments = (
  argumentsJson: string,
  toolName?: string,
): string | undefined => {
  if (argumentsJson.trim().length === 0) return undefined;
  try {
    const parsed = recordValue(JSON.parse(argumentsJson));
    if (parsed === null) return undefined;

    if (
      toolName === "write" ||
      toolName === "edit" ||
      toolName === "multi_edit" ||
      toolName === "patch" ||
      toolName === "read"
    ) {
      const filePath = extractToolFilePath(toolName, argumentsJson);
      if (filePath !== undefined) {
        return boundText(filePath.replace(/\s+/gu, " "), MAX_SUMMARY_CHARS);
      }
    }

    if (
      toolName === "propose_workspace" ||
      toolName === "arbor_propose_child_workspace"
    ) {
      const wsName = readTrimmedString(parsed.name ?? parsed.workspaceName);
      if (wsName !== undefined) {
        return boundText(wsName.replace(/\s+/gu, " "), MAX_SUMMARY_CHARS);
      }
      const draft = recordValue(parsed.responsibilityDraft);
      const purpose = readTrimmedString(draft?.purpose ?? parsed.purpose);
      if (purpose !== undefined) {
        return boundText(purpose.replace(/\s+/gu, " "), MAX_SUMMARY_CHARS);
      }
    }

    for (const key of SUMMARY_PRIORITY_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const clean = redactSecrets(val.replace(/\s+/gu, " ").trim());
        return boundText(clean, MAX_SUMMARY_CHARS);
      }
    }

    const target = recordValue(parsed.target);
    if (typeof target?.path === "string" && target.path.trim().length > 0) {
      const clean = redactSecrets(target.path.replace(/\s+/gu, " ").trim());
      return boundText(clean, MAX_SUMMARY_CHARS);
    }

    const keys = Object.keys(parsed);
    for (const key of keys) {
      if (CONTENT_EXCLUDED_FALLBACK_KEYS.has(key)) continue;
      const val = parsed[key];
      if (
        typeof val === "string" ||
        typeof val === "number" ||
        typeof val === "boolean"
      ) {
        const strVal = String(val).replace(/\s+/gu, " ").trim();
        if (strVal.length === 0) continue;
        const raw = redactSecrets(`${key}: ${strVal}`);
        return boundText(raw, MAX_SUMMARY_CHARS);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const formatToolArgumentsPreview = (
  argumentsJson: string,
): string | undefined => {
  const trimmed = argumentsJson.trim();
  if (trimmed.length === 0 || trimmed === "{}") return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length === 0
    ) {
      return undefined;
    }
    const pretty = redactSecrets(JSON.stringify(parsed, null, 2));
    return boundText(pretty, MAX_ARGS_PREVIEW_CHARS);
  } catch {
    return boundText(redactSecrets(trimmed), MAX_ARGS_PREVIEW_CHARS);
  }
};

export const isProposeWorkspaceTool = (toolName: string): boolean =>
  toolName === "propose_workspace" ||
  toolName === "arbor_propose_child_workspace";

export const extractProposalDetails = (
  toolName: string,
  argumentsJson: string,
  linked?: {
    readonly proposalId?: string | undefined;
    readonly proposalState?: string | undefined;
    readonly childWorkspaceId?: string | undefined;
    readonly createdWorkspaceId?: string | undefined;
  },
): ToolProposalDetails | undefined => {
  if (!isProposeWorkspaceTool(toolName)) return undefined;
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = recordValue(JSON.parse(argumentsJson));
  } catch {
    parsed = null;
  }
  const draft = recordValue(parsed?.responsibilityDraft);
  const workspaceName = readTrimmedString(
    parsed?.name ?? parsed?.workspaceName,
  );
  const purpose = readTrimmedString(draft?.purpose ?? parsed?.purpose);
  const ownedResponsibilities = readStringArray(
    draft?.ownedResponsibilities ?? parsed?.ownedResponsibilities,
  );
  const includes = readStringArray(draft?.includes ?? parsed?.includes);
  const excludes = readStringArray(draft?.excludes ?? parsed?.excludes);
  const rationale = readTrimmedString(parsed?.rationale);
  const initialPrompt = readTrimmedString(parsed?.initialPrompt);
  const formationDepthHint =
    parsed?.formationDepthHint === "Single" ||
    parsed?.formationDepthHint === "Recursive"
      ? parsed.formationDepthHint
      : undefined;
  const plannedSubdivisions = readStringArray(parsed?.plannedSubdivisions);
  const proposalId = readTrimmedString(linked?.proposalId);
  const proposalState = readTrimmedString(linked?.proposalState);
  const childWorkspaceId = readTrimmedString(linked?.childWorkspaceId);
  const createdWorkspaceId = readTrimmedString(linked?.createdWorkspaceId);

  const details: ToolProposalDetails = {
    ...(proposalId === undefined ? {} : { proposalId }),
    ...(proposalState === undefined ? {} : { proposalState }),
    ...(childWorkspaceId === undefined ? {} : { childWorkspaceId }),
    ...(createdWorkspaceId === undefined ? {} : { createdWorkspaceId }),
    ...(workspaceName === undefined ? {} : { workspaceName }),
    ...(purpose === undefined ? {} : { purpose }),
    ...(ownedResponsibilities === undefined ? {} : { ownedResponsibilities }),
    ...(includes === undefined ? {} : { includes }),
    ...(excludes === undefined ? {} : { excludes }),
    ...(rationale === undefined ? {} : { rationale }),
    ...(initialPrompt === undefined ? {} : { initialPrompt }),
    ...(formationDepthHint === undefined ? {} : { formationDepthHint }),
    ...(plannedSubdivisions === undefined ? {} : { plannedSubdivisions }),
  };

  return Object.keys(details).length > 0 ? details : undefined;
};

export const extractCreatedWorkspaceIdFromControlOutput = (
  canonicalRefs: ReadonlyArray<string> | undefined,
  outputText: string | undefined,
): string | undefined => {
  if (canonicalRefs !== undefined) {
    for (const ref of canonicalRefs) {
      if (ref.startsWith("ws_")) return ref;
    }
  }
  if (typeof outputText === "string" && outputText.length > 0) {
    const match = /ChildWorkspaceCreated\((ws_[A-Za-z0-9_-]+)/u.exec(
      outputText,
    );
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
};

export const extractProposalIdFromControlOutput = (
  canonicalRefs: ReadonlyArray<string> | undefined,
  outputText: string | undefined,
): string | undefined => {
  if (canonicalRefs !== undefined) {
    for (const ref of canonicalRefs) {
      if (ref.startsWith("fpr_")) return ref;
    }
  }
  if (typeof outputText === "string" && outputText.length > 0) {
    const match = /ProposalRecorded\((fpr_[A-Za-z0-9_-]+)\)/u.exec(outputText);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
};

export const extractToolResultPreviewAndExitCode = (
  toolName: string,
  outputText: string | undefined,
  settlementJson?: string | null,
): {
  readonly resultPreview?: string;
  readonly exitCode?: number | null;
} => {
  const trimmedOutput = typeof outputText === "string" ? outputText.trim() : "";

  if (trimmedOutput.length > 0) {
    if (trimmedOutput.startsWith("{")) {
      try {
        const parsed = recordValue(JSON.parse(trimmedOutput));
        if (parsed !== null) {
          const hasExitCode =
            (typeof parsed.exitCode === "number" &&
              Number.isFinite(parsed.exitCode)) ||
            parsed.exitCode === null;
          if (hasExitCode) {
            const exitCode =
              typeof parsed.exitCode === "number" ? parsed.exitCode : null;
            const stdout =
              typeof parsed.stdout === "string" ? parsed.stdout.trim() : "";
            const stderr =
              typeof parsed.stderr === "string" ? parsed.stderr.trim() : "";
            const timedOut = parsed.timedOut === true;
            let preview: string;
            if (stdout.length > 0 && stderr.length > 0) {
              preview = `${stdout}\n[stderr]\n${stderr}`;
            } else if (stdout.length > 0) {
              preview = stdout;
            } else if (stderr.length > 0) {
              preview = stderr;
            } else {
              preview = `exitCode: ${String(exitCode)}${timedOut ? " (timed out)" : ""}`;
            }
            return {
              resultPreview: boundText(
                redactSecrets(preview),
                MAX_RESULT_PREVIEW_CHARS,
              ),
              exitCode,
            };
          }
        }
      } catch {
        // Fall through to plain-text preview.
      }
    }
    const limit =
      toolName === "dispatch_executor"
        ? MAX_EXECUTOR_HANDOFF_PREVIEW_CHARS
        : MAX_RESULT_PREVIEW_CHARS;
    return {
      resultPreview: boundText(redactSecrets(trimmedOutput), limit),
      ...(toolName === "shell" ? { exitCode: null } : {}),
    };
  }

  if (typeof settlementJson === "string" && settlementJson.trim().length > 0) {
    try {
      const parsed = recordValue(JSON.parse(settlementJson));
      const fallback =
        readTrimmedString(parsed?.reason) ??
        readTrimmedString(parsed?.cause) ??
        readTrimmedString(parsed?.reasonCode) ??
        readTrimmedString(parsed?._tag);
      if (fallback !== undefined) {
        return {
          resultPreview: boundText(fallback, MAX_RESULT_PREVIEW_CHARS),
        };
      }
    } catch {
      return {
        resultPreview: boundText(
          redactSecrets(settlementJson.trim()),
          MAX_RESULT_PREVIEW_CHARS,
        ),
      };
    }
  }

  return {};
};

export const statusFromSettlement = (
  settlementKind: string | null | undefined,
  actionState: string | null | undefined,
  sessionStatus?: string | null | undefined,
): "running" | "done" | "error" => {
  if (
    settlementKind === "Failed" ||
    settlementKind === "ExpectedFailure" ||
    settlementKind === "RuntimeFailure" ||
    settlementKind === "Denied" ||
    settlementKind === "OutcomeUnknown" ||
    actionState === "Denied" ||
    actionState === "Failed" ||
    actionState === "TerminalRejected" ||
    sessionStatus === "Failed" ||
    sessionStatus === "Denied"
  ) {
    return "error";
  }
  if (
    settlementKind !== null &&
    settlementKind !== undefined &&
    settlementKind.length > 0
  ) {
    return "done";
  }
  if (
    sessionStatus !== null &&
    sessionStatus !== undefined &&
    sessionStatus.length > 0
  ) {
    return "done";
  }
  if (
    actionState === "Proposed" ||
    actionState === "Admitted" ||
    actionState === "Pending"
  ) {
    return "running";
  }
  return "done";
};
