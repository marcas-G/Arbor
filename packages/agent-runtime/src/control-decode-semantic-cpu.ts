import type { ExecutorDispatchMode } from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import type {
  ControlToolDecodeError,
  ControlToolInvocation,
} from "./control-types.js";

const invalid = (
  invocation: ToolInvocation,
  reason: string,
): Effect.Effect<never, ControlToolDecodeError> =>
  Effect.fail({
    _tag: "InvalidControlArguments",
    toolName: invocation.toolName,
    reason,
  });

const optionalStringArray = (
  value: unknown,
): ReadonlyArray<string> | undefined =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : undefined;

export const decodeDispatchExecutorControl = (
  invocation: ToolInvocation,
  object: Readonly<Record<string, unknown>>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> => {
  const modeRaw = object.mode;
  if (
    modeRaw !== "WarmMain" &&
    modeRaw !== "ParallelReadOnly" &&
    modeRaw !== "PureExtract"
  ) {
    return invalid(
      invocation,
      'dispatch_executor.mode must be "WarmMain" | "ParallelReadOnly" | "PureExtract"',
    );
  }
  const goal = typeof object.goal === "string" ? object.goal.trim() : "";
  if (goal.length === 0) {
    return invalid(invocation, "dispatch_executor.goal must be non-empty");
  }
  const scope = optionalStringArray(object.scope);
  const inputs = optionalStringArray(object.inputs);
  const after = optionalStringArray(object.after);
  return Effect.succeed({
    invocation,
    action: {
      _tag: "DispatchExecutor",
      mode: modeRaw as ExecutorDispatchMode,
      goal,
      ...(scope !== undefined ? { scope } : {}),
      ...(object.reset_executor === true ? { resetExecutor: true } : {}),
      ...(typeof object.dst === "string" && object.dst.trim().length > 0
        ? { dst: object.dst.trim() }
        : {}),
      ...(inputs !== undefined ? { inputs } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(typeof object.response_schema_json === "string"
        ? { responseSchemaJson: object.response_schema_json }
        : {}),
      ...(object.allow_large === true ? { allowLarge: true } : {}),
    },
  });
};

export const decodeMemControl = (
  invocation: ToolInvocation,
  object: Readonly<Record<string, unknown>>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> => {
  const actionRaw = object.action;
  if (
    actionRaw !== "LOAD" &&
    actionRaw !== "STORE" &&
    actionRaw !== "INVALIDATE"
  ) {
    return invalid(
      invocation,
      'mem.action must be "LOAD" | "STORE" | "INVALIDATE"',
    );
  }
  const key = typeof object.key === "string" ? object.key.trim() : "";
  if (key.length === 0) {
    return invalid(invocation, "mem.key must be a non-empty string");
  }
  const inputs = optionalStringArray(object.inputs);
  return Effect.succeed({
    invocation,
    action: {
      _tag: "WorkingNoteMem",
      action: actionRaw,
      key,
      ...(object.val !== undefined ? { val: object.val } : {}),
      ...(typeof object.expected_version === "number" &&
      Number.isInteger(object.expected_version)
        ? { expectedVersion: object.expected_version }
        : {}),
      ...(typeof object.reason === "string" ? { reason: object.reason } : {}),
      ...(typeof object.dst === "string" && object.dst.trim().length > 0
        ? { dst: object.dst.trim() }
        : {}),
      ...(inputs !== undefined ? { inputs } : {}),
    },
  });
};

export const decodeWorkspaceMemoryReadControl = (
  invocation: ToolInvocation,
  object: Readonly<Record<string, unknown>>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> => {
  const slug = typeof object.slug === "string" ? object.slug.trim() : "";
  if (slug.length === 0) {
    return invalid(
      invocation,
      "workspace_memory_read.slug must be a non-empty string",
    );
  }
  return Effect.succeed({
    invocation,
    action: {
      _tag: "WorkspaceMemoryRead",
      slug,
      ...(typeof object.dst === "string" && object.dst.trim().length > 0
        ? { dst: object.dst.trim() }
        : {}),
    },
  });
};

export const decodeWaitExternalControl = (
  invocation: ToolInvocation,
  object: Readonly<Record<string, unknown>>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> => {
  const reason = typeof object.reason === "string" ? object.reason.trim() : "";
  if (reason.length === 0) {
    return invalid(invocation, "wait_external.reason must be non-empty");
  }
  const watchWorkspaceRefs = optionalStringArray(object.watch_workspace_refs);
  return Effect.succeed({
    invocation,
    action: {
      _tag: "WaitExternal",
      reason,
      ...(watchWorkspaceRefs !== undefined ? { watchWorkspaceRefs } : {}),
      ...(typeof object.correlation_id === "string" &&
      object.correlation_id.trim().length > 0
        ? { correlationId: object.correlation_id.trim() }
        : {}),
    },
  });
};
