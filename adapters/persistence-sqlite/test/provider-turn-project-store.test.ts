import {
  ExecutionId,
  ProjectId,
  ProviderTurnId,
  parse,
  providerTurnInferenceId,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import { ProviderTurnStore, TransactionPort } from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  layer,
  listAttemptUsageByProject,
  ProviderTurnStoreLive,
  runMigrations,
  summarizeAttemptUsageByProject,
  TransactionPortLive,
  V17_MIGRATIONS,
} from "../src/index.js";
import { providerTurnIdBatches } from "../src/provider-turn-project-store.js";
import { seedWorkspaceGraph } from "./support/seed-workspace.js";

describe("ProviderTurn project recovery query batching", () => {
  it("keeps every SQLite IN query below the fixed parameter batch size", () => {
    const executionId = parse(ExecutionId)(
      "exe_019fffff-ffff-7000-8000-00000000a303",
    );
    const ids = Array.from({ length: 1_201 }, (_, index) =>
      providerTurnInferenceId(executionId, index),
    );
    const batches = providerTurnIdBatches(ids);

    expect(batches.map((batch) => batch.length)).toEqual([500, 500, 201]);
    expect(batches.flat()).toEqual(ids);
  });

  it("persists and queries usage across retried, timed-out, cancelled, and in-progress attempts (R2.4c)", async () => {
    const projectId = parse(ProjectId)(
      "prj_01950000-0000-7000-8000-00000000b101",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_01950000-0000-7000-8000-00000000b102",
    );
    const sessionId = parse(SessionId)(
      "ses_01950000-0000-7000-8000-00000000b103",
    );
    const executionId = parse(ExecutionId)(
      "exe_01950000-0000-7000-8000-00000000b104",
    );
    const turnRetried = parse(ProviderTurnId)(
      "ptn_01950000-0000-7000-8000-00000000b105",
    );
    const turnTimedOut = parse(ProviderTurnId)(
      "ptn_01950000-0000-7000-8000-00000000b106",
    );
    const turnCancelled = parse(ProviderTurnId)(
      "ptn_01950000-0000-7000-8000-00000000b107",
    );
    const turnInProgress = parse(ProviderTurnId)(
      "ptn_01950000-0000-7000-8000-00000000b108",
    );

    const base = layer({ filename: ":memory:" });
    const app = Layer.mergeAll(
      base,
      Layer.provide(TransactionPortLive, base),
      Layer.provide(ProviderTurnStoreLive, base),
    );

    const baseObservation = {
      responseStarted: true,
      canonicalEventEmitted: true,
      consumerVisibleOutput: false,
      toolCallProposed: false,
      continuationAvailable: false,
      externalEffectPossible: false,
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(V17_MIGRATIONS);
        const tx = yield* TransactionPort;
        const store = yield* ProviderTurnStore;
        const sql = yield* SqlClient;
        yield* seedWorkspaceGraph({
          projectId,
          workspaceId,
          sessionId,
        });
        yield* sql.unsafe(
          `INSERT INTO executions (
            execution_id, project_id, binding_kind, workspace_id,
            focus_kind, focus_work_id, parent_execution_id, mission,
            session_id, admitted_at, stop_requested_at,
            settlement_kind, settlement_json, settled_at
          ) VALUES (?, ?, 'workspace', ?, 'coordination', NULL, NULL, NULL, ?, '2026-12-06T00:00:00.000Z', NULL, NULL, NULL, NULL)`,
          [executionId, projectId, workspaceId, sessionId],
        );

        const makeUsagePrefix = (usage: {
          readonly inputTokens: number;
          readonly outputTokens: number;
          readonly cacheReadTokens?: number;
          readonly cacheWriteTokens?: number;
          readonly reasoningTokens?: number;
        }) =>
          JSON.stringify([
            { _tag: "TurnStarted", providerTurnId: turnRetried },
            { _tag: "UsageReported", ...usage },
          ]);

        yield* tx.transact(
          Effect.gen(function* () {
            for (const turnId of [
              turnRetried,
              turnTimedOut,
              turnCancelled,
              turnInProgress,
            ]) {
              yield* store.startTurn(
                {
                  providerTurnId: turnId,
                  executionId,
                  sessionId,
                  contextEpoch: 0 as never,
                  modelRef: "anthropic:claude-sonnet-4-5",
                  outputContractRef: "contract:v1",
                  manifestId: `man_${turnId}`,
                },
                "2026-12-06T00:00:00.000Z",
              );
            }

            // Turn 1: Attempt 0 retryable failure (100 in + 20 out + 10 cacheRead + 5 reasoning),
            // Attempt 1 succeeded (200 in + 40 out).
            yield* store.startAttempt(
              turnRetried,
              0,
              baseObservation,
              "2026-12-06T00:00:01.000Z",
            );
            yield* store.settleAttempt(
              turnRetried,
              0,
              {
                outcome: "RetryableFailure",
                providerErrorKind: "StreamInterrupted",
                taxonomyVersion: "phase1-v2",
                observation: baseObservation,
                canonicalEventPrefixJson: makeUsagePrefix({
                  inputTokens: 100,
                  outputTokens: 20,
                  cacheReadTokens: 10,
                  reasoningTokens: 5,
                }),
                deliveredPosition: 0,
              },
              "2026-12-06T00:00:02.000Z",
            );
            yield* store.startAttempt(
              turnRetried,
              1,
              baseObservation,
              "2026-12-06T00:00:03.000Z",
            );
            yield* store.settleAttempt(
              turnRetried,
              1,
              {
                outcome: "Success",
                taxonomyVersion: "phase1-v2",
                observation: baseObservation,
                canonicalEventPrefixJson: makeUsagePrefix({
                  inputTokens: 200,
                  outputTokens: 40,
                }),
                deliveredPosition: 2,
              },
              "2026-12-06T00:00:04.000Z",
            );
            yield* store.settleTurn(
              turnRetried,
              "Stop",
              JSON.stringify({
                inputTokens: 200,
                outputTokens: 40,
                reasoningTokens: null,
                cacheReadTokens: null,
                cacheWriteTokens: null,
              }),
              "2026-12-06T00:00:04.000Z",
            );

            // Turn 2: TimedOut after partial usage, settled with "{}" by runtime.
            yield* store.startAttempt(
              turnTimedOut,
              0,
              baseObservation,
              "2026-12-06T00:01:00.000Z",
            );
            yield* store.settleAttempt(
              turnTimedOut,
              0,
              {
                outcome: "TimedOut",
                taxonomyVersion: "phase1-v2",
                observation: baseObservation,
                canonicalEventPrefixJson: makeUsagePrefix({
                  inputTokens: 50,
                  outputTokens: 15,
                  cacheWriteTokens: 8,
                }),
                deliveredPosition: 0,
              },
              "2026-12-06T00:01:05.000Z",
            );
            yield* store.settleTurn(
              turnTimedOut,
              "IdleTimeout",
              "{}",
              "2026-12-06T00:01:05.000Z",
            );

            // Turn 3: Cancelled after usage, settled via failTurn.
            yield* store.startAttempt(
              turnCancelled,
              0,
              baseObservation,
              "2026-12-06T00:02:00.000Z",
            );
            yield* store.settleAttempt(
              turnCancelled,
              0,
              {
                outcome: "Cancelled",
                providerErrorKind: "Cancelled",
                taxonomyVersion: "phase1-v2",
                observation: baseObservation,
                canonicalEventPrefixJson: makeUsagePrefix({
                  inputTokens: 30,
                  outputTokens: 7,
                }),
                deliveredPosition: 0,
              },
              "2026-12-06T00:02:02.000Z",
            );
            yield* store.failTurn(turnCancelled, "2026-12-06T00:02:02.000Z");

            // Turn 4: InProgress attempt with streamed usage observation.
            yield* store.startAttempt(
              turnInProgress,
              0,
              baseObservation,
              "2026-12-06T00:03:00.000Z",
            );
            yield* store.updateAttemptObservation(
              turnInProgress,
              0,
              baseObservation,
              makeUsagePrefix({
                inputTokens: 40,
                outputTokens: 12,
              }),
              0,
              null,
              "2026-12-06T00:03:01.000Z",
            );
          }),
        );

        const turnUsageRows = yield* tx.transact(
          store.listUsageByProject(projectId),
        );
        const attemptUsageRows = yield* listAttemptUsageByProject(
          sql,
          projectId,
        );
        const summary = yield* summarizeAttemptUsageByProject(sql, projectId);
        return { turnUsageRows, attemptUsageRows, summary };
      }).pipe(Effect.provide(app)),
    );

    expect(result.attemptUsageRows).toHaveLength(5);
    expect(result.summary.attemptCount).toBe(5);
    expect(result.summary.inputTokens).toBe(100 + 200 + 50 + 30 + 40);
    expect(result.summary.outputTokens).toBe(20 + 40 + 15 + 7 + 12);
    expect(result.summary.cacheReadTokens).toBe(10);
    expect(result.summary.cacheWriteTokens).toBe(8);
    expect(result.summary.reasoningTokens).toBe(5);
    expect(result.summary.totalTokens).toBe(420 + 94 + 10 + 8 + 5);
    expect(result.summary.byWorkspace.get(workspaceId)?.totalTokens).toBe(537);
    expect(
      result.summary.byModel.get("anthropic:claude-sonnet-4-5")?.attemptCount,
    ).toBe(5);

    const settledTurnUsages = result.turnUsageRows
      .filter((r) => r.settledAt !== null)
      .map((r) => JSON.parse(r.usageJson ?? "{}") as Record<string, unknown>);
    expect(settledTurnUsages).toHaveLength(3);
    expect(settledTurnUsages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          inputTokens: 300,
          outputTokens: 60,
          cacheReadTokens: 10,
          reasoningTokens: 5,
        }),
        expect.objectContaining({
          inputTokens: 50,
          outputTokens: 15,
          cacheWriteTokens: 8,
        }),
        expect.objectContaining({
          inputTokens: 30,
          outputTokens: 7,
        }),
      ]),
    );
  });
});
