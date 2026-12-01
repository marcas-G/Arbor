import {
  Actor,
  EventId,
  EventSequence,
  ExecutionId,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AttentionReadDeps,
  deriveProjectAttention,
} from "../src/attention-loader.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789e1");
const workspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-0123456789e2",
);
const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789e3");
const executionId = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789e4",
);
const actor = parse(Actor)("user:alice");

const makeDeps = (resolved: boolean): AttentionReadDeps => ({
  listWorkspacesByProject: () =>
    Effect.succeed([
      {
        workspaceId,
        projectId,
        parentWorkspaceId: null,
        name: "root",
        responsibilityDefinition: {} as never,
        responsibilityRevision: 0 as never,
        resourceBoundary: { addresses: [] } as never,
        resourceBoundaryRevision: 0 as never,
        agentBinding: {} as never,
        primarySessionId: "ses_1" as never,
        currentWorkId: workId,
        workspacePolicy: {} as never,
        workspacePolicyRevision: 0 as never,
        revision: 0 as never,
        lifecycle: "Active",
      },
    ]),
  listWorksByWorkspace: () =>
    Effect.succeed([
      {
        workId,
        projectId,
        workspaceId,
        objective: "obj",
        why: "why",
        constraints: [],
        completionExpectation: "done",
        verificationMission: {
          goal: "g",
          criteria: [],
          riskRequirements: [],
        },
        provenance: { predecessorWorkId: null, reason: "root" },
        lifecycle: "Open",
        revision: 0 as never,
      },
    ]),
  listUnsatisfiedDependencies: () => Effect.succeed([]),
  findDependency: () => Effect.succeed(Option.none()),
  listOpenVerifications: () => Effect.succeed([]),
  listExecutionSettlementFacts: () =>
    Effect.succeed([
      {
        executionId,
        workspaceId,
        settlementKind: "OutcomeUnknown",
        settlement: {
          _tag: "OutcomeUnknown",
          reconciliation: {
            _tag: "ReconciliationRequired",
            invocationRefs: ["tin_1"],
          },
        },
        settledAt: "2026-11-29T00:01:00.000Z",
      },
    ]),
  listAttentionSourceExecutionBindings: () =>
    Effect.succeed([
      {
        executionId,
        bindingKind: "workspace",
        projectId,
        workspaceId,
        episodeJson: JSON.stringify({
          _tag: "WorkEpisode",
          workId,
          targetWorkRevision: 0,
        }),
        workId,
        workProjectId: projectId,
        workWorkspaceId: workspaceId,
        workRevision: 0,
      },
    ]),
  readEvents: () =>
    Effect.succeed([
      {
        eventId: parse(EventId)("evt_018f2b3c-4d5e-7abc-8def-0123456789e5"),
        projectId,
        sequence: parse(EventSequence)(1),
        eventType: "ReconciliationEscalated",
        eventVersion: 1,
        occurredAt: "2026-11-29T00:01:00.000Z",
        aggregateRef: executionId,
        actor,
        payload: {
          executionId,
          invocationRefsFingerprint: "tin_1",
          refs: ["tin_1"],
        },
      },
      ...(resolved
        ? [
            {
              eventId: parse(EventId)(
                "evt_018f2b3c-4d5e-7abc-8def-0123456789e6",
              ),
              projectId,
              sequence: parse(EventSequence)(2),
              eventType: "OutcomeUnknownResolved" as const,
              eventVersion: 1,
              occurredAt: "2026-11-29T00:02:00.000Z",
              aggregateRef: executionId,
              actor,
              payload: {
                dispositionId: "oud_1",
                workId,
                executionId,
                actionId: "tin_1",
                disposition: "ReExecute",
                note: null,
              },
            },
          ]
        : []),
    ]),
});

describe("OutcomeUnknown Attention clearing", () => {
  it("projects ReconciliationEscalated while unresolved and clears it once OutcomeUnknownResolved exists", async () => {
    const unresolvedRows = await Effect.runPromise(
      deriveProjectAttention(projectId, makeDeps(false)),
    );
    expect(
      unresolvedRows.some((row) => row.source === "ReconciliationEscalated"),
    ).toBe(true);

    const resolvedRows = await Effect.runPromise(
      deriveProjectAttention(projectId, makeDeps(true)),
    );
    expect(
      resolvedRows.some((row) => row.source === "ReconciliationEscalated"),
    ).toBe(false);
  });
});
