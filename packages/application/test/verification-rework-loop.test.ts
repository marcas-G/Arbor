import {
  EventId,
  Principal,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import { runVerificationConsumer } from "../src/verification-consumer.js";

const PROJECT = parse(ProjectId)("prj_00000000-0000-7000-8000-000000000001");
const WORKSPACE = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000001");
const WORK = parse(WorkId)("wrk_00000000-0000-7000-8000-000000000001");
const PRINCIPAL = parse(Principal)("runtime:system");

const makeFixture = (
  priorVerdicts: ReadonlyArray<"Open" | "Fail" | "Pass" | "Unknown">,
) => {
  const mission = {
    goal: "verify module behavior",
    criteria: [
      { criterionId: "c1", requirement: "all edge cases pass", required: true },
    ],
    riskRequirements: [],
  };
  const work = {
    workId: WORK,
    projectId: PROJECT,
    workspaceId: WORKSPACE,
    objective: "implement module",
    why: "test rework loop",
    constraints: [],
    completionExpectation: "tests pass",
    verificationMission: mission,
    revision: 1,
    lifecycle: "Open",
  };
  const history = priorVerdicts.map((statusOrVerdict, idx) => ({
    verificationId: `ver_00000000-0000-7000-8000-00000000001${idx}`,
    workId: WORK,
    targetWorkRevision: 1,
    missionSnapshot: mission,
    targetDeliverables: [],
    targetArtifactVersions: [],
    targetEnvironmentRevision: null,
    environmentSnapshotRef: null,
    evidenceRefs: [],
    verificationExecutionIds: [`exe_00000000-0000-7000-8000-00000000001${idx}`],
    summaryRef: statusOrVerdict === "Open" ? null : "blob:prior",
    state:
      statusOrVerdict === "Open"
        ? { status: "Open" as const }
        : {
            status: "Concluded" as const,
            verdict: statusOrVerdict,
            conclusionReason: undefined,
          },
  }));
  const startedPayloads: unknown[] = [];

  const deps = {
    works: {
      findById: () => Effect.succeed(Option.some(work as never)),
    } as never,
    workspaces: {
      findById: () =>
        Effect.succeed(Option.some({ workspaceId: WORKSPACE } as never)),
    } as never,
    verifications: {
      findById: (id: string) =>
        Effect.succeed(
          Option.fromNullishOr(
            history.find((entry) => entry.verificationId === id) as never,
          ),
        ),
      listByWork: () => Effect.succeed(history as never),
      findOpenByWorkRevision: (_wId: string, rev: number) =>
        Effect.succeed(
          Option.fromNullishOr(
            history.find(
              (entry) =>
                entry.targetWorkRevision === rev &&
                entry.state.status === "Open",
            ) as never,
          ),
        ),
    } as never,
    clock: {
      now: () => Effect.succeed("2026-12-03T09:00:00.000Z"),
    } as never,
    gateway: {
      execute: (envelope: {
        readonly payload: unknown;
        readonly commandId: string;
      }) => {
        startedPayloads.push(envelope.payload);
        return Effect.succeed({
          commandId: envelope.commandId,
          resolution: { _tag: "Committed" as const, result: {} },
        });
      },
    } as never,
  };

  return { deps, startedPayloads };
};

describe("Verification rework loop on same WorkRevision", () => {
  it("starts a fresh Verification when a new claim_completion arrives after a Fail verdict on the same WorkRevision", async () => {
    const { deps, startedPayloads } = makeFixture(["Fail"]);
    const records = await Effect.runPromise(
      runVerificationConsumer(
        [
          {
            eventId: parse(EventId)("evt_00000000-0000-7000-8000-000000000002"),
            eventType: "ExecutionSettled",
            occurredAt: "2026-12-03T09:00:00.000Z",
            payload: {
              workId: WORK,
              workRevision: 1,
              claimRef: "clm_second_attempt",
            },
          },
        ],
        deps,
        PROJECT,
        PRINCIPAL,
      ),
    );

    expect(records).toEqual(["StartVerification"]);
    expect(startedPayloads).toHaveLength(1);
  });

  it("still skips starting another Verification if a prior Verification on the same WorkRevision already concluded Pass", async () => {
    const { deps, startedPayloads } = makeFixture(["Fail", "Pass"]);
    const records = await Effect.runPromise(
      runVerificationConsumer(
        [
          {
            eventId: parse(EventId)("evt_00000000-0000-7000-8000-000000000003"),
            eventType: "ExecutionSettled",
            occurredAt: "2026-12-03T09:00:00.000Z",
            payload: {
              workId: WORK,
              workRevision: 1,
              claimRef: "clm_redundant_after_pass",
            },
          },
        ],
        deps,
        PROJECT,
        PRINCIPAL,
      ),
    );

    expect(records).toEqual([`skipped:VerificationAlreadyConcluded:${WORK}:1`]);
    expect(startedPayloads).toHaveLength(0);
  });
});
