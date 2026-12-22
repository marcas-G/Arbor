import {
  type EffectiveFileChange,
  type ExecutorDispatchMode,
  type ExecutorHandoffReport,
  emptyWarmDCacheState,
  type VerifiedFactEntry,
  type WarmDCacheState,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import type {
  AssertionCheckerPortService,
  BlobStorePortService,
  CpuBlobPinStoreService,
  ModelFacingToolDefinition,
  PortableInputItem,
  PortableInstruction,
  PortableModelRequestV2,
  TransactionPortService,
} from "@arbor/ports";
import type { Effect } from "effect";

export const READ_ONLY_EXECUTOR_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "list",
  "glob",
  "grep",
  "load_skill",
  "read_artifact",
  "read_blob",
  "code_intelligence",
  "workspace_memory_read",
  "transform",
  "fetch",
  "websearch",
]);

export const MUTATING_FILE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "delete",
  "move",
]);

export interface WarmExecutorToolCall {
  readonly callRef: string;
  readonly toolName: string;
  readonly argumentsJson: string;
}

export interface WarmExecutorTurnOutput {
  readonly text: string;
  readonly toolCalls: ReadonlyArray<WarmExecutorToolCall>;
  readonly finishReason?: string;
  readonly observedInputTokens?: number;
  readonly observedOutputTokens?: number;
}

export type ExecutorToolExecutionResult =
  | {
      readonly status: "Succeeded";
      readonly output: unknown;
      readonly kind?: string;
      /** True when a shell process completed cleanly with a non-zero exit code
       * (e.g. failing test run, grep no-match, merge conflict) so WarmMain
       * preserves warm context instead of treating routine command exit codes
       * as tool-failure churn. */
      readonly commandExitNonZero?: boolean;
      readonly mutatedFile?: {
        readonly path: string;
        readonly contentHash: string;
        readonly action: EffectiveFileChange["action"];
      };
      readonly readFile?: {
        readonly path: string;
        readonly contentHash: string;
      };
      readonly verifiedFact?: VerifiedFactEntry;
    }
  | {
      readonly status: "Failed";
      readonly error: string;
      readonly retryable?: boolean;
    }
  | {
      readonly status: "ApprovalRequired";
      readonly approvalId: string;
      readonly summary: string;
    }
  | {
      readonly status: "RejectedByHuman";
      readonly feedback: string;
    };

export interface WarmExecutorStepMetricsSnapshot {
  readonly toolCalls: number;
  readonly failedRetries: number;
  readonly executorTurns: number;
  readonly startTokens: number;
  readonly hasErrorChurn: boolean;
  readonly effectiveChanges: ReadonlyArray<EffectiveFileChange>;
  readonly verifiedFacts: ReadonlyArray<VerifiedFactEntry>;
  readonly failedNotes: ReadonlyArray<string>;
  readonly blobRefs: ReadonlyArray<{
    readonly blobId: string;
    readonly kind: string;
    readonly label: string;
  }>;
}

export interface WarmExecutorSessionState {
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly warmEpoch: number;
  readonly messages: ReadonlyArray<PortableInputItem>;
  readonly dCache: WarmDCacheState;
  readonly estimatedTokens: number;
  readonly stepCount: number;
  readonly pausedApproval?: {
    readonly checkpointIndex: number;
    readonly approvalId: string;
    readonly pendingCall: WarmExecutorToolCall;
    readonly remainingCalls: ReadonlyArray<WarmExecutorToolCall>;
    readonly stepMetrics: WarmExecutorStepMetricsSnapshot;
  };
}

export const createFreshWarmExecutorState = (input: {
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly warmEpoch?: number;
}): WarmExecutorSessionState => ({
  workspaceId: input.workspaceId,
  frontierEpoch: input.frontierEpoch,
  warmEpoch: input.warmEpoch ?? 0,
  messages: [],
  dCache: emptyWarmDCacheState(),
  estimatedTokens: 0,
  stepCount: 0,
});

export interface ExecuteSemanticStepDependencies<EProvider> {
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly modelRef: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly permissionMode: WorkspacePermissionMode;
  readonly networkEnabled: boolean;
  readonly systemInstructions: ReadonlyArray<PortableInstruction>;
  readonly availableTools: ReadonlyArray<ModelFacingToolDefinition>;
  readonly promptCacheKey?: string;
  readonly assertionChecker?: AssertionCheckerPortService;
  readonly invokeModel: (
    request: PortableModelRequestV2,
  ) => Effect.Effect<WarmExecutorTurnOutput, EProvider>;
  readonly invokeTool: (input: {
    readonly callRef: string;
    readonly toolName: string;
    readonly argumentsJson: string;
    readonly isBarrier: boolean;
  }) => Effect.Effect<ExecutorToolExecutionResult, EProvider>;
  readonly checkBudgetAllowsContinue?: () => Effect.Effect<boolean>;
  readonly isCancelled?: () => boolean;
  readonly onExecutorProgress?: (event: {
    readonly phase: "turn" | "tool" | "flush" | "yield" | "commit";
    readonly detail: string;
  }) => void;
  readonly blobs: BlobStorePortService;
  readonly blobPins?: CpuBlobPinStoreService;
  readonly tx?: TransactionPortService;
  readonly now: () => string;
}

export interface SemanticStepRequest {
  readonly mode: ExecutorDispatchMode;
  readonly goal: string;
  readonly scope?: ReadonlyArray<string>;
  readonly resetExecutor?: boolean;
  readonly boundInputs?: Readonly<Record<string, unknown>>;
  readonly responseSchemaJson?: string;
  readonly allowLarge?: boolean;
  readonly resumeApprovedCall?: {
    readonly approvalId: string;
    readonly decision: "Approved" | "Rejected";
    readonly feedback?: string;
  };
}

export interface SemanticStepOutcome {
  readonly report: ExecutorHandoffReport;
  readonly serializedReportJson: string;
  readonly nextWarmState: WarmExecutorSessionState;
  readonly offloadedReportBlobId?: string;
  readonly suspendedApprovalId?: string;
}

export const parseJsonObject = (raw: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
};

export const extractTargetPath = (
  args: Record<string, unknown>,
): string | null => {
  if (typeof args.path === "string" && args.path.trim().length > 0) {
    return args.path.trim();
  }
  const target = args.target;
  if (
    typeof target === "object" &&
    target !== null &&
    !Array.isArray(target) &&
    typeof (target as { readonly path?: unknown }).path === "string"
  ) {
    return (target as { readonly path: string }).path.trim();
  }
  return null;
};

export const filterToolsForMode = (input: {
  readonly mode: ExecutorDispatchMode;
  readonly availableTools: ReadonlyArray<ModelFacingToolDefinition>;
  readonly permissionMode: WorkspacePermissionMode;
  readonly networkEnabled: boolean;
}): ReadonlyArray<ModelFacingToolDefinition> => {
  if (input.mode === "PureExtract") return [];
  return input.availableTools.filter((tool) => {
    const isNet =
      tool.name === "fetch" ||
      tool.name === "websearch" ||
      tool.capabilityMetadata.some(
        (cap) => cap === "net:read" || cap === "net:write",
      );
    if (!input.networkEnabled && isNet) return false;
    if (input.mode === "ParallelReadOnly") {
      if (
        tool.name === "shell" ||
        tool.name === "assert" ||
        tool.name === "browser" ||
        tool.name === "background_process" ||
        tool.capabilityMetadata.includes("shell:exec")
      ) {
        return false;
      }
      return (
        READ_ONLY_EXECUTOR_TOOL_NAMES.has(tool.name) ||
        tool.sideEffectSemantics === "ReadOnly"
      );
    }
    if (input.permissionMode === "Plan") {
      if (
        tool.name === "shell" ||
        tool.name === "assert" ||
        tool.name === "browser" ||
        tool.name === "background_process" ||
        tool.capabilityMetadata.includes("shell:exec")
      ) {
        return false;
      }
      return tool.sideEffectSemantics === "ReadOnly";
    }
    return true;
  });
};

export const MAX_PARALLEL_READONLY_TURNS = 24;

const TRANSIENT_PROVIDER_KINDS = new Set([
  "RateLimited",
  "ProviderUnavailable",
  "TransportFailed",
  "StreamInterrupted",
]);

export const classifyExecutorProviderError = (
  error: unknown,
): {
  readonly category: "context_limit" | "transient" | "terminal";
  readonly detail: string;
} => {
  if (typeof error === "object" && error !== null) {
    const record = error as {
      readonly _tag?: unknown;
      readonly kind?: unknown;
      readonly phase?: unknown;
      readonly message?: unknown;
      readonly detail?: unknown;
    };
    const msg =
      typeof record.message === "string"
        ? record.message
        : typeof record.detail === "string"
          ? record.detail
          : "";
    if (record._tag === "ProviderExecutionTimeout") {
      return {
        category: "transient",
        detail: `Provider timeout (${String(record.phase ?? "unknown")})`,
      };
    }
    if (record._tag === "ProviderFailure" && typeof record.kind === "string") {
      if (record.kind === "ContextLimitExceeded") {
        return {
          category: "context_limit",
          detail: msg || "Provider reported ContextLimitExceeded",
        };
      }
      if (TRANSIENT_PROVIDER_KINDS.has(record.kind)) {
        return {
          category: "transient",
          detail: `${record.kind}${msg ? `: ${msg}` : ""}`,
        };
      }
      return {
        category: "terminal",
        detail: `${record.kind}${msg ? `: ${msg}` : ""}`,
      };
    }
  }
  return {
    category: "terminal",
    detail: error instanceof Error ? error.message : String(error),
  };
};

export const hasInvalidToolCallJson = (
  calls: ReadonlyArray<WarmExecutorToolCall>,
): boolean =>
  calls.some((call) => {
    try {
      const parsed: unknown = JSON.parse(call.argumentsJson);
      return (
        typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
      );
    } catch {
      return true;
    }
  });

export const effectivePromptCacheKeyForEpoch = (
  baseKey: string | undefined,
  initialWarmEpoch: number,
  activeWarmEpoch: number,
): string | undefined => {
  if (baseKey === undefined || activeWarmEpoch === initialWarmEpoch) {
    return baseKey;
  }
  if (/:w\d+$/u.test(baseKey)) {
    return baseKey.replace(/:w\d+$/u, `:w${activeWarmEpoch}`);
  }
  return `${baseKey}:w${activeWarmEpoch}`;
};

export const isBarrierToolCall = (call: WarmExecutorToolCall): boolean => {
  if (
    call.toolName === "shell" ||
    call.toolName === "shell@3" ||
    call.toolName === "browser" ||
    call.toolName === "browser@1" ||
    call.toolName === "background_process" ||
    call.toolName === "background_process@1"
  ) {
    return true;
  }
  if (MUTATING_FILE_TOOL_NAMES.has(call.toolName)) return true;
  if (call.toolName === "assert") {
    const args = parseJsonObject(call.argumentsJson);
    return args.checker === "shell_command";
  }
  return !READ_ONLY_EXECUTOR_TOOL_NAMES.has(call.toolName);
};
