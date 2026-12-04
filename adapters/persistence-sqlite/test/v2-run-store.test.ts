import { V2RunStore } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vitest";
import {
  initializeV2LeanSchema,
  layer,
  V2_CORE_TABLE_NAMES,
  V2RunStoreLive,
} from "../src/index.js";

const makeTestLayer = () => {
  const base = layer({ filename: ":memory:" });
  return Layer.mergeAll(Layer.provide(V2RunStoreLive, base), base);
};

describe("v2 lean 5-table run store (SQLite)", () => {
  it.effect(
    "creates strictly 5 core tables and supports full workspace/work/run/event/attention lifecycle",
    () =>
      Effect.gen(function* () {
        yield* initializeV2LeanSchema;
        const sql = yield* SqlClient;
        const tables = yield* sql.unsafe<{ readonly name: string }>(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
           ORDER BY name ASC`,
        );
        expect(tables.map((t) => t.name)).toEqual(
          [...V2_CORE_TABLE_NAMES].sort(),
        );
        expect(tables).toHaveLength(5);

        const store = yield* V2RunStore;
        yield* store.upsertWorkspace({
          workspaceId: "ws_root_1",
          projectId: "prj_1",
          parentWorkspaceId: null,
          name: "Root Workspace",
          lifecycle: "Active",
          currentWorkId: null,
          createdAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:00:00.000Z",
        });

        yield* store.upsertWork({
          workId: "wrk_1",
          workspaceId: "ws_root_1",
          projectId: "prj_1",
          objective: "Ship v2 lean storage",
          status: "Open",
          createdAt: "2026-12-04T00:01:00.000Z",
          updatedAt: "2026-12-04T00:01:00.000Z",
        });

        yield* store.upsertWorkspace({
          workspaceId: "ws_root_1",
          projectId: "prj_1",
          parentWorkspaceId: null,
          name: "Root Workspace",
          lifecycle: "Active",
          currentWorkId: "wrk_1",
          createdAt: "2026-12-04T00:00:00.000Z",
          updatedAt: "2026-12-04T00:01:00.000Z",
        });

        const createdRun = yield* store.createRun({
          runId: "run_1",
          workspaceId: "ws_root_1",
          workId: "wrk_1",
          mode: "GoalDirected",
          status: "running",
          stepCount: 0,
          continuationCount: 0,
          maxSteps: 24,
          maxContinuations: 4,
          createdAt: "2026-12-04T00:02:00.000Z",
          updatedAt: "2026-12-04T00:02:00.000Z",
        });
        expect(createdRun.status).toBe("running");

        const runningRuns = yield* store.listRunningRuns();
        expect(runningRuns.map((r) => r.runId)).toEqual(["run_1"]);

        const updatedRun = yield* store.updateRun({
          runId: "run_1",
          stepCount: 3,
          continuationCount: 1,
          updatedAt: "2026-12-04T00:03:00.000Z",
        });
        expect(updatedRun.stepCount).toBe(3);
        expect(updatedRun.continuationCount).toBe(1);

        const fetched = yield* store.getRun("run_1");
        expect(Option.isSome(fetched)).toBe(true);
        if (Option.isSome(fetched)) {
          expect(fetched.value.stepCount).toBe(3);
        }

        const missing = yield* store.getRun("run_missing");
        expect(Option.isNone(missing)).toBe(true);

        const ev1 = yield* store.appendEvent({
          runId: "run_1",
          workspaceId: "ws_root_1",
          eventType: "human_message",
          sideEffect: false,
          toolCallId: null,
          payloadJson: JSON.stringify({ text: "implement phase 3" }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:02:01.000Z",
        });
        const ev2 = yield* store.appendEvent({
          runId: "run_1",
          workspaceId: "ws_root_1",
          eventType: "tool_started",
          sideEffect: true,
          toolCallId: "call_write_1",
          payloadJson: JSON.stringify({ tool: "write" }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:02:02.000Z",
        });
        const ev3 = yield* store.appendEvent({
          runId: "run_1",
          workspaceId: "ws_root_1",
          eventType: "tool_finished",
          sideEffect: true,
          toolCallId: "call_write_1",
          payloadJson: JSON.stringify({ ok: true }),
          safeDiagnostic: null,
          occurredAt: "2026-12-04T00:02:03.000Z",
        });

        expect(ev1.seq).toBeLessThan(ev2.seq);
        expect(ev2.seq).toBeLessThan(ev3.seq);
        expect(ev2.sideEffect).toBe(true);

        const events = yield* store.listRunEvents("run_1");
        expect(events.map((e) => e.seq)).toEqual([ev1.seq, ev2.seq, ev3.seq]);
        expect(events.map((e) => e.eventType)).toEqual([
          "human_message",
          "tool_started",
          "tool_finished",
        ]);

        const attention = yield* store.raiseAttention({
          attentionId: "att_1",
          workspaceId: "ws_root_1",
          runId: "run_1",
          workId: "wrk_1",
          kind: "ProviderUnavailable",
          reason: "HTTP 503",
          safeDiagnostic: "HTTP 503 · ProviderUnavailable",
          status: "open",
          createdAt: "2026-12-04T00:04:00.000Z",
          resolvedAt: null,
        });
        expect(attention.status).toBe("open");

        const openBefore = yield* store.listOpenAttentions("ws_root_1");
        expect(openBefore).toHaveLength(1);
        expect(openBefore[0]?.attentionId).toBe("att_1");

        const resolved = yield* store.resolveAttention({
          attentionId: "att_1",
          status: "resolved",
          resolvedAt: "2026-12-04T00:05:00.000Z",
        });
        expect(Option.isSome(resolved)).toBe(true);
        if (Option.isSome(resolved)) {
          expect(resolved.value.status).toBe("resolved");
          expect(resolved.value.resolvedAt).toBe("2026-12-04T00:05:00.000Z");
        }

        const secondResolve = yield* store.resolveAttention({
          attentionId: "att_1",
          status: "dismissed",
          resolvedAt: "2026-12-04T00:06:00.000Z",
        });
        expect(Option.isNone(secondResolve)).toBe(true);

        const openAfter = yield* store.listOpenAttentions();
        expect(openAfter).toHaveLength(0);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
