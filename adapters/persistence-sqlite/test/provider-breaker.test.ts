import { ExecutionId, parse } from "@arbor/domain";
import { ProviderDeploymentBreaker, TransactionPort } from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect } from "vitest";
import {
  layer,
  ProviderDeploymentBreakerLive,
  runMigrations,
  TransactionPortLive,
  V21_MIGRATIONS,
} from "../src/index.js";

const firstExecution = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a1",
);
const secondExecution = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789a2",
);

describe("provider deployment breaker", () => {
  it.effect(
    "opens after systemic failures, admits one half-open probe, then closes on success",
    () =>
      Effect.gen(function* () {
        const base = layer({ filename: ":memory:" });
        const txLayer = Layer.provide(TransactionPortLive, base);
        const app = Layer.mergeAll(
          Layer.provide(ProviderDeploymentBreakerLive, base),
          txLayer,
          base,
        );
        const program = Effect.gen(function* () {
          yield* runMigrations(V21_MIGRATIONS);
          const breaker = yield* ProviderDeploymentBreaker;
          const tx = yield* TransactionPort;
          for (const second of [1, 2, 3]) {
            yield* tx.transact(
              breaker.recordFailure({
                bindingFingerprint: "binding-a",
                configurationRevision: "config-1",
                failureClass: "TransientProviderUnavailable",
                now: `2026-10-01T00:00:0${String(second)}.000Z`,
              }),
            );
          }
          const denied = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-a",
              configurationRevision: "config-1",
              executionId: firstExecution,
              now: "2026-10-01T00:00:30.000Z",
            }),
          );
          const probe = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-a",
              configurationRevision: "config-1",
              executionId: firstExecution,
              now: "2026-10-01T00:01:03.000Z",
            }),
          );
          const secondDenied = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-a",
              configurationRevision: "config-1",
              executionId: secondExecution,
              now: "2026-10-01T00:01:03.000Z",
            }),
          );
          yield* tx.transact(
            breaker.recordSuccess({
              bindingFingerprint: "binding-a",
              configurationRevision: "config-1",
              now: "2026-10-01T00:01:04.000Z",
            }),
          );
          const admitted = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-a",
              configurationRevision: "config-1",
              executionId: secondExecution,
              now: "2026-10-01T00:01:05.000Z",
            }),
          );
          return { denied, probe, secondDenied, admitted };
        });

        const result = yield* Effect.provide(program, app);
        expect(result.denied).toMatchObject({
          _tag: "Denied",
          failureClass: "TransientProviderUnavailable",
          retryAt: "2026-10-01T00:01:03.000Z",
        });
        expect(result.probe).toEqual({ _tag: "Admitted", probe: true });
        expect(result.secondDenied._tag).toBe("Denied");
        expect(result.admitted).toEqual({ _tag: "Admitted", probe: false });
      }),
  );

  it.effect(
    "reclaims an orphaned HalfOpen probe slot when the owning execution settled (e.g. Interrupted on restart) or exceeded probe TTL",
    () =>
      Effect.gen(function* () {
        const base = layer({ filename: ":memory:" });
        const txLayer = Layer.provide(TransactionPortLive, base);
        const app = Layer.mergeAll(
          Layer.provide(ProviderDeploymentBreakerLive, base),
          txLayer,
          base,
        );
        const program = Effect.gen(function* () {
          yield* runMigrations(V21_MIGRATIONS);
          const sql = yield* SqlClient;
          yield* sql.unsafe("PRAGMA foreign_keys = OFF");
          const breaker = yield* ProviderDeploymentBreaker;
          const tx = yield* TransactionPort;

          for (const second of [1, 2, 3]) {
            yield* tx.transact(
              breaker.recordFailure({
                bindingFingerprint: "binding-restart",
                configurationRevision: "config-1",
                failureClass: "TransientProviderUnavailable",
                now: `2026-10-01T00:00:0${String(second)}.000Z`,
              }),
            );
          }

          // First execution acquires HalfOpen probe while still Active (settled_at NULL)
          yield* sql.unsafe(
            `INSERT INTO executions (
               execution_id, project_id, binding_kind, workspace_id,
               focus_kind, session_id, admitted_at
             ) VALUES (?, 'prj_1', 'workspace', 'ws_1', 'coordination', 'ses_1', ?)`,
            [firstExecution, "2026-10-01T00:01:04.000Z"],
          );
          const firstProbe = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-restart",
              configurationRevision: "config-1",
              executionId: firstExecution,
              now: "2026-10-01T00:01:05.000Z",
            }),
          );
          const deniedWhileActive = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-restart",
              configurationRevision: "config-1",
              executionId: secondExecution,
              now: "2026-10-01T00:01:06.000Z",
            }),
          );

          // Daemon restarts: first execution settles as Interrupted (settled_at non-null) without closing breaker
          yield* sql.unsafe(
            `UPDATE executions
             SET settlement_kind = 'Interrupted',
                 settlement_json = '{"_tag":"Interrupted"}',
                 settled_at = ?
             WHERE execution_id = ?`,
            ["2026-10-01T00:01:10.000Z", firstExecution],
          );
          const reclaimedAfterRestart = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-restart",
              configurationRevision: "config-1",
              executionId: secondExecution,
              now: "2026-10-01T00:01:12.000Z",
            }),
          );

          // Also verify stale TTL reclaim even if second execution never inserted a settled_at row
          const reclaimedAfterStaleTtl = yield* tx.transact(
            breaker.admit({
              bindingFingerprint: "binding-restart",
              configurationRevision: "config-1",
              executionId: firstExecution,
              now: "2026-10-01T00:20:00.000Z",
            }),
          );

          return {
            firstProbe,
            deniedWhileActive,
            reclaimedAfterRestart,
            reclaimedAfterStaleTtl,
          };
        });

        const result = yield* Effect.provide(program, app);
        expect(result.firstProbe).toEqual({ _tag: "Admitted", probe: true });
        expect(result.deniedWhileActive._tag).toBe("Denied");
        expect(result.reclaimedAfterRestart).toEqual({
          _tag: "Admitted",
          probe: true,
        });
        expect(result.reclaimedAfterStaleTtl).toEqual({
          _tag: "Admitted",
          probe: true,
        });
      }),
  );
});
