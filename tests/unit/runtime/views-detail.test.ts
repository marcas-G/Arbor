import { Effect, Exit, Option } from "effect";
import { describe, expect, it } from "vitest";
import type {
  WorkDetailReq,
  WorkDetailRes,
  WorkspaceDetailRes,
} from "../../../packages/api-contracts/src/index.js";
import { parse, WorkRevision } from "../../../packages/domain/dist/index.js";
import {
  AUDIT_TIMELINE_EVENT_TYPES,
  deriveAuditTimeline,
  deriveVerificationView,
  deriveWorkDetail,
  deriveWorkspaceDetail,
  makeProjectionQueryService,
} from "../../../packages/projection-runtime/src/index.js";
import { makeVerificationFixture } from "../../../packages/testkit/dist/index.js";
import {
  insertAcceptanceRow,
  insertVerificationRow,
  insertWorkRow,
  makeProjectionFixtureApp,
  makeProjectionFixtureDeps,
  migrate,
  p10Child,
  p10Leaf,
  p10Project,
  p10Root,
  runProjectionFixture,
  snapshotDatabase,
} from "../../support/fixture-support.js";
import { registerViewsDetailSecondaryDescribes } from "../../support/views-detail-secondary.js";
import {
  EXE_ROOT,
  seedDetail,
  W_CANCEL,
  W_DONE,
  W_PEND,
  W_ROOT,
} from "../../support/views-detail-support.js";

describe("Workspace Detail (01 §1 ①–⑥; SD §12.4)", () => {
  it("projects a bounded terminal provider integrity result in Work Detail", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        const deps = yield* makeProjectionFixtureDeps();
        const detail = yield* deriveWorkDetail(
          { projectId: p10Project, workspaceId: p10Root, workId: W_ROOT },
          {
            ...deps.workDetail,
            findTerminalProviderFailure: () =>
              Effect.succeed(
                Option.some({
                  kind: "TerminalProviderFailureIntegrity" as const,
                  workId: W_ROOT,
                  workRevision: 7,
                  occurredAt: "2026-10-26T02:03:04.000Z",
                  failureCode: "SourceManifestMismatch",
                } as never),
              ),
          },
        );

        expect(detail.terminalProviderFailure).toEqual({
          kind: "TerminalProviderFailureIntegrity",
          workId: W_ROOT,
          workRevision: 7,
          occurredAt: "2026-10-26T02:03:04.000Z",
          failureCode: "SourceManifestMismatch",
        });
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("keeps terminal provider presentation tied to the current Open Work revision", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        yield* insertWorkRow(
          {
            workId: W_CANCEL,
            workspaceId: p10Root,
            objective: "cancelled work",
            lifecycle: "Cancelled",
          },
          p10Project,
        );
        yield* insertVerificationRow({
          verificationId: "ver_terminal_completed",
          workId: W_DONE,
          targetWorkRevision: 0,
          ownerWorkspaceId: p10Root,
          executionIds: [],
          state: "Concluded",
          verdict: "Pass",
        });
        yield* insertAcceptanceRow({
          acceptanceId: "acc_00000000-0000-7000-8000-0000000000f1",
          workId: W_DONE,
          targetWorkRevision: 0,
          verificationId: "ver_terminal_completed",
          actor: "user:gov",
          acceptedAt: "2026-10-26T00:00:00.000Z",
        });
        const deps = yield* makeProjectionFixtureDeps();
        const openWork = yield* deps.workDetail.findWork(W_ROOT);
        expect(Option.isSome(openWork)).toBe(true);
        if (Option.isNone(openWork)) return;

        const queriedRevisions: Array<number> = [];
        const steered = yield* deriveWorkDetail(
          { projectId: p10Project, workspaceId: p10Root, workId: W_ROOT },
          {
            ...deps.workDetail,
            findWork: () =>
              Effect.succeed(
                Option.some({ ...openWork.value, revision: 8 as never }),
              ),
            findTerminalProviderFailure: (input) => {
              queriedRevisions.push(input.workRevision);
              return Effect.succeed(Option.none());
            },
          },
        );
        expect(queriedRevisions).toEqual([8]);
        expect(steered.terminalProviderFailure).toBeUndefined();

        for (const workId of [W_DONE, W_CANCEL]) {
          const work = yield* deps.workDetail.findWork(workId);
          expect(Option.isSome(work)).toBe(true);
          if (Option.isNone(work)) continue;
          const detail = yield* deriveWorkDetail(
            {
              projectId: p10Project,
              workspaceId: p10Root,
              workId,
            },
            {
              ...deps.workDetail,
              findTerminalProviderFailure: () => {
                throw new Error(
                  "terminal read must be skipped after settlement",
                );
              },
            },
          );
          expect(detail.terminalProviderFailure).toBeUndefined();
        }
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("projects a candidate choice instead of the singular preconditions union", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        const deps = yield* makeProjectionFixtureDeps();
        const sandboxPolicyCandidateRead = {
          reason: "InitialDecision" as const,
          commonPreconditions: {
            expectedEpisodeRevision: 2,
            latestCommittedPolicyRevision: 0,
            episodeBinding: {
              _tag: "WorkEpisode" as const,
              workId: W_ROOT,
              targetWorkRevision: 7 as never,
            },
            workspaceRevision: 4,
            resourceBoundaryRevision: 2,
            authorityBundleRevision: 3,
            authorityBundleDigest: "b".repeat(64) as never,
            operatorConfigRevision: 2,
            operatorConfigDigest: "c".repeat(64) as never,
          },
          candidates: [
            {
              kind: "TrustedLocalUnconfinedV1" as const,
              candidateId:
                "spc2_5ed13734a81314c653c0487eea6a454283c800b71f9c0a2bed72f4a6d49cc98d",
              sandboxHandleBindingDigest: "a".repeat(64) as never,
            },
          ],
        };
        const detail = yield* deriveWorkspaceDetail(p10Root, {
          ...deps.workspaceDetail,
          sandboxPolicyForExecution: () =>
            Effect.succeed({ sandboxPolicyCandidateRead }),
        });
        expect(detail.sandboxPolicyCandidateRead).toEqual(
          sandboxPolicyCandidateRead,
        );
        expect(detail.sandboxPolicyPreconditions).toBeUndefined();
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("rejects a response that contains both candidate and singular preconditions", async () => {
    const exit = await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        const deps = yield* makeProjectionFixtureDeps();
        return yield* Effect.exit(
          deriveWorkspaceDetail(p10Root, {
            ...deps.workspaceDetail,
            sandboxPolicyForExecution: () =>
              Effect.succeed({
                sandboxPolicyPreconditions: {
                  kind: "TrustedLocalUnconfinedV1" as const,
                  expectedEpisodeRevision: 2,
                  latestCommittedPolicyRevision: 0,
                  episodeBinding: {
                    _tag: "WorkEpisode" as const,
                    workId: W_ROOT,
                    targetWorkRevision: 7 as never,
                  },
                  workspaceRevision: 4,
                  resourceBoundaryRevision: 2,
                  sandboxHandleBindingDigest: "a".repeat(64) as never,
                  authorityBundleRevision: 3,
                  authorityBundleDigest: "b".repeat(64) as never,
                  operatorConfigRevision: 2,
                  operatorConfigDigest: "c".repeat(64) as never,
                },
                sandboxPolicyCandidateRead: {
                  reason: "InitialDecision" as const,
                  commonPreconditions: {
                    expectedEpisodeRevision: 2,
                    latestCommittedPolicyRevision: 0,
                    episodeBinding: {
                      _tag: "WorkEpisode" as const,
                      workId: W_ROOT,
                      targetWorkRevision: 7 as never,
                    },
                    workspaceRevision: 4,
                    resourceBoundaryRevision: 2,
                    authorityBundleRevision: 3,
                    authorityBundleDigest: "b".repeat(64) as never,
                    operatorConfigRevision: 2,
                    operatorConfigDigest: "c".repeat(64) as never,
                  },
                  candidates: [
                    {
                      kind: "TrustedLocalUnconfinedV1" as const,
                      candidateId:
                        "spc2_5ed13734a81314c653c0487eea6a454283c800b71f9c0a2bed72f4a6d49cc98d",
                      sandboxHandleBindingDigest: "a".repeat(64) as never,
                    },
                  ],
                },
              } as never),
          }),
        );
      }),
      makeProjectionFixtureApp(),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("projects the exact current sandbox policy onto the active Execution summary", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        const deps = yield* makeProjectionFixtureDeps();
        const sandboxPolicy = {
          kind: "OsEnforced" as const,
          policyRevision: 3,
          profile: "WorkspaceWrite" as const,
          providerId: "bwrap",
          providerVersion: "0.8.0",
          networkMode: "Restricted" as const,
          status: "Unavailable" as const,
          expiresAt: "2026-10-19T12:00:00.000Z",
        };
        const sandboxPolicyPreconditions = {
          kind: "OsEnforced" as const,
          expectedEpisodeRevision: 2,
          latestCommittedPolicyRevision: 3,
          episodeBinding: {
            _tag: "WorkEpisode" as const,
            workId: W_ROOT,
            targetWorkRevision: 7 as never,
          },
          workspaceRevision: 4,
          resourceBoundaryRevision: 2,
          sandboxHandleBindingDigest: "a".repeat(64),
          authorityBundleRevision: 3,
          authorityBundleDigest: "b".repeat(64),
          operatorConfigRevision: 2,
          operatorConfigDigest: "c".repeat(64),
          providerRegistryRevision: 5,
          providerRegistryDigest: "d".repeat(64),
        };
        const detail = yield* deriveWorkspaceDetail(p10Root, {
          ...deps.workspaceDetail,
          sandboxPolicyForExecution: () =>
            Effect.succeed({ sandboxPolicy, sandboxPolicyPreconditions }),
        });
        expect(detail.executionSummary?.sandboxPolicy).toEqual(sandboxPolicy);
        expect(detail.currentWork?.activeExecution?.sandboxPolicy).toEqual(
          sandboxPolicy,
        );
        expect(detail.sandboxPolicyPreconditions).toEqual(
          sandboxPolicyPreconditions,
        );
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("derives every frozen core section from canonical tables + journal, zero mutation", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        const deps = yield* makeProjectionFixtureDeps();
        const before = yield* snapshotDatabase();

        const detail = yield* deriveWorkspaceDetail(
          p10Root,
          deps.workspaceDetail,
        );

        // ① responsibility + ② boundary (from the workspace row)
        expect(detail.responsibility.purpose).toBe("p10");
        expect(detail.boundary.basisResponsibilityRevision).toBe(0);
        // current work + active execution summary
        expect(detail.currentWork).toEqual({
          workId: W_ROOT,
          objective: "current objective",
          status: "Open",
          revision: 7,
          activeExecution: { executionId: EXE_ROOT, admittedAt: "t0" },
        });
        expect(detail.executionSummary).toEqual({
          executionId: EXE_ROOT,
          admittedAt: "t0",
        });
        // pending works: open, not current (completed excluded)
        expect(detail.pendingWorks).toEqual([
          { workId: W_PEND, objective: "pending objective" },
        ]);
        // dependencies of the workspace's works, all states
        expect(detail.dependencies).toEqual([
          {
            dependencyId: "dep_d1",
            consumerWorkId: W_ROOT,
            binding: { _tag: "WorkspaceBound", workspaceId: p10Child },
            state: "Unsatisfied",
          },
          {
            dependencyId: "dep_d3",
            consumerWorkId: W_ROOT,
            binding: { _tag: "WorkspaceBound", workspaceId: p10Child },
            state: "Satisfied",
          },
          {
            dependencyId: "dep_d4",
            consumerWorkId: W_ROOT,
            binding: { _tag: "WorkspaceBound", workspaceId: p10Leaf },
            state: "Withdrawn",
          },
        ]);
        // inbox unconsumed only, watermark = journal lastSequence (7 events)
        expect(detail.inboxUnconsumed).toEqual([
          {
            entryKey: "msg:msg_d1",
            kind: "Message",
            summary: "a report",
            watermark: 7,
          },
        ]);
        // ⑤ verification (open) + evidence + acceptance
        expect(detail.verification).toEqual({
          verificationId: "ver_d1",
          targetWorkRevision: parse(WorkRevision)(7),
          verdict: undefined,
          criteriaResults: [
            {
              criterionId: "c1",
              requirement: "tests pass",
              required: true,
              verdict: "Unknown",
            },
            {
              criterionId: "c2",
              requirement: "lint clean",
              required: false,
              verdict: "Unknown",
            },
          ],
          evidenceRefs: ["evd_00000000-0000-7000-8000-0000000000d1"],
          acceptance: {
            acceptanceId: "acc_00000000-0000-7000-8000-0000000000d1",
            actor: "user:gov",
            acceptedAt: "t4",
          },
        });
        // ⑥ audit timeline: journal-sequenced, scoped, type-filtered
        expect(detail.auditTimeline).toEqual([
          {
            sequence: 2,
            eventType: "HumanInterventionApplied",
            at: "t2",
          },
          { sequence: 4, eventType: "WorkSteered", at: "t4" },
          { sequence: 5, eventType: "DecisionRecorded", at: "t5" },
        ]);

        // the derive output structurally satisfies the frozen Res core
        const asContract: WorkspaceDetailRes = detail;
        expect(Object.keys(asContract).sort()).toEqual([
          "auditTimeline",
          "boundary",
          "currentWork",
          "dependencies",
          "executionSummary",
          "inboxUnconsumed",
          "pendingWorks",
          "responsibility",
          "verification",
        ]);

        const after = yield* snapshotDatabase();
        expect(after).toBe(before);
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("audit timeline filter is the frozen intervention set; ordering survives unordered input", () => {
    expect([...AUDIT_TIMELINE_EVENT_TYPES]).toEqual([
      "HumanInterventionApplied",
      "WorkSteered",
      "WorkAmended",
      "DecisionRecorded",
    ]);
    const reversed = [4, 2].map(
      (sequence) =>
        ({
          eventId: `evt_${sequence}`,
          projectId: p10Project,
          sequence,
          eventType: "WorkSteered",
          eventVersion: 1,
          occurredAt: `t${sequence}`,
          aggregateRef: "a",
          actor: "user:gov",
          payload: { workId: W_ROOT },
        }) as never,
    );
    const timeline = deriveAuditTimeline(
      p10Root,
      reversed,
      new Set([W_ROOT]),
      () => null,
    );
    expect(timeline.map((entry) => entry.sequence)).toEqual([2, 4]);
  });
});

registerViewsDetailSecondaryDescribes();

describe("ProjectionQueryPort bindings (05 §1: envelope + typed errors)", () => {
  it("workspace-detail query returns the GQ5 envelope; invalid request and unknown workspace are typed Problem errors", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        const deps = yield* makeProjectionFixtureDeps();
        const service = makeProjectionQueryService({
          journalLastSequence: deps.journalLastSequence,
          projectIdOfWorkspace: deps.projectIdOfWorkspace,
          tree: deps.tree,
          attention: deps.attention,
          workspaceDetail: deps.workspaceDetail,
          workDetail: deps.workDetail,
          currentWork: deps.currentWork,
          verification: deps.verificationView,
          dependency: deps.dependencyView,
          transcript: deps.transcript,
          usage: deps.usage,
          inboxView: deps.inboxView,
          effectiveFacts: deps.effectiveFacts,
          inboxReconcile: deps.inboxReconcile,
        });

        const enveloped = yield* service.query<never, WorkspaceDetailRes>(
          "workspace-detail",
          { workspaceId: p10Root } as never,
        );
        expect(enveloped.watermark).toBe(7);
        expect(enveloped.lag).toBe(0);
        expect(enveloped.value.responsibility.purpose).toBe("p10");
        expect(
          enveloped.value.auditTimeline.map((entry) => entry.sequence),
        ).toEqual([2, 4, 5]);

        const invalid = yield* Effect.flip(
          service.query("workspace-detail", {} as never),
        );
        expect(invalid._tag).toBe("ProjectionInvalidRequest");
        expect(invalid.code).toBe("projection/invalid-request");

        const missing = yield* Effect.flip(
          service.query("workspace-detail", {
            workspaceId: "ws_00000000-0000-7000-8000-00000000dead" as never,
          } as never),
        );
        expect(missing._tag).toBe("ProjectionUnavailable");
        expect(missing.code).toBe("projection/unavailable");
      }),
      makeProjectionFixtureApp(),
    );
  });

  it("work-detail is exact, read-only and binds Completed to the same revision's accepted PASS", async () => {
    await runProjectionFixture(
      Effect.gen(function* () {
        yield* migrate;
        yield* seedDetail;
        yield* insertWorkRow(
          {
            workId: W_CANCEL,
            workspaceId: p10Root,
            objective: "cancelled history",
            lifecycle: "Cancelled",
          },
          p10Project,
        );
        const deps = yield* makeProjectionFixtureDeps();
        const service = makeProjectionQueryService({
          journalLastSequence: deps.journalLastSequence,
          projectIdOfWorkspace: deps.projectIdOfWorkspace,
          tree: deps.tree,
          attention: deps.attention,
          workspaceDetail: deps.workspaceDetail,
          workDetail: deps.workDetail,
          currentWork: deps.currentWork,
          verification: deps.verificationView,
          dependency: deps.dependencyView,
          transcript: deps.transcript,
          usage: deps.usage,
          inboxView: deps.inboxView,
          effectiveFacts: deps.effectiveFacts,
          inboxReconcile: deps.inboxReconcile,
        });
        const missingCompletionBinding = yield* Effect.flip(
          service.query("work-detail", {
            projectId: p10Project,
            workspaceId: p10Root,
            workId: W_DONE,
          }),
        );
        expect(missingCompletionBinding).toMatchObject({
          _tag: "ProjectionIntegrityFailure",
          code: "projection/unavailable",
          retryDisposition: "non-retryable",
          safeDetails: {
            sourceTag: "ProjectionIntegrityFailure",
            view: "work-detail",
          },
        });
        yield* insertVerificationRow({
          verificationId: "ver_00000000-0000-7000-8000-0000000000d2",
          workId: W_DONE,
          targetWorkRevision: 0,
          ownerWorkspaceId: p10Root,
          executionIds: [],
          state: "Concluded",
          verdict: "Pass",
        });
        yield* insertAcceptanceRow({
          acceptanceId: "acc_00000000-0000-7000-8000-0000000000d2",
          workId: W_DONE,
          targetWorkRevision: 0,
          verificationId: "ver_00000000-0000-7000-8000-0000000000d2",
          actor: "user:gov",
          acceptedAt: "t5",
        });
        yield* insertVerificationRow({
          verificationId: "ver_d3",
          workId: W_PEND,
          targetWorkRevision: 0,
          ownerWorkspaceId: p10Root,
          executionIds: [],
          state: "Concluded",
          verdict: "Pass",
        });
        yield* insertAcceptanceRow({
          acceptanceId: "acc_00000000-0000-7000-8000-0000000000d3",
          workId: W_PEND,
          targetWorkRevision: 0,
          verificationId: "ver_d3",
          actor: "user:gov",
          acceptedAt: "t6",
        });
        yield* insertVerificationRow({
          verificationId: "ver_d4",
          workId: W_CANCEL,
          targetWorkRevision: 0,
          ownerWorkspaceId: p10Root,
          executionIds: [],
          state: "Concluded",
          verdict: "Pass",
        });
        yield* insertAcceptanceRow({
          acceptanceId: "acc_00000000-0000-7000-8000-0000000000d4",
          workId: W_CANCEL,
          targetWorkRevision: 0,
          verificationId: "ver_d4",
          actor: "user:gov",
          acceptedAt: "t7",
        });
        const detail = yield* service.query("work-detail", {
          projectId: p10Project,
          workspaceId: p10Root,
          workId: W_DONE,
        });
        expect(detail.value).toMatchObject({
          workId: W_DONE,
          lifecycle: "Completed",
          revision: 0,
          acceptedResult: {
            verificationId: "ver_00000000-0000-7000-8000-0000000000d2",
            targetWorkRevision: 0,
            verdict: "Pass",
          },
        });
        const validAcceptance = {
          acceptanceId: "acc_00000000-0000-7000-8000-0000000000d2" as never,
          workId: W_DONE,
          targetWorkRevision: 0 as never,
          verificationId: "ver_00000000-0000-7000-8000-0000000000d2" as never,
          actor: "user:gov" as never,
          acceptedAt: "t5",
        };
        const validVerification = makeVerificationFixture({
          verificationId: "ver_00000000-0000-7000-8000-0000000000d2",
          workId: String(W_DONE),
          verdict: "Pass",
        });
        const badBindings = [
          {
            acceptance: { ...validAcceptance, workId: W_PEND },
            verification: validVerification,
          },
          {
            acceptance: { ...validAcceptance, targetWorkRevision: 1 as never },
            verification: validVerification,
          },
          {
            acceptance: {
              ...validAcceptance,
              verificationId: "ver_other" as never,
            },
            verification: validVerification,
          },
          {
            acceptance: validAcceptance,
            verification: {
              ...validVerification,
              state: { status: "Concluded", verdict: "Fail" },
            },
          },
        ];
        for (const binding of badBindings) {
          const failure = yield* Effect.flip(
            deriveWorkDetail(
              {
                projectId: p10Project,
                workspaceId: p10Root,
                workId: W_DONE,
              },
              {
                ...deps.workDetail,
                findAcceptanceByWorkRevision: () =>
                  Effect.succeed(Option.some(binding.acceptance as never)),
                findVerification: () =>
                  Effect.succeed(Option.some(binding.verification as never)),
              },
            ),
          );
          expect(failure._tag).toBe("ProjectionIntegrityFailure");
        }

        const foreign = yield* Effect.flip(
          service.query("work-detail", {
            projectId: p10Project,
            workspaceId: p10Child,
            workId: W_DONE,
          }),
        );
        expect(foreign).toMatchObject({
          _tag: "ProjectionNotFound",
          code: "projection/work-not-found",
          category: "not-found",
          safeDetails: {},
        });

        const missing = yield* Effect.flip(
          service.query("work-detail", {
            projectId: p10Project,
            workspaceId: p10Root,
            workId: "wrk_00000000-0000-7000-8000-0000000000ff" as never,
          }),
        );
        expect(missing).toEqual(foreign);

        const acceptedOpen = yield* service.query<WorkDetailReq, WorkDetailRes>(
          "work-detail",
          {
            projectId: p10Project,
            workspaceId: p10Root,
            workId: W_PEND,
          },
        );
        expect(acceptedOpen.value.lifecycle).toBe("Open");
        expect(acceptedOpen.value.acceptedResult).toMatchObject({
          verificationId: "ver_d3",
          targetWorkRevision: 0,
          verdict: "Pass",
        });
        const acceptedVerification = yield* deriveVerificationView(
          W_PEND,
          deps.verificationView,
        );
        expect(acceptedVerification).toMatchObject({
          verificationId: "ver_d3",
          targetWorkRevision: 0,
          verdict: "Pass",
          acceptance: {
            acceptanceId: "acc_00000000-0000-7000-8000-0000000000d3",
          },
        });
        const cancelled = yield* service.query<WorkDetailReq, WorkDetailRes>(
          "work-detail",
          {
            projectId: p10Project,
            workspaceId: p10Root,
            workId: W_CANCEL,
          },
        );
        expect(cancelled.value.lifecycle).toBe("Cancelled");
        expect(cancelled.value.acceptedResult).toMatchObject({
          verificationId: "ver_d4",
          targetWorkRevision: 0,
          verdict: "Pass",
        });
      }),
      makeProjectionFixtureApp(),
    );
  });
});
