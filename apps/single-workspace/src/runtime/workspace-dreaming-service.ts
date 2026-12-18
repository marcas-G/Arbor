import { randomUUID } from "node:crypto";
import { newUuid7 } from "@arbor/application";
import {
  ContextEpochNumber,
  DEFAULT_DREAMING_GUARDRAIL_POLICY,
  type DreamingGuardrailPolicy,
  type DreamingIneligibilityReason,
  ExecutionId,
  evaluateDreamingEligibility,
  ProviderTurnId,
  parse,
  responsibilityBound,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  Clock,
  CpuRunStore,
  CpuWorkingNotesStore,
  ExecutionRepository,
  FinOpsBudgetReadPort,
  IdGenerator,
  ModelCapabilityPort,
  type PortableModelRequestV2,
  ProviderAdmission,
  ProviderPort,
  ProviderRuntime,
  type SecretRef,
  SecretStorePort,
  sha256Hex,
  TransactionPort,
  type WorkspaceDreamRunRecord,
  WorkspaceDreamRunStore,
  WorkspaceLongTermMemoryPort,
  type WorkspaceLongTermMemorySnapshot,
  WorkspaceRepository,
} from "@arbor/ports";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { collectProviderPortWithAdmission } from "./provider-port-admission.js";
import { SemanticCpuRoleModelResolver } from "./semantic-cpu-bridge-port.js";
import {
  applyDreamingTopicUpdates,
  buildDreamingModelRequest,
  DREAMING_STALE_RUN_TIMEOUT_MS,
  DREAMING_TURN_TIMEOUT_MS,
  formatDreamError,
  parseDreamingPlan,
} from "./workspace-dreaming-helpers.js";

export { DREAMING_STALE_RUN_TIMEOUT_MS };

export interface DreamingConsolidationResult {
  readonly executed: boolean;
  readonly dreamRunId?: string;
  readonly skippedReason?: DreamingIneligibilityReason;
  readonly summary?: string;
  readonly topicsUpdated?: number;
  readonly errorDetail?: string;
  readonly topicErrors?: ReadonlyArray<string>;
}

export interface WorkspaceMemoryOverview {
  readonly workspaceId: WorkspaceId;
  readonly frontierEpoch: number;
  readonly longTerm: WorkspaceLongTermMemorySnapshot;
  readonly activeWorkingNotes: ReadonlyArray<{
    readonly key: string;
    readonly version: number;
    readonly valueMode: "INLINE" | "BLOB_REF";
    readonly preview: string;
    readonly blobId: string | null;
    readonly updatedAt: string;
  }>;
  readonly latestDreamRun: WorkspaceDreamRunRecord | null;
  readonly dreamingPolicy: DreamingGuardrailPolicy;
}

export interface WorkspaceDreamingServiceApi {
  readonly getDreamingPolicy: () => Effect.Effect<DreamingGuardrailPolicy>;
  readonly updateDreamingPolicy: (
    next: Partial<DreamingGuardrailPolicy>,
  ) => Effect.Effect<DreamingGuardrailPolicy>;
  readonly getWorkspaceMemoryOverview: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<WorkspaceMemoryOverview, unknown>;
  readonly readTopic: (
    workspaceId: WorkspaceId,
    slug: string,
  ) => Effect.Effect<string | null, unknown>;
  readonly updateLongTermIndex: (
    workspaceId: WorkspaceId,
    markdown: string,
  ) => Effect.Effect<void, unknown>;
  readonly upsertLongTermTopic: (
    workspaceId: WorkspaceId,
    slug: string,
    markdown: string,
  ) => Effect.Effect<void, unknown>;
  readonly deleteLongTermTopic: (
    workspaceId: WorkspaceId,
    slug: string,
  ) => Effect.Effect<boolean, unknown>;
  readonly evaluateAndRunScheduledDream: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<DreamingConsolidationResult, unknown>;
  readonly triggerManualDream: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<DreamingConsolidationResult, unknown>;
  readonly runScheduledSweep: () => Effect.Effect<
    ReadonlyArray<{
      readonly workspaceId: WorkspaceId;
      readonly result: DreamingConsolidationResult;
    }>,
    unknown
  >;
  readonly getActiveDreamRunIds?: () => ReadonlyArray<string>;
}

export class WorkspaceDreamingService extends Context.Service<
  WorkspaceDreamingService,
  WorkspaceDreamingServiceApi
>()("arbor/WorkspaceDreamingService") {}

export interface WorkspaceDreamingLayerConfig {
  readonly readPolicy?: () => DreamingGuardrailPolicy;
  readonly savePolicy?: (
    next: Partial<DreamingGuardrailPolicy>,
  ) => DreamingGuardrailPolicy;
  readonly resolveSecretRef?: () => SecretRef | undefined;
  readonly resolveAdmissionTarget?: () => {
    readonly deploymentKey?: string | undefined;
    readonly isLocalEndpoint?: boolean | undefined;
  };
}

export const makeWorkspaceDreamingServiceLayer = (
  config: WorkspaceDreamingLayerConfig = {},
) =>
  Layer.effect(
    WorkspaceDreamingService,
    Effect.gen(function* () {
      const tx = yield* TransactionPort;
      const clock = yield* Clock;
      const ids = yield* IdGenerator;
      const longTermMemory = yield* WorkspaceLongTermMemoryPort;
      const dreamRuns = yield* WorkspaceDreamRunStore;
      const workingNotes = yield* CpuWorkingNotesStore;
      const cpuRuns = yield* CpuRunStore;
      const workspaces = yield* WorkspaceRepository;
      const executions = yield* ExecutionRepository;
      const providerPortOpt = yield* Effect.serviceOption(ProviderPort);
      const providerAdmissionOpt =
        yield* Effect.serviceOption(ProviderAdmission);
      const secretStoreOpt = yield* Effect.serviceOption(SecretStorePort);
      const providerRuntimeOpt = yield* Effect.serviceOption(ProviderRuntime);
      const capabilityOpt = yield* Effect.serviceOption(ModelCapabilityPort);
      const finOpsOpt = yield* Effect.serviceOption(FinOpsBudgetReadPort);
      const roleResolverOpt = yield* Effect.serviceOption(
        SemanticCpuRoleModelResolver,
      );
      const sqlOpt = yield* Effect.serviceOption(SqlClient);

      const invokeDreamingModel = (params: {
        readonly providerTurnId: ProviderTurnId;
        readonly workspaceId: WorkspaceId;
        readonly dreamRunId: string;
        readonly triggerKind: "AUTO" | "MANUAL";
        readonly modelRef: string;
        readonly secretRef?: SecretRef;
        readonly request: PortableModelRequestV2;
        readonly nowMs: number;
      }): Effect.Effect<
        | { readonly ok: true; readonly rawText: string }
        | {
            readonly ok: false;
            readonly skippedNoAnchor?: true;
            readonly errorDetail?: string;
          }
      > =>
        Effect.gen(function* () {
          if (Option.isSome(providerPortOpt)) {
            const secretMaterial =
              params.secretRef !== undefined && Option.isSome(secretStoreOpt)
                ? yield* Effect.match(
                    secretStoreOpt.value.resolve(params.secretRef),
                    {
                      onSuccess: (resolved) => resolved,
                      onFailure: () => undefined,
                    },
                  )
                : undefined;
            const admissionTarget = config.resolveAdmissionTarget?.();
            const controller = new AbortController();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const collected = yield* collectProviderPortWithAdmission({
              admission: Option.isSome(providerAdmissionOpt)
                ? providerAdmissionOpt.value
                : undefined,
              deploymentKey: admissionTarget?.deploymentKey ?? params.modelRef,
              isLocalEndpoint: admissionTarget?.isLocalEndpoint ?? false,
              lane: "background",
              fairKey: String(params.workspaceId),
              cancellationSignal: controller.signal,
              runStream: () => {
                const startMs = Date.now();
                const deadlineIso = new Date(
                  startMs + DREAMING_TURN_TIMEOUT_MS,
                ).toISOString();
                timer = setTimeout(
                  () => controller.abort(),
                  DREAMING_TURN_TIMEOUT_MS,
                );
                return providerPortOpt.value.runTurn({
                  request: params.request,
                  context: {
                    providerTurnId: params.providerTurnId,
                    attemptNo: 0,
                    ...(params.secretRef !== undefined
                      ? { secretRef: params.secretRef }
                      : {}),
                    ...(secretMaterial !== undefined ? { secretMaterial } : {}),
                    cancellationSignal: controller.signal,
                    turnDeadlineAt: deadlineIso,
                  },
                });
              },
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (timer !== undefined) clearTimeout(timer);
                }),
              ),
              Effect.result,
            );
            if (collected._tag === "Failure") {
              return {
                ok: false as const,
                errorDetail: formatDreamError(collected.failure),
              };
            }
            const rawText = Array.from(collected.success)
              .filter(
                (ev) =>
                  ev._tag === "Canonical" && ev.event._tag === "TextDelta",
              )
              .map((ev) =>
                ev._tag === "Canonical" && ev.event._tag === "TextDelta"
                  ? ev.event.text
                  : "",
              )
              .join("");
            return { ok: true as const, rawText };
          }
          if (Option.isNone(providerRuntimeOpt)) {
            return { ok: false as const, errorDetail: "Provider unavailable" };
          }
          const anchor = Option.isSome(sqlOpt)
            ? yield* Effect.match(
                sqlOpt.value.unsafe<{
                  readonly execution_id: string;
                  readonly session_id: string;
                }>(
                  "SELECT execution_id, session_id FROM executions WHERE workspace_id = ? ORDER BY admitted_at DESC LIMIT 1",
                  [String(params.workspaceId)],
                ),
                {
                  onSuccess: (rows) =>
                    rows[0] !== undefined
                      ? {
                          executionId: parse(ExecutionId)(rows[0].execution_id),
                          sessionId: parse(SessionId)(rows[0].session_id),
                        }
                      : undefined,
                  onFailure: () => undefined,
                },
              )
            : undefined;
          if (anchor === undefined) {
            return { ok: false as const, skippedNoAnchor: true as const };
          }
          const dreamingEpoch = parse(ContextEpochNumber)(0);
          const turnOutcome = yield* Effect.match(
            providerRuntimeOpt.value.runTurn({
              providerTurnId: params.providerTurnId,
              executionId: anchor.executionId,
              sessionId: anchor.sessionId,
              contextEpoch: dreamingEpoch,
              modelRef: params.modelRef,
              outputContractRef: params.request.outputContractRef,
              manifestJson: JSON.stringify({
                kind: "workspace-dreaming",
                providerTurnId: params.providerTurnId,
                executionId: anchor.executionId,
                sessionId: anchor.sessionId,
                contextEpoch: dreamingEpoch,
                modelRef: params.modelRef,
                outputContractRef: params.request.outputContractRef,
                compiledRequestHash: sha256Hex(JSON.stringify(params.request)),
                dreamRunId: params.dreamRunId,
                workspaceId: params.workspaceId,
                triggerKind: params.triggerKind,
              }),
              request: params.request,
              admissionHint: {
                lane: "background",
                fairKey: String(params.workspaceId),
              },
              ...(params.secretRef === undefined
                ? {}
                : { secretRef: params.secretRef }),
            }),
            {
              onSuccess: (res) => ({
                ok: true as const,
                rawText: res.events
                  .filter((e) => e._tag === "TextDelta")
                  .map((e) => e.text)
                  .join(""),
              }),
              onFailure: (error) => ({
                ok: false as const,
                errorDetail: formatDreamError(error),
              }),
            },
          );
          return turnOutcome;
        });

      const getPolicy = (): DreamingGuardrailPolicy =>
        config.readPolicy?.() ?? DEFAULT_DREAMING_GUARDRAIL_POLICY;

      // Per-workspace single-flight guard covering both AUTO and MANUAL runs,
      // plus active dreamRunId tracking so runtime recovery.sweep never reaps
      // an in-flight run owned by this daemon process.
      const activeWorkspaceIds = new Set<string>();
      const activeDreamRunIds = new Set<string>();

      const executeDreamRun = (input: {
        readonly workspaceId: WorkspaceId;
        readonly triggerKind: "AUTO" | "MANUAL";
      }): Effect.Effect<DreamingConsolidationResult, unknown> =>
        Effect.gen(function* () {
          const wsKey = String(input.workspaceId);
          const acquired = yield* Effect.sync(() => {
            if (activeWorkspaceIds.has(wsKey)) return false;
            activeWorkspaceIds.add(wsKey);
            return true;
          });
          if (!acquired) {
            return {
              executed: false,
              skippedReason: "WorkspaceActive" as const,
            };
          }

          let activeRunId: string | null = null;
          let runFinished = false;

          const runBody = Effect.gen(function* () {
            const nowIso = yield* clock.now();
            const nowMs = Date.parse(nowIso);
            const policy = getPolicy();

            const wsOpt = yield* tx.transact(
              workspaces.findById(input.workspaceId),
            );
            if (Option.isNone(wsOpt) || wsOpt.value.lifecycle !== "Active") {
              return { executed: false, skippedReason: "Disabled" as const };
            }
            const activeMain = yield* tx.transact(
              executions.findActiveMainByWorkspace(input.workspaceId),
            );
            const hasActiveExecution = Option.isSome(activeMain);

            const latestRunOpt = yield* tx.transact(
              dreamRuns.latestCompleted(input.workspaceId),
            );
            const latestRun = Option.isSome(latestRunOpt)
              ? latestRunOpt.value
              : null;
            const frontierEpoch = yield* tx.transact(
              cpuRuns.getWorkspaceFrontierEpoch(input.workspaceId),
            );
            const recentNotes = yield* tx.transact(
              workingNotes.listRecentBySession(
                wsOpt.value.primarySessionId,
                64,
              ),
            );

            const lastActivityMs = recentNotes.reduce((acc, note) => {
              const parsed = Date.parse(note.updatedAt);
              return Number.isFinite(parsed) && parsed > acc ? parsed : acc;
            }, 0);
            const idleMs =
              lastActivityMs > 0
                ? Math.max(0, nowMs - lastActivityMs)
                : policy.minIdleMinutes * 60_000;
            const latestDreamAtMs =
              latestRun !== null ? Date.parse(latestRun.startedAt) : 0;
            const hasNewActivity =
              recentNotes.length > 0 &&
              (latestRun === null ||
                (Number.isFinite(lastActivityMs) &&
                  lastActivityMs > latestDreamAtMs));

            const dailyBucket = nowIso.slice(0, 10);
            const dailyAutoRunsCompletedToday = yield* tx.transact(
              dreamRuns.countAutoRunsForDay(input.workspaceId, dailyBucket),
            );

            let withinFinOpsBudget = true;
            if (Option.isSome(finOpsOpt)) {
              const snapshot = yield* Effect.match(
                finOpsOpt.value.readBudgetSnapshot({
                  projectId: wsOpt.value.projectId,
                  workspaceId: input.workspaceId,
                }),
                {
                  onSuccess: (s) => s,
                  onFailure: () => null,
                },
              );
              if (
                snapshot !== null &&
                snapshot.settings.maxDailyCostUsd !== null &&
                snapshot.usage.dailyCostUsd >= snapshot.settings.maxDailyCostUsd
              ) {
                withinFinOpsBudget = false;
              }
            }

            if (input.triggerKind === "AUTO") {
              const verdict = evaluateDreamingEligibility({
                policy,
                hasActiveExecution,
                idleMs,
                hasNewActivitySinceWatermark: hasNewActivity,
                dailyAutoRunsCompletedToday,
                withinFinOpsBudget,
              });
              if (!verdict.eligible) {
                return { executed: false, skippedReason: verdict.reason };
              }
            } else if (hasActiveExecution) {
              return {
                executed: false,
                skippedReason: "WorkspaceActive" as const,
              };
            }

            if (
              (Option.isNone(providerPortOpt) &&
                Option.isNone(providerRuntimeOpt)) ||
              Option.isNone(capabilityOpt)
            ) {
              return { executed: false, skippedReason: "Disabled" as const };
            }

            const dreamRunId = `drm_${randomUUID()}`;
            const initialRow: WorkspaceDreamRunRecord = {
              dreamRunId,
              workspaceId: input.workspaceId,
              triggerKind: input.triggerKind,
              status: "RUNNING",
              dailyBucket,
              coveredThroughSeq: frontierEpoch,
              summaryText: null,
              errorDetail: null,
              startedAt: nowIso,
              finishedAt: null,
            };
            activeRunId = dreamRunId;
            activeDreamRunIds.add(dreamRunId);
            yield* tx.transact(dreamRuns.insert(initialRow));

            const currentMemory = yield* longTermMemory.loadIndex(
              input.workspaceId,
            );
            const cap = yield* capabilityOpt.value.resolve({
              binding: responsibilityBound(input.workspaceId),
              cognitiveMode: "execute",
              requiredCapabilities: [],
            });
            const roleTarget = Option.isSome(roleResolverOpt)
              ? yield* roleResolverOpt.value.resolveForRole(
                  "Dreaming",
                  input.workspaceId,
                )
              : {
                  modelRef: cap.modelRef,
                  contextWindowTokens: cap.contextWindow,
                  maxOutputTokens: Math.min(cap.outputCeiling, 4096),
                  ...(config.resolveSecretRef?.() !== undefined
                    ? { secretRef: config.resolveSecretRef() }
                    : {}),
                };

            const request = buildDreamingModelRequest({
              workspaceId: input.workspaceId,
              frontierEpoch,
              modelRef: roleTarget.modelRef,
              maxOutputTokens: roleTarget.maxOutputTokens,
              currentMemory,
              recentNotes,
            });

            const turnSeed = yield* ids.generate<string>("ProviderTurnId");
            const providerTurnId = parse(ProviderTurnId)(
              `ptn_${newUuid7("workspace-dreaming", `${input.workspaceId}:${turnSeed}`)}`,
            );
            const turnOutcome = yield* invokeDreamingModel({
              providerTurnId,
              workspaceId: input.workspaceId,
              dreamRunId,
              triggerKind: input.triggerKind,
              modelRef: roleTarget.modelRef,
              ...(roleTarget.secretRef === undefined
                ? {}
                : { secretRef: roleTarget.secretRef }),
              request,
              nowMs,
            });
            const finishedAt = yield* clock.now();
            if (!turnOutcome.ok) {
              if (turnOutcome.skippedNoAnchor === true) {
                yield* tx.transact(
                  dreamRuns.finish({
                    dreamRunId,
                    status: "SKIPPED",
                    summaryText:
                      "No prior workspace session to anchor Dreaming turn",
                    finishedAt,
                  }),
                );
                runFinished = true;
                return {
                  executed: false,
                  skippedReason: "NoNewActivity" as const,
                };
              }
              const errorDetail =
                turnOutcome.errorDetail ?? "Dreaming turn failed";
              yield* tx.transact(
                dreamRuns.finish({
                  dreamRunId,
                  status: "FAILED",
                  errorDetail,
                  finishedAt,
                }),
              );
              runFinished = true;
              return { executed: false, dreamRunId, errorDetail };
            }

            const plan = parseDreamingPlan(turnOutcome.rawText);
            if (plan === null) {
              const errorDetail = "Dreaming model returned non-schema output";
              yield* tx.transact(
                dreamRuns.finish({
                  dreamRunId,
                  status: "FAILED",
                  errorDetail,
                  finishedAt,
                }),
              );
              runFinished = true;
              return { executed: false, dreamRunId, errorDetail };
            }

            const { topicsUpdated, topicErrors } =
              yield* applyDreamingTopicUpdates({
                workspaceId: input.workspaceId,
                longTermMemory,
                topicUpdates: plan.topicUpdates,
              });

            if (topicErrors.length > 0) {
              const errorDetail = `Dreaming topic persistence failed: ${topicErrors.join("; ")}`;
              yield* Effect.logWarning(
                "workspace dreaming topic persistence error",
                {
                  workspaceId: input.workspaceId,
                  dreamRunId,
                  topicErrors,
                },
              );
              yield* tx.transact(
                dreamRuns.finish({
                  dreamRunId,
                  status: "FAILED",
                  summaryText: plan.summary,
                  errorDetail,
                  finishedAt,
                }),
              );
              runFinished = true;
              return {
                executed: false,
                dreamRunId,
                summary: plan.summary,
                topicsUpdated,
                errorDetail,
                topicErrors,
              };
            }

            yield* longTermMemory.writeIndex(
              input.workspaceId,
              plan.indexMarkdown,
            );

            yield* tx.transact(
              dreamRuns.finish({
                dreamRunId,
                status: "COMPLETED",
                coveredThroughSeq: frontierEpoch,
                summaryText: plan.summary,
                finishedAt,
              }),
            );
            runFinished = true;

            return {
              executed: true,
              dreamRunId,
              summary: plan.summary,
              topicsUpdated,
            };
          });

          return yield* runBody.pipe(
            Effect.onError((cause) =>
              Effect.gen(function* () {
                if (activeRunId === null || runFinished) return;
                const failAt = yield* Effect.match(clock.now(), {
                  onSuccess: (ts) => ts,
                  onFailure: () => new Date().toISOString(),
                });
                yield* tx
                  .transact(
                    dreamRuns.finish({
                      dreamRunId: activeRunId,
                      status: "FAILED",
                      errorDetail: formatDreamError(cause),
                      finishedAt: failAt,
                    }),
                  )
                  .pipe(Effect.ignore);
                runFinished = true;
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                activeWorkspaceIds.delete(wsKey);
                if (activeRunId !== null) {
                  activeDreamRunIds.delete(activeRunId);
                }
              }),
            ),
          );
        });

      return WorkspaceDreamingService.of({
        getDreamingPolicy: () => Effect.sync(() => getPolicy()),
        updateDreamingPolicy: (next) =>
          Effect.sync(() => {
            if (config.savePolicy !== undefined) {
              return config.savePolicy(next);
            }
            return { ...getPolicy(), ...next };
          }),
        getWorkspaceMemoryOverview: (workspaceId) =>
          Effect.gen(function* () {
            const longTerm = yield* longTermMemory.loadIndex(workspaceId);
            const wsOpt = yield* tx.transact(workspaces.findById(workspaceId));
            const frontierEpoch = yield* tx.transact(
              cpuRuns.getWorkspaceFrontierEpoch(workspaceId),
            );
            const latestDreamOpt = yield* tx.transact(
              dreamRuns.latestCompleted(workspaceId),
            );
            const recentNotes = Option.isSome(wsOpt)
              ? yield* tx.transact(
                  workingNotes.listByFrontier(
                    wsOpt.value.primarySessionId,
                    frontierEpoch,
                  ),
                )
              : [];
            const activeNotes = recentNotes
              .filter(
                (note) =>
                  note.status === "ACTIVE" &&
                  note.frontierEpoch === frontierEpoch,
              )
              .map((note) => ({
                key: note.noteKey,
                version: note.version,
                valueMode: note.valueMode,
                preview:
                  note.inlineJson ??
                  note.previewText ??
                  (note.blobId !== null ? `blob:${note.blobId}` : ""),
                blobId: note.blobId,
                updatedAt: note.updatedAt,
              }));
            return {
              workspaceId,
              frontierEpoch,
              longTerm,
              activeWorkingNotes: activeNotes,
              latestDreamRun: Option.isSome(latestDreamOpt)
                ? latestDreamOpt.value
                : null,
              dreamingPolicy: getPolicy(),
            };
          }),
        readTopic: (workspaceId, slug) =>
          longTermMemory.readTopic(workspaceId, slug),
        updateLongTermIndex: (workspaceId, markdown) =>
          longTermMemory.writeIndex(workspaceId, markdown),
        upsertLongTermTopic: (workspaceId, slug, markdown) =>
          longTermMemory.writeTopic(workspaceId, slug, markdown),
        deleteLongTermTopic: (workspaceId, slug) =>
          longTermMemory.deleteTopic(workspaceId, slug),
        evaluateAndRunScheduledDream: (workspaceId) =>
          executeDreamRun({ workspaceId, triggerKind: "AUTO" }),
        triggerManualDream: (workspaceId) =>
          executeDreamRun({ workspaceId, triggerKind: "MANUAL" }),
        runScheduledSweep: () =>
          Effect.gen(function* () {
            if (Option.isNone(sqlOpt)) return [];
            const rows = yield* Effect.match(
              sqlOpt.value.unsafe<{ readonly workspace_id: string }>(
                "SELECT workspace_id FROM workspaces WHERE lifecycle = 'Active' ORDER BY workspace_id",
              ),
              {
                onSuccess: (found) => found,
                onFailure: () => [],
              },
            );
            const results: Array<{
              readonly workspaceId: WorkspaceId;
              readonly result: DreamingConsolidationResult;
            }> = [];
            for (const row of rows) {
              const wsId = parse(WorkspaceId)(row.workspace_id);
              const result = yield* Effect.match(
                executeDreamRun({
                  workspaceId: wsId,
                  triggerKind: "AUTO",
                }),
                {
                  onSuccess: (value) => value,
                  onFailure: (): DreamingConsolidationResult => ({
                    executed: false,
                  }),
                },
              );
              results.push({ workspaceId: wsId, result });
            }
            return results;
          }),
        getActiveDreamRunIds: () => Array.from(activeDreamRunIds),
      });
    }),
  );
