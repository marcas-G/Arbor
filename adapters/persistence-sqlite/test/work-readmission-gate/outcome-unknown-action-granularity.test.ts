import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  executionId,
  projectId,
  query,
  runDb,
  seed,
  workId,
  workspaceId,
} from "./support.js";

describe("WorkReadmissionGateStore OutcomeUnknown per-action granularity (BE-P0-11)", () => {
  it("keeps execution blocked when only 1 of 2 OutcomeUnknown invocations is resolved, and unblocks only after all are resolved with non-Abandon dispositions", () =>
    runDb(
      Effect.gen(function* () {
        yield* seed({
          _tag: "OutcomeUnknown",
          reconciliation: {
            _tag: "ReconciliationRequired",
            invocationRefs: ["tin_action_1", "tin_action_2"],
          },
        });
        const sql = yield* SqlClient;

        // Initially blocked
        expect(yield* query()).toEqual(
          Option.some({
            sourceKind: "OutcomeUnknownSettlement",
            executionId,
          }),
        );

        // Resolve only tin_action_1 — execution MUST stay blocked
        yield* sql.unsafe(
          `INSERT INTO outcome_unknown_dispositions (
             disposition_id, project_id, workspace_id, work_id,
             execution_id, action_id, disposition, note, decided_at,
             decided_by, command_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          [
            "oud_1",
            projectId,
            workspaceId,
            workId,
            executionId,
            "tin_action_1",
            "MarkCompleted",
            "2026-12-01T00:01:00.000Z",
            "human:local",
            "cmd_01950000-0000-7000-8000-000000000021",
          ],
        );

        expect(yield* query()).toEqual(
          Option.some({
            sourceKind: "OutcomeUnknownSettlement",
            executionId,
          }),
        );

        // Resolve tin_action_2 with ReExecute — now all invocations are resolved
        yield* sql.unsafe(
          `INSERT INTO outcome_unknown_dispositions (
             disposition_id, project_id, workspace_id, work_id,
             execution_id, action_id, disposition, note, decided_at,
             decided_by, command_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          [
            "oud_2",
            projectId,
            workspaceId,
            workId,
            executionId,
            "tin_action_2",
            "ReExecute",
            "2026-12-01T00:02:00.000Z",
            "human:local",
            "cmd_01950000-0000-7000-8000-000000000022",
          ],
        );

        expect(Option.isNone(yield* query())).toBe(true);
      }),
    ));

  it("never unblocks readmission when an OutcomeUnknown action is resolved as Abandon", () =>
    runDb(
      Effect.gen(function* () {
        yield* seed({
          _tag: "OutcomeUnknown",
          reconciliation: {
            _tag: "ReconciliationRequired",
            invocationRefs: ["tin_action_abandon"],
          },
        });
        const sql = yield* SqlClient;

        yield* sql.unsafe(
          `INSERT INTO outcome_unknown_dispositions (
             disposition_id, project_id, workspace_id, work_id,
             execution_id, action_id, disposition, note, decided_at,
             decided_by, command_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          [
            "oud_abandon",
            projectId,
            workspaceId,
            workId,
            executionId,
            "tin_action_abandon",
            "Abandon",
            "2026-12-01T00:03:00.000Z",
            "human:local",
            "cmd_01950000-0000-7000-8000-000000000023",
          ],
        );

        expect(yield* query()).toEqual(
          Option.some({
            sourceKind: "OutcomeUnknownSettlement",
            executionId,
          }),
        );
      }),
    ));
});
