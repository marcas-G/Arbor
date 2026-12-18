import {
  type AgentActionHandlerInput,
  type AgentActionOutcome,
  createFreshWarmExecutorState,
  type WarmExecutorSessionState,
} from "@arbor/agent-runtime";
import type {
  Execution,
  ExecutorDispatchMode,
  TerminalActionDenial,
  ToolInvocationId,
  WorkspaceId,
  WorkspacePermissionMode,
} from "@arbor/domain";
import type {
  ProviderExecutionPolicyOverrides,
  ProviderPortService,
  SecretRef,
  SecretStorePortService,
} from "@arbor/ports";
import { Context, type Effect, Layer } from "effect";

export interface WarmExecutorStateRegistry {
  readonly getOrCreate: (
    workspaceId: WorkspaceId,
    frontierEpoch: number,
  ) => WarmExecutorSessionState;
  readonly set: (
    workspaceId: WorkspaceId,
    state: WarmExecutorSessionState,
  ) => void;
  readonly clear: (workspaceId: WorkspaceId) => void;
}

export const makeWarmExecutorStateRegistry = (): WarmExecutorStateRegistry => {
  const states = new Map<string, WarmExecutorSessionState>();
  return {
    getOrCreate: (workspaceId, frontierEpoch) => {
      const existing = states.get(String(workspaceId));
      if (existing !== undefined && existing.frontierEpoch === frontierEpoch) {
        return existing;
      }
      const fresh = createFreshWarmExecutorState({
        workspaceId,
        frontierEpoch,
      });
      states.set(String(workspaceId), fresh);
      return fresh;
    },
    set: (workspaceId, state) => {
      states.set(String(workspaceId), state);
    },
    clear: (workspaceId) => {
      states.delete(String(workspaceId));
    },
  };
};

export class SemanticCpuWarmRegistry extends Context.Service<
  SemanticCpuWarmRegistry,
  WarmExecutorStateRegistry
>()("arbor/SemanticCpuWarmRegistry") {}

export const SemanticCpuWarmRegistryLive: Layer.Layer<SemanticCpuWarmRegistry> =
  Layer.sync(SemanticCpuWarmRegistry, () => makeWarmExecutorStateRegistry());

export interface SemanticCpuRoleModelTarget {
  readonly modelRef: string;
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly secretRef?: SecretRef;
  readonly executionPolicyOverrides?: ProviderExecutionPolicyOverrides;
  readonly admissionDeploymentKey?: string;
  readonly admissionIsLocalEndpoint?: boolean;
  readonly providerPort?: ProviderPortService;
  readonly secretStore?: SecretStorePortService;
  readonly routingError?: string;
}

export interface SemanticCpuRoleModelResolverService {
  readonly resolveForRole: (
    role: "Planner" | "Executor" | "Dreaming",
    workspaceId: WorkspaceId,
  ) => Effect.Effect<SemanticCpuRoleModelTarget, unknown>;
}

export class SemanticCpuRoleModelResolver extends Context.Service<
  SemanticCpuRoleModelResolver,
  SemanticCpuRoleModelResolverService
>()("arbor/SemanticCpuRoleModelResolver") {}

export interface SemanticCpuExecutorBridgeInput {
  readonly execution: Execution;
  readonly context: AgentActionHandlerInput["context"];
  readonly invocation: AgentActionHandlerInput["invocation"];
  readonly logicalActionId?: string;
  readonly actionContext?: AgentActionHandlerInput["actionContext"];
  readonly loopStepFence?: AgentActionHandlerInput["loopStepFence"];
  readonly frontierEpoch: number;
  readonly permissionMode: WorkspacePermissionMode;
  readonly mode: ExecutorDispatchMode;
  readonly goal: string;
  readonly scope?: ReadonlyArray<string>;
  readonly resetExecutor?: boolean;
  readonly boundInputs?: Readonly<Record<string, unknown>>;
  readonly responseSchemaJson?: string;
  readonly allowLarge?: boolean;
  readonly warmState: WarmExecutorSessionState;
}

export type SemanticCpuBridgeTerminalOutcome = Extract<
  AgentActionOutcome,
  {
    readonly _tag:
      | "Settle"
      | "SandboxProviderUnavailable"
      | "SandboxPolicyRequiredInterruption";
  }
>;

export interface SemanticCpuBridgeTerminalDenial {
  readonly terminalDenial?: TerminalActionDenial;
  readonly disposition?: string;
  readonly resultRef?: string;
  readonly invocationId?: ToolInvocationId;
  readonly reconciliationFactRef?: string;
}

export interface SemanticCpuExecutorBridgeResult {
  readonly serializedReportJson: string;
  readonly nextWarmState: WarmExecutorSessionState;
  readonly suspendedApprovalId?: string;
  readonly suspendedApprovalRevision?: number;
  readonly terminalOutcome?: SemanticCpuBridgeTerminalOutcome;
  readonly terminalDenial?: SemanticCpuBridgeTerminalDenial;
}

export interface SemanticCpuExecutorBridgeService {
  readonly runExecutorStep: (
    input: SemanticCpuExecutorBridgeInput,
  ) => Effect.Effect<SemanticCpuExecutorBridgeResult, unknown>;
}

export class SemanticCpuExecutorBridge extends Context.Service<
  SemanticCpuExecutorBridge,
  SemanticCpuExecutorBridgeService
>()("arbor/SemanticCpuExecutorBridge") {}
