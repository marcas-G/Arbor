import {
  type V2AttentionRecord,
  type V2EventRecord,
  type V2RunRecord,
  V2RunStore,
  type V2RunStoreError,
} from "@arbor/ports";
import { Effect, Option } from "effect";

export type V2CrashRecoveryAction =
  | {
      readonly action: "ResumeFromTail";
      readonly runId: string;
      readonly workspaceId: string;
      readonly resumeAfterSeq: number;
    }
  | {
      readonly action: "FailClosedNeedsAttention";
      readonly runId: string;
      readonly workspaceId: string;
      readonly attention: V2AttentionRecord;
      readonly unsettledToolCallIds: ReadonlyArray<string>;
    };

export interface RecoverV2RunsOptions {
  readonly now?: () => string;
  readonly makeAttentionId?: (runId: string, toolCallId: string) => string;
}

export interface ResolveV2AttentionInput {
  readonly attentionId: string;
  readonly resolution: "resolved" | "dismissed";
  readonly now: string;
  readonly note?: string;
}

export interface ResolveV2AttentionResult {
  readonly resolved: boolean;
  readonly attention: V2AttentionRecord | null;
  readonly run: V2RunRecord | null;
}

const defaultNow = (): string => new Date().toISOString();

const defaultAttentionId = (runId: string, toolCallId: string): string =>
  `att_v2_crash_${runId}_${toolCallId}`;

const findUnsettledSideEffectToolCalls = (
  events: ReadonlyArray<V2EventRecord>,
): ReadonlyArray<string> => {
  const finishedToolCalls = new Set<string>();
  for (const event of events) {
    if (event.eventType === "tool_finished" && event.toolCallId !== null) {
      finishedToolCalls.add(event.toolCallId);
    }
  }
  const unsettled: string[] = [];
  for (const event of events) {
    if (event.eventType !== "tool_started" || !event.sideEffect) continue;
    const callId = event.toolCallId ?? "unknown";
    if (event.toolCallId === null || !finishedToolCalls.has(event.toolCallId)) {
      unsettled.push(callId);
    }
  }
  return unsettled;
};

/**
 * Single-rule v2 crash recovery on startup:
 * - Any `running` run with an unmatched `tool_started` where `sideEffect === true`
 *   fails closed (`needs_attention` + `UnknownEffect` attention + `attention_raised` event).
 * - Otherwise (clean turn boundary or only read-only tools in flight), returns
 *   `ResumeFromTail` at the latest persisted event `seq`.
 */
export const recoverV2RunsOnStartup = (
  options: RecoverV2RunsOptions = {},
): Effect.Effect<
  ReadonlyArray<V2CrashRecoveryAction>,
  V2RunStoreError,
  V2RunStore
> =>
  Effect.gen(function* () {
    const store = yield* V2RunStore;
    const now = options.now ?? defaultNow;
    const makeAttentionId = options.makeAttentionId ?? defaultAttentionId;
    const runningRuns = yield* store.listRunningRuns();
    const actions: V2CrashRecoveryAction[] = [];

    for (const run of runningRuns) {
      const events = yield* store.listRunEvents(run.runId);
      const unsettledToolCallIds = findUnsettledSideEffectToolCalls(events);

      if (unsettledToolCallIds.length > 0) {
        const primaryToolCallId = unsettledToolCallIds[0] ?? "unknown";
        const timestamp = now();
        const attentionId = makeAttentionId(run.runId, primaryToolCallId);
        const safeDiagnostic = `Process stopped while side-effect tool ${primaryToolCallId} was in flight`;

        yield* store.updateRun({
          runId: run.runId,
          status: "needs_attention",
          updatedAt: timestamp,
        });

        const attention = yield* store.raiseAttention({
          attentionId,
          workspaceId: run.workspaceId,
          runId: run.runId,
          workId: run.workId,
          kind: "UnknownEffect",
          reason: "UnsettledSideEffectToolOnCrash",
          safeDiagnostic,
          status: "open",
          createdAt: timestamp,
          resolvedAt: null,
        });

        yield* store.appendEvent({
          runId: run.runId,
          workspaceId: run.workspaceId,
          eventType: "attention_raised",
          sideEffect: false,
          toolCallId: primaryToolCallId,
          payloadJson: JSON.stringify({
            attentionId: attention.attentionId,
            kind: attention.kind,
            reason: attention.reason,
            unsettledToolCallIds,
          }),
          safeDiagnostic,
          occurredAt: timestamp,
        });

        actions.push({
          action: "FailClosedNeedsAttention",
          runId: run.runId,
          workspaceId: run.workspaceId,
          attention,
          unsettledToolCallIds,
        });
      } else {
        const lastEvent = events[events.length - 1];
        actions.push({
          action: "ResumeFromTail",
          runId: run.runId,
          workspaceId: run.workspaceId,
          resumeAfterSeq: lastEvent === undefined ? 0 : lastEvent.seq,
        });
      }
    }

    return actions;
  });

/**
 * Resolves an open v2 attention, appends `attention_resolved` to the associated
 * run's event log, and transitions the run to `running` (if `resolved`) or
 * `cancelled` (if `dismissed`).
 */
export const resolveV2AttentionAndResume = (
  input: ResolveV2AttentionInput,
): Effect.Effect<ResolveV2AttentionResult, V2RunStoreError, V2RunStore> =>
  Effect.gen(function* () {
    const store = yield* V2RunStore;
    const maybeAttention = yield* store.resolveAttention({
      attentionId: input.attentionId,
      status: input.resolution,
      resolvedAt: input.now,
    });
    if (Option.isNone(maybeAttention)) {
      return { resolved: false, attention: null, run: null };
    }
    const attention = maybeAttention.value;
    if (attention.runId === null) {
      return { resolved: true, attention, run: null };
    }

    const nextStatus =
      input.resolution === "resolved" ? "running" : "cancelled";
    yield* store.appendEvent({
      runId: attention.runId,
      workspaceId: attention.workspaceId,
      eventType: "attention_resolved",
      sideEffect: false,
      toolCallId: null,
      payloadJson: JSON.stringify({
        attentionId: attention.attentionId,
        resolution: input.resolution,
        ...(input.note === undefined ? {} : { note: input.note }),
      }),
      safeDiagnostic: input.note ?? null,
      occurredAt: input.now,
    });

    const updatedRun = yield* store.updateRun({
      runId: attention.runId,
      status: nextStatus,
      updatedAt: input.now,
    });

    return { resolved: true, attention, run: updatedRun };
  });
