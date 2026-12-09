import {
  createWorkspace,
  EvidenceId,
  ExecutionId,
  makeWorkspacePolicy,
  ProjectId,
  parse,
  ResourceBoundaryRevision,
  ResponsibilityRevision,
  Revision,
  SessionId,
  ToolInvocationId,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  BlobStorePort,
  EvidenceRepository,
  ExecutionRepository,
  LocalPlanStore,
  SessionRepository,
  ToolInvocationStore,
  type TransactionPortService,
  TransactionScope,
  VerificationRepository,
  WorkspaceKnowledgePort,
  WorkspacePlacementPort,
} from "@arbor/ports";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import { loadDecisionWorkspaceContext } from "../src/decision/context/workspace.js";

const PROJECT = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-0123456789f1");
const WORKSPACE = parse(WorkspaceId)("ws_018f2b3c-4d5e-7abc-8def-0123456789f1");
const WORK = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789f1");
const EXEC = parse(ExecutionId)("exe_018f2b3c-4d5e-7abc-8def-0123456789f1");
const VERIFIER_EXEC = parse(ExecutionId)(
  "exe_018f2b3c-4d5e-7abc-8def-0123456789f2",
);
const SESSION = parse(SessionId)("ses_018f2b3c-4d5e-7abc-8def-0123456789f1");
const VERIFIER_SESSION = parse(SessionId)(
  "ses_018f2b3c-4d5e-7abc-8def-0123456789f2",
);
const EVD_ID = parse(EvidenceId)("evd_018f2b3c-4d5e-7abc-8def-0123456789f3");
const INV_ID = parse(ToolInvocationId)(
  "tin_018f2b3c-4d5e-7abc-8def-0123456789f4",
);
const VER_ID = parse(VerificationId)(
  "ver_018f2b3c-4d5e-7abc-8def-0123456789f5",
);

const tx = {
  transact: <A, E>(body: Effect.Effect<A, E, TransactionScope>) =>
    Effect.provideService(body, TransactionScope, { session: { id: "tx-6b" } }),
} as unknown as TransactionPortService;

describe("Wave 6B dereferenced failure evidence logs in WorkEpisode context", () => {
  it("attaches bounded head+tail command logs from EvidenceRepository + Session/ToolInvocation into verification-feedback", async () => {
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
      objective: "Fix parser tests",
      why: "Evidence log forwarding test",
      constraints: [],
      completionExpectation: "vitest passes",
      verificationMission: {
        goal: "Run unit test suite",
        criteria: [
          {
            criterionId: "unit-suite",
            requirement: "pnpm test exits 0",
            required: true,
          },
        ],
        riskRequirements: [],
      },
      revision: parse(WorkRevision)(1),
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
          targetWorkRevision: parse(WorkRevision)(1),
        },
      },
      sessionId: SESSION,
      admittedAt: "2026-12-09T09:00:00.000Z",
      stopRequestedAt: null,
      state: { status: "Active" as const, settlement: null },
    };

    const longLog = [
      "RUN v5.0.3 /repo",
      "middle noise ".repeat(350),
      "FAIL test/parser.test.ts > parses trailing comma",
      "AssertionError: expected [] to deeply equal ['']",
    ].join("\n");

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
        list: () => Effect.die("unused"),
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
              verificationId: VER_ID,
              workId: WORK,
              targetWorkRevision: parse(WorkRevision)(1),
              missionSnapshot: work.verificationMission,
              criteriaResults: [
                {
                  criterionId: "unit-suite",
                  requirement: "pnpm test exits 0",
                  required: true,
                  verdict: "Fail" as const,
                  evidenceRefs: [EVD_ID],
                },
              ],
              snapshotStatus: "Available" as const,
              targetDeliverables: [],
              targetArtifactVersions: [],
              targetEnvironmentRevision: null,
              environmentSnapshotRef: null,
              evidenceRefs: [EVD_ID],
              verificationExecutionIds: [VERIFIER_EXEC],
              summaryRef: "blob:summary-fail",
              state: {
                status: "Concluded" as const,
                verdict: "Fail" as const,
                conclusionReason: undefined,
              },
            },
          ]),
      } as never),
      Layer.succeed(BlobStorePort, {
        get: (ref: string) =>
          ref === "blob:summary-fail"
            ? Effect.succeed(new TextEncoder().encode("Parser test failed."))
            : Effect.fail({
                _tag: "BlobStoreError",
                operation: "get",
                cause: "missing",
              } as never),
      } as never),
      Layer.succeed(EvidenceRepository, {
        listByVerification: () =>
          Effect.succeed([
            {
              evidenceId: EVD_ID,
              verificationId: VER_ID,
              criterionId: "unit-suite",
              kind: "ToolObservation",
              artifactRef: null,
              observedEnvironmentRevision: null,
              recordedByExecutionId: VERIFIER_EXEC,
              recordedAt: "2026-12-09T09:05:00.000Z",
              toolInvocationId: INV_ID,
              observationRef: "observation_test_1",
              callRef: "call_test_1",
            },
          ]),
      } as never),
      Layer.succeed(ToolInvocationStore, {
        findById: (id: ToolInvocationId) =>
          Effect.succeed(
            id === INV_ID
              ? Option.some({
                  invocationId: INV_ID,
                  executionId: VERIFIER_EXEC,
                  workspaceId: WORKSPACE,
                  toolName: "shell",
                  toolVersion: "3",
                  sideEffectSemantics: "Reconcilable",
                  argumentsJson: JSON.stringify({ command: "pnpm test" }),
                  resolvedRegions: [],
                  approvalId: null,
                  intentAt: "2026-12-09T09:04:00.000Z",
                  effectAdmissionState: "NotAdmitted",
                  settledAt: "2026-12-09T09:04:10.000Z",
                  settlement: null,
                  resultRef: null,
                } as never)
              : Option.none(),
          ),
      } as never),
      Layer.succeed(ExecutionRepository, {
        findById: () =>
          Effect.succeed(
            Option.some({
              executionId: VERIFIER_EXEC,
              sessionId: VERIFIER_SESSION,
            } as never),
          ),
      } as never),
      Layer.succeed(SessionRepository, {
        listEntries: () =>
          Effect.succeed([
            {
              entryId: "entry_1",
              sessionId: VERIFIER_SESSION,
              sequence: 1,
              entryKind: "Observation",
              payload: {
                _tag: "ToolResult",
                callRef: "call_test_1",
                toolName: "shell",
                outputText: longLog,
              },
            } as never,
          ]),
      } as never),
    );

    const ctx = await Effect.runPromise(
      loadDecisionWorkspaceContext(
        {
          input: { execution: execution as never } as never,
          tx,
          workspaces: {
            findById: () => Effect.succeed(Option.some(workspace)),
            listActiveChildren: () => Effect.succeed([]),
          } as never,
          works: {
            findById: () => Effect.succeed(Option.some(work as never)),
          } as never,
        },
        false,
      ).pipe(Effect.provide(services)),
    );

    const feedbackItem = ctx.inputItems.find(
      (item) =>
        item._tag === "ContextUpdate" &&
        item.sourceRef.startsWith("verification-feedback:"),
    );
    expect(feedbackItem).toBeDefined();
    if (feedbackItem === undefined || feedbackItem._tag !== "ContextUpdate") {
      return;
    }
    const parsed = JSON.parse(feedbackItem.text) as {
      attempts: Array<{
        summary: string;
        evidenceLogs?: Array<{
          evidenceId: string;
          toolName: string | null;
          commandPreview: string | null;
          excerpt: string;
          truncated: boolean;
        }>;
      }>;
    };
    const log = parsed.attempts[0]?.evidenceLogs?.[0];
    expect(log).toBeDefined();
    expect(log?.evidenceId).toBe(EVD_ID);
    expect(log?.toolName).toBe("shell");
    expect(log?.commandPreview).toBe("pnpm test");
    expect(log?.truncated).toBe(true);
    expect(log?.excerpt).toContain("RUN v5.0.3 /repo");
    expect(log?.excerpt).toContain("FAIL test/parser.test.ts");
    expect(log?.excerpt).toContain("AssertionError");
  });
});
