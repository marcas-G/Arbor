import type {
  CanonicalPacketId,
  ExecutorDispatchMode,
  InstructionPacket,
  LocalReg,
  RegRef,
  SemanticInstruction,
  TransformOperatorName,
} from "@arbor/domain";

export interface RawModelToolCall {
  readonly callRef: string;
  readonly toolName: string;
  readonly argumentsJson: string;
}

export interface LoweredPacketResult {
  readonly packet: InstructionPacket;
  readonly toolCallRefs: ReadonlyArray<string>;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asStringArray = (value: unknown): ReadonlyArray<string> | undefined =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;

const asLocalReg = (value: unknown, fallback: string): LocalReg =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : fallback;

const parseArgs = (argumentsJson: string): Record<string, unknown> => {
  try {
    return asRecord(JSON.parse(argumentsJson));
  } catch {
    return {};
  }
};

const normalizeDispatchMode = (raw: unknown): ExecutorDispatchMode => {
  if (raw === "ParallelReadOnly" || raw === "PureExtract") return raw;
  return "WarmMain";
};

const normalizeTransformOp = (raw: unknown): TransformOperatorName => {
  switch (raw) {
    case "slice":
    case "grep":
    case "jq":
    case "diff":
    case "template":
    case "stats":
      return raw;
    default:
      return "stats";
  }
};

/**
 * Scheme-A 1:1 Lowering: maps strong-schema native Planner (and Executor) tool
 * calls into the canonical 6-Opcode Semantic-CPU IR (`CALL`, `TRANSFORM`,
 * `COMPUTE`, `MEM`, `ASSERT`, `SYS`) while preserving the exact ordered
 * `toolCallRefs` array for global tool-pairing closure.
 */
export const lowerToolCallsToPacket = (input: {
  readonly turnSeq: number;
  readonly packetSeq: number;
  readonly toolCalls: ReadonlyArray<RawModelToolCall>;
}): LoweredPacketResult => {
  const packetId: CanonicalPacketId = `t${input.turnSeq}_p${input.packetSeq}`;
  const instructions: SemanticInstruction[] = [];
  const toolCallRefs: string[] = [];

  for (let idx = 0; idx < input.toolCalls.length; idx += 1) {
    const call = input.toolCalls[idx];
    if (call === undefined) continue;
    toolCallRefs.push(call.callRef);
    const args = parseArgs(call.argumentsJson);
    const inputs = asStringArray(args.inputs) as
      | ReadonlyArray<RegRef>
      | undefined;
    const after = asStringArray(args.after);
    const defaultDst = `r${idx}`;
    const base = {
      callRef: call.callRef,
      ...(inputs !== undefined && inputs.length > 0 ? { inputs } : {}),
      ...(after !== undefined && after.length > 0 ? { after } : {}),
    };

    switch (call.toolName) {
      case "dispatch_executor": {
        const mode = normalizeDispatchMode(args.mode);
        const goal = typeof args.goal === "string" ? args.goal : "";
        const scope = asStringArray(args.scope);
        const resetExecutor = args.reset_executor === true;
        const responseSchemaJson =
          typeof args.response_schema_json === "string"
            ? args.response_schema_json
            : undefined;
        const allowLarge = args.allow_large === true;
        instructions.push({
          ...base,
          op: "COMPUTE",
          dst: asLocalReg(args.dst, defaultDst),
          mode,
          instruction: goal,
          ...(scope !== undefined ? { scope } : {}),
          ...(resetExecutor ? { resetExecutor: true } : {}),
          ...(responseSchemaJson !== undefined ? { responseSchemaJson } : {}),
          ...(allowLarge ? { allowLarge: true } : {}),
        });
        break;
      }
      case "spawn_agent": {
        // Unified under ParallelReadOnly Executor mode (V3-D2)
        const prompt =
          typeof args.prompt === "string"
            ? args.prompt
            : typeof args.task === "string"
              ? args.task
              : JSON.stringify(args);
        instructions.push({
          ...base,
          op: "COMPUTE",
          dst: asLocalReg(args.dst, defaultDst),
          mode: "ParallelReadOnly",
          instruction: prompt,
        });
        break;
      }
      case "mem": {
        const key = typeof args.key === "string" ? args.key : "";
        const expectedVersion =
          typeof args.expected_version === "number"
            ? args.expected_version
            : undefined;
        if (args.action === "LOAD") {
          instructions.push({
            ...base,
            op: "MEM",
            action: "LOAD",
            dst: asLocalReg(args.dst, defaultDst),
            key,
          });
        } else if (args.action === "INVALIDATE") {
          instructions.push({
            ...base,
            op: "MEM",
            action: "INVALIDATE",
            key,
            ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
        } else {
          instructions.push({
            ...base,
            op: "MEM",
            action: "STORE",
            key,
            val: args.val,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          });
        }
        break;
      }
      case "update_plan": {
        // Absorbed into reserved WorkingNotes key `local_plan` (V3-D2)
        instructions.push({
          ...base,
          op: "MEM",
          action: "STORE",
          key: "local_plan",
          val: args,
        });
        break;
      }
      case "transform": {
        instructions.push({
          ...base,
          op: "TRANSFORM",
          dst: asLocalReg(args.dst, defaultDst),
          transform: normalizeTransformOp(args.operator),
          args,
        });
        break;
      }
      case "assert": {
        const checker =
          typeof args.checker === "string" ? args.checker : "non_empty";
        instructions.push({
          ...base,
          op: "ASSERT",
          dst: asLocalReg(args.dst, defaultDst),
          checker,
          requiresShellExec: checker === "shell_command",
          args,
        });
        break;
      }
      case "wait_external": {
        instructions.push({
          ...base,
          op: "SYS",
          syscall: "WAIT",
          args: { ...args, for: "EXTERNAL", toolName: "wait_external" },
        });
        break;
      }
      case "ask_question": {
        instructions.push({
          ...base,
          op: "SYS",
          syscall: "WAIT",
          args: { ...args, for: "HUMAN", toolName: "ask_question" },
        });
        break;
      }
      case "escalate": {
        instructions.push({
          ...base,
          op: "SYS",
          syscall: "WAIT",
          args: {
            ...args,
            for: "EXTERNAL",
            kind: "ESCALATE",
            toolName: "escalate",
          },
        });
        break;
      }
      case "claim_completion": {
        instructions.push({
          ...base,
          op: "SYS",
          syscall: "DELIVER",
          args: { ...args, toolName: "claim_completion" },
        });
        break;
      }
      case "propose_workspace":
      case "guide_child":
      case "assign_work":
      case "review_delivery":
      case "cancel_child_work":
      case "merge_child":
      case "allocate_workspace_sandbox":
      case "accept_result":
      case "send_message": {
        instructions.push({
          ...base,
          op: "SYS",
          syscall: "DELEGATE_WORKSPACE",
          args: { ...args, toolName: call.toolName },
        });
        break;
      }
      case "wait": {
        instructions.push({
          ...base,
          op: "SYS",
          syscall: "WAIT",
          args: { ...args, toolName: "wait" },
        });
        break;
      }
      default: {
        instructions.push({
          ...base,
          op: "CALL",
          dst: asLocalReg(args.dst, defaultDst),
          tool: call.toolName,
          args,
        });
        break;
      }
    }
  }

  return {
    packet: {
      packetId,
      turnSeq: input.turnSeq,
      packetSeq: input.packetSeq,
      instructions,
    },
    toolCallRefs,
  };
};
