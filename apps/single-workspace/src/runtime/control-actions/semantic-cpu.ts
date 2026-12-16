import {
  type AgentActionHandler,
  createFreshWarmExecutorState,
  executeWorkingNoteInvalidate,
  executeWorkingNoteLoad,
  executeWorkingNoteStore,
  runSemanticExecutorStep,
  type WarmExecutorSessionState,
  type WarmExecutorToolCall,
  type WarmExecutorTurnOutput,
} from "@arbor/agent-runtime";
import {
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import {
  AssertionCheckerPort,
  type AssertionCheckerPortService,
  type BlobStorePortService,
  type ClockService,
  CpuBlobPinStore,
  type CpuBlobPinStoreService,
  CpuRunStore,
  type CpuRunStoreService,
  CpuWorkingNotesStore,
  type CpuWorkingNotesStoreService,
  type ModelFacingToolDefinition,
  type PortableModelRequestV2,
  type TransactionPortService,
  WorkspaceLongTermMemoryPort,
  type WorkspaceLongTermMemoryPortService,
  WorkspacePermissionStore,
  type WorkspacePermissionStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";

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

export interface SemanticCpuControlDependencies {
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly blobs: BlobStorePortService;
  readonly cpuRuns?: CpuRunStoreService;
  readonly workingNotes?: CpuWorkingNotesStoreService;
  readonly blobPins?: CpuBlobPinStoreService;
  readonly longTermMemory?: WorkspaceLongTermMemoryPortService;
  readonly workspacePermissions?: WorkspacePermissionStoreService;
  readonly assertionChecker?: AssertionCheckerPortService;
  readonly warmRegistry?: WarmExecutorStateRegistry;
  readonly runExecutorBridge?: (input: {
    readonly workspaceId: WorkspaceId;
    readonly frontierEpoch: number;
    readonly permissionMode: WorkspacePermissionMode;
    readonly mode: "WarmMain" | "ParallelReadOnly" | "PureExtract";
    readonly goal: string;
    readonly scope?: ReadonlyArray<string>;
    readonly resetExecutor?: boolean;
    readonly responseSchemaJson?: string;
    readonly allowLarge?: boolean;
    readonly warmState: WarmExecutorSessionState;
  }) => Effect.Effect<{
    readonly serializedReportJson: string;
    readonly nextWarmState: WarmExecutorSessionState;
    readonly suspendedApprovalId?: string;
  }>;
  /** Optional direct model/tool runners for custom/test WarmExecutor wiring. */
  readonly directExecutorHooks?: {
    readonly modelRef: string;
    readonly contextWindowTokens: number;
    readonly maxOutputTokens: number;
    readonly networkEnabled?: boolean;
    readonly availableTools: ReadonlyArray<ModelFacingToolDefinition>;
    readonly invokeModel: (
      request: PortableModelRequestV2,
    ) => Effect.Effect<WarmExecutorTurnOutput>;
    readonly invokeTool: (input: {
      readonly callRef: string;
      readonly toolName: string;
      readonly argumentsJson: string;
      readonly isBarrier: boolean;
    }) => Effect.Effect<
      | {
          readonly status: "Succeeded";
          readonly output: unknown;
          readonly kind?: string;
        }
      | { readonly status: "Failed"; readonly error: string }
      | {
          readonly status: "ApprovalRequired";
          readonly approvalId: string;
          readonly summary: string;
        }
      | { readonly status: "RejectedByHuman"; readonly feedback: string }
    >;
  };
}

const observation = (text: string) => ({
  _tag: "Observation" as const,
  source: "Runtime" as const,
  observation: {
    text,
    truncated: false,
  },
});

export const makeSemanticCpuControlActionHandlers = (
  deps: SemanticCpuControlDependencies,
): ReadonlyArray<AgentActionHandler> => {
  const registry = deps.warmRegistry ?? makeWarmExecutorStateRegistry();

  const workingNoteMemHandler: AgentActionHandler = {
    action: "WorkingNoteMem",
    handle: ({ action, execution }) =>
      Effect.gen(function* () {
        if (action._tag !== "WorkingNoteMem") {
          return observation(
            JSON.stringify({ ok: false, error: "invalid action" }),
          );
        }
        if (deps.workingNotes === undefined || deps.blobPins === undefined) {
          return observation(
            JSON.stringify({
              ok: false,
              error: "WorkingNotes store is not configured in this runtime",
            }),
          );
        }
        const nowStr = yield* deps.clock.now();
        const notesStore = deps.workingNotes;
        const pinStore = deps.blobPins;
        const result = yield* deps.tx
          .transact(
            Effect.gen(function* () {
              const frontierEpoch =
                deps.cpuRuns !== undefined
                  ? yield* deps.cpuRuns.getWorkspaceFrontierEpoch(
                      execution.workspaceId,
                    )
                  : 0;
              if (action.action === "LOAD") {
                return yield* executeWorkingNoteLoad({
                  sessionId: execution.sessionId,
                  frontierEpoch,
                  key: action.key,
                  workingNotes: notesStore,
                });
              }
              if (action.action === "INVALIDATE") {
                return yield* executeWorkingNoteInvalidate({
                  sessionId: execution.sessionId,
                  frontierEpoch,
                  key: action.key,
                  ...(action.reason !== undefined
                    ? { reason: action.reason }
                    : {}),
                  ...(action.expectedVersion !== undefined
                    ? { expectedVersion: action.expectedVersion }
                    : {}),
                  updatedAt: nowStr,
                  workingNotes: notesStore,
                  blobPins: pinStore,
                });
              }
              return yield* executeWorkingNoteStore({
                sessionId: execution.sessionId,
                workspaceId: execution.workspaceId,
                frontierEpoch,
                contextEpochNumber: 0,
                key: action.key,
                val: action.val,
                ...(action.expectedVersion !== undefined
                  ? { expectedVersion: action.expectedVersion }
                  : {}),
                updatedAt: nowStr,
                workingNotes: notesStore,
                blobPins: pinStore,
              });
            }),
          )
          .pipe(
            Effect.mapError((cause) => ({
              _tag: "AgentActionOperationalFailure" as const,
              operation: "WorkingNoteMem",
              cause,
            })),
          );
        return observation(JSON.stringify(result));
      }),
  };

  const workspaceMemoryReadHandler: AgentActionHandler = {
    action: "WorkspaceMemoryRead",
    handle: ({ action, execution }) =>
      Effect.gen(function* () {
        if (action._tag !== "WorkspaceMemoryRead") {
          return observation(
            JSON.stringify({ ok: false, error: "invalid action" }),
          );
        }
        if (deps.longTermMemory === undefined) {
          return observation(
            JSON.stringify({
              ok: true,
              found: false,
              slug: action.slug,
              trustLevel: "UNTRUSTED_DATA",
            }),
          );
        }
        const content = yield* deps.longTermMemory
          .readTopic(execution.workspaceId, action.slug)
          .pipe(
            Effect.mapError((cause) => ({
              _tag: "AgentActionOperationalFailure" as const,
              operation: "WorkspaceMemoryRead",
              cause,
            })),
          );
        return observation(
          JSON.stringify({
            ok: true,
            found: content !== null,
            slug: action.slug,
            ...(content !== null ? { content } : {}),
            trustLevel: "UNTRUSTED_DATA",
          }),
        );
      }),
  };

  const waitExternalHandler: AgentActionHandler = {
    action: "WaitExternal",
    handle: ({ action, execution }) =>
      Effect.gen(function* () {
        if (action._tag !== "WaitExternal") {
          return observation(
            JSON.stringify({ ok: false, error: "invalid action" }),
          );
        }
        const nowStr = yield* deps.clock.now();
        if (deps.cpuRuns !== undefined) {
          const runsStore = deps.cpuRuns;
          yield* deps.tx
            .transact(
              Effect.gen(function* () {
                const found = yield* runsStore.findByExecutionId(
                  execution.executionId,
                );
                const frontierEpoch =
                  yield* runsStore.getWorkspaceFrontierEpoch(
                    execution.workspaceId,
                  );
                const base = Option.isSome(found)
                  ? found.value
                  : {
                      executionId: execution.executionId,
                      workspaceId: execution.workspaceId,
                      sessionId: execution.sessionId,
                      workId: null,
                      workRevision: null,
                      frontierEpoch,
                      contextEpochNumber: 0,
                      turnSeq: 1,
                      nextPacketSeq: 1,
                      warmExecutorSessionId: null,
                      warmExecutorEpoch: 0,
                      status: "RUNNING" as const,
                      consecutiveFormatErrors: 0,
                      budgetSpecJson: null,
                      budgetUsageJson: "{}",
                      suspendedPacketId: null,
                      suspendedInstrIndex: null,
                      waitTargetKind: null,
                      waitCorrelationId: null,
                      waitWatchWorkspacesJson: null,
                      createdAt: nowStr,
                      updatedAt: nowStr,
                    };
                yield* runsStore.upsert({
                  ...base,
                  status: "SUSPENDED_WAIT_EXTERNAL",
                  waitTargetKind: "EXTERNAL",
                  waitCorrelationId: action.correlationId ?? null,
                  waitWatchWorkspacesJson:
                    action.watchWorkspaceRefs !== undefined
                      ? JSON.stringify(action.watchWorkspaceRefs)
                      : null,
                  updatedAt: nowStr,
                });
              }),
            )
            .pipe(
              Effect.mapError((cause) => ({
                _tag: "AgentActionOperationalFailure" as const,
                operation: "WaitExternal",
                cause,
              })),
            );
        }
        return observation(
          JSON.stringify({
            ok: true,
            status: "SUSPENDED_WAIT_EXTERNAL",
            reason: action.reason,
            watchWorkspaceRefs: action.watchWorkspaceRefs ?? [],
          }),
        );
      }),
  };

  const dispatchExecutorHandler: AgentActionHandler = {
    action: "DispatchExecutor",
    handle: ({ action, execution }) =>
      Effect.gen(function* () {
        if (action._tag !== "DispatchExecutor") {
          return observation(
            JSON.stringify({ ok: false, error: "invalid action" }),
          );
        }
        const nowStr = yield* deps.clock.now();
        const frontierEpoch =
          deps.cpuRuns !== undefined
            ? yield* deps.tx
                .transact(
                  deps.cpuRuns.getWorkspaceFrontierEpoch(execution.workspaceId),
                )
                .pipe(
                  Effect.mapError((cause) => ({
                    _tag: "AgentActionOperationalFailure" as const,
                    operation: "DispatchExecutor.frontier",
                    cause,
                  })),
                )
            : 0;
        const permissionMode: WorkspacePermissionMode =
          deps.workspacePermissions !== undefined
            ? yield* deps.tx
                .transact(
                  deps.workspacePermissions.getMode(execution.workspaceId),
                )
                .pipe(
                  Effect.map((opt) =>
                    Option.isSome(opt)
                      ? opt.value.mode
                      : DEFAULT_WORKSPACE_PERMISSION_MODE,
                  ),
                  Effect.mapError((cause) => ({
                    _tag: "AgentActionOperationalFailure" as const,
                    operation: "DispatchExecutor.mode",
                    cause,
                  })),
                )
            : DEFAULT_WORKSPACE_PERMISSION_MODE;

        const warmState = registry.getOrCreate(
          execution.workspaceId,
          frontierEpoch,
        );

        if (deps.runExecutorBridge !== undefined) {
          const bridged = yield* deps.runExecutorBridge({
            workspaceId: execution.workspaceId,
            frontierEpoch,
            permissionMode,
            mode: action.mode,
            goal: action.goal,
            ...(action.scope !== undefined ? { scope: action.scope } : {}),
            ...(action.resetExecutor === true ? { resetExecutor: true } : {}),
            ...(action.responseSchemaJson !== undefined
              ? { responseSchemaJson: action.responseSchemaJson }
              : {}),
            ...(action.allowLarge === true ? { allowLarge: true } : {}),
            warmState,
          });
          registry.set(execution.workspaceId, bridged.nextWarmState);
          return observation(bridged.serializedReportJson);
        }

        if (deps.directExecutorHooks !== undefined) {
          const hooks = deps.directExecutorHooks;
          const stepResult = yield* deps.tx
            .transact(
              runSemanticExecutorStep({
                request: {
                  mode: action.mode,
                  goal: action.goal,
                  ...(action.scope !== undefined
                    ? { scope: action.scope }
                    : {}),
                  ...(action.resetExecutor === true
                    ? { resetExecutor: true }
                    : {}),
                  ...(action.responseSchemaJson !== undefined
                    ? { responseSchemaJson: action.responseSchemaJson }
                    : {}),
                  ...(action.allowLarge === true ? { allowLarge: true } : {}),
                },
                warmState,
                deps: {
                  workspaceId: execution.workspaceId,
                  frontierEpoch,
                  modelRef: hooks.modelRef,
                  contextWindowTokens: hooks.contextWindowTokens,
                  maxOutputTokens: hooks.maxOutputTokens,
                  permissionMode,
                  networkEnabled: hooks.networkEnabled ?? false,
                  systemInstructions: [
                    {
                      slotId: "semantic-executor-role",
                      authorityRole: "A0",
                      text: `You are Arbor Semantic Executor (${action.mode}). Complete the closed-loop micro-instruction accurately using your admitted tools and return a crisp factual summary.`,
                      trust: "CanonicalInstruction",
                      cacheClass: "Stable",
                    },
                  ],
                  availableTools: hooks.availableTools,
                  promptCacheKey: `arbor:warm:${execution.workspaceId}:f${frontierEpoch}:w${warmState.warmEpoch}`,
                  invokeModel: hooks.invokeModel,
                  invokeTool: hooks.invokeTool,
                  ...(deps.assertionChecker !== undefined
                    ? { assertionChecker: deps.assertionChecker }
                    : {}),
                  blobs: deps.blobs,
                  ...(deps.blobPins !== undefined
                    ? { blobPins: deps.blobPins }
                    : {}),
                  now: () => nowStr,
                },
              }),
            )
            .pipe(
              Effect.mapError((cause) => ({
                _tag: "AgentActionOperationalFailure" as const,
                operation: "DispatchExecutor.runStep",
                cause,
              })),
            );
          registry.set(execution.workspaceId, stepResult.nextWarmState);
          return observation(stepResult.serializedReportJson);
        }

        return observation(
          JSON.stringify({
            mode: action.mode,
            status: "FAILED",
            summary:
              "Semantic Executor bridge is not configured in this test composition.",
          }),
        );
      }),
  };

  return [
    workingNoteMemHandler,
    workspaceMemoryReadHandler,
    waitExternalHandler,
    dispatchExecutorHandler,
  ];
};

export const yieldOptionalSemanticCpuControlDeps = () =>
  Effect.gen(function* () {
    const cpuRuns = yield* Effect.serviceOption(CpuRunStore);
    const workingNotes = yield* Effect.serviceOption(CpuWorkingNotesStore);
    const blobPins = yield* Effect.serviceOption(CpuBlobPinStore);
    const longTermMemory = yield* Effect.serviceOption(
      WorkspaceLongTermMemoryPort,
    );
    const workspacePermissions = yield* Effect.serviceOption(
      WorkspacePermissionStore,
    );
    const assertionChecker = yield* Effect.serviceOption(AssertionCheckerPort);
    return {
      ...(Option.isSome(cpuRuns) ? { cpuRuns: cpuRuns.value } : {}),
      ...(Option.isSome(workingNotes)
        ? { workingNotes: workingNotes.value }
        : {}),
      ...(Option.isSome(blobPins) ? { blobPins: blobPins.value } : {}),
      ...(Option.isSome(longTermMemory)
        ? { longTermMemory: longTermMemory.value }
        : {}),
      ...(Option.isSome(workspacePermissions)
        ? { workspacePermissions: workspacePermissions.value }
        : {}),
      ...(Option.isSome(assertionChecker)
        ? { assertionChecker: assertionChecker.value }
        : {}),
    };
  });

export type { WarmExecutorToolCall };
