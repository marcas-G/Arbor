import {
  Actor,
  CommandId,
  ExecutionId,
  type OutcomeUnknownDispositionRecord,
  Principal,
  ProjectId,
  parse,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it, vi } from "vitest";
import { makeResolveOutcomeUnknownActionHandler } from "../src/commands/resolve-outcome-unknown.js";

const projectId = parse(ProjectId)("prj_01950000-0000-7000-8000-000000000011");
const workspaceId = parse(WorkspaceId)(
  "ws_01950000-0000-7000-8000-000000000011",
);
const workId = parse(WorkId)("wrk_01950000-0000-7000-8000-000000000011");
const executionId = parse(ExecutionId)(
  "exe_01950000-0000-7000-8000-000000000011",
);
const humanPrincipal = parse(Principal)("user:local");
const humanActor = parse(Actor)("user:local");

const makeFixture = (invocationRefs: ReadonlyArray<string>) => {
  const dispositions: OutcomeUnknownDispositionRecord[] = [];
  let workLifecycle: "Open" | "Cancelled" | "Completed" = "Open";
  const cancelIfRevision = vi.fn(() => {
    workLifecycle = "Cancelled";
    return Effect.void;
  });
  const handler = makeResolveOutcomeUnknownActionHandler({
    works: {
      findById: () =>
        Effect.succeed(
          Option.some({
            workId,
            projectId,
            workspaceId,
            lifecycle: workLifecycle,
            revision: parse(WorkRevision)(2),
          } as never),
        ),
      cancelIfRevision,
    },
    executions: {
      findById: () =>
        Effect.succeed(
          Option.some({
            executionId,
            projectId,
            workspaceId,
            state: {
              status: "Settled",
              settlement: {
                _tag: "OutcomeUnknown",
                reconciliation: {
                  _tag: "ReconciliationRequired",
                  invocationRefs,
                },
              },
            },
          } as never),
        ),
    },
    dispositions: {
      record: (rec) => {
        dispositions.push(rec);
        return Effect.succeed(rec);
      },
      findByExecution: () => Effect.succeed(dispositions),
    },
    clock: { now: () => Effect.succeed("2026-12-01T00:00:00.000Z") },
  });

  const run = (
    cmdSuffix: string,
    actionId: string,
    disposition: "MarkCompleted" | "Abandon" | "ReExecute",
  ) => {
    const commandId = parse(CommandId)(
      `cmd_01950000-0000-7000-8000-0000000000${cmdSuffix}`,
    );
    return Effect.runPromise(
      handler.execute(
        {
          commandType: "ResolveOutcomeUnknownAction",
          commandId,
          projectId,
          actor: humanActor,
          issuedAt: "2026-12-01T00:00:00.000Z",
          payload: {
            workId,
            executionId,
            actionId,
            disposition,
            note: `resolved:${disposition}`,
          },
        },
        { _tag: "External", principal: humanPrincipal },
        undefined,
      ) as never,
    ) as Promise<{
      ok: boolean;
      error?: { _tag: string; reason?: string };
      value?: {
        events?: ReadonlyArray<{
          eventType: string;
          payload: Record<string, unknown>;
        }>;
        result?: Record<string, unknown>;
      };
    }>;
  };

  return {
    run,
    dispositions,
    cancelIfRevision,
    getLifecycle: () => workLifecycle,
  };
};

describe("ResolveOutcomeUnknownAction (BE-P0-11)", () => {
  it("rejects actionId not present in execution reconciliation invocationRefs", async () => {
    const f = makeFixture(["tin_1", "tin_2"]);
    const res = await f.run("01", "tin_unknown", "ReExecute");
    expect(res.ok).toBe(false);
    expect(res.error?._tag).toBe("AuthorityDenied");
    expect(f.dispositions).toHaveLength(0);
  });

  it("cancels the Open Work durably and emits WorkCancelled on Abandon", async () => {
    const f = makeFixture(["tin_1"]);
    const res = await f.run("02", "tin_1", "Abandon");
    expect(res.ok).toBe(true);
    expect(f.cancelIfRevision).toHaveBeenCalledWith(
      workId,
      parse(WorkRevision)(2),
    );
    expect(f.getLifecycle()).toBe("Cancelled");
    expect(res.value?.events?.map((e) => e.eventType)).toEqual([
      "OutcomeUnknownResolved",
      "WorkCancelled",
    ]);
  });

  it("tracks remainingUnresolvedActionIds across multiple actions for MarkCompleted and ReExecute", async () => {
    const f = makeFixture(["tin_1", "tin_2"]);
    const first = await f.run("03", "tin_1", "MarkCompleted");
    expect(first.ok).toBe(true);
    expect(first.value?.events?.[0]?.payload).toMatchObject({
      actionId: "tin_1",
      disposition: "MarkCompleted",
      remainingUnresolvedActionIds: ["tin_2"],
      allActionsResolved: false,
      workCancelled: false,
    });

    // Rejects conflicting disposition for already-resolved action
    const conflict = await f.run("04", "tin_1", "ReExecute");
    expect(conflict.ok).toBe(false);
    expect(conflict.error?._tag).toBe("AuthorityDenied");

    // Resolving the second action marks allActionsResolved: true
    const second = await f.run("05", "tin_2", "ReExecute");
    expect(second.ok).toBe(true);
    expect(second.value?.events?.[0]?.payload).toMatchObject({
      actionId: "tin_2",
      disposition: "ReExecute",
      remainingUnresolvedActionIds: [],
      allActionsResolved: true,
      workCancelled: false,
    });
  });
});
