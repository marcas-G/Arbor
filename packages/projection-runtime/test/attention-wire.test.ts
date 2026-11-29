import type { ProjectId, WorkId, WorkspaceId } from "@arbor/domain";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  type AttentionReadDeps,
  deriveProjectAttention,
  makeProjectionQueryService,
} from "../src/index.js";

const PROJECT_ID = "prj_00000000-0000-7000-8000-000000000001" as ProjectId;
const WORKSPACE_ID = "ws_00000000-0000-7000-8000-000000000001" as WorkspaceId;
const CONSUMER_WORKSPACE_ID =
  "ws_00000000-0000-7000-8000-000000000002" as WorkspaceId;
const WORK_ID = "wrk_00000000-0000-7000-8000-000000000001" as WorkId;
const CONSUMER_WORK_ID = "wrk_00000000-0000-7000-8000-000000000002" as WorkId;

const baseAttentionDeps = (
  overrides: Partial<AttentionReadDeps> = {},
): AttentionReadDeps => ({
  listWorkspacesByProject: () => Effect.succeed([]),
  listWorksByWorkspace: () => Effect.succeed([]),
  listExecutionSettlementFacts: () => Effect.succeed([]),
  listOpenVerifications: () => Effect.succeed([]),
  listUnsatisfiedDependencies: () => Effect.succeed([]),
  readEvents: () => Effect.succeed([]),
  findDependency: () => Effect.succeed(undefined as never),
  listAttentionSourceExecutionBindings: () => Effect.succeed([]),
  ...overrides,
});

describe("Attention wire normalization and canonical sources", () => {
  it("normalizes legacy F18VerificationSignalReconciliation rows at the read boundary", async () => {
    const rows = await Effect.runPromise(
      deriveProjectAttention(
        PROJECT_ID,
        baseAttentionDeps({
          listProjectedVerificationSignalReconciliationFailures: () =>
            Effect.succeed([
              {
                projectId: PROJECT_ID,
                dedupKey: "rec-1",
                source: "F18VerificationSignalReconciliation" as never,
                severity: "ActionRequired",
                targetWorkspaceId: WORKSPACE_ID,
                summary:
                  "A verified result delivery could not be reconciled; recovery is paused.",
                failureCode: "EventEnvelopeMalformed",
                occurredAt: "2026-11-29T00:00:00.000Z",
                sourceEventId: null,
                sourceFactId: "fact-1",
              },
            ]),
        }),
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("VerificationSignalReconciliation");
  });

  it("maps internal sources onto legacy /views/attention wire AttentionSource values while passing SubmittedDecisionBindingFailure and WorkEpisodeBlocked through", async () => {
    const attentionDeps = baseAttentionDeps({
      listWorkspacesByProject: () =>
        Effect.succeed([
          {
            workspaceId: WORKSPACE_ID,
            projectId: PROJECT_ID,
            lifecycle: "Active",
          } as never,
          {
            workspaceId: CONSUMER_WORKSPACE_ID,
            projectId: PROJECT_ID,
            lifecycle: "Active",
          } as never,
        ]),
      listWorksByWorkspace: (wsId) =>
        wsId === CONSUMER_WORKSPACE_ID
          ? Effect.succeed([
              {
                workId: CONSUMER_WORK_ID,
                projectId: PROJECT_ID,
                workspaceId: CONSUMER_WORKSPACE_ID,
                lifecycle: "Open",
                revision: 1,
              } as never,
            ])
          : Effect.succeed([]),
      listWorkBlockersByWorkRevision: (workId) =>
        workId === CONSUMER_WORK_ID
          ? Effect.succeed([
              {
                blockerId: "a".repeat(64) as never,
                projectId: PROJECT_ID,
                workspaceId: CONSUMER_WORKSPACE_ID,
                workId: CONSUMER_WORK_ID,
                targetWorkRevision: 1,
                sourceExecutionId: "exe_blocked_1",
                disposition: "Blocked",
                state: "Open",
                createdAt: "2026-11-29T00:00:03.000Z",
                failedActions: [],
                recoveryGuidance: "Review blocked episode",
              } as never,
            ])
          : Effect.succeed([]),
      listUnsatisfiedDependencies: () =>
        Effect.succeed([
          {
            dependencyId: "dep_1",
            consumerWorkId: CONSUMER_WORK_ID,
            producerBinding: {
              _tag: "WorkspaceBound",
              workspaceId: WORKSPACE_ID,
            },
            state: "Unsatisfied",
          } as never,
        ]),
      listProjectedSubmittedDecisionBindingFailures: () =>
        Effect.succeed([
          {
            projectId: PROJECT_ID,
            attentionFactId: "fact-sub-1",
            workspaceId: WORKSPACE_ID,
            firstDetectedAt: "2026-11-29T00:00:02.000Z",
            dedupKey: "sub-1",
            source: "SubmittedDecisionBindingFailure",
            severity: "ActionRequired",
            targetWorkspaceId: WORKSPACE_ID,
            summary: "Submitted decision binding failed",
            failureCode: "StepManifestMismatch",
            occurredAt: "2026-11-29T00:00:02.000Z",
            sourceEventId: "evt_1" as never,
            sourceFactId: "fact-sub-1",
            sourceExecutionId: "exe_1",
          },
        ]),
      listProjectedVerificationSignalReconciliationFailures: () =>
        Effect.succeed([
          {
            projectId: PROJECT_ID,
            dedupKey: "rec-legacy",
            source: "F18VerificationSignalReconciliation" as never,
            severity: "ActionRequired",
            targetWorkspaceId: WORKSPACE_ID,
            summary:
              "A verified result delivery could not be reconciled; recovery is paused.",
            failureCode: "EventEnvelopeMalformed",
            occurredAt: "2026-11-29T00:00:04.000Z",
            sourceEventId: null,
            sourceFactId: "fact-legacy",
          },
        ]),
    });

    const query = makeProjectionQueryService({
      journalLastSequence: () => Effect.succeed(1),
      projectIdOfWorkspace: () => Effect.succeed(PROJECT_ID),
      tree: {} as never,
      attention: attentionDeps,
      workspaceDetail: {} as never,
      workDetail: {} as never,
      currentWork: {} as never,
      verification: {} as never,
      dependency: {} as never,
      transcript: {} as never,
      usage: {} as never,
      inboxView: {} as never,
      effectiveFacts: {} as never,
      inboxReconcile: {} as never,
    });

    const result = await Effect.runPromise(
      query.query("attention", { projectId: PROJECT_ID }),
    );
    const sources = (
      result.value as { readonly rows: ReadonlyArray<{ source: string }> }
    ).rows.map((row) => row.source);

    expect(sources).toContain("VacantProducer");
    expect(sources).toContain("SubmittedDecisionBindingFailure");
    expect(sources).toContain("WorkEpisodeBlocked");
    expect(sources).toContain("F18VerificationSignalReconciliation");
    expect(sources).not.toContain("VerificationSignalReconciliation");
    expect(sources).not.toContain("WaitingOnVacantProducer");
    void WORK_ID;
  });
});
