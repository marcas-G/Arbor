import {
  type DirtyStepCommitSummary,
  type ExecutorHandoffReport,
  emptyWarmDCacheState,
  evaluateDirtyStepFlush,
  formatDirtyStepCommitSummary,
  PURE_EXTRACT_DEFAULT_MAX_INPUT_BYTES,
  PURE_EXTRACT_HARD_MAX_INPUT_BYTES,
  purgeInvalidatedDCacheEntries,
  shouldYieldMidStepWatermark,
  WARM_EXECUTOR_RESET_WATERMARK,
  type WarmStepOutcome,
} from "@arbor/domain";
import { buildWarmExecutorPortableRequest } from "@arbor/model-context";
import type {
  BlobStoreError,
  PortableInputItem,
  SemanticCpuStoreError,
  TransactionOperationalFailure,
} from "@arbor/ports";
import { Effect, Result } from "effect";
import { makeBuiltinAssertionChecker } from "./assert-runner.js";
import {
  dispatchWarmToolCall,
  gateExecutorHandoffReport,
  type WarmStepMutableTrackers,
} from "./warm-executor-tool-dispatch.js";
import {
  classifyExecutorProviderError,
  createFreshWarmExecutorState,
  type ExecuteSemanticStepDependencies,
  effectivePromptCacheKeyForEpoch,
  filterToolsForMode,
  hasInvalidToolCallJson,
  isBarrierToolCall,
  MAX_PARALLEL_READONLY_TURNS,
  type SemanticStepOutcome,
  type SemanticStepRequest,
  type WarmExecutorSessionState,
  type WarmExecutorToolCall,
} from "./warm-executor-types.js";

export * from "./warm-executor-types.js";

const encoder = new TextEncoder();

const estimateItemTokens = (item: PortableInputItem): number =>
  Math.ceil(JSON.stringify(item).length / 4);

const estimateItemsTokens = (items: ReadonlyArray<PortableInputItem>): number =>
  items.reduce((acc, item) => acc + estimateItemTokens(item), 0);

/**
 * Executes one Planner semantic micro-instruction in the chosen mode:
 * - `PureExtract`: 0-tool single-shot inference over bound operands (<= 64 KiB / 512 KiB allowLarge).
 * - `ParallelReadOnly`: read-only multi-turn investigation (0 write, 0 shell, zero WarmMain mutation).
 * - `WarmMain`: resident warm-cache Semantic Executor implementing all 5 V3-D11 guardrails:
 *     1. Semantic-Chunk closed-loop execution
 *     2. Append-Only D-Cache invalidation markers (zero historical prefix mutation while warm)
 *     3. Clean Commit vs Dirty-Step Pipeline Flush back to checkpoint K + 3-part commit summary
 *     4. No artificial turn cap + 75% mid-step natural watermark graceful handoff (+ 65% inter-step reset)
 *     5. Deterministic 4 KiB structured ExecutorHandoffReport gate with automatic `.blobs` offload.
 */
export const runSemanticExecutorStep = <EProvider>(input: {
  readonly request: SemanticStepRequest;
  readonly warmState: WarmExecutorSessionState;
  readonly deps: ExecuteSemanticStepDependencies<EProvider>;
}): Effect.Effect<
  SemanticStepOutcome,
  | EProvider
  | BlobStoreError
  | SemanticCpuStoreError
  | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const { request, deps } = input;
    const assertionChecker =
      deps.assertionChecker ?? makeBuiltinAssertionChecker();
    const stepTools = filterToolsForMode({
      mode: request.mode,
      availableTools: deps.availableTools,
      permissionMode: deps.permissionMode,
      networkEnabled: deps.networkEnabled,
    });

    if (request.mode === "PureExtract") {
      return yield* runPureExtractStep({
        request,
        warmState: input.warmState,
        deps,
      });
    }

    const isWarmMain = request.mode === "WarmMain";
    let activeWarmState = input.warmState;
    const needsPreReset =
      isWarmMain &&
      request.resumeApprovedCall === undefined &&
      (request.resetExecutor === true ||
        activeWarmState.frontierEpoch !== deps.frontierEpoch ||
        (deps.contextWindowTokens > 0 &&
          activeWarmState.estimatedTokens / deps.contextWindowTokens >=
            WARM_EXECUTOR_RESET_WATERMARK));

    if (needsPreReset) {
      activeWarmState = createFreshWarmExecutorState({
        workspaceId: deps.workspaceId,
        frontierEpoch: deps.frontierEpoch,
        warmEpoch: activeWarmState.warmEpoch + 1,
      });
    }

    const messages: PortableInputItem[] = isWarmMain
      ? [...activeWarmState.messages]
      : [];
    const paused = isWarmMain ? activeWarmState.pausedApproval : undefined;
    const checkpointIndex =
      paused !== undefined ? paused.checkpointIndex : messages.length;
    let startTokens =
      paused !== undefined
        ? paused.stepMetrics.startTokens
        : isWarmMain
          ? activeWarmState.estimatedTokens
          : 0;
    let observedBaselineCalibrated = paused !== undefined;
    let observedStaticOverheadTokens = 0;
    let stepPromptTokens = 0;

    let executorTurns = paused?.stepMetrics.executorTurns ?? 0;
    const trackers: WarmStepMutableTrackers = {
      dCache: isWarmMain ? activeWarmState.dCache : emptyWarmDCacheState(),
      toolCallsCount: paused?.stepMetrics.toolCalls ?? 0,
      failedRetryCount: paused?.stepMetrics.failedRetries ?? 0,
      hasErrorChurn: paused?.stepMetrics.hasErrorChurn ?? false,
      executorTurns: () => executorTurns,
      effectiveChanges: [...(paused?.stepMetrics.effectiveChanges ?? [])],
      verifiedFacts: [...(paused?.stepMetrics.verifiedFacts ?? [])],
      failedNotes: [...(paused?.stepMetrics.failedNotes ?? [])],
      blobRefs: [...(paused?.stepMetrics.blobRefs ?? [])],
    };

    let estimatedTokens =
      isWarmMain && activeWarmState.estimatedTokens > 0
        ? activeWarmState.estimatedTokens
        : estimateItemsTokens(messages);

    const repeatedActionCounts = new Map<string, number>();
    let maxOutputRetries = 0;

    const finalizeStep = (finalArgs: {
      readonly status: WarmStepOutcome;
      readonly summary: string;
      readonly remainingChecklist?: ReadonlyArray<string>;
      readonly forceResetAfter?: boolean;
      readonly suspendedApprovalId?: string;
      readonly pausedApprovalState?: WarmExecutorSessionState["pausedApproval"];
    }) =>
      Effect.gen(function* () {
        if (finalArgs.status === "SUSPENDED_APPROVAL") {
          const pausedReport: ExecutorHandoffReport = {
            mode: request.mode,
            status: "SUSPENDED_APPROVAL",
            summary: finalArgs.summary,
            effectiveChanges: trackers.effectiveChanges,
            verifiedFacts: trackers.verifiedFacts,
            blobRefs: trackers.blobRefs,
            flushedDirtyTrace: false,
            resetAfterStep: false,
            metrics: {
              toolCalls: trackers.toolCallsCount,
              failedRetries: trackers.failedRetryCount,
              executorTurns,
            },
          };
          const gated = yield* gateExecutorHandoffReport(
            pausedReport,
            deps,
            "step_paused",
          );
          return {
            ...gated,
            ...(finalArgs.suspendedApprovalId !== undefined
              ? { suspendedApprovalId: finalArgs.suspendedApprovalId }
              : {}),
            nextWarmState: isWarmMain
              ? {
                  ...activeWarmState,
                  messages,
                  dCache: trackers.dCache,
                  estimatedTokens,
                  ...(finalArgs.pausedApprovalState !== undefined
                    ? { pausedApproval: finalArgs.pausedApprovalState }
                    : {}),
                }
              : input.warmState,
          } satisfies SemanticStepOutcome;
        }

        const netTokenDelta = Math.max(0, estimatedTokens - startTokens);
        const flushDecision = isWarmMain
          ? evaluateDirtyStepFlush({
              toolCallsCount: trackers.toolCallsCount,
              failedRetryCount: trackers.failedRetryCount,
              netTokenDelta,
              hasErrorChurn: trackers.hasErrorChurn,
              stepOutcome: finalArgs.status,
            })
          : { flush: false as const, reason: "CleanCommit" as const };

        const avoidanceMemo =
          trackers.failedNotes.length > 0
            ? trackers.failedNotes.slice(-2).join("; ").slice(0, 300)
            : undefined;

        let nextWarmMessages = messages;
        let nextDCache = trackers.dCache;
        let nextEstimatedTokens = estimatedTokens;
        let resetAfterStep = finalArgs.forceResetAfter === true;

        if (isWarmMain && resetAfterStep) {
          nextWarmMessages = [];
          nextDCache = emptyWarmDCacheState();
          nextEstimatedTokens = 0;
        } else if (isWarmMain && flushDecision.flush) {
          deps.onExecutorProgress?.({
            phase: "flush",
            detail: `Dirty-Step Pipeline Flush (${flushDecision.reason}) back to checkpoint ${checkpointIndex}`,
          });
          const commitSummary: DirtyStepCommitSummary = {
            effectiveChanges: trackers.effectiveChanges,
            verifiedFacts: trackers.verifiedFacts,
            avoidanceMemo: avoidanceMemo ?? "step failed or rejected",
          };
          const summaryItem: PortableInputItem = {
            _tag: "ContextUpdate",
            sourceRef: `warm-step-commit:${activeWarmState.stepCount + 1}`,
            revision: activeWarmState.stepCount + 1,
            updateKind: "Replace",
            text: formatDirtyStepCommitSummary(commitSummary),
          };
          nextWarmMessages = [
            ...messages.slice(0, checkpointIndex),
            summaryItem,
          ];
          nextDCache = purgeInvalidatedDCacheEntries(trackers.dCache);
          nextEstimatedTokens =
            observedStaticOverheadTokens +
            estimateItemsTokens(nextWarmMessages);
        } else if (isWarmMain) {
          deps.onExecutorProgress?.({
            phase: "commit",
            detail: `Clean Commit (warm messages=${messages.length})`,
          });
          if (
            deps.contextWindowTokens > 0 &&
            nextEstimatedTokens / deps.contextWindowTokens >=
              WARM_EXECUTOR_RESET_WATERMARK
          ) {
            resetAfterStep = true;
          }
        }

        const report: ExecutorHandoffReport = {
          mode: request.mode,
          status: finalArgs.status,
          summary: finalArgs.summary,
          effectiveChanges: trackers.effectiveChanges,
          verifiedFacts: trackers.verifiedFacts,
          ...(avoidanceMemo !== undefined ? { avoidanceMemo } : {}),
          ...(finalArgs.remainingChecklist !== undefined
            ? { remainingChecklist: finalArgs.remainingChecklist }
            : {}),
          blobRefs: trackers.blobRefs,
          flushedDirtyTrace: flushDecision.flush,
          resetAfterStep,
          metrics: {
            toolCalls: trackers.toolCallsCount,
            failedRetries: trackers.failedRetryCount,
            executorTurns,
          },
        };
        const gated = yield* gateExecutorHandoffReport(
          report,
          deps,
          `step_${activeWarmState.stepCount + 1}`,
        );

        const nextWarmState: WarmExecutorSessionState = isWarmMain
          ? {
              workspaceId: deps.workspaceId,
              frontierEpoch: deps.frontierEpoch,
              warmEpoch: resetAfterStep
                ? activeWarmState.warmEpoch + 1
                : activeWarmState.warmEpoch,
              messages: resetAfterStep ? [] : nextWarmMessages,
              dCache: resetAfterStep ? emptyWarmDCacheState() : nextDCache,
              estimatedTokens: resetAfterStep ? 0 : nextEstimatedTokens,
              stepCount: activeWarmState.stepCount + 1,
            }
          : input.warmState;

        return { ...gated, nextWarmState } satisfies SemanticStepOutcome;
      });

    let pendingResumeCalls: ReadonlyArray<WarmExecutorToolCall> = [];
    if (paused !== undefined && request.resumeApprovedCall !== undefined) {
      if (request.resumeApprovedCall.decision === "Rejected") {
        const fb =
          request.resumeApprovedCall.feedback ??
          "Human rejected executable approval";
        trackers.failedNotes.push(
          `Human rejected ${paused.pendingCall.toolName}: ${fb}`,
        );
        return yield* finalizeStep({
          status: "REJECTED_BY_HUMAN",
          summary: `Execution paused for approval on ${paused.pendingCall.toolName} was rejected by human: ${fb}`,
        });
      }
      pendingResumeCalls = [paused.pendingCall, ...paused.remainingCalls];
    } else {
      const scopeLine =
        request.scope !== undefined && request.scope.length > 0
          ? `\nFocus scope: ${request.scope.join(", ")}`
          : "";
      const inputsLine =
        request.boundInputs !== undefined &&
        Object.keys(request.boundInputs).length > 0
          ? `\nBound register inputs: ${JSON.stringify(request.boundInputs)}`
          : "";
      const stepPrompt: PortableInputItem = {
        _tag: "Message",
        role: "user",
        text: `[MICRO-INSTRUCTION #${activeWarmState.stepCount + 1} (${request.mode})]\nGoal: ${request.goal}${scopeLine}${inputsLine}\nExecute this complete closed-loop chunk efficiently (batch independent reads/checks, omit verbose narration between tool calls, resolve routine errors in-place) and return a compact factual summary (<= 2500 chars) when done.`,
      };
      stepPromptTokens = estimateItemTokens(stepPrompt);
      messages.push(stepPrompt);
      estimatedTokens += stepPromptTokens;
    }

    for (;;) {
      if (deps.isCancelled?.() === true) {
        return yield* finalizeStep({
          status: "FAILED",
          summary: "Executor step stopped by user cancellation request.",
        });
      }
      if (deps.checkBudgetAllowsContinue !== undefined) {
        const allowed = yield* deps.checkBudgetAllowsContinue();
        if (!allowed) {
          return yield* finalizeStep({
            status: "FAILED",
            summary:
              "Executor step paused: FinOps budget ceiling reached for this workspace.",
          });
        }
      }

      if (
        isWarmMain &&
        pendingResumeCalls.length === 0 &&
        shouldYieldMidStepWatermark({
          estimatedUsedTokens: estimatedTokens,
          contextWindowTokens: deps.contextWindowTokens,
        })
      ) {
        deps.onExecutorProgress?.({
          phase: "yield",
          detail: `Reached 75% mid-step context watermark (${estimatedTokens}/${deps.contextWindowTokens}); gracefully handing off to Planner`,
        });
        return yield* finalizeStep({
          status: "YIELDED_WATERMARK",
          summary: `Gracefully paused at 75% context watermark after ${trackers.toolCallsCount} tool calls (${trackers.effectiveChanges.length} file changes). Ready for clean continuation.`,
          remainingChecklist: [
            `Continue unfinished parts of goal: ${request.goal}`,
          ],
          forceResetAfter: true,
        });
      }

      if (
        !isWarmMain &&
        pendingResumeCalls.length === 0 &&
        (executorTurns >= MAX_PARALLEL_READONLY_TURNS ||
          shouldYieldMidStepWatermark({
            estimatedUsedTokens: estimatedTokens,
            contextWindowTokens: deps.contextWindowTokens,
          }))
      ) {
        return yield* finalizeStep({
          status: "YIELDED_WATERMARK",
          summary: `ParallelReadOnly investigation reached turn/context bound (${executorTurns} turns, ${trackers.toolCallsCount} tool calls); returning partial findings to Planner.`,
          remainingChecklist: [
            `Refine scope or continue read-only investigation: ${request.goal}`,
          ],
        });
      }

      let callsToExecute: ReadonlyArray<WarmExecutorToolCall>;
      if (pendingResumeCalls.length > 0) {
        callsToExecute = pendingResumeCalls;
        pendingResumeCalls = [];
      } else {
        executorTurns += 1;
        deps.onExecutorProgress?.({
          phase: "turn",
          detail: `${request.mode} turn ${executorTurns}`,
        });
        const activeCacheKey = effectivePromptCacheKeyForEpoch(
          deps.promptCacheKey,
          input.warmState.warmEpoch,
          activeWarmState.warmEpoch,
        );
        const portableRequest = buildWarmExecutorPortableRequest({
          modelRef: deps.modelRef,
          systemInstructions: deps.systemInstructions,
          appendOnlyItems: [...messages],
          tools: stepTools,
          maxOutputTokens: deps.maxOutputTokens,
          ...(activeCacheKey !== undefined
            ? { promptCacheKey: activeCacheKey }
            : {}),
        });
        const turnResult = yield* Effect.result(
          deps.invokeModel(portableRequest),
        );
        if (Result.isFailure(turnResult)) {
          const classified = classifyExecutorProviderError(turnResult.failure);
          if (classified.category === "context_limit") {
            trackers.failedNotes.push(
              `ContextLimitExceeded during ${request.mode}: resetting warm context`,
            );
            return yield* finalizeStep({
              status: "YIELDED_WATERMARK",
              summary: `Executor hit provider context limit after ${trackers.toolCallsCount} tool calls (${trackers.effectiveChanges.length} file changes). Resetting warm window for clean continuation.`,
              remainingChecklist: [
                `Continue unfinished parts of goal on fresh warm window: ${request.goal}`,
              ],
              forceResetAfter: true,
            });
          }
          if (classified.category === "transient") {
            trackers.failedRetryCount += 1;
            trackers.hasErrorChurn = true;
            trackers.failedNotes.push(
              `Transient provider failure: ${classified.detail.slice(0, 140)}`,
            );
            return yield* finalizeStep({
              status: "FAILED",
              summary: `[Retryable provider failure] ${classified.detail} (${trackers.toolCallsCount} tool calls, ${trackers.effectiveChanges.length} file changes). Retry this micro-instruction or narrow scope.`,
              remainingChecklist: [
                `Retry unfinished parts of goal after transient provider error: ${request.goal}`,
              ],
            });
          }
          return yield* Effect.fail(turnResult.failure);
        }
        const turnOut = turnResult.success;
        if (turnOut.observedInputTokens !== undefined) {
          if (!observedBaselineCalibrated) {
            observedBaselineCalibrated = true;
            observedStaticOverheadTokens = Math.max(
              0,
              turnOut.observedInputTokens - estimateItemsTokens(messages),
            );
            startTokens = Math.max(
              0,
              turnOut.observedInputTokens - stepPromptTokens,
            );
          }
          estimatedTokens =
            turnOut.observedInputTokens + (turnOut.observedOutputTokens ?? 0);
        } else {
          estimatedTokens += Math.ceil(turnOut.text.length / 4);
        }

        if (turnOut.text.trim().length > 0) {
          messages.push({
            _tag: "Message",
            role: "assistant",
            text: turnOut.text,
          });
        }
        if (
          turnOut.finishReason === "MaxOutputTokens" &&
          turnOut.toolCalls.length > 0 &&
          hasInvalidToolCallJson(turnOut.toolCalls)
        ) {
          if (maxOutputRetries < 1) {
            maxOutputRetries += 1;
            trackers.failedRetryCount += 1;
            trackers.hasErrorChurn = true;
            const retryPrompt: PortableInputItem = {
              _tag: "Message",
              role: "user",
              text: "Your previous tool call arguments were truncated at maxOutputTokens and could not be parsed as valid JSON. Re-emit a smaller, complete tool call (e.g., edit one hunk or smaller file slice at a time).",
            };
            messages.push(retryPrompt);
            estimatedTokens += estimateItemTokens(retryPrompt);
            continue;
          }
          trackers.failedNotes.push(
            "Truncated tool-call JSON at MaxOutputTokens; refused to execute malformed arguments.",
          );
          return yield* finalizeStep({
            status: "FAILED",
            summary: `Executor hit MaxOutputTokens mid-tool-call (${trackers.toolCallsCount} tool calls, ${trackers.effectiveChanges.length} file changes); refused to run truncated arguments. Split remaining writes into smaller batches.`,
            remainingChecklist: [
              `Continue unfinished parts of goal in smaller batches: ${request.goal}`,
            ],
          });
        }
        if (turnOut.toolCalls.length === 0) {
          if (turnOut.finishReason === "MaxOutputTokens") {
            if (maxOutputRetries < 1 && turnOut.text.trim().length === 0) {
              maxOutputRetries += 1;
              trackers.failedRetryCount += 1;
              const retryPrompt: PortableInputItem = {
                _tag: "Message",
                role: "user",
                text: "Your previous turn hit maxOutputTokens before emitting a tool call or final summary. Emit one concrete tool call now (one file or command at a time) or provide a concise status report.",
              };
              messages.push(retryPrompt);
              estimatedTokens += estimateItemTokens(retryPrompt);
              continue;
            }
            const truncationNote =
              "Executor hit MaxOutputTokens before completing the micro-instruction; split large multi-file writes into smaller batches.";
            trackers.failedNotes.push(truncationNote);
            return yield* finalizeStep({
              status: "FAILED",
              summary:
                turnOut.text.trim().length > 0
                  ? `[Truncated at MaxOutputTokens] ${turnOut.text.trim()}`
                  : `Executor stopped after hitting MaxOutputTokens (${trackers.toolCallsCount} tool calls, ${trackers.effectiveChanges.length} file changes). Split remaining work into smaller batches.`,
              remainingChecklist: [
                `Continue unfinished parts of goal in smaller batches: ${request.goal}`,
              ],
            });
          }
          return yield* finalizeStep({
            status: "OK",
            summary:
              turnOut.text.trim() ||
              `Completed micro-instruction (${trackers.toolCallsCount} tool calls).`,
          });
        }

        for (const call of turnOut.toolCalls) {
          const item: PortableInputItem = {
            _tag: "ToolCall",
            callRef: call.callRef,
            toolName: call.toolName,
            argumentsJson: call.argumentsJson,
          };
          messages.push(item);
          estimatedTokens += estimateItemTokens(item);
        }
        callsToExecute = turnOut.toolCalls;
      }

      for (const call of callsToExecute) {
        const sig = `${call.toolName}:${call.argumentsJson}`;
        const count = (repeatedActionCounts.get(sig) ?? 0) + 1;
        repeatedActionCounts.set(sig, count);
        if (count >= 5) {
          trackers.failedNotes.push(
            `Aborted repetitive identical tool call loop on ${call.toolName}`,
          );
          return yield* finalizeStep({
            status: "FAILED",
            summary:
              "Stopped repeated identical tool-call loop without progress; returning to Planner for replanning.",
          });
        }
      }

      let idx = 0;
      while (idx < callsToExecute.length) {
        const call = callsToExecute[idx];
        if (call === undefined) {
          idx += 1;
          continue;
        }
        if (!isBarrierToolCall(call)) {
          const readBatch: WarmExecutorToolCall[] = [];
          while (idx < callsToExecute.length) {
            const candidate = callsToExecute[idx];
            if (candidate === undefined || isBarrierToolCall(candidate)) break;
            readBatch.push(candidate);
            idx += 1;
          }
          const batchOutcomes = yield* Effect.all(
            readBatch.map((entry) =>
              dispatchWarmToolCall({
                call: entry,
                isBarrier: false,
                assertionChecker,
                deps,
                trackers,
              }),
            ),
            { concurrency: "unbounded" },
          );
          for (const outcome of batchOutcomes) {
            if (outcome.kind === "Result") {
              messages.push(outcome.item);
              estimatedTokens += estimateItemTokens(outcome.item);
            }
          }
          continue;
        }

        const outcome = yield* dispatchWarmToolCall({
          call,
          isBarrier: true,
          assertionChecker,
          deps,
          trackers,
        });
        if (outcome.kind === "ApprovalRequired") {
          const remainingCalls = callsToExecute.slice(idx + 1);
          return yield* finalizeStep({
            status: "SUSPENDED_APPROVAL",
            summary: `Paused in-place awaiting human approval (${outcome.approvalId}): ${outcome.summary}`,
            suspendedApprovalId: outcome.approvalId,
            pausedApprovalState: {
              checkpointIndex,
              approvalId: outcome.approvalId,
              pendingCall: call,
              remainingCalls,
              stepMetrics: {
                toolCalls: trackers.toolCallsCount,
                failedRetries: trackers.failedRetryCount,
                executorTurns,
                startTokens,
                hasErrorChurn: trackers.hasErrorChurn,
                effectiveChanges: [...trackers.effectiveChanges],
                verifiedFacts: [...trackers.verifiedFacts],
                failedNotes: [...trackers.failedNotes],
                blobRefs: [...trackers.blobRefs],
              },
            },
          });
        }
        if (outcome.kind === "RejectedByHuman") {
          trackers.failedNotes.push(
            `Human rejected ${call.toolName}: ${outcome.feedback}`,
          );
          return yield* finalizeStep({
            status: "REJECTED_BY_HUMAN",
            summary: `Tool ${call.toolName} rejected by human: ${outcome.feedback}`,
          });
        }
        messages.push(outcome.item);
        estimatedTokens += estimateItemTokens(outcome.item);
        idx += 1;
      }
    }
  });

const runPureExtractStep = <EProvider>(input: {
  readonly request: SemanticStepRequest;
  readonly warmState: WarmExecutorSessionState;
  readonly deps: ExecuteSemanticStepDependencies<EProvider>;
}): Effect.Effect<
  SemanticStepOutcome,
  | EProvider
  | BlobStoreError
  | SemanticCpuStoreError
  | TransactionOperationalFailure
> =>
  Effect.gen(function* () {
    const { request, deps } = input;
    const serializedOperands = JSON.stringify(request.boundInputs ?? {});
    const operandBytes = encoder.encode(serializedOperands).byteLength;
    const maxBytes =
      request.allowLarge === true
        ? PURE_EXTRACT_HARD_MAX_INPUT_BYTES
        : PURE_EXTRACT_DEFAULT_MAX_INPUT_BYTES;
    if (operandBytes > maxBytes) {
      const errReport: ExecutorHandoffReport = {
        mode: "PureExtract",
        status: "FAILED",
        summary: `PureExtract operand size (${operandBytes}B) exceeds limit (${maxBytes}B). Use transform(slice/grep/jq) first or pass allow_large: true.`,
        effectiveChanges: [],
        verifiedFacts: [],
        blobRefs: [],
        flushedDirtyTrace: false,
        resetAfterStep: false,
        metrics: { toolCalls: 0, failedRetries: 1, executorTurns: 0 },
      };
      const gated = yield* gateExecutorHandoffReport(
        errReport,
        deps,
        "pure_extract_err",
      );
      return { ...gated, nextWarmState: input.warmState };
    }
    const promptText = [
      `Objective: ${request.goal}`,
      serializedOperands !== "{}" ? `Operands:\n${serializedOperands}` : "",
    ]
      .filter((part) => part.length > 0)
      .join("\n\n");
    const req = buildWarmExecutorPortableRequest({
      modelRef: deps.modelRef,
      systemInstructions: deps.systemInstructions,
      appendOnlyItems: [
        {
          _tag: "Message",
          role: "user",
          text: promptText,
        },
      ],
      tools: [],
      toolChoice: "none",
      maxOutputTokens: deps.maxOutputTokens,
      ...(request.responseSchemaJson !== undefined
        ? { responseSchemaJson: request.responseSchemaJson }
        : {}),
    });
    const extractResult = yield* Effect.result(deps.invokeModel(req));
    if (Result.isFailure(extractResult)) {
      const classified = classifyExecutorProviderError(extractResult.failure);
      if (classified.category !== "terminal") {
        const failReport: ExecutorHandoffReport = {
          mode: "PureExtract",
          status: "FAILED",
          summary: `[Retryable provider failure] ${classified.detail}`,
          effectiveChanges: [],
          verifiedFacts: [],
          avoidanceMemo:
            classified.category === "context_limit"
              ? "PureExtract exceeded context limit; slice operands with transform first."
              : "Transient provider error during PureExtract; safe to retry.",
          blobRefs: [],
          flushedDirtyTrace: false,
          resetAfterStep: false,
          metrics: { toolCalls: 0, failedRetries: 1, executorTurns: 1 },
        };
        const gatedErr = yield* gateExecutorHandoffReport(
          failReport,
          deps,
          "pure_extract_provider_err",
        );
        return { ...gatedErr, nextWarmState: input.warmState };
      }
      return yield* Effect.fail(extractResult.failure);
    }
    const output = extractResult.success;
    const truncated = output.finishReason === "MaxOutputTokens";
    const report: ExecutorHandoffReport = {
      mode: "PureExtract",
      status: truncated ? "FAILED" : "OK",
      summary: truncated
        ? `[Truncated at MaxOutputTokens] ${output.text.trim() || "(empty extraction)"}`
        : output.text.trim() || "(empty extraction)",
      effectiveChanges: [],
      verifiedFacts: [],
      ...(truncated
        ? {
            avoidanceMemo:
              "PureExtract hit MaxOutputTokens; slice operands or narrow the extraction schema.",
          }
        : {}),
      blobRefs: [],
      flushedDirtyTrace: false,
      resetAfterStep: false,
      metrics: {
        toolCalls: 0,
        failedRetries: truncated ? 1 : 0,
        executorTurns: 1,
      },
    };
    const gated = yield* gateExecutorHandoffReport(
      report,
      deps,
      "pure_extract",
    );
    return { ...gated, nextWarmState: input.warmState };
  });
