import {
  advanceWorkspaceFrontierAndArchive,
  type SemanticCpuPromptContext,
} from "@arbor/agent-runtime";
import {
  responsibilityBound,
  type SessionId,
  type WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  CpuBlobPinStore,
  CpuIrqStore,
  CpuRegisterStore,
  CpuRunStore,
  CpuWarmSessionStore,
  CpuWorkingNotesStore,
  ModelCapabilityPort,
  type SecretRef,
  TransactionPort,
  WorkspaceLongTermMemoryPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import type { MultiDeploymentRegistry } from "../composition/config.js";
import { resolveConfiguredRoleBinding } from "../composition/deployment-registry.js";
import { makeModelRoutingStore } from "../settings/model-routing.js";
import {
  SemanticCpuRoleModelResolver,
  type SemanticCpuRoleModelTarget,
  type WarmExecutorStateRegistry,
} from "./semantic-cpu-bridge-port.js";

export const makeSemanticCpuRoleModelResolverLayer = (input: {
  readonly hostConfigDir?: string;
  readonly resolveSecretRef?: () => SecretRef | undefined;
  readonly resolveDeploymentRegistry?:
    | (() => MultiDeploymentRegistry | undefined)
    | undefined;
}) =>
  Layer.effect(
    SemanticCpuRoleModelResolver,
    Effect.gen(function* () {
      const capability = yield* ModelCapabilityPort;
      const routingStore =
        input.hostConfigDir !== undefined
          ? makeModelRoutingStore(input.hostConfigDir)
          : undefined;
      return SemanticCpuRoleModelResolver.of({
        resolveForRole: (role, workspaceId) =>
          Effect.gen(function* () {
            const configuredRef = resolveConfiguredRoleBinding(
              routingStore,
              role,
            );
            const registry = input.resolveDeploymentRegistry?.();
            if (registry !== undefined) {
              const ollamaBaseUrl = routingStore?.read().ollamaBaseUrl;
              const resolved = registry.resolve(configuredRef, {
                ollamaBaseUrl,
              });
              if (!resolved.ok) {
                return {
                  modelRef: configuredRef ?? registry.defaultEntry.modelRef,
                  contextWindowTokens:
                    registry.defaultEntry.capability.contextWindow,
                  maxOutputTokens: Math.min(
                    registry.defaultEntry.capability.outputCeiling,
                    32768,
                  ),
                  routingError: resolved.reason,
                };
              }
              const entry = resolved.entry;
              const effectiveModelRef = configuredRef ?? entry.modelRef;
              return {
                modelRef: effectiveModelRef,
                contextWindowTokens: entry.capability.contextWindow,
                maxOutputTokens: Math.min(
                  entry.capability.outputCeiling,
                  32768,
                ),
                ...(entry.secretRef === undefined
                  ? {}
                  : { secretRef: entry.secretRef }),
                ...(entry.executionPolicyOverrides === undefined
                  ? {}
                  : {
                      executionPolicyOverrides: entry.executionPolicyOverrides,
                    }),
                admissionDeploymentKey: entry.admissionDeploymentKey,
                admissionIsLocalEndpoint: entry.isLocalEndpoint,
                providerPort: entry.provider,
                secretStore: entry.secretStore,
              };
            }
            const cap = yield* capability.resolve({
              binding: responsibilityBound(workspaceId),
              cognitiveMode: role === "Planner" ? "plan" : "execute",
              requiredCapabilities: [],
              ...(configuredRef !== undefined
                ? { modelRef: configuredRef }
                : {}),
            });
            const modelRef = configuredRef ?? cap.modelRef;
            const secretRef = input.resolveSecretRef?.();
            const target: SemanticCpuRoleModelTarget = {
              modelRef,
              contextWindowTokens: cap.contextWindow,
              maxOutputTokens: Math.min(cap.outputCeiling, 32768),
              ...(secretRef === undefined ? {} : { secretRef }),
            };
            return target;
          }),
      });
    }),
  );

/** Build the live Planner Seg 2 + Seg 4 prompt-context loader (MEMORY.md index,
 * active WorkingNotes base snapshot, and pending IRQs for the current frontier). */
export const makeSemanticCpuPromptContextLoader = () =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const cpuRunsOpt = yield* Effect.serviceOption(CpuRunStore);
    const workingNotesOpt = yield* Effect.serviceOption(CpuWorkingNotesStore);
    const irqsOpt = yield* Effect.serviceOption(CpuIrqStore);
    const longTermOpt = yield* Effect.serviceOption(
      WorkspaceLongTermMemoryPort,
    );

    if (
      Option.isNone(cpuRunsOpt) &&
      Option.isNone(workingNotesOpt) &&
      Option.isNone(longTermOpt)
    ) {
      return undefined;
    }

    return (input: {
      readonly workspaceId: WorkspaceId;
      readonly sessionId: SessionId;
    }): Effect.Effect<SemanticCpuPromptContext | undefined> =>
      Effect.gen(function* () {
        const memoryIndexMarkdown = Option.isSome(longTermOpt)
          ? yield* Effect.match(
              longTermOpt.value.loadIndex(input.workspaceId),
              {
                onSuccess: (snap) => snap.indexMarkdown,
                onFailure: () => "",
              },
            )
          : "";

        const dbState = yield* Effect.match(
          tx.transact(
            Effect.gen(function* () {
              const frontierEpoch = Option.isSome(cpuRunsOpt)
                ? yield* cpuRunsOpt.value.getWorkspaceFrontierEpoch(
                    input.workspaceId,
                  )
                : 0;
              const notes = Option.isSome(workingNotesOpt)
                ? (yield* workingNotesOpt.value.listByFrontier(
                    input.sessionId,
                    frontierEpoch,
                  )).filter((n) => n.status === "ACTIVE")
                : [];
              const irqs = Option.isSome(irqsOpt)
                ? (yield* irqsOpt.value.listPending(
                    input.workspaceId,
                    frontierEpoch,
                  )).slice(0, 20)
                : [];
              return { frontierEpoch, notes, irqs };
            }),
          ),
          {
            onSuccess: (value) => value,
            onFailure: () => ({
              frontierEpoch: 0,
              notes: [],
              irqs: [],
            }),
          },
        );

        return {
          frontierEpoch: dbState.frontierEpoch,
          memoryIndexMarkdown,
          workingNotesSnapshot: dbState.notes.map((n) => ({
            key: n.noteKey,
            version: n.version,
            valuePreview:
              n.inlineJson ??
              n.previewText ??
              (n.blobId !== null ? `blob:${n.blobId}` : ""),
            ...(n.blobId !== null ? { blobId: n.blobId } : {}),
          })),
          pendingIrqs: dbState.irqs.map((q) => ({
            irqId: q.irqId,
            priority: q.priority,
            sourceKind: q.sourceKind,
            summary:
              q.previewText ??
              q.inlineJson ??
              (q.blobId !== null ? `blob:${q.blobId}` : q.sourceKind),
            ...(q.payloadRegRef !== null
              ? { payloadRegRef: String(q.payloadRegRef) }
              : q.blobId !== null
                ? {
                    payloadRegRef: q.blobId.startsWith("blob:")
                      ? q.blobId
                      : `blob:${q.blobId}`,
                  }
                : {}),
          })),
        };
      });
  });

/** Build a helper that marks delivered Seg 4 IRQs as CONSUMED in `cpu_irq_queue`. */
export const makeSemanticCpuIrqConsumer = () =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const clockOpt = yield* Effect.serviceOption(Clock);
    const irqsOpt = yield* Effect.serviceOption(CpuIrqStore);
    if (Option.isNone(irqsOpt)) return undefined;
    const irqs = irqsOpt.value;
    return (input: {
      readonly workspaceId: WorkspaceId;
      readonly irqIds: ReadonlyArray<string>;
    }): Effect.Effect<void> => {
      if (input.irqIds.length === 0) return Effect.void;
      return Effect.gen(function* () {
        const consumedAt = Option.isSome(clockOpt)
          ? yield* clockOpt.value.now()
          : new Date().toISOString();
        yield* tx
          .transact(
            Effect.forEach(input.irqIds, (irqId) =>
              irqs.markConsumed({ irqId, consumedAt }),
            ),
          )
          .pipe(Effect.ignore);
      });
    };
  });

/** Build a clean callback that advances `workspaces.current_frontier_epoch`,
 * archives active WorkingNotes/registers, unpins `.blobs`, cancels stale IRQs,
 * and clears the in-memory Warm Executor state for that workspace (`V3-D4`). */
export const makeWorkspaceFrontierAdvancer = (
  warmRegistry?: WarmExecutorStateRegistry,
) =>
  Effect.gen(function* () {
    const txOpt = yield* Effect.serviceOption(TransactionPort);
    const clockOpt = yield* Effect.serviceOption(Clock);
    const cpuRunsOpt = yield* Effect.serviceOption(CpuRunStore);
    const workingNotesOpt = yield* Effect.serviceOption(CpuWorkingNotesStore);
    const registersOpt = yield* Effect.serviceOption(CpuRegisterStore);
    const blobPinsOpt = yield* Effect.serviceOption(CpuBlobPinStore);
    const irqsOpt = yield* Effect.serviceOption(CpuIrqStore);
    const warmSessionsOpt = yield* Effect.serviceOption(CpuWarmSessionStore);

    return (
      workspaceId: WorkspaceId,
      sessionId?: SessionId,
    ): Effect.Effect<number | undefined> =>
      Effect.gen(function* () {
        warmRegistry?.clear(workspaceId);
        if (Option.isSome(txOpt) && Option.isSome(warmSessionsOpt)) {
          yield* txOpt.value
            .transact(warmSessionsOpt.value.deleteByWorkspace(workspaceId))
            .pipe(Effect.ignore);
        }
        if (
          Option.isNone(txOpt) ||
          Option.isNone(cpuRunsOpt) ||
          Option.isNone(workingNotesOpt) ||
          Option.isNone(registersOpt) ||
          Option.isNone(blobPinsOpt) ||
          Option.isNone(irqsOpt)
        ) {
          return undefined;
        }
        const tx = txOpt.value;
        const nowStr = Option.isSome(clockOpt)
          ? yield* clockOpt.value.now()
          : new Date().toISOString();
        if (sessionId !== undefined) {
          return yield* Effect.match(
            tx.transact(
              advanceWorkspaceFrontierAndArchive({
                workspaceId,
                sessionId,
                archivedAt: nowStr,
                runs: cpuRunsOpt.value,
                workingNotes: workingNotesOpt.value,
                registers: registersOpt.value,
                blobPins: blobPinsOpt.value,
                irqs: irqsOpt.value,
              }),
            ),
            {
              onSuccess: (r) => r.nextFrontierEpoch,
              onFailure: () => undefined,
            },
          );
        }
        return yield* Effect.match(
          tx.transact(
            Effect.gen(function* () {
              const prevFrontier =
                yield* cpuRunsOpt.value.getWorkspaceFrontierEpoch(workspaceId);
              const nextFrontier =
                yield* cpuRunsOpt.value.advanceWorkspaceFrontierEpoch(
                  workspaceId,
                );
              yield* blobPinsOpt.value.releaseByFrontier(
                workspaceId,
                prevFrontier,
              );
              yield* irqsOpt.value.cancelUpToFrontier(
                workspaceId,
                prevFrontier,
              );
              return nextFrontier;
            }),
          ),
          {
            onSuccess: (nextFrontier) => nextFrontier,
            onFailure: () => undefined,
          },
        );
      });
  });
