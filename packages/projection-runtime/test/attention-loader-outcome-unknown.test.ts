import {
  Actor,
  type DecisionId,
  EventId,
  EventSequence,
  ExecutionId,
  type MessageId,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { Cause, Effect, Exit, Option } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AttentionReadDeps,
  type AttentionSourceExecutionBinding,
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

interface OutcomeUnknownTestOptions {
  readonly resolved?: boolean;
  readonly workRevision?: number;
  readonly binding?: Partial<AttentionSourceExecutionBinding>;
}

const makeDeps = (
  options: boolean | OutcomeUnknownTestOptions = false,
): AttentionReadDeps => {
  const opts: OutcomeUnknownTestOptions =
    typeof options === "boolean" ? { resolved: options } : options;
  const resolved = opts.resolved ?? false;
  const workRevision = opts.workRevision ?? 0;
  const binding: AttentionSourceExecutionBinding = {
    executionId,
    bindingKind: "workspace",
    projectId,
    workspaceId,
    episodeJson: JSON.stringify({
      _tag: "WorkEpisode",
      workId,
      targetWorkRevision: workRevision,
    }),
    workId,
    workProjectId: projectId,
    workWorkspaceId: workspaceId,
    workRevision,
    ...opts.binding,
  };
  return {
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
          revision: workRevision as never,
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
    listAttentionSourceExecutionBindings: () => Effect.succeed([binding]),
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
                  workId: binding.workId,
                  executionId,
                  actionId: "tin_1",
                  disposition: "ReExecute",
                  note: null,
                },
              },
            ]
          : []),
      ]),
  };
};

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

  it("projects ReconciliationEscalated for an execution_bound Verifier execution and clears it when OutcomeUnknownResolved exists", async () => {
    const verifierBinding: Partial<AttentionSourceExecutionBinding> = {
      bindingKind: "execution_bound",
      episodeJson: JSON.stringify({
        _tag: "ExecutionBoundEpisode",
        executionId,
      }),
      workId: null,
      workProjectId: null,
      workWorkspaceId: null,
      workRevision: null,
    };

    const unresolvedRows = await Effect.runPromise(
      deriveProjectAttention(
        projectId,
        makeDeps({ resolved: false, binding: verifierBinding }),
      ),
    );
    expect(unresolvedRows).toContainEqual(
      expect.objectContaining({
        source: "ReconciliationEscalated",
        severity: "ActionRequired",
        targetWorkspaceId: workspaceId,
      }),
    );

    const resolvedRows = await Effect.runPromise(
      deriveProjectAttention(
        projectId,
        makeDeps({ resolved: true, binding: verifierBinding }),
      ),
    );
    expect(
      resolvedRows.some((row) => row.source === "ReconciliationEscalated"),
    ).toBe(false);
  });

  it.each([
    [
      "tampered executionId",
      { _tag: "ExecutionBoundEpisode", executionId: `${executionId}-tampered` },
    ],
    [
      "unexpected extra key",
      { _tag: "ExecutionBoundEpisode", executionId, workId },
    ],
    [
      "non-ExecutionBound episode tag",
      { _tag: "WorkEpisode", workId, targetWorkRevision: 0 },
    ],
  ] as const)(
    "fails closed with EpisodeMalformed for execution_bound ReconciliationEscalated with %s",
    async (_label, episode) => {
      const exit = await Effect.runPromiseExit(
        deriveProjectAttention(
          projectId,
          makeDeps({
            binding: {
              bindingKind: "execution_bound",
              episodeJson: JSON.stringify(episode),
              workId: null,
              workProjectId: null,
              workWorkspaceId: null,
              workRevision: null,
            },
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "ProjectionIntegrityFailure",
          sourceKind: "ReconciliationEscalated",
          reasonCode: "EpisodeMalformed",
          executionId,
        });
      }
    },
  );

  it("fails closed with WorkScopeMismatch for execution_bound ReconciliationEscalated with stray Work columns", async () => {
    const exit = await Effect.runPromiseExit(
      deriveProjectAttention(
        projectId,
        makeDeps({
          binding: {
            bindingKind: "execution_bound",
            episodeJson: JSON.stringify({
              _tag: "ExecutionBoundEpisode",
              executionId,
            }),
            workId,
            workProjectId: projectId,
            workWorkspaceId: workspaceId,
            workRevision: 0,
          },
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "ProjectionIntegrityFailure",
        sourceKind: "ReconciliationEscalated",
        reasonCode: "WorkScopeMismatch",
        executionId,
      });
    }
  });

  it("fails closed with EpisodeVersionUnsupported for workspace-bound ExecutionBoundEpisode ReconciliationEscalated", async () => {
    const exit = await Effect.runPromiseExit(
      deriveProjectAttention(
        projectId,
        makeDeps({
          binding: {
            bindingKind: "workspace",
            episodeJson: JSON.stringify({
              _tag: "ExecutionBoundEpisode",
              executionId,
            }),
            workId: null,
            workProjectId: null,
            workWorkspaceId: null,
            workRevision: null,
          },
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "ProjectionIntegrityFailure",
        sourceKind: "ReconciliationEscalated",
        reasonCode: "EpisodeVersionUnsupported",
        executionId,
      });
    }
  });

  it.each([
    {
      _tag: "ConversationResponseEpisode" as const,
      messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789e7" as MessageId,
      responseJobRevision: 1,
    },
    {
      _tag: "InboxEpisode" as const,
      entryKey: "inbox:reconciliation-test",
      inputKind: "Governance",
    },
    {
      _tag: "DecisionEpisode" as const,
      decisionId: "dec_018f2b3c-4d5e-7abc-8def-0123456789e8" as DecisionId,
      decisionKind: "SelectCurrentWork" as const,
      requestRevision: 2,
    },
  ])(
    "projects ReconciliationEscalated cleanly for workspace-scoped %s with unbound Work columns",
    async (episode) => {
      const rows = await Effect.runPromise(
        deriveProjectAttention(
          projectId,
          makeDeps({
            binding: {
              bindingKind: "workspace",
              episodeJson: JSON.stringify(episode),
              workId: null,
              workProjectId: null,
              workWorkspaceId: null,
              workRevision: null,
            },
          }),
        ),
      );
      expect(rows).toContainEqual(
        expect.objectContaining({
          source: "ReconciliationEscalated",
          severity: "ActionRequired",
          targetWorkspaceId: workspaceId,
        }),
      );
    },
  );

  it("fails closed with WorkScopeMismatch for ConversationResponseEpisode ReconciliationEscalated with non-null Work columns", async () => {
    const exit = await Effect.runPromiseExit(
      deriveProjectAttention(
        projectId,
        makeDeps({
          binding: {
            bindingKind: "workspace",
            episodeJson: JSON.stringify({
              _tag: "ConversationResponseEpisode",
              messageId: "msg_018f2b3c-4d5e-7abc-8def-0123456789e7",
              responseJobRevision: 1,
            }),
            workId,
            workProjectId: projectId,
            workWorkspaceId: workspaceId,
            workRevision: 0,
          },
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "ProjectionIntegrityFailure",
        sourceKind: "ReconciliationEscalated",
        reasonCode: "WorkScopeMismatch",
        executionId,
      });
    }
  });

  it("still enforces exact current Work revision for WorkEpisode ReconciliationEscalated", async () => {
    const currentRows = await Effect.runPromise(
      deriveProjectAttention(
        projectId,
        makeDeps({
          workRevision: 2,
          binding: {
            episodeJson: JSON.stringify({
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 2,
            }),
            workRevision: 2,
          },
        }),
      ),
    );
    expect(
      currentRows.some((row) => row.source === "ReconciliationEscalated"),
    ).toBe(true);

    const staleRows = await Effect.runPromise(
      deriveProjectAttention(
        projectId,
        makeDeps({
          workRevision: 2,
          binding: {
            episodeJson: JSON.stringify({
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 1,
            }),
            workRevision: 2,
          },
        }),
      ),
    );
    expect(
      staleRows.some((row) => row.source === "ReconciliationEscalated"),
    ).toBe(false);

    const futureExit = await Effect.runPromiseExit(
      deriveProjectAttention(
        projectId,
        makeDeps({
          workRevision: 2,
          binding: {
            episodeJson: JSON.stringify({
              _tag: "WorkEpisode",
              workId,
              targetWorkRevision: 3,
            }),
            workRevision: 2,
          },
        }),
      ),
    );
    expect(Exit.isFailure(futureExit)).toBe(true);
    if (Exit.isFailure(futureExit)) {
      expect(Cause.squash(futureExit.cause)).toMatchObject({
        _tag: "ProjectionIntegrityFailure",
        sourceKind: "ReconciliationEscalated",
        reasonCode: "FutureWorkRevision",
        executionId,
        workId,
      });
    }
  });
});
