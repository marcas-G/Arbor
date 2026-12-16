import type {
  ExecutionId,
  ExecutionReport,
  InstructionFailure,
  SemanticInstruction,
  SessionId,
  ToolEffectLookup,
  WorkspaceId,
  WorkspacePermissionMode,
} from "@arbor/domain";
import {
  type AssertionCheckerPortService,
  type BlobStoreError,
  type BlobStorePortService,
  type CpuBlobPinStoreService,
  type CpuIntentStoreService,
  type CpuPacketStoreService,
  type CpuRegisterStoreService,
  type CpuWorkingNotesStoreService,
  type SemanticCpuStoreError,
  sha256Hex,
  type TransactionPortService,
} from "@arbor/ports";
import type { Effect } from "effect";
import type {
  ExecuteSemanticStepDependencies,
  WarmExecutorSessionState,
} from "./warm-executor-types.js";

export type PacketKernelError<EProvider> =
  | SemanticCpuStoreError
  | BlobStoreError
  | EProvider;

export interface PacketKernelDependencies<EProvider> {
  readonly executionId: ExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly frontierEpoch: number;
  readonly contextEpochNumber: number;
  readonly providerTurnId: string;
  readonly permissionMode: WorkspacePermissionMode;
  readonly isWorkEpisode: boolean;
  readonly isRootWorkspace: boolean;
  readonly toolEffectLookup?: ToolEffectLookup;
  readonly tx: TransactionPortService;
  readonly packets: CpuPacketStoreService;
  readonly intents: CpuIntentStoreService;
  readonly registers: CpuRegisterStoreService;
  readonly workingNotes: CpuWorkingNotesStoreService;
  readonly blobPins: CpuBlobPinStoreService;
  readonly blobs: BlobStorePortService;
  readonly assertionChecker?: AssertionCheckerPortService;
  readonly executorDeps?: ExecuteSemanticStepDependencies<EProvider>;
  readonly executeCall?: (input: {
    readonly instruction: Extract<SemanticInstruction, { readonly op: "CALL" }>;
    readonly boundArgs: Record<string, unknown>;
    readonly instructionIndex: number;
    readonly attempt: number;
  }) => Effect.Effect<
    | { readonly ok: true; readonly value: unknown; readonly kind?: string }
    | {
        readonly ok: false;
        readonly flag: "FAIL" | "ERR" | "TRAP";
        readonly reason: InstructionFailure["reason"];
        readonly detail: string;
      },
    EProvider
  >;
  readonly executeSyscall?: (input: {
    readonly instruction: Extract<SemanticInstruction, { readonly op: "SYS" }>;
    readonly boundArgs: Record<string, unknown>;
    readonly instructionIndex: number;
  }) => Effect.Effect<
    | { readonly ok: true; readonly value?: unknown }
    | {
        readonly ok: false;
        readonly flag: "FAIL" | "ERR" | "TRAP";
        readonly reason: InstructionFailure["reason"];
        readonly detail: string;
      },
    EProvider
  >;
  readonly now: () => string;
}

export interface PacketKernelOutcome {
  readonly report: ExecutionReport;
  readonly nextWarmState: WarmExecutorSessionState;
  readonly suspendedApprovalId?: string;
}

export const canonicalArgsHash = (value: unknown): string =>
  sha256Hex(JSON.stringify(value ?? {}));

export const targetNameOf = (instruction: SemanticInstruction): string => {
  switch (instruction.op) {
    case "CALL":
      return instruction.tool;
    case "TRANSFORM":
      return `transform:${instruction.transform}`;
    case "COMPUTE":
      return `executor:${instruction.mode}`;
    case "MEM":
      return `mem:${instruction.action}:${instruction.key}`;
    case "ASSERT":
      return `assert:${instruction.checker}`;
    case "SYS":
      return `sys:${instruction.syscall}`;
  }
};

export const rawArgsOf = (
  instruction: SemanticInstruction,
): Record<string, unknown> => {
  switch (instruction.op) {
    case "CALL":
    case "TRANSFORM":
    case "SYS":
      return instruction.args;
    case "COMPUTE":
      return {
        mode: instruction.mode,
        instruction: instruction.instruction,
        ...(instruction.scope !== undefined
          ? { scope: instruction.scope }
          : {}),
        ...(instruction.resetExecutor === true ? { resetExecutor: true } : {}),
      };
    case "MEM":
      return instruction.action === "STORE"
        ? {
            action: instruction.action,
            key: instruction.key,
            val: instruction.val,
          }
        : { action: instruction.action, key: instruction.key };
    case "ASSERT":
      return {
        checker: instruction.checker,
        ...(instruction.args ?? {}),
      };
  }
};
