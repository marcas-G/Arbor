import {
  type ExecutorToolExecutionResult,
  extractTargetPath,
  MUTATING_FILE_TOOL_NAMES,
  makeControlBasisResolver,
  parseJsonObject,
  runSemanticExecutorStep,
  type WarmExecutorToolCall,
  type WarmExecutorTurnOutput,
} from "@arbor/agent-runtime";
import { newUuid7 } from "@arbor/application";
import {
  ContextEpochNumber,
  type Execution,
  type ExecutorDispatchMode,
  ProviderTurnId,
  parse,
  responsibilityBound,
  type WorkspaceId,
} from "@arbor/domain";
import { SEMANTIC_CPU_EXECUTOR_KERNEL_TOOLS } from "@arbor/model-context";
import {
  AssertionCheckerPort,
  BlobStorePort,
  Clock,
  CpuBlobPinStore,
  EnvironmentRevisionStore,
  ExecutableApprovalStore,
  IdGenerator,
  ModelCapabilityPort,
  type ModelFacingToolDefinition,
  type PortableModelRequestV2,
  ProjectRepository,
  ProviderRuntime,
  type SecretRef,
  sha256Hex,
  ToolCatalogPort,
  ToolInvocationStore,
  TransactionPort,
  WorkRepository,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import {
  publishConversationProgress,
  publishConversationToolFinished,
} from "../transport/conversation-progress-bridge.js";
import { ExecutableToolHandler } from "./executable-tool-handler.js";
import {
  type SemanticCpuBridgeTerminalDenial,
  type SemanticCpuBridgeTerminalOutcome,
  SemanticCpuExecutorBridge,
  SemanticCpuRoleModelResolver,
  type SemanticCpuRoleModelTarget,
} from "./semantic-cpu-bridge-port.js";
import { makeInnerToolIndexAllocator } from "./semantic-cpu-helpers.js";

export {
  makeWarmExecutorStateRegistry,
  SemanticCpuExecutorBridge,
  type SemanticCpuExecutorBridgeInput,
  type SemanticCpuExecutorBridgeResult,
  type SemanticCpuExecutorBridgeService,
  SemanticCpuRoleModelResolver,
  type SemanticCpuRoleModelResolverService,
  type SemanticCpuRoleModelTarget,
  SemanticCpuWarmRegistry,
  SemanticCpuWarmRegistryLive,
  type WarmExecutorStateRegistry,
} from "./semantic-cpu-bridge-port.js";

const EXECUTOR_EXCLUDED_CATALOG_TOOLS = new Set([
  "memory_read",
  "memory_write",
]);

const mutationActionForTool = (
  toolName: string,
): "created" | "modified" | "deleted" => {
  if (toolName === "delete") return "deleted";
  if (toolName === "write") return "created";
  return "modified";
};

const summarizeApprovalRequest = (
  toolName: string,
  argumentsJson: string,
): string => {
  const args = parseJsonObject(argumentsJson);
  const path = extractTargetPath(args);
  const command =
    typeof args.command === "string" ? args.command.slice(0, 120) : null;
  if (command !== null) return `${toolName}: ${command}`;
  if (path !== null) return `${toolName}: ${path}`;
  return `${toolName}(${argumentsJson.slice(0, 120)})`;
};

const buildExecutorSystemPrompt = (mode: ExecutorDispatchMode): string => {
  if (mode === "PureExtract") {
    return [
      "You are Arbor Semantic Executor (PureExtract mode).",
      "No tools are available. Extract and return strictly valid structured output matching the requested goal and JSON schema.",
    ].join("\n");
  }
  if (mode === "ParallelReadOnly") {
    return [
      "You are Arbor Semantic Executor (ParallelReadOnly mode).",
      "Perform focused read-only investigation using admitted inspection tools; never attempt edits or shell execution.",
      "Execution discipline:",
      "- Batch independent read/glob/grep/list calls in parallel in the same turn instead of one tiny lookup per turn.",
      "- Omit narration prose while calling tools; emit tool calls directly.",
      "- If a tool returns a BlobRef, inspect it with `read_blob` or `transform` (`grep`/`slice`/`jq`) instead of re-reading.",
      "- Return one compact, factual report (<= 2500 chars) citing exact paths, symbols, and line ranges.",
    ].join("\n");
  }
  return [
    "You are Arbor Semantic Executor (WarmMain mode).",
    "Execute the Planner's self-contained semantic objective end-to-end inside this Workspace using your admitted tools (file tools, shell, transform, read_blob, assert).",
    "Execution discipline:",
    "- Batch independent read/search calls (`read`, `glob`, `grep`, `list`) in parallel in one turn, or combine independent read-only shell diagnostics into a single command rather than issuing one tiny check per turn.",
    "- Prefer dedicated file tools (`read` with line ranges, `grep`, `glob`, `edit`, `multi_edit`, `patch`, `write`) over ad-hoc shell pipelines for reading and editing files.",
    "- When any tool returns a `BlobRef`, inspect it via `read_blob` (up to 16 KiB/call) or `transform` (zero-AI `grep`/`slice`/`jq`/`diff`) instead of re-running the command.",
    "- Keep intermediate tool-calling turns terse (omit explanatory essays; emit tool calls directly).",
    "- Autonomously close routine recoverable bumps inside the same chunk (fix compile/type/lint errors, iterate failing tests, resolve clear merge/edit conflicts) and run targeted verification once cleanly before returning; do not abort and bounce back to Planner over routine recoverable failures, and do not re-verify unchanged state repeatedly.",
    "- Return one compact, high-density factual handoff summary (target <= 2500 chars so it fits cleanly inline): exact files changed, root cause / key findings, verification commands with observed results, and any real unresolved blockers.",
  ].join("\n");
};

export interface SemanticCpuExecutorBridgeConfig {
  readonly resolveSecretRef?: () => SecretRef | undefined;
  readonly isWorkspaceNetworkEnabled?: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<boolean>;
}

export const makeSemanticCpuExecutorBridgeLayer = (
  config: SemanticCpuExecutorBridgeConfig = {},
) =>
  Layer.effect(
    SemanticCpuExecutorBridge,
    Effect.gen(function* () {
      const providerRuntime = yield* ProviderRuntime;
      const modelCapability = yield* ModelCapabilityPort;
      const executableToolHandler = yield* ExecutableToolHandler;
      const toolCatalog = yield* ToolCatalogPort;
      const blobs = yield* BlobStorePort;
      const clock = yield* Clock;
      const ids = yield* IdGenerator;
      const tx = yield* TransactionPort;
      const projects = yield* ProjectRepository;
      const workspaces = yield* WorkspaceRepository;
      const works = yield* WorkRepository;
      const environmentRevisions = yield* EnvironmentRevisionStore;
      const blobPinsOpt = yield* Effect.serviceOption(CpuBlobPinStore);
      const sandboxAuthorizationsOpt = yield* Effect.serviceOption(
        WorkspaceSandboxAuthorizationStore,
      );
      const assertionCheckerOpt =
        yield* Effect.serviceOption(AssertionCheckerPort);
      const approvalsOpt = yield* Effect.serviceOption(ExecutableApprovalStore);
      const toolInvocationsOpt =
        yield* Effect.serviceOption(ToolInvocationStore);
      const roleResolverOpt = yield* Effect.serviceOption(
        SemanticCpuRoleModelResolver,
      );

      const resolveNetworkEnabled = (
        projectId: Execution["projectId"],
        workspaceId: WorkspaceId,
      ): Effect.Effect<boolean> => {
        if (config.isWorkspaceNetworkEnabled !== undefined) {
          return config.isWorkspaceNetworkEnabled(workspaceId);
        }
        if (Option.isNone(sandboxAuthorizationsOpt)) {
          return Effect.succeed(false);
        }
        const authorizations = sandboxAuthorizationsOpt.value;
        return Effect.match(
          tx.transact(authorizations.findCurrent(projectId, workspaceId)),
          {
            onFailure: () => false,
            onSuccess: (found) =>
              Option.isSome(found) &&
              found.value.state === "Granted" &&
              found.value.networkPolicy.mode !== "Disabled",
          },
        );
      };

      const loadCatalogTools = (): Effect.Effect<
        ReadonlyArray<ModelFacingToolDefinition>,
        unknown
      > =>
        Effect.gen(function* () {
          const refs = yield* toolCatalog.visibleRefs();
          const resolved: ModelFacingToolDefinition[] = [];
          for (const ref of refs) {
            if (EXECUTOR_EXCLUDED_CATALOG_TOOLS.has(ref.name)) continue;
            const def = yield* toolCatalog.resolveForModel(ref);
            resolved.push(def);
          }
          resolved.push(...SEMANTIC_CPU_EXECUTOR_KERNEL_TOOLS);
          return resolved;
        });

      const resolveExecutorTarget = (
        workspaceId: WorkspaceId,
      ): Effect.Effect<SemanticCpuRoleModelTarget, unknown> => {
        if (Option.isSome(roleResolverOpt)) {
          return roleResolverOpt.value.resolveForRole("Executor", workspaceId);
        }
        return Effect.gen(function* () {
          const cap = yield* modelCapability.resolve({
            binding: responsibilityBound(workspaceId),
            cognitiveMode: "execute",
            requiredCapabilities: [],
          });
          const secretRef = config.resolveSecretRef?.();
          return {
            modelRef: cap.modelRef,
            contextWindowTokens: cap.contextWindow,
            maxOutputTokens: Math.min(cap.outputCeiling, 32768),
            ...(secretRef === undefined ? {} : { secretRef }),
          };
        });
      };

      return SemanticCpuExecutorBridge.of({
        runExecutorStep: (input) =>
          Effect.gen(function* () {
            const { execution, context, invocation } = input;
            const target = yield* resolveExecutorTarget(execution.workspaceId);
            const networkEnabled = yield* resolveNetworkEnabled(
              execution.projectId,
              execution.workspaceId,
            );
            const availableTools = yield* loadCatalogTools();

            const nowStr = yield* clock.now();
            // Check if a previously paused Ask-mode approval has now been decided or expired.
            let resumeApprovedCall:
              | {
                  readonly approvalId: string;
                  readonly decision: "Approved" | "Rejected";
                  readonly feedback?: string;
                }
              | undefined;
            let resumedApprovalBinding:
              | {
                  readonly pendingCallRef: string;
                  readonly actionIndex: number;
                  readonly logicalActionId: string;
                  readonly callRef: string;
                }
              | undefined;
            if (
              input.warmState.pausedApproval !== undefined &&
              Option.isSome(approvalsOpt)
            ) {
              const pausedId = input.warmState.pausedApproval.approvalId;
              const recordOpt = yield* tx.transact(
                approvalsOpt.value.findById(pausedId),
              );
              if (Option.isSome(recordOpt)) {
                const record = recordOpt.value;
                if (record.state === "Pending" && record.expiresAt > nowStr) {
                  return {
                    serializedReportJson: JSON.stringify({
                      mode: input.mode,
                      status: "SUSPENDED_APPROVAL",
                      summary: `Awaiting human approval (${record.approvalId}).`,
                      suspendedApprovalId: record.approvalId,
                    }),
                    nextWarmState: input.warmState,
                    suspendedApprovalId: record.approvalId,
                    suspendedApprovalRevision: record.revision,
                  };
                }
                // Re-dispatch pendingCall through Ring-0 ExecutableToolHandler
                // for Approved, Rejected, Expired, Consumed, or Cancelled states
                // so ToolRuntime atomically commits tool_invocations and denial facts.
                resumeApprovedCall = {
                  approvalId: record.approvalId,
                  decision: "Approved",
                };
                resumedApprovalBinding = {
                  pendingCallRef:
                    input.warmState.pausedApproval.pendingCall.callRef,
                  actionIndex: record.actionIndex,
                  logicalActionId: record.logicalActionId,
                  callRef: record.callRef,
                };
              } else {
                resumeApprovedCall = {
                  approvalId: pausedId,
                  decision: "Rejected",
                  feedback: `Approval ${pausedId} no longer exists.`,
                };
              }
            }

            const approvalRevisions = new Map<string, number>();
            const unresolvedDenials = new Map<
              string,
              SemanticCpuBridgeTerminalDenial
            >();
            let interceptedTerminalOutcome:
              | SemanticCpuBridgeTerminalOutcome
              | undefined;
            const innerToolIndexAllocator = makeInnerToolIndexAllocator({
              executionId: execution.executionId,
              parentCallRef: invocation.callRef,
              initialIndex:
                input.warmState.pausedApproval !== undefined
                  ? input.warmState.pausedApproval.stepMetrics.toolCalls + 1
                  : 0,
              tx,
              ...(Option.isSome(toolInvocationsOpt)
                ? { toolInvocations: toolInvocationsOpt.value }
                : {}),
            });
            const executionFence =
              input.loopStepFence ??
              (context._tag === "ExecutionOrigin" &&
              context.workerId !== undefined &&
              context.workerIncarnationId !== undefined
                ? {
                    executionId: context.executionId,
                    fencingGeneration: context.fencingGeneration,
                    workerId: context.workerId,
                    workerIncarnationId: context.workerIncarnationId,
                  }
                : undefined);

            const invokeModel = (
              request: PortableModelRequestV2,
            ): Effect.Effect<WarmExecutorTurnOutput, unknown> =>
              Effect.gen(function* () {
                const turnSeed = yield* ids.generate<string>("ProviderTurnId");
                const turnId = parse(ProviderTurnId)(
                  `ptn_${newUuid7("semantic-cpu-executor", `${execution.executionId}:${turnSeed}`)}`,
                );
                const contextEpoch =
                  input.actionContext?.contextEpoch ??
                  parse(ContextEpochNumber)(0);
                const runResult = yield* providerRuntime.runTurn({
                  providerTurnId: turnId,
                  executionId: execution.executionId,
                  sessionId: execution.sessionId,
                  contextEpoch,
                  modelRef: target.modelRef,
                  outputContractRef: request.outputContractRef,
                  manifestJson: JSON.stringify({
                    kind: "semantic-cpu-executor-turn",
                    providerTurnId: turnId,
                    executionId: execution.executionId,
                    sessionId: execution.sessionId,
                    contextEpoch,
                    modelRef: target.modelRef,
                    outputContractRef: request.outputContractRef,
                    compiledRequestHash: sha256Hex(JSON.stringify(request)),
                    mode: input.mode,
                    frontierEpoch: input.frontierEpoch,
                    warmEpoch: input.warmState.warmEpoch,
                  }),
                  request,
                  admissionHint: {
                    lane: "delegated",
                    fairKey: String(execution.workspaceId),
                  },
                  ...(target.secretRef === undefined
                    ? {}
                    : { secretRef: target.secretRef }),
                  onProgress: (event) => {
                    if (
                      event._tag === "ProviderEvent" &&
                      event.event._tag === "TextDelta"
                    ) {
                      return;
                    }
                    publishConversationProgress(execution.executionId, event);
                  },
                });
                let text = "";
                const toolCalls: WarmExecutorToolCall[] = [];
                let finishReason: string | undefined;
                let observedInputTokens: number | undefined;
                let observedOutputTokens: number | undefined;
                for (const event of runResult.events) {
                  if (event._tag === "TextDelta") {
                    text += event.text;
                  } else if (event._tag === "ToolCallProposed") {
                    toolCalls.push({
                      callRef: event.callRef,
                      toolName: event.toolName,
                      argumentsJson: event.argumentsJson,
                    });
                  } else if (event._tag === "TurnCompleted") {
                    finishReason = event.finishReason;
                  } else if (event._tag === "UsageReported") {
                    observedInputTokens =
                      (observedInputTokens ?? 0) +
                      event.inputTokens +
                      (event.cacheReadTokens ?? 0) +
                      (event.cacheWriteTokens ?? 0);
                    observedOutputTokens =
                      (observedOutputTokens ?? 0) + event.outputTokens;
                  }
                }
                return {
                  text,
                  toolCalls,
                  ...(finishReason === undefined ? {} : { finishReason }),
                  ...(observedInputTokens === undefined
                    ? {}
                    : { observedInputTokens }),
                  ...(observedOutputTokens === undefined
                    ? {}
                    : { observedOutputTokens }),
                };
              });

            const invokeTool = (toolInput: {
              readonly callRef: string;
              readonly toolName: string;
              readonly argumentsJson: string;
              readonly isBarrier: boolean;
            }): Effect.Effect<ExecutorToolExecutionResult, unknown> =>
              Effect.gen(function* () {
                const startedAt = Date.now();
                const resumed =
                  resumedApprovalBinding !== undefined &&
                  toolInput.callRef === resumedApprovalBinding.pendingCallRef
                    ? resumedApprovalBinding
                    : undefined;
                const idx =
                  resumed !== undefined
                    ? 0
                    : yield* innerToolIndexAllocator.next({
                        toolName: toolInput.toolName,
                        argumentsJson: toolInput.argumentsJson,
                      });
                const childCallRef =
                  resumed !== undefined
                    ? resumed.callRef
                    : `${invocation.callRef}:ex:${idx}`;
                const childLogicalActionId =
                  resumed !== undefined
                    ? resumed.logicalActionId
                    : input.logicalActionId !== undefined
                      ? `${input.logicalActionId}:ex:${idx}`
                      : `${execution.executionId}:ex:${idx}`;
                const childActionIndex =
                  resumed !== undefined
                    ? resumed.actionIndex
                    : input.actionContext !== undefined
                      ? (input.actionContext.actionIndex + 1) * 1000 + idx
                      : 1000 + idx;
                if (resumed !== undefined) {
                  resumedApprovalBinding = undefined;
                }

                const resolveBasis = makeControlBasisResolver(
                  {
                    tx,
                    projects,
                    workspaces,
                    works,
                    environmentRevisions,
                    failure: (cause) => ({
                      _tag: "ExecutionDriverOperationalFailure" as const,
                      stage: "ControlBasis" as const,
                      sourceTag: "SemanticCpuExecutorBridge",
                      operation: "SemanticCpuExecutorBridge.controlBasis",
                      cause,
                    }),
                  },
                  { execution, context },
                );
                const controlBasis = yield* resolveBasis();
                const effectiveProviderTurnId =
                  input.actionContext?.providerTurnId ??
                  invocation.providerTurnId;
                const recoveryBindingIdentity =
                  input.actionContext !== undefined
                    ? {
                        executionId: execution.executionId,
                        providerTurnId: parse(ProviderTurnId)(
                          effectiveProviderTurnId,
                        ),
                        logicalStepNo:
                          input.actionContext.identity.logicalStepNo,
                        repairAttempt:
                          input.actionContext.identity.repairAttempt,
                        logicalActionId: childLogicalActionId,
                        actionIndex: childActionIndex,
                        callRef: childCallRef,
                      }
                    : undefined;
                const recoveryBindingPolicyRevisions = {
                  workspacePolicyRevision: controlBasis.workspacePolicyRevision,
                  projectPolicyRevision: controlBasis.projectPolicyRevision,
                };
                const handled = yield* Effect.match(
                  executableToolHandler.handle({
                    invocation: {
                      providerTurnId: invocation.providerTurnId,
                      callRef: childCallRef,
                      toolName: toolInput.toolName,
                      argumentsJson: toolInput.argumentsJson,
                      outputPosition: idx,
                    },
                    execution,
                    context,
                    controlBasis,
                    providerTurnId: effectiveProviderTurnId,
                    logicalActionId: childLogicalActionId,
                    ...(recoveryBindingIdentity === undefined
                      ? {}
                      : { recoveryBindingIdentity }),
                    recoveryBindingPolicyRevisions,
                    ...(input.actionContext !== undefined
                      ? {
                          action: {
                            logicalStepNo:
                              input.actionContext.identity.logicalStepNo,
                            repairAttempt:
                              input.actionContext.identity.repairAttempt,
                            actionIndex: childActionIndex,
                            logicalActionId: childLogicalActionId,
                          },
                        }
                      : {}),
                    ...(executionFence === undefined ? {} : { executionFence }),
                  }),
                  {
                    onSuccess: (outcome) => ({ ok: true as const, outcome }),
                    onFailure: (error) => ({ ok: false as const, error }),
                  },
                );

                const durationMs = Math.max(0, Date.now() - startedAt);
                if (!handled.ok) {
                  const err = handled.error as {
                    readonly _tag?: unknown;
                    readonly cause?: { readonly _tag?: unknown };
                  } | null;
                  if (
                    err !== null &&
                    typeof err === "object" &&
                    (err._tag === "AgentActionRecoveryBlocked" ||
                      err._tag === "LeaseFencingRejected" ||
                      (err._tag === "AgentActionOperationalFailure" &&
                        typeof err.cause === "object" &&
                        err.cause !== null &&
                        err.cause._tag === "LeaseFencingRejected"))
                  ) {
                    return yield* Effect.fail(handled.error);
                  }
                  const errText =
                    typeof handled.error === "object" &&
                    handled.error !== null &&
                    "safeMessage" in handled.error &&
                    typeof (handled.error as { readonly safeMessage?: unknown })
                      .safeMessage === "string"
                      ? (handled.error as { readonly safeMessage: string })
                          .safeMessage
                      : JSON.stringify(handled.error);
                  publishConversationToolFinished({
                    executionId: execution.executionId,
                    providerTurnId: invocation.providerTurnId,
                    callRef: childCallRef,
                    toolName: toolInput.toolName,
                    ok: false,
                    durationMs,
                    summary: errText.slice(0, 200),
                  });
                  return { status: "Failed" as const, error: errText };
                }

                const outcome = handled.outcome;
                if (outcome._tag === "ApprovalRequired") {
                  approvalRevisions.set(outcome.approvalId, outcome.revision);
                  return {
                    status: "ApprovalRequired" as const,
                    approvalId: outcome.approvalId,
                    summary: summarizeApprovalRequest(
                      toolInput.toolName,
                      toolInput.argumentsJson,
                    ),
                  };
                }

                if (outcome._tag === "Observation") {
                  const ok =
                    outcome.status === undefined ||
                    outcome.status === "Succeeded";
                  publishConversationToolFinished({
                    executionId: execution.executionId,
                    providerTurnId: invocation.providerTurnId,
                    callRef: childCallRef,
                    toolName: toolInput.toolName,
                    ok,
                    durationMs,
                    summary: outcome.observation.text.slice(0, 200),
                  });
                  if (!ok) {
                    if (
                      outcome.status === "Denied" &&
                      (outcome.terminalDenial !== undefined ||
                        outcome.disposition?.startsWith(
                          "ReconciledNoEffect:",
                        ) === true)
                    ) {
                      unresolvedDenials.set(toolInput.toolName, {
                        ...(outcome.terminalDenial !== undefined
                          ? { terminalDenial: outcome.terminalDenial }
                          : {}),
                        ...(outcome.disposition !== undefined
                          ? { disposition: outcome.disposition }
                          : {}),
                        ...(outcome.resultRef !== undefined
                          ? { resultRef: outcome.resultRef }
                          : {}),
                        ...(outcome.invocationId !== undefined
                          ? { invocationId: outcome.invocationId }
                          : {}),
                        ...(outcome.reconciliationFactRef !== undefined
                          ? {
                              reconciliationFactRef:
                                outcome.reconciliationFactRef,
                            }
                          : {}),
                      });
                      if (
                        outcome.terminalDenial?._tag === "P4NoEffectDenied" &&
                        (outcome.terminalDenial.reasonCode ===
                          "ApprovalRejected" ||
                          outcome.terminalDenial.reasonCode ===
                            "ApprovalExpired")
                      ) {
                        return {
                          status: "RejectedByHuman" as const,
                          feedback: outcome.observation.text,
                        };
                      }
                    }
                    if (toolInput.toolName === "shell") {
                      const parsedShell = parseJsonObject(
                        outcome.observation.text,
                      );
                      if (
                        typeof parsedShell.exitCode === "number" &&
                        parsedShell.exitCode !== 0 &&
                        parsedShell.timedOut !== true
                      ) {
                        // Process executed cleanly and exited non-zero (e.g. failing test,
                        // grep no-match, merge conflict). Return structured shell output
                        // without polluting WarmMain's tool-failure churn / KV cache.
                        return {
                          status: "Succeeded" as const,
                          output: outcome.observation.text,
                          kind: "shell_output",
                          commandExitNonZero: true,
                        };
                      }
                    }
                    return {
                      status: "Failed" as const,
                      error: outcome.observation.text,
                    };
                  }
                  unresolvedDenials.delete(toolInput.toolName);
                  const args = parseJsonObject(toolInput.argumentsJson);
                  const targetPath = extractTargetPath(args);
                  const contentHash = sha256Hex(outcome.observation.text);
                  const isMutating = MUTATING_FILE_TOOL_NAMES.has(
                    toolInput.toolName,
                  );
                  return {
                    status: "Succeeded" as const,
                    output: outcome.observation.text,
                    kind:
                      toolInput.toolName === "shell"
                        ? "shell_output"
                        : "code_text",
                    ...(isMutating && targetPath !== null
                      ? {
                          mutatedFile: {
                            path: targetPath,
                            contentHash,
                            action: mutationActionForTool(toolInput.toolName),
                          },
                        }
                      : toolInput.toolName === "read" && targetPath !== null
                        ? { readFile: { path: targetPath, contentHash } }
                        : {}),
                  };
                }

                interceptedTerminalOutcome = outcome;
                return {
                  status: "RejectedByHuman" as const,
                  feedback: `Executor tool triggered runtime boundary: ${outcome._tag}`,
                };
              });

            const stepOutcome = yield* runSemanticExecutorStep({
              request: {
                mode: input.mode,
                goal: input.goal,
                ...(input.scope !== undefined ? { scope: input.scope } : {}),
                ...(input.resetExecutor === true
                  ? { resetExecutor: true }
                  : {}),
                ...(input.boundInputs !== undefined
                  ? { boundInputs: input.boundInputs }
                  : {}),
                ...(input.responseSchemaJson !== undefined
                  ? { responseSchemaJson: input.responseSchemaJson }
                  : {}),
                ...(input.allowLarge === true ? { allowLarge: true } : {}),
                ...(resumeApprovedCall !== undefined
                  ? { resumeApprovedCall }
                  : {}),
              },
              warmState: input.warmState,
              deps: {
                workspaceId: execution.workspaceId,
                frontierEpoch: input.frontierEpoch,
                modelRef: target.modelRef,
                contextWindowTokens: target.contextWindowTokens,
                maxOutputTokens: target.maxOutputTokens,
                permissionMode: input.permissionMode,
                networkEnabled,
                systemInstructions: [
                  {
                    slotId: "semantic-executor-role",
                    authorityRole: "A0",
                    text: buildExecutorSystemPrompt(input.mode),
                    trust: "CanonicalInstruction",
                    cacheClass: "Stable",
                  },
                ],
                availableTools,
                promptCacheKey: `arbor:warm:${execution.workspaceId}:f${input.frontierEpoch}:w${input.warmState.warmEpoch}`,
                ...(Option.isSome(assertionCheckerOpt)
                  ? { assertionChecker: assertionCheckerOpt.value }
                  : {}),
                invokeModel,
                invokeTool,
                isCancelled: () => interceptedTerminalOutcome !== undefined,
                blobs,
                ...(Option.isSome(blobPinsOpt)
                  ? { blobPins: blobPinsOpt.value }
                  : {}),
                tx,
                now: () => nowStr,
              },
            });

            if (interceptedTerminalOutcome !== undefined) {
              return {
                serializedReportJson: stepOutcome.serializedReportJson,
                nextWarmState: input.warmState,
                terminalOutcome: interceptedTerminalOutcome,
              };
            }

            const suspendedApprovalId = stepOutcome.suspendedApprovalId;
            const suspendedApprovalRevision =
              suspendedApprovalId !== undefined
                ? approvalRevisions.get(suspendedApprovalId)
                : undefined;

            const lastTerminalDenial = [...unresolvedDenials.values()].at(-1);
            return {
              serializedReportJson: stepOutcome.serializedReportJson,
              nextWarmState: stepOutcome.nextWarmState,
              ...(suspendedApprovalId !== undefined
                ? { suspendedApprovalId }
                : {}),
              ...(suspendedApprovalRevision !== undefined
                ? { suspendedApprovalRevision }
                : {}),
              ...(lastTerminalDenial !== undefined
                ? { terminalDenial: lastTerminalDenial }
                : {}),
            };
          }),
      });
    }),
  );
