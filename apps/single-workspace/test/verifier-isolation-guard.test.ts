import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CommandGateway, semanticRequestFingerprint } from "@arbor/application";
import {
  Actor,
  type AgentExecutionState,
  CommandId,
  ExecutionId,
  type LeaseGeneration,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  SessionId,
  startVerification,
  VerificationId,
  WorkId,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  BlobStorePort,
  type CanonicalProviderEvent,
  Clock,
  CpuBlobPinStore,
  CpuWorkingNotesStore,
  ExecutionDriverPort,
  ExecutionRepository,
  LeaseService,
  type ModelFacingToolDefinition,
  type PortableModelRequest,
  ProviderPort,
  RuntimeSafetyGate,
  type ToolCatalogPortService,
  type ToolRuntimePortService,
  TransactionPort,
  VerificationRepository,
  WorkspaceLongTermMemoryPort,
} from "@arbor/ports";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { FakeProviderLive } from "../../../packages/testkit/src/index.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { composeSingleWorkspaceLayerWithOptions } from "../src/composition.js";
import { TransportBoundary } from "../src/production.js";
import { makeExecutableToolHandler } from "../src/runtime/executable-tool-handler/handler.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../src/settings/project-resource-profiles.js";

const PROJECT_ID = parse(ProjectId)("prj_01960000-0000-7000-8000-000000000416");
const ROOT_WS = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000000416");
const SESSION_ID = parse(SessionId)("ses_01960000-0000-7000-8000-000000000416");
const WORK_ID = parse(WorkId)("wrk_01960000-0000-7000-8000-000000000416");
const WORK_EXEC_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000416",
);
const VERIFIER_EXEC_ID = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000000417",
);
const VERIFICATION_ID = parse(VerificationId)(
  "ver_01960000-0000-7000-8000-000000000416",
);
const HUMAN = parse(Principal)("user:local");
const AGENT_ACTOR = parse(Actor)(`workspace:${ROOT_WS}`);
const NOW = "2026-12-21T00:00:00.000Z";

const WORKING_NOTE_CANARY = "WORKING_NOTE_CANARY_INV05_ALPHA";
const BLOB_PIN_CANARY = "BLOB_PIN_CANARY_INV05_BETA";
const LONG_TERM_MEMORY_CANARY = "LONG_TERM_MEMORY_CANARY_INV05_GAMMA";

const makeCapturingProviderLayer = (
  turns: ReadonlyArray<ReadonlyArray<CanonicalProviderEvent>>,
  onRequest: (request: PortableModelRequest) => void,
) =>
  Layer.provide(
    Layer.effect(
      ProviderPort,
      Effect.gen(function* () {
        const inner = yield* ProviderPort;
        return ProviderPort.of({
          runTurn: (input) => {
            onRequest(input.request);
            return inner.runTurn(input);
          },
        });
      }),
    ),
    FakeProviderLive({ turns }),
  );

describe("Independent Verifier runtime write hard-deny & cognitive zero-sharing (#416 / INV-05)", () => {
  it("makeExecutableToolHandler deterministically hard-rejects all 6 source-write tools and non-ReadOnly tools for a bound Verifier while allowing ReadOnly tools", async () => {
    const toolDefs: ReadonlyArray<ModelFacingToolDefinition> = [
      {
        name: "read",
        version: "2",
        hash: "read-h",
        description: "read",
        schemaJson: "{}",
        capabilityMetadata: ["fs:read"],
        sideEffectSemantics: "ReadOnly",
      },
      {
        name: "fetch",
        version: "1",
        hash: "fetch-h",
        description: "fetch",
        schemaJson: "{}",
        capabilityMetadata: ["net:read"],
        sideEffectSemantics: "ReadOnly",
      },
      ...(
        ["write", "edit", "multi_edit", "patch", "delete", "move"] as const
      ).map((name) => ({
        name,
        version: name === "patch" ? "2" : "1",
        hash: `${name}-h`,
        description: name,
        schemaJson: "{}",
        capabilityMetadata: ["fs:write"] as const,
        sideEffectSemantics: "Idempotent" as const,
      })),
      {
        name: "mcp:custom_mutate",
        version: "1",
        hash: "mcp-mutate-h",
        description: "mutating mcp",
        schemaJson: "{}",
        capabilityMetadata: ["net:write"],
        sideEffectSemantics: "NonIdempotent",
      },
    ];

    const invokeSpy = vi.fn(() =>
      Effect.succeed({
        _tag: "Success" as const,
        invocationId: "tin_01960000-0000-7000-8000-000000000416" as never,
        observation: { text: "ok", truncated: false },
        resultRef: null,
        sideEffectSemantics: "ReadOnly" as const,
        regions: [],
      }),
    );
    const toolsPort = {
      invoke: invokeSpy,
    } as unknown as ToolRuntimePortService;
    const catalogPort: ToolCatalogPortService = {
      visibleRefs: () =>
        Effect.succeed(
          toolDefs.map(({ name, version, hash }) => ({ name, version, hash })),
        ),
      resolveForModel: (ref) => {
        const found = toolDefs.find((def) => def.name === ref.name);
        if (found === undefined) {
          return Effect.fail({
            _tag: "ToolDefinitionNotFound",
            toolName: ref.name,
          } as never);
        }
        return Effect.succeed(found);
      },
    };
    const verification = startVerification({
      verificationId: VERIFICATION_ID,
      workId: WORK_ID,
      targetWorkRevision: parse(WorkRevision)(1),
      missionSnapshot: {
        goal: "Verify target work independently",
        criteria: [
          {
            criterionId: "c1",
            requirement: "all checks pass",
            required: true,
          },
        ],
        riskRequirements: [],
      },
      verificationExecutionIds: [VERIFIER_EXEC_ID],
    });
    const handler = makeExecutableToolHandler(
      toolsPort,
      { now: () => Effect.succeed(NOW) },
      catalogPort,
      undefined,
      undefined,
      undefined,
      undefined,
      (execId) =>
        Effect.succeed(
          execId === VERIFIER_EXEC_ID
            ? Option.some(verification)
            : Option.none(),
        ),
    );

    const verifierExecution = {
      executionId: VERIFIER_EXEC_ID,
      projectId: PROJECT_ID,
      workspaceId: ROOT_WS,
      sessionId: SESSION_ID,
      binding: {
        _tag: "ExecutionBoundAgentBinding" as const,
        parentExecutionId: WORK_EXEC_ID,
        mission: "verification-execution-v1",
      },
      admittedAt: NOW,
      stopRequestedAt: null,
      state: { status: "Active" as const, settlement: null },
    };
    const context = {
      _tag: "ExecutionOrigin" as const,
      principal: parse(Principal)("agent:verifier"),
      executionId: VERIFIER_EXEC_ID,
      workerId: "worker-verifier",
      workerIncarnationId: "inc-verifier",
      fencingGeneration: 1 as LeaseGeneration,
    };

    const callTool = (toolName: string, position: number) =>
      Effect.runPromise(
        Effect.result(
          handler.handle({
            invocation: {
              callRef: `call_${toolName}_${position}`,
              toolName,
              argumentsJson: JSON.stringify({ path: "README.md" }),
              providerTurnId: providerTurnInferenceId(VERIFIER_EXEC_ID, 1),
              outputPosition: position,
            },
            execution: verifierExecution,
            context,
            controlBasis: {
              projectPolicyRevision: 0,
              workspacePolicyRevision: 0,
              responsibilityRevision: 0,
              resourceBoundaryRevision: 0,
              authorizationDigest: "auth-digest-verifier",
              environmentRevision: "env-rev-verifier",
            },
          }),
        ),
      );

    for (const [idx, forbidden] of [
      "write",
      "edit",
      "multi_edit",
      "patch",
      "delete",
      "move",
      "mcp:custom_mutate",
    ].entries()) {
      const outcome = await callTool(forbidden, idx);
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure).toMatchObject({
          _tag: "AgentActionRejected",
          code: "action/tool-unavailable",
        });
      }
    }
    expect(invokeSpy).not.toHaveBeenCalled();

    // ReadOnly tools (read, fetch) remain permitted for the Verifier
    for (const [idx, allowed] of ["read", "fetch"].entries()) {
      const outcome = await callTool(allowed, 100 + idx);
      expect(outcome._tag).toBe("Success");
    }
    expect(invokeSpy).toHaveBeenCalledTimes(2);
  });

  describe("Cognitive zero-sharing through real ModelDecisionService + SQLite stores", () => {
    let factory:
      | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
      | undefined;
    let fixture: ReturnType<NonNullable<typeof factory>["create"]> | undefined;

    beforeAll(async () => {
      factory = await createCurrentSchemaTestDatabaseFactory({
        prefix: ".arbor-inv05-verifier-",
      });
    }, 120_000);

    beforeEach(() => {
      if (factory === undefined) throw new Error("factory missing");
      fixture = factory.create();
    });

    afterEach(() => {
      fixture?.cleanup();
      fixture = undefined;
    }, 120_000);

    afterAll(() => {
      factory?.cleanup();
      factory = undefined;
    }, 120_000);

    it("never leaks cpu_working_notes, cpu_blob_pins, or workspace-memory/ into Independent Verifier prompts while WorkspaceWork on the same workspace loads them", async () => {
      if (fixture === undefined) throw new Error("fixture missing");
      const projectRoot = join(fixture.directory, "repo");
      mkdirSync(projectRoot, { recursive: true });
      writeFileSync(join(projectRoot, "app.ts"), "export const ok = 1;\n");

      const capturedWorkRequests: PortableModelRequest[] = [];
      const capturedVerifierRequests: PortableModelRequest[] = [];
      let capturePhase: "work" | "verifier" = "work";
      const providerLayer = makeCapturingProviderLayer(
        [
          [
            { _tag: "TextDelta", text: "work-turn-1" },
            { _tag: "TurnCompleted", finishReason: "Stop" },
          ],
          [
            { _tag: "TextDelta", text: "work-turn-2" },
            { _tag: "TurnCompleted", finishReason: "Stop" },
          ],
          [
            { _tag: "TextDelta", text: "verifier-turn-1" },
            { _tag: "TurnCompleted", finishReason: "Stop" },
          ],
          [
            { _tag: "TextDelta", text: "verifier-turn-2" },
            { _tag: "TurnCompleted", finishReason: "Stop" },
          ],
        ],
        (request) => {
          if (capturePhase === "work") {
            capturedWorkRequests.push(request);
          } else {
            capturedVerifierRequests.push(request);
          }
        },
      );

      const layer = composeSingleWorkspaceLayerWithOptions(
        {
          databaseFile: fixture.databaseFilename,
          projectId: PROJECT_ID,
          projectResourceProfiles: makeProjectResourceProfilePort(
            projectResourceProfilesFromEnvironment({
              ARBOR_PROJECT_ROOT: projectRoot,
              ARBOR_PROJECT_PROFILE_VERSION: "1",
            }),
          ),
          governance: {
            authenticatedHumans: [HUMAN],
            directParentOf: [],
          },
          processExecutionMode: "Disabled",
        },
        {
          providerLayer,
          allowTrustedLocalForFunctionalTests: true,
        },
      );

      const runtime = ManagedRuntime.make(layer);
      try {
        await runtime.runPromise(
          Effect.gen(function* () {
            const boundary = yield* TransportBoundary;
            const gateway = yield* CommandGateway;
            const tx = yield* TransactionPort;
            const clock = yield* Clock;
            const blobs = yield* BlobStorePort;
            const executions = yield* ExecutionRepository;
            const leases = yield* LeaseService;
            const safetyGate = yield* RuntimeSafetyGate;
            const verifications = yield* VerificationRepository;
            const workingNotes = yield* CpuWorkingNotesStore;
            const blobPinsOpt = yield* Effect.serviceOption(CpuBlobPinStore);
            expect(Option.isSome(blobPinsOpt)).toBe(true);
            const blobPins = Option.getOrThrow(blobPinsOpt);
            const longTermMemory = yield* WorkspaceLongTermMemoryPort;
            const driver = yield* ExecutionDriverPort;
            const now = yield* clock.now();

            // Create Project + Root Workspace + Primary Session via canonical CommandGateway
            const createRes = yield* boundary.submission.submit(
              HUMAN,
              { _tag: "External", principal: HUMAN },
              {
                commandType: "CreateProject",
                commandId: "cmd_01960000-0000-7000-8000-000000000416",
                projectId: PROJECT_ID,
                actor: "user:local",
                issuedAt: now,
                payload: {
                  name: "inv05-verifier-zero-share",
                  revision: 0,
                  projectPolicy: {},
                  projectPolicyRevision: 0,
                  defaultConfiguration: {},
                  environmentRef: "env:local",
                  rootWorkspaceId: ROOT_WS,
                  primarySession: {
                    sessionId: SESSION_ID,
                    contextEpoch: 0,
                  },
                  rootWorkspace: {
                    name: "root",
                    responsibilityDefinition: {
                      purpose: "Own app.ts",
                      ownedResponsibilities: [],
                      obligations: [],
                      includes: [],
                      excludes: [],
                      interfaces: [],
                    },
                    responsibilityRevision: 0,
                    resourceSelection: {
                      _tag: "Profile",
                      resourceProfileRef: "project-root",
                      version: "1",
                    },
                    agentBinding: {
                      _tag: "ResponsibilityBoundAgentBinding",
                      workspaceId: ROOT_WS,
                    },
                    workspacePolicy: {},
                    workspacePolicyRevision: 0,
                    revision: 0,
                  },
                },
              },
            );
            expect(createRes).toMatchObject({
              ok: true,
              body: { resolution: "Committed" },
            });

            // Assign a Work on the Root Workspace via canonical CommandGateway
            const assignCommandId = parse(CommandId)(
              "cmd_01960000-0000-7000-8000-000000000417",
            );
            const assignPayload = {
              workId: WORK_ID,
              workspaceId: ROOT_WS,
              expectedWorkspaceRevision: 0,
              objective: "Verify zero cognitive sharing",
              why: "INV-05 guard",
              constraints: [],
              completionExpectation: "all checks pass",
              verificationMission: {
                goal: "Verify app.ts independently",
                criteria: [
                  {
                    criterionId: "c1",
                    requirement: "app.ts exports ok = 1",
                    required: true,
                  },
                ],
                riskRequirements: [],
              },
              provenance: {
                predecessorWorkId: null,
                reason: "INV-05 guard",
              },
              revision: parse(WorkRevision)(1),
            };
            const assignRes = yield* gateway.execute(
              {
                commandType: "AssignWork",
                commandId: assignCommandId,
                projectId: PROJECT_ID,
                actor: parse(Actor)("user:local"),
                issuedAt: now,
                payload: assignPayload,
              },
              { _tag: "External", principal: HUMAN },
              {
                _tag: "AssignWorkAuthority",
                principal: HUMAN,
                commandId: assignCommandId,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "AssignWork",
                  projectId: PROJECT_ID,
                  actor: parse(Actor)("user:local"),
                  schemaVersion: "1",
                  payload: assignPayload,
                }),
                projectId: PROJECT_ID,
                targetWorkspaceId: ROOT_WS,
              } as never,
            );
            expect(assignRes.resolution._tag).toBe("Committed");

            // Admit Work execution, bound Verifier execution, Verification, and cognitive canaries
            const { workGeneration, verifierGeneration } = yield* tx.transact(
              Effect.gen(function* () {
                yield* executions.admitExecution({
                  executionId: WORK_EXEC_ID,
                  projectId: PROJECT_ID,
                  workspaceId: ROOT_WS,
                  sessionId: SESSION_ID,
                  binding: {
                    _tag: "WorkspaceExecution",
                    workspaceId: ROOT_WS,
                    episode: {
                      _tag: "WorkEpisode",
                      workId: WORK_ID,
                      targetWorkRevision: parse(WorkRevision)(1),
                    },
                  },
                  admittedAt: now,
                  stopRequestedAt: null,
                  state: { status: "Active", settlement: null },
                });
                yield* executions.admitExecution({
                  executionId: VERIFIER_EXEC_ID,
                  projectId: PROJECT_ID,
                  workspaceId: ROOT_WS,
                  sessionId: SESSION_ID,
                  binding: {
                    _tag: "ExecutionBoundAgentBinding",
                    parentExecutionId: WORK_EXEC_ID,
                    mission: "verification-execution-v1",
                  },
                  admittedAt: now,
                  stopRequestedAt: null,
                  state: { status: "Active", settlement: null },
                });
                yield* verifications.insert(
                  startVerification({
                    verificationId: VERIFICATION_ID,
                    workId: WORK_ID,
                    targetWorkRevision: parse(WorkRevision)(1),
                    missionSnapshot: {
                      goal: "Verify app.ts independently",
                      criteria: [
                        {
                          criterionId: "c1",
                          requirement: "app.ts exports ok = 1",
                          required: true,
                        },
                      ],
                      riskRequirements: [],
                    },
                    verificationExecutionIds: [VERIFIER_EXEC_ID],
                  }),
                  PROJECT_ID,
                  ROOT_WS,
                );
                yield* verifications.bindExecution(
                  VERIFICATION_ID,
                  VERIFIER_EXEC_ID,
                  now,
                );
                const workLease = yield* leases.acquire(
                  WORK_EXEC_ID,
                  "worker-inv05",
                  "inc-inv05",
                );
                const verifierLease = yield* leases.acquire(
                  VERIFIER_EXEC_ID,
                  "worker-inv05",
                  "inc-inv05",
                );

                // Populate ALL 3 cognitive stores on the verified workspace:
                // 1. Pinned blob in cpu_blob_pins
                const pinnedBlobId = yield* blobs.put(
                  new TextEncoder().encode(
                    `Externalized output containing ${BLOB_PIN_CANARY}`,
                  ),
                );
                yield* blobPins.pin({
                  blobId: pinnedBlobId,
                  ownerKind: "WORKING_NOTE",
                  ownerId: `${SESSION_ID}:0:secret_draft`,
                  workspaceId: ROOT_WS,
                  frontierEpoch: 0,
                  trust: {
                    trustLevel: "UNTRUSTED_DATA",
                    externalTainted: false,
                  },
                  createdAt: now,
                });
                // 2. Active working note in cpu_working_notes referencing pinned blob
                yield* workingNotes.upsert({
                  sessionId: SESSION_ID,
                  workspaceId: ROOT_WS,
                  frontierEpoch: 0,
                  noteKey: "secret_draft",
                  version: 1,
                  status: "ACTIVE",
                  valueMode: "BLOB_REF",
                  inlineJson: `${WORKING_NOTE_CANARY} ref=${BLOB_PIN_CANARY}`,
                  blobId: pinnedBlobId,
                  previewText: `${WORKING_NOTE_CANARY} (${BLOB_PIN_CANARY})`,
                  charCount: 64,
                  trust: {
                    trustLevel: "UNTRUSTED_DATA",
                    sourceKind: "MODEL_DERIVED",
                    externalTainted: false,
                  },
                  sourceRegRef: null,
                  invalidateReason: null,
                  materializedAtContextEpoch: 0,
                  updatedAt: now,
                });
                return {
                  workGeneration: workLease.generation,
                  verifierGeneration: verifierLease.generation,
                };
              }),
            );

            // 3. Long-term workspace memory under workspace-memory/<wsId>/MEMORY.md
            yield* longTermMemory.writeIndex(
              ROOT_WS,
              `# Workspace Memory\n- ${LONG_TERM_MEMORY_CANARY}\n`,
            );
            yield* longTermMemory.writeTopic(
              ROOT_WS,
              "private-notes",
              `Topic details: ${LONG_TERM_MEMORY_CANARY}`,
            );

            const runOneTurn = (
              execution: {
                readonly executionId: ExecutionId;
                readonly binding:
                  | {
                      readonly _tag: "WorkspaceExecution";
                      readonly workspaceId: WorkspaceId;
                      readonly episode: {
                        readonly _tag: "WorkEpisode";
                        readonly workId: WorkId;
                        readonly targetWorkRevision: WorkRevision;
                      };
                    }
                  | {
                      readonly _tag: "ExecutionBoundAgentBinding";
                      readonly parentExecutionId: ExecutionId;
                      readonly mission: string;
                    };
              },
              principal: Principal,
              episode: NonNullable<AgentExecutionState["episode"]>,
              generation: LeaseGeneration,
              currentMode: string,
            ) =>
              driver.drive({
                execution: {
                  executionId: execution.executionId,
                  projectId: PROJECT_ID,
                  workspaceId: ROOT_WS,
                  sessionId: SESSION_ID,
                  binding: execution.binding,
                  admittedAt: now,
                  stopRequestedAt: null,
                  state: { status: "Active", settlement: null },
                },
                agentExecutionState: {
                  executionId: execution.executionId,
                  episode,
                  wakeReason: { _tag: "WorkSelected" },
                  currentMode,
                  activeSkillRefs: [],
                  turnNo: 0,
                  recentDirectiveRefs: [],
                  recentActionFingerprints: [],
                  updatedAt: now,
                },
                wakeReason: { _tag: "WorkSelected" },
                context: {
                  _tag: "ExecutionOrigin",
                  principal,
                  executionId: execution.executionId,
                  workerId: "worker-inv05",
                  workerIncarnationId: "inc-inv05",
                  fencingGeneration: generation,
                },
                safetyGate,
              });

            // Positive control: WorkspaceWork execution DOES receive working notes + MEMORY.md
            yield* runOneTurn(
              {
                executionId: WORK_EXEC_ID,
                binding: {
                  _tag: "WorkspaceExecution",
                  workspaceId: ROOT_WS,
                  episode: {
                    _tag: "WorkEpisode",
                    workId: WORK_ID,
                    targetWorkRevision: parse(WorkRevision)(1),
                  },
                },
              },
              parse(Principal)(String(AGENT_ACTOR)),
              {
                _tag: "WorkEpisode",
                workId: WORK_ID,
                targetWorkRevision: parse(WorkRevision)(1),
              },
              workGeneration,
              "execute",
            );

            // Subject under test: Independent Verifier execution on the EXACT same workspace
            capturePhase = "verifier";
            yield* runOneTurn(
              {
                executionId: VERIFIER_EXEC_ID,
                binding: {
                  _tag: "ExecutionBoundAgentBinding",
                  parentExecutionId: WORK_EXEC_ID,
                  mission: "verification-execution-v1",
                },
              },
              parse(Principal)("agent:verifier"),
              {
                _tag: "ExecutionBoundEpisode",
                executionId: VERIFIER_EXEC_ID,
              },
              verifierGeneration,
              "verify",
            );
          }),
        );

        expect(capturedWorkRequests.length).toBeGreaterThanOrEqual(1);
        expect(capturedVerifierRequests.length).toBeGreaterThanOrEqual(1);
        const workRequestJson = JSON.stringify(capturedWorkRequests[0]);

        // Positive control proves our cognitive fixtures really flowed into WorkspaceWork
        expect(workRequestJson).toContain(WORKING_NOTE_CANARY);
        expect(workRequestJson).toContain(LONG_TERM_MEMORY_CANARY);

        // INV-05 Cognitive Zero-Sharing: EVERY Verifier prompt MUST NOT contain ANY workspace
        // working notes, pinned blob refs, or long-term workspace memory!
        for (const verifierRequest of capturedVerifierRequests) {
          const verifierRequestJson = JSON.stringify(verifierRequest);
          expect(verifierRequestJson).not.toContain(WORKING_NOTE_CANARY);
          expect(verifierRequestJson).not.toContain(BLOB_PIN_CANARY);
          expect(verifierRequestJson).not.toContain(LONG_TERM_MEMORY_CANARY);
          expect(verifierRequestJson).not.toContain("workspace-memory/");

          // Verifier tool surface MUST expose read-only/verification tools and MUST NOT
          // expose any source-write tools or memory/notes tools
          const verifierToolNames = verifierRequest.toolDefinitions.map(
            (tool) => tool.name,
          );
          expect(verifierToolNames).toContain("read");
          expect(verifierToolNames).toContain("shell");
          expect(verifierToolNames).toContain("conclude_verification");
          for (const forbidden of [
            "write",
            "edit",
            "multi_edit",
            "patch",
            "delete",
            "move",
            "mem",
            "workspace_memory_read",
          ]) {
            expect(verifierToolNames).not.toContain(forbidden);
          }
        }
      } finally {
        await runtime.dispose();
      }
    }, 60_000);
  });
});
