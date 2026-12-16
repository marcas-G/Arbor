export type ExecutorDispatchMode =
  | "WarmMain"
  | "ParallelReadOnly"
  | "PureExtract";

export type ExecutorResetReason =
  | "ContextWatermark65"
  | "MidStepWatermark75"
  | "PlannerExplicitReset"
  | "FrontierEpochAdvanced";

export type TurnSeq = `t${number}`;
export type PacketSeqId = `p${number}`;
export type IrqSeqId = `irq${number}`;
export type LocalReg = string;

export type CanonicalPacketId = `${TurnSeq}_${PacketSeqId}`;
export type CanonicalRegRef =
  | `${CanonicalPacketId}.${LocalReg}`
  | `${TurnSeq}_${IrqSeqId}.${LocalReg}`;
export type RegRef = LocalReg | `${PacketSeqId}.${LocalReg}` | CanonicalRegRef;

export type EffectClass = "READ_ONLY" | "IDEMPOTENT" | "SIDE_EFFECT";
export type StatusFlag = "OK" | "FAIL" | "ERR" | "TRAP";

export type FailureReason =
  | "ASSERTION_FAILED"
  | "MEM_KEY_NOT_FOUND"
  | "MEM_CAPACITY_FULL"
  | "MEM_VERSION_CONFLICT"
  | "W2W_PROTOCOL_REJECTED"
  | "TOOL_NOT_FOUND"
  | "TOOL_EXEC_ERROR"
  | "TOOL_TIMEOUT"
  | "EXTRACT_SCHEMA_MISMATCH"
  | "TRANSFORM_ERROR"
  | "BLOB_NOT_FOUND"
  | "OPERAND_TOO_LARGE"
  | "POLICY_DENIED"
  | "APPROVAL_REQUIRED"
  | "BUDGET_EXCEEDED"
  | "IRQ_PREEMPTED"
  | "INDETERMINATE_SIDE_EFFECT";

export type TrustLevel = "CONTROL" | "UNTRUSTED_DATA";

export type TrustSourceKind =
  | "HUMAN_COMMAND"
  | "PARENT_GOVERNANCE"
  | "SYSTEM_AUTHORITATIVE"
  | "TOOL_FS_CONTENT"
  | "TOOL_SHELL_OUTPUT"
  | "EXTERNAL_WEB_CONTENT"
  | "MCP_TOOL_OUTPUT"
  | "CHILD_TEXT_REPORT"
  | "MODEL_DERIVED";

export interface AuditProvenance {
  readonly trustLevel: TrustLevel;
  readonly sourceKind: TrustSourceKind;
  /** Monotonic OR taint bit persisted for audit & privilege defense. */
  readonly externalTainted: boolean;
  readonly originTag?: string;
}

const EXTERNAL_SOURCE_KINDS: ReadonlySet<TrustSourceKind> = new Set([
  "EXTERNAL_WEB_CONTENT",
  "MCP_TOOL_OUTPUT",
  "CHILD_TEXT_REPORT",
]);

export const isExternalSourceKind = (kind: TrustSourceKind): boolean =>
  EXTERNAL_SOURCE_KINDS.has(kind);

export const makeAuditProvenance = (
  sourceKind: TrustSourceKind,
  opts?: {
    readonly externalTainted?: boolean;
    readonly originTag?: string;
  },
): AuditProvenance => {
  const trustLevel: TrustLevel =
    sourceKind === "HUMAN_COMMAND" ||
    sourceKind === "PARENT_GOVERNANCE" ||
    sourceKind === "SYSTEM_AUTHORITATIVE"
      ? "CONTROL"
      : "UNTRUSTED_DATA";
  return {
    trustLevel,
    sourceKind,
    externalTainted:
      opts?.externalTainted === true || isExternalSourceKind(sourceKind),
    ...(opts?.originTag !== undefined ? { originTag: opts.originTag } : {}),
  };
};

export const mergeAuditProvenance = (
  baseSourceKind: TrustSourceKind,
  inputs: ReadonlyArray<AuditProvenance>,
  originTag?: string,
): AuditProvenance => {
  const base = makeAuditProvenance(baseSourceKind, {
    ...(originTag !== undefined ? { originTag } : {}),
  });
  const anyUntrusted =
    base.trustLevel === "UNTRUSTED_DATA" ||
    inputs.some((entry) => entry.trustLevel === "UNTRUSTED_DATA");
  const anyExternalTainted =
    base.externalTainted || inputs.some((entry) => entry.externalTainted);
  return {
    trustLevel: anyUntrusted ? "UNTRUSTED_DATA" : "CONTROL",
    sourceKind: base.sourceKind,
    externalTainted: anyExternalTainted,
    ...(base.originTag !== undefined ? { originTag: base.originTag } : {}),
  };
};

export type TransformOperatorName =
  | "slice"
  | "grep"
  | "jq"
  | "diff"
  | "template"
  | "stats";

export type SyscallName =
  | "REPLY"
  | "WAIT"
  | "DELEGATE_WORKSPACE"
  | "DELIVER"
  | "HALT";

export type InstructionOpcode =
  | "CALL"
  | "TRANSFORM"
  | "COMPUTE"
  | "MEM"
  | "ASSERT"
  | "SYS";

export interface InstructionBase {
  readonly callRef?: string;
  readonly dst?: LocalReg;
  readonly inputs?: ReadonlyArray<RegRef>;
  readonly after?: ReadonlyArray<LocalReg>;
}

export interface ExecutorMicroInstruction {
  readonly mode: ExecutorDispatchMode;
  readonly goal: string;
  readonly scope?: ReadonlyArray<string>;
  readonly resetExecutor?: boolean;
  readonly responseSchemaJson?: string;
  readonly allowLarge?: boolean;
}

export type SemanticInstruction =
  | (InstructionBase & {
      readonly op: "CALL";
      readonly dst: LocalReg;
      readonly tool: string;
      readonly args: Record<string, unknown>;
    })
  | (InstructionBase & {
      readonly op: "TRANSFORM";
      readonly dst: LocalReg;
      readonly transform: TransformOperatorName;
      readonly args: Record<string, unknown>;
    })
  | (InstructionBase & {
      readonly op: "COMPUTE";
      readonly dst: LocalReg;
      readonly mode: ExecutorDispatchMode;
      readonly instruction: string;
      readonly scope?: ReadonlyArray<string>;
      readonly resetExecutor?: boolean;
      readonly responseSchemaJson?: string;
      readonly allowLarge?: boolean;
    })
  | (InstructionBase & {
      readonly op: "MEM";
      readonly action: "LOAD";
      readonly dst: LocalReg;
      readonly key: string;
    })
  | (InstructionBase & {
      readonly op: "MEM";
      readonly action: "STORE";
      readonly key: string;
      readonly val: unknown;
      readonly expectedVersion?: number;
    })
  | (InstructionBase & {
      readonly op: "MEM";
      readonly action: "INVALIDATE";
      readonly key: string;
      readonly reason?: string;
      readonly expectedVersion?: number;
    })
  | (InstructionBase & {
      readonly op: "ASSERT";
      readonly dst: LocalReg;
      readonly checker: string;
      readonly requiresShellExec?: boolean;
      readonly args?: Record<string, unknown>;
    })
  | (InstructionBase & {
      readonly op: "SYS";
      readonly syscall: SyscallName;
      readonly args: Record<string, unknown>;
    });

export interface InstructionPacket {
  readonly packetId: CanonicalPacketId;
  readonly turnSeq: number;
  readonly packetSeq: number;
  readonly instructions: ReadonlyArray<SemanticInstruction>;
}

export interface BlobRefPayload {
  readonly _tag: "BlobRef";
  readonly blobId: string;
  readonly kind: string;
  readonly sizeBytes: number;
  readonly preview: string;
  readonly trust: AuditProvenance;
}

export const isBlobRefPayload = (value: unknown): value is BlobRefPayload =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  (value as { readonly _tag?: unknown })._tag === "BlobRef" &&
  typeof (value as { readonly blobId?: unknown }).blobId === "string";

export interface RegisterSlot {
  readonly ref: CanonicalRegRef;
  readonly sourceOp: string;
  readonly flag: StatusFlag;
  readonly meta: {
    readonly kind: string;
    readonly sizeBytes: number;
  } & AuditProvenance;
  readonly value:
    | { readonly mode: "INLINE"; readonly data: unknown }
    | {
        readonly mode: "BLOB_REF";
        readonly blobId: string;
        readonly preview: string;
      };
}

export interface InstructionFailure {
  readonly index: number;
  readonly dst?: LocalReg;
  readonly flag: "FAIL" | "ERR" | "TRAP";
  readonly reason: FailureReason;
  readonly detail: string;
  readonly evidenceRef?: CanonicalRegRef;
}

export interface StateDelta {
  readonly key: string;
  readonly action: "STORED" | "INVALIDATED";
  readonly version: number;
  readonly summary: string;
}

export interface ExecutionReport {
  readonly packetId: CanonicalPacketId;
  readonly packetFlag: StatusFlag;
  readonly completed: ReadonlyArray<RegisterSlot>;
  readonly failures: ReadonlyArray<InstructionFailure>;
  readonly skippedIndices: ReadonlyArray<number>;
  readonly stateDeltas: ReadonlyArray<StateDelta>;
  readonly warnings?: ReadonlyArray<string>;
}

export type CpuRunStatus =
  | "RUNNING"
  | "SUSPENDED_APPROVAL"
  | "SUSPENDED_WAIT_HUMAN"
  | "SUSPENDED_WAIT_EXTERNAL"
  | "BLOCKED_OUTCOME_UNKNOWN"
  | "BLOCKED_ENV_PROVIDER"
  | "BLOCKED_BUDGET"
  | "COMPLETED"
  | "FAILED";

export type CpuPacketStatus =
  | "EXECUTING"
  | "SUSPENDED_APPROVAL"
  | "BLOCKED_OUTCOME_UNKNOWN"
  | "REPORT_COMMITTED";

export type CpuIntentStatus =
  | "INTENT_PENDING"
  | "AWAITING_APPROVAL"
  | "INTENT_DISPATCHED"
  | "OUTCOME_UNKNOWN"
  | "DONE_OK"
  | "DONE_FAIL"
  | "DONE_ERR"
  | "DONE_TRAP"
  | "DONE_SKIPPED"
  | "DONE_RESOLVED_COMPLETED"
  | "DONE_INDETERMINATE_ABANDONED"
  | "DONE_SUPERSEDED_REEXECUTE"
  | "DONE_REJECTED_BY_HUMAN"
  | "DONE_INTERRUPTED_LOCAL_FS";

export type CpuWaitTargetKind =
  | "HUMAN"
  | "EXTERNAL"
  | "APPROVAL"
  | "OUTCOME_UNKNOWN"
  | "ENV_PROVIDER"
  | "BUDGET";

export type CpuBlobPinOwnerKind =
  | "WORKING_NOTE"
  | "REGISTER_SLOT"
  | "IRQ_PAYLOAD"
  | "APPROVAL_EVIDENCE";
