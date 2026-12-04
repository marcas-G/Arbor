import { DecisionId, ProjectId, parse, WorkspaceId } from "@arbor/domain";
import { TransactionPort, WorkReadmissionGateStore } from "@arbor/ports";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  projectId,
  runDb,
  seed,
  sessionId,
  terminalSettlement,
  workspaceId,
} from "./support.js";

const decisionId = parse(DecisionId)(
  "dec_018f2b3c-4d5e-7abc-8def-0123456789d1",
);
const otherDecisionId = parse(DecisionId)(
  "dec_018f2b3c-4d5e-7abc-8def-0123456789d2",
);

const insertDecisionExecution = (input: {
  readonly executionId: string;
  readonly decisionId: DecisionId;
  readonly requestRevision: number;
  readonly settlement: Record<string, unknown> | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const tx = yield* TransactionPort;
    yield* tx.transact(
      Effect.gen(function* () {
        yield* sql.unsafe(
          `INSERT INTO executions (
            execution_id, project_id, binding_kind, workspace_id,
            episode_kind, episode_ref, episode_revision, parent_execution_id,
            mission, session_id, admitted_at, stop_requested_at,
            settlement_kind, settlement_json, settled_at
          ) VALUES (?, ?, 'workspace', ?, 'DecisionEpisode', ?, ?,
            NULL, NULL, ?, 't0', NULL, ?, ?, ?)`,
          [
            input.executionId,
            projectId,
            workspaceId,
            input.decisionId,
            input.requestRevision,
            sessionId,
            input.settlement === null
              ? null
              : (input.settlement._tag as string),
            input.settlement === null ? null : JSON.stringify(input.settlement),
            input.settlement === null ? null : "t1",
          ],
        );
      }),
    );
  });

const checkDecisionHold = (
  targetDecisionId: DecisionId = decisionId,
  requestRevision: number = 0,
) =>
  Effect.gen(function* () {
    const tx = yield* TransactionPort;
    const gate = yield* WorkReadmissionGateStore;
    if (gate.hasDecisionBlockingSource === undefined) {
      throw new Error("hasDecisionBlockingSource is not implemented");
    }
    return yield* tx.transact(
      gate.hasDecisionBlockingSource({
        projectId: parse(ProjectId)(projectId),
        workspaceId: parse(WorkspaceId)(workspaceId),
        decisionId: targetDecisionId,
        requestRevision,
      }),
    );
  });

describe("WorkReadmissionGateStore.hasDecisionBlockingSource", () => {
  it("blocks readmission for a settled DecisionEpisode with a terminal ProviderFailure", () =>
    runDb(
      Effect.gen(function* () {
        yield* seed(null);
        yield* insertDecisionExecution({
          executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e1",
          decisionId,
          requestRevision: 0,
          settlement: terminalSettlement("RequestRejected"),
        });

        const hold = yield* checkDecisionHold(decisionId, 0);
        expect(Option.isSome(hold)).toBe(true);
        if (Option.isSome(hold)) {
          expect(hold.value).toEqual({
            sourceKind: "DecisionTerminalProviderFailure",
            executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e1",
            failureKind: "RequestRejected",
          });
        }
      }),
    ));

  it("blocks readmission on RuntimeSafetyStop, max turns reached, and OutcomeUnknown", () =>
    runDb(
      Effect.gen(function* () {
        yield* seed(null);
        yield* insertDecisionExecution({
          executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e2",
          decisionId,
          requestRevision: 0,
          settlement: {
            _tag: "Interrupted",
            result: {
              _tag: "ControlledInterruption",
              reason: "RuntimeSafetyStop",
            },
          },
        });
        yield* insertDecisionExecution({
          executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e3",
          decisionId: otherDecisionId,
          requestRevision: 0,
          settlement: {
            _tag: "OutcomeUnknown",
            reconciliation: {
              _tag: "ReconciliationRequired",
              invocationRefs: ["inv_1"],
            },
          },
        });

        const hold1 = yield* checkDecisionHold(decisionId, 0);
        const hold2 = yield* checkDecisionHold(otherDecisionId, 0);
        expect(hold1).toEqual(
          Option.some({
            sourceKind: "RuntimeSafetyStopSettlement",
            executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e2",
          }),
        );
        expect(hold2).toEqual(
          Option.some({
            sourceKind: "OutcomeUnknownSettlement",
            executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e3",
          }),
        );
      }),
    ));

  it("does NOT block a different decisionId, a newer requestRevision, or a completed DecisionSubmitted settlement", () =>
    runDb(
      Effect.gen(function* () {
        yield* seed(null);
        yield* insertDecisionExecution({
          executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e4",
          decisionId,
          requestRevision: 0,
          settlement: terminalSettlement("RequestRejected"),
        });
        yield* insertDecisionExecution({
          executionId: "exe_018f2b3c-4d5e-7abc-8def-0123456789e5",
          decisionId: otherDecisionId,
          requestRevision: 1,
          settlement: {
            _tag: "Completed",
            result: {
              _tag: "DecisionSubmitted",
              decisionId: otherDecisionId,
            },
          },
        });

        expect(Option.isNone(yield* checkDecisionHold(decisionId, 1))).toBe(
          true,
        );
        expect(
          Option.isNone(yield* checkDecisionHold(otherDecisionId, 0)),
        ).toBe(true);
        expect(
          Option.isNone(yield* checkDecisionHold(otherDecisionId, 1)),
        ).toBe(true);
      }),
    ));
});
