import type { WorkspacePermissionMode } from "../workspace-permission-mode.js";
import { canonicalizeRegRef } from "./binding.js";
import type {
  CanonicalRegRef,
  EffectClass,
  InstructionPacket,
  LocalReg,
  SemanticInstruction,
} from "./ir.js";

export type PacketValidationErrorCode =
  | "EMPTY_PACKET"
  | "INVALID_INSTRUCTION_SHAPE"
  | "DUPLICATE_DST"
  | "UNRESOLVED_REG_REF"
  | "DEPENDENCY_CYCLE"
  | "TERMINAL_SYS_NOT_LAST"
  | "PLAN_MODE_MUTATION_FORBIDDEN"
  | "WORK_EPISODE_HALT_DONE_FORBIDDEN"
  | "ROOT_ESCALATE_FORBIDDEN";

export interface PacketValidationError {
  readonly code: PacketValidationErrorCode;
  readonly index?: number;
  readonly message: string;
}

export type PacketValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly errors: ReadonlyArray<PacketValidationError>;
    };

export interface ToolEffectLookup {
  readonly classifyTool: (toolName: string) => {
    readonly effectClass: EffectClass;
    readonly nonIdempotent: boolean;
  };
}

const READ_ONLY_CALL_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "load_skill",
  "read_artifact",
  "code_intelligence",
  "list_workspaces",
  "read_workspace",
  "workspace_memory_read",
  "memory_read",
  "fetch",
  "websearch",
  "spawn_agent",
]);

const IDEMPOTENT_WRITE_CALL_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "delete",
  "move",
]);

const NON_IDEMPOTENT_SHELL_TOOLS: ReadonlySet<string> = new Set([
  "shell",
  "shell@3",
  "background_process",
  "background_process@1",
  "browser",
  "browser@1",
]);

export const DEFAULT_TOOL_EFFECT_LOOKUP: ToolEffectLookup = {
  classifyTool: (toolName) => {
    if (NON_IDEMPOTENT_SHELL_TOOLS.has(toolName)) {
      return { effectClass: "SIDE_EFFECT", nonIdempotent: true };
    }
    if (READ_ONLY_CALL_TOOLS.has(toolName)) {
      return { effectClass: "READ_ONLY", nonIdempotent: false };
    }
    if (IDEMPOTENT_WRITE_CALL_TOOLS.has(toolName)) {
      return { effectClass: "IDEMPOTENT", nonIdempotent: false };
    }
    return { effectClass: "SIDE_EFFECT", nonIdempotent: true };
  },
};

export interface ResolvedInstructionEffect {
  readonly effectClass: EffectClass;
  readonly nonIdempotent: boolean;
  readonly requiresBarrier: boolean;
  readonly allowedInPlanMode: boolean;
}

export const resolveInstructionEffect = (
  instruction: SemanticInstruction,
  lookup: ToolEffectLookup = DEFAULT_TOOL_EFFECT_LOOKUP,
): ResolvedInstructionEffect => {
  switch (instruction.op) {
    case "TRANSFORM":
      return {
        effectClass: "READ_ONLY",
        nonIdempotent: false,
        requiresBarrier: false,
        allowedInPlanMode: true,
      };
    case "COMPUTE":
      if (instruction.mode === "WarmMain") {
        return {
          effectClass: "SIDE_EFFECT",
          nonIdempotent: false,
          requiresBarrier: true,
          allowedInPlanMode: true,
        };
      }
      return {
        effectClass: "READ_ONLY",
        nonIdempotent: false,
        requiresBarrier: false,
        allowedInPlanMode: true,
      };
    case "MEM":
      if (instruction.action === "LOAD") {
        return {
          effectClass: "READ_ONLY",
          nonIdempotent: false,
          requiresBarrier: false,
          allowedInPlanMode: true,
        };
      }
      return {
        effectClass: "IDEMPOTENT",
        nonIdempotent: false,
        requiresBarrier: true,
        allowedInPlanMode: true,
      };
    case "ASSERT":
      if (instruction.requiresShellExec === true) {
        return {
          effectClass: "SIDE_EFFECT",
          nonIdempotent: true,
          requiresBarrier: true,
          allowedInPlanMode: false,
        };
      }
      return {
        effectClass: "READ_ONLY",
        nonIdempotent: false,
        requiresBarrier: false,
        allowedInPlanMode: true,
      };
    case "CALL": {
      const classified = lookup.classifyTool(instruction.tool);
      const isShell = NON_IDEMPOTENT_SHELL_TOOLS.has(instruction.tool);
      const effectClass: EffectClass = isShell
        ? "SIDE_EFFECT"
        : classified.effectClass;
      const nonIdempotent = isShell ? true : classified.nonIdempotent;
      return {
        effectClass,
        nonIdempotent,
        requiresBarrier: effectClass !== "READ_ONLY",
        allowedInPlanMode: effectClass === "READ_ONLY",
      };
    }
    case "SYS": {
      const allowedInPlanMode =
        instruction.syscall === "REPLY" ||
        instruction.syscall === "HALT" ||
        (instruction.syscall === "WAIT" &&
          (instruction.args.for === "HUMAN" ||
            instruction.args.kind === "ESCALATE"));
      return {
        effectClass: "SIDE_EFFECT",
        nonIdempotent: false,
        requiresBarrier: true,
        allowedInPlanMode,
      };
    }
  }
};

const isTerminalSys = (instruction: SemanticInstruction): boolean =>
  instruction.op === "SYS" &&
  (instruction.syscall === "WAIT" ||
    instruction.syscall === "DELIVER" ||
    instruction.syscall === "HALT");

export const validatePacket = (
  packet: InstructionPacket,
  context: {
    readonly knownRegs: ReadonlySet<CanonicalRegRef>;
    readonly permissionMode?: WorkspacePermissionMode;
    readonly isWorkEpisode?: boolean;
    readonly isRootWorkspace?: boolean;
    readonly toolEffectLookup?: ToolEffectLookup;
  },
): PacketValidationResult => {
  const errors: PacketValidationError[] = [];
  if (packet.instructions.length === 0) {
    return {
      ok: false,
      errors: [{ code: "EMPTY_PACKET", message: "Packet has no instructions" }],
    };
  }

  const lookup = context.toolEffectLookup ?? DEFAULT_TOOL_EFFECT_LOOKUP;
  const localDstToIndex = new Map<LocalReg, number>();
  const localCanonicalRefs = new Set<CanonicalRegRef>();

  for (let idx = 0; idx < packet.instructions.length; idx += 1) {
    const instr = packet.instructions[idx];
    if (instr === undefined) continue;

    if (instr.dst !== undefined) {
      if (instr.dst.trim().length === 0) {
        errors.push({
          code: "INVALID_INSTRUCTION_SHAPE",
          index: idx,
          message: "dst must be a non-empty identifier",
        });
      } else if (localDstToIndex.has(instr.dst)) {
        errors.push({
          code: "DUPLICATE_DST",
          index: idx,
          message: `Duplicate SSA register dst "${instr.dst}" in packet ${packet.packetId}`,
        });
      } else {
        localDstToIndex.set(instr.dst, idx);
        localCanonicalRefs.add(`${packet.packetId}.${instr.dst}`);
      }
    }

    if (isTerminalSys(instr) && idx !== packet.instructions.length - 1) {
      errors.push({
        code: "TERMINAL_SYS_NOT_LAST",
        index: idx,
        message: `Terminal SYS(${instr.op === "SYS" ? instr.syscall : ""}) must be the last instruction in packet`,
      });
    }

    if (
      context.isWorkEpisode === true &&
      instr.op === "SYS" &&
      instr.syscall === "HALT" &&
      instr.args.reason === "DONE"
    ) {
      errors.push({
        code: "WORK_EPISODE_HALT_DONE_FORBIDDEN",
        index: idx,
        message:
          "WorkEpisode forbids SYS(HALT DONE); use claim_completion (SYS DELIVER) or wait",
      });
    }

    if (
      context.isRootWorkspace === true &&
      instr.op === "SYS" &&
      instr.syscall === "WAIT" &&
      instr.args.kind === "ESCALATE"
    ) {
      errors.push({
        code: "ROOT_ESCALATE_FORBIDDEN",
        index: idx,
        message: "Root Workspace cannot invoke escalate",
      });
    }

    const effect = resolveInstructionEffect(instr, lookup);
    if (context.permissionMode === "Plan" && !effect.allowedInPlanMode) {
      errors.push({
        code: "PLAN_MODE_MUTATION_FORBIDDEN",
        index: idx,
        message: `Instruction ${instr.op} is forbidden in Plan mode`,
      });
    }
  }

  // Dependency resolution & cycle detection (Kahn's algorithm)
  const inDegree = new Array<number>(packet.instructions.length).fill(0);
  const outgoing: number[][] = Array.from(
    { length: packet.instructions.length },
    () => [],
  );

  for (let idx = 0; idx < packet.instructions.length; idx += 1) {
    const instr = packet.instructions[idx];
    if (instr === undefined) continue;
    const deps = new Set<number>();

    for (const rawInput of instr.inputs ?? []) {
      const canonical = canonicalizeRegRef(
        rawInput,
        packet.turnSeq,
        packet.packetId,
      );
      if (canonical === null) {
        errors.push({
          code: "UNRESOLVED_REG_REF",
          index: idx,
          message: `Invalid register reference "${rawInput}"`,
        });
        continue;
      }
      if (localCanonicalRefs.has(canonical)) {
        const localName = canonical.slice(packet.packetId.length + 1);
        const producerIdx = localDstToIndex.get(localName);
        if (producerIdx !== undefined) deps.add(producerIdx);
      } else if (!context.knownRegs.has(canonical)) {
        errors.push({
          code: "UNRESOLVED_REG_REF",
          index: idx,
          message: `Unresolved register reference "${rawInput}" (${canonical})`,
        });
      }
    }

    for (const afterReg of instr.after ?? []) {
      const producerIdx = localDstToIndex.get(afterReg);
      if (producerIdx === undefined) {
        errors.push({
          code: "UNRESOLVED_REG_REF",
          index: idx,
          message: `Unresolved local after dependency "${afterReg}"`,
        });
      } else {
        deps.add(producerIdx);
      }
    }

    for (const depIdx of deps) {
      if (depIdx === idx) {
        errors.push({
          code: "DEPENDENCY_CYCLE",
          index: idx,
          message: `Instruction ${idx} depends on itself`,
        });
      } else {
        outgoing[depIdx]?.push(idx);
        inDegree[idx] = (inDegree[idx] ?? 0) + 1;
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < inDegree.length; i += 1) {
    if (inDegree[i] === 0) queue.push(i);
  }
  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    visited += 1;
    for (const next of outgoing[current] ?? []) {
      const nextDeg = (inDegree[next] ?? 1) - 1;
      inDegree[next] = nextDeg;
      if (nextDeg === 0) queue.push(next);
    }
  }
  if (visited !== packet.instructions.length) {
    errors.push({
      code: "DEPENDENCY_CYCLE",
      message: "Packet instructions contain a dependency cycle",
    });
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
};

export interface DecodedNode {
  readonly index: number;
  readonly instruction: SemanticInstruction;
  readonly effect: ResolvedInstructionEffect;
  readonly localDeps: ReadonlyArray<number>;
}

export type ExecutionStage =
  | {
      readonly kind: "PARALLEL_DAG";
      readonly nodes: ReadonlyArray<DecodedNode>;
    }
  | { readonly kind: "BARRIER"; readonly node: DecodedNode };

export interface DecodePlan {
  readonly stages: ReadonlyArray<ExecutionStage>;
  readonly terminalSyscall?: "WAIT" | "DELIVER" | "HALT";
}

export const decodePacketStages = (
  packet: InstructionPacket,
  lookup: ToolEffectLookup = DEFAULT_TOOL_EFFECT_LOOKUP,
): DecodePlan => {
  const localDstToIndex = new Map<LocalReg, number>();
  for (let idx = 0; idx < packet.instructions.length; idx += 1) {
    const dst = packet.instructions[idx]?.dst;
    if (dst !== undefined) localDstToIndex.set(dst, idx);
  }

  const stages: ExecutionStage[] = [];
  let pendingParallel: DecodedNode[] = [];
  let terminalSyscall: DecodePlan["terminalSyscall"];

  const flushParallel = (): void => {
    if (pendingParallel.length > 0) {
      stages.push({ kind: "PARALLEL_DAG", nodes: pendingParallel });
      pendingParallel = [];
    }
  };

  for (let idx = 0; idx < packet.instructions.length; idx += 1) {
    const instruction = packet.instructions[idx];
    if (instruction === undefined) continue;
    const effect = resolveInstructionEffect(instruction, lookup);

    const depSet = new Set<number>();
    for (const rawInput of instruction.inputs ?? []) {
      const canonical = canonicalizeRegRef(
        rawInput,
        packet.turnSeq,
        packet.packetId,
      );
      if (canonical?.startsWith(`${packet.packetId}.`)) {
        const localName = canonical.slice(packet.packetId.length + 1);
        const producer = localDstToIndex.get(localName);
        if (producer !== undefined) depSet.add(producer);
      }
    }
    for (const afterReg of instruction.after ?? []) {
      const producer = localDstToIndex.get(afterReg);
      if (producer !== undefined) depSet.add(producer);
    }

    const node: DecodedNode = {
      index: idx,
      instruction,
      effect,
      localDeps: [...depSet],
    };

    if (instruction.op === "SYS" && isTerminalSys(instruction)) {
      terminalSyscall = instruction.syscall as "WAIT" | "DELIVER" | "HALT";
    }

    if (effect.requiresBarrier) {
      flushParallel();
      stages.push({ kind: "BARRIER", node });
    } else {
      pendingParallel.push(node);
    }
  }
  flushParallel();

  return {
    stages,
    ...(terminalSyscall !== undefined ? { terminalSyscall } : {}),
  };
};
