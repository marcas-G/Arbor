import {
  type V2AttentionRecord,
  type V2EventRecord,
  type V2RunRecord,
  V2RunStore,
  type V2RunStoreService,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { describe, expect } from "vitest";
import {
  recoverV2RunsOnStartup,
  resolveV2AttentionAndResume,
} from "../src/v2-crash-recovery.js";

const makeInMemoryV2RunStore = () => {
  const runs = new Map<string, V2RunRecord>();
  const events: V2EventRecord[] = [];
  const attentions = new Map<string, V2AttentionRecord>();
  let nextSeq = 1;

  const service: V2RunStoreService = {
    upsertWorkspace: () => Effect.void,
    upsertWork: () => Effect.void,
    createRun: (run) =>
      Effect.sync(() => {
        runs.set(run.runId, run);
        return run;
      }),
    updateRun: (update) =>
      Effect.suspend(() => {
        const existing = runs.get(update.runId);
        if (existing === undefined) {
          return Effect.fail({
            _tag: "V2RunStoreError" as const,
            message: `run not found: ${update.runId}`,
          });
        }
        const updated: V2RunRecord = {
          ...existing,
          workId: update.workId === undefined ? existing.workId : update.workId,
          mode: update.mode ?? existing.mode,
          status: update.status ?? existing.status,
          stepCount: update.stepCount ?? existing.stepCount,
          continuationCount:
            update.continuationCount ?? existing.continuationCount,
          maxSteps: update.maxSteps ?? existing.maxSteps,
          maxContinuations:
            update.maxContinuations ?? existing.maxContinuations,
          updatedAt: update.updatedAt,
        };
        runs.set(update.runId, updated);
        return Effect.succeed(updated);
      }),
    getRun: (runId) => Effect.sync(() => Option.fromNullishOr(runs.get(runId))),
    listRunningRuns: () =>
      Effect.sync(() =>
        [...runs.values()].filter((run) => run.status === "running"),
      ),
    appendEvent: (input) =>
      Effect.sync(() => {
        const record: V2EventRecord = { ...input, seq: nextSeq };
        nextSeq += 1;
        events.push(record);
        return record;
      }),
    listRunEvents: (runId) =>
      Effect.sync(() => events.filter((event) => event.runId === runId)),
    raiseAttention: (attention) =>
      Effect.sync(() => {
        attentions.set(attention.attentionId, attention);
        return attention;
      }),
    resolveAttention: (input) =>
      Effect.sync(() => {
        const existing = attentions.get(input.attentionId);
        if (existing === undefined || existing.status !== "open") {
          return Option.none<V2AttentionRecord>();
        }
        const updated: V2AttentionRecord = {
          ...existing,
          status: input.status,
          resolvedAt: input.resolvedAt,
        };
        attentions.set(input.attentionId, updated);
        return Option.some(updated);
      }),
    listOpenAttentions: (workspaceId) =>
      Effect.sync(() =>
        [...attentions.values()].filter(
          (attention) =>
            attention.status === "open" &&
            (workspaceId === undefined ||
              attention.workspaceId === workspaceId),
        ),
      ),
  };

  return Layer.succeed(V2RunStore, V2RunStore.of(service));
};

const makeRun = (runId: string, workspaceId = "ws_1"): V2RunRecord => ({
  runId,
  workspaceId,
  workId: "wrk_1",
  mode: "GoalDirected",
  status: "running",
  stepCount: 2,
  continuationCount: 0,
  maxSteps: 24,
  maxContinuations: 4,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
});

describe("v2 single-rule crash recovery", () => {
  it.effect(
    "resumes from tail when a running run crashed at a clean turn boundary",
    () =>
      Effect.gen(function* () {
        const store = yield* V2RunStore;
        yield* store.createRun(makeRun("run_clean"));
        yield* store.appendEvent({
          runId: "run_clean",
          workspaceId: "ws_1",
          eventType: "human_message",
          sideEffect: false,
          toolCallId: null,
          payloadJson: "{}",
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:00:01.000Z",
        });
        const settled = yield* store.appendEvent({
          runId: "run_clean",
          workspaceId: "ws_1",
          eventType: "assistant_message",
          sideEffect: false,
          toolCallId: null,
          payloadJson: "{}",
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:00:02.000Z",
        });

        const actions = yield* recoverV2RunsOnStartup({
          now: () => "2026-12-04T00:05:00.000Z",
        });
        expect(actions).toEqual([
          {
            action: "ResumeFromTail",
            runId: "run_clean",
            workspaceId: "ws_1",
            resumeAfterSeq: settled.seq,
          },
        ]);
        expect(yield* store.listOpenAttentions()).toHaveLength(0);
      }).pipe(Effect.provide(makeInMemoryV2RunStore())),
  );

  it.effect(
    "resumes from tail when only a read-only tool was in flight during crash",
    () =>
      Effect.gen(function* () {
        const store = yield* V2RunStore;
        yield* store.createRun(makeRun("run_readonly"));
        const started = yield* store.appendEvent({
          runId: "run_readonly",
          workspaceId: "ws_1",
          eventType: "tool_started",
          sideEffect: false,
          toolCallId: "call_grep_1",
          payloadJson: JSON.stringify({ tool: "grep" }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:00:01.000Z",
        });

        const actions = yield* recoverV2RunsOnStartup({
          now: () => "2026-12-04T00:05:00.000Z",
        });
        expect(actions).toEqual([
          {
            action: "ResumeFromTail",
            runId: "run_readonly",
            workspaceId: "ws_1",
            resumeAfterSeq: started.seq,
          },
        ]);
        expect(yield* store.listOpenAttentions()).toHaveLength(0);
      }).pipe(Effect.provide(makeInMemoryV2RunStore())),
  );

  it.effect(
    "fails closed with UnknownEffect attention on unsettled side-effect tool and supports resolve/dismiss lifecycle",
    () =>
      Effect.gen(function* () {
        const store = yield* V2RunStore;
        yield* store.createRun(makeRun("run_side_effect"));
        yield* store.appendEvent({
          runId: "run_side_effect",
          workspaceId: "ws_1",
          eventType: "tool_started",
          sideEffect: true,
          toolCallId: "call_shell_done",
          payloadJson: JSON.stringify({ tool: "shell" }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:00:01.000Z",
        });
        yield* store.appendEvent({
          runId: "run_side_effect",
          workspaceId: "ws_1",
          eventType: "tool_finished",
          sideEffect: true,
          toolCallId: "call_shell_done",
          payloadJson: JSON.stringify({ exitCode: 0 }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:00:02.000Z",
        });
        yield* store.appendEvent({
          runId: "run_side_effect",
          workspaceId: "ws_1",
          eventType: "tool_started",
          sideEffect: true,
          toolCallId: "call_write_crash",
          payloadJson: JSON.stringify({ tool: "write" }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:00:03.000Z",
        });

        const actions = yield* recoverV2RunsOnStartup({
          now: () => "2026-12-04T00:05:00.000Z",
        });
        expect(actions).toHaveLength(1);
        const first = actions[0];
        expect(first?.action).toBe("FailClosedNeedsAttention");
        if (first?.action === "FailClosedNeedsAttention") {
          expect(first.attention.kind).toBe("UnknownEffect");
          expect(first.attention.reason).toBe("UnsettledSideEffectToolOnCrash");
          expect(first.attention.safeDiagnostic).toBe(
            "Process stopped while side-effect tool call_write_crash was in flight",
          );
          expect(first.unsettledToolCallIds).toEqual(["call_write_crash"]);

          // Running recovery again does not re-trigger or duplicate side effects.
          const secondScan = yield* recoverV2RunsOnStartup({
            now: () => "2026-12-04T00:05:10.000Z",
          });
          expect(secondScan).toEqual([]);

          const pausedRun = yield* store.getRun("run_side_effect");
          expect(Option.isSome(pausedRun)).toBe(true);
          if (Option.isSome(pausedRun)) {
            expect(pausedRun.value.status).toBe("needs_attention");
          }

          // Resolving attention transitions run back to running and appends attention_resolved.
          const resumed = yield* resolveV2AttentionAndResume({
            attentionId: first.attention.attentionId,
            resolution: "resolved",
            now: "2026-12-04T00:06:00.000Z",
            note: "Verified file write did not corrupt target",
          });
          expect(resumed.resolved).toBe(true);
          expect(resumed.run?.status).toBe("running");

          const events = yield* store.listRunEvents("run_side_effect");
          expect(events.map((e) => e.eventType)).toEqual([
            "tool_started",
            "tool_finished",
            "tool_started",
            "attention_raised",
            "attention_resolved",
          ]);
        }

        // Dismissing an open attention cancels the associated run.
        yield* store.createRun(makeRun("run_dismiss"));
        yield* store.appendEvent({
          runId: "run_dismiss",
          workspaceId: "ws_1",
          eventType: "tool_started",
          sideEffect: true,
          toolCallId: "call_delete_1",
          payloadJson: "{}",
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:07:00.000Z",
        });
        const dismissScan = yield* recoverV2RunsOnStartup({
          now: () => "2026-12-04T00:07:10.000Z",
        });
        const failClosed = dismissScan.find(
          (a) =>
            a.runId === "run_dismiss" &&
            a.action === "FailClosedNeedsAttention",
        );
        expect(failClosed?.action).toBe("FailClosedNeedsAttention");
        if (failClosed?.action === "FailClosedNeedsAttention") {
          const dismissed = yield* resolveV2AttentionAndResume({
            attentionId: failClosed.attention.attentionId,
            resolution: "dismissed",
            now: "2026-12-04T00:08:00.000Z",
          });
          expect(dismissed.resolved).toBe(true);
          expect(dismissed.run?.status).toBe("cancelled");
        }
      }).pipe(Effect.provide(makeInMemoryV2RunStore())),
  );
});
