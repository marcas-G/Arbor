import {
  ContextEpochNumber,
  createWorkspace,
  ExecutionId,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  BlobStorePort,
  LocalPlanStore,
  type ProviderRunInput,
  type ProviderRuntimeService,
  type SessionRepositoryService,
  secretRef,
  type TransactionPortService,
  TransactionScope,
  VerificationRepository,
  WorkspaceKnowledgePort,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { runSummaryCompaction } from "../src/compaction-coordinator.js";
import { loadDecisionWorkspaceContext } from "../src/decision/context/workspace.js";

const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678901");
const WORKSPACE = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-012345678901");
const WORK = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-012345678901");
const EXEC = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-012345678901");
const SESSION = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-012345678901");

const tx = {
  transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
    Effect.provideService(body, TransactionScope, { session: { id: "test" } }),
} as unknown as TransactionPortService;

describe("Verification failure feedback in Producer context & negative-knowledge compaction", () => {
  it("injects dereferenced Verification Fail summary and criteriaResults into WorkEpisode context on the same WorkRevision", async () => {
    const workspace = createWorkspace({
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      parentWorkspaceId: null,
      name: "root",
      responsibilityDefinition: {
        purpose: "test",
        ownedResponsibilities: ["test"],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: parse(ResponsibilityRevision)(0),
      resourceBoundary: {
        basisResponsibilityRevision: parse(ResponsibilityRevision)(0),
        addresses: [{ _tag: "FileTree", path: "/tmp/test" }],
      },
      resourceBoundaryRevision: parse(ResourceBoundaryRevision)(0),
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: WORKSPACE,
      },
      primarySessionId: SESSION,
      workspacePolicy: makeWorkspacePolicy(),
      workspacePolicyRevision: parse(Revision)(0),
      revision: parse(Revision)(0),
    });
    const work = {
      workId: WORK,
      projectId: PROJECT,
      workspaceId: WORKSPACE,
      objective: "Implement idempotent parser",
      why: "Trial-and-error convergence test",
      constraints: [],
      completionExpectation: "Handles empty trailing tokens",
      verificationMission: {
        goal: "Verify parser edge cases",
        criteria: [
          {
            criterionId: "edge-empty",
            requirement: "Empty trailing delimiter does not throw",
            required: true,
          },
        ],
        riskRequirements: [],
      },
      revision: parse(WorkRevision)(2),
      lifecycle: "Open" as const,
    };
    const execution = {
      executionId: EXEC,
      projectId: PROJECT,
      workspaceId: WORKSPACE,
      binding: {
        _tag: "WorkspaceExecution" as const,
        workspaceId: WORKSPACE,
        episode: {
          _tag: "WorkEpisode" as const,
          workId: WORK,
          targetWorkRevision: parse(WorkRevision)(2),
        },
      },
      sessionId: SESSION,
      admittedAt: "2026-12-03T09:00:00.000Z",
      stopRequestedAt: null,
      state: { status: "Active" as const, settlement: null },
    };

    const summaryBytes = new TextEncoder().encode(
      "Parser threw TypeError on input 'a,b,' because trailing token slice was undefined.",
    );

    const services = Layer.mergeAll(
      Layer.succeed(WorkspaceKnowledgePort, {
        load: () =>
          Effect.succeed({
            workspaceId: WORKSPACE,
            entries: [],
            fingerprint: "empty",
          }),
      }),
      Layer.succeed(WorkspacePlacementPort, {
        list: () =>
          Effect.die(
            "placement should not be called when placementExecution=false",
          ),
        resolveChildRef: () => Effect.die("unused"),
        read: () => Effect.die("unused"),
        resolveResultRef: () => Effect.die("unused"),
      }),
      Layer.succeed(LocalPlanStore, {
        findByWork: () => Effect.succeed(Option.none()),
        upsert: () => Effect.void,
      } as never),
      Layer.succeed(VerificationRepository, {
        listByWork: () =>
          Effect.succeed([
            {
              verificationId: parse(VerificationId)(
                "ver_018f2b3c-4d5e-7abc-8def-012345678911",
              ),
              workId: WORK,
              targetWorkRevision: parse(WorkRevision)(1),
              missionSnapshot: work.verificationMission,
              criteriaResults: [],
              snapshotStatus: "Available" as const,
              targetDeliverables: [],
              targetArtifactVersions: [],
              targetEnvironmentRevision: null,
              environmentSnapshotRef: null,
              evidenceRefs: [],
              verificationExecutionIds: [],
              summaryRef: "blob:old-rev-1",
              state: {
                status: "Concluded" as const,
                verdict: "Fail" as const,
                conclusionReason: undefined,
              },
            },
            {
              verificationId: parse(VerificationId)(
                "ver_018f2b3c-4d5e-7abc-8def-012345678922",
              ),
              workId: WORK,
              targetWorkRevision: parse(WorkRevision)(2),
              missionSnapshot: work.verificationMission,
              criteriaResults: [
                {
                  criterionId: "edge-empty",
                  requirement: "Empty trailing delimiter does not throw",
                  required: true,
                  verdict: "Fail" as const,
                  evidenceRefs: [],
                },
              ],
              snapshotStatus: "Available" as const,
              targetDeliverables: [],
              targetArtifactVersions: [],
              targetEnvironmentRevision: null,
              environmentSnapshotRef: null,
              evidenceRefs: [],
              verificationExecutionIds: [],
              summaryRef: "blob:rev-2-fail",
              state: {
                status: "Concluded" as const,
                verdict: "Fail" as const,
                conclusionReason: undefined,
              },
            },
          ] as never),
      } as never),
      Layer.succeed(BlobStorePort, {
        get: (ref: string) =>
          ref === "blob:rev-2-fail"
            ? Effect.succeed(summaryBytes)
            : Effect.succeed(new TextEncoder().encode("stale")),
        put: () => Effect.die("unused"),
        stream: () => Effect.die("unused"),
      } as never),
    );

    const loaded = await Effect.runPromise(
      loadDecisionWorkspaceContext(
        {
          input: { execution } as never,
          tx,
          workspaces: {
            findById: () => Effect.succeed(Option.some(workspace)),
          } as never,
          works: {
            findById: () => Effect.succeed(Option.some(work as never)),
          } as never,
        },
        false,
      ).pipe(Effect.provide(services)),
    );

    const feedbackItem = loaded.inputItems.find(
      (item) =>
        item._tag === "ContextUpdate" &&
        item.sourceRef === `verification-feedback:${WORK}`,
    );
    expect(feedbackItem).toBeDefined();
    if (feedbackItem?._tag === "ContextUpdate") {
      const parsed = JSON.parse(feedbackItem.text) as {
        scope: string;
        workRevision: number;
        attempts: Array<{
          verificationId: string;
          verdict: string;
          summary: string;
          failedOrUnknownCriteria: Array<{
            criterionId: string;
            verdict: string;
          }>;
        }>;
      };
      expect(parsed.scope).toBe("verification-feedback");
      expect(parsed.workRevision).toBe(2);
      expect(parsed.attempts).toHaveLength(1);
      expect(parsed.attempts[0]?.verdict).toBe("Fail");
      expect(parsed.attempts[0]?.summary).toContain(
        "Parser threw TypeError on input 'a,b,'",
      );
      expect(parsed.attempts[0]?.failedOrUnknownCriteria).toEqual([
        expect.objectContaining({
          criterionId: "edge-empty",
          verdict: "Fail",
        }),
      ]);
    }
  });

  it("instructs summary compaction to preserve falsified approaches and negative trial findings", async () => {
    let observedPrompt = "";
    const providerRuntime = {
      runTurn: (input: ProviderRunInput) => {
        observedPrompt =
          input.request.instructions.find((i) => i.slotId === "compaction")
            ?.text ?? "";
        return Effect.succeed({
          attemptNo: 0,
          retryDecisions: [],
          events: [
            {
              _tag: "TextDelta" as const,
              text: "summary with falsified hypotheses",
            },
            { _tag: "TurnCompleted" as const, finishReason: "Stop" as const },
          ],
        });
      },
    } as ProviderRuntimeService;
    const sessions = {
      commitCompaction: () =>
        Effect.succeed({
          sequence: 2,
          inserted: true,
          newEpoch: parse(Revision)(1) as never,
        }),
    } as unknown as SessionRepositoryService;

    await Effect.runPromise(
      runSummaryCompaction(
        {
          execution: {
            executionId: EXEC,
            projectId: PROJECT,
            workspaceId: WORKSPACE,
            binding: {
              _tag: "WorkspaceExecution" as const,
              workspaceId: WORKSPACE,
              focus: { _tag: "Coordination" as const },
            },
            sessionId: SESSION,
            admittedAt: "t",
            stopRequestedAt: null,
            state: { status: "Active" as const, settlement: null },
          },
          logicalStepNo: 1,
          currentEpoch: parse(ContextEpochNumber)(0),
          modelRef: "model-a",
          bindingFingerprint: "fp",
          secretRef: secretRef("secret://test"),
          inputItems: [
            { _tag: "Message", role: "user", text: "trial history" },
          ],
          fence: {
            executionId: EXEC,
            workerId: "w",
            workerIncarnationId: "i",
            fencingGeneration: 0 as never,
          },
        },
        { providerRuntime, sessions, tx },
      ),
    );

    expect(observedPrompt.toLowerCase()).toContain("falsified");
  });
});
