import type { AgentActionHandlerInput } from "@arbor/agent-runtime";
import { CommandGateway, semanticRequestFingerprint } from "@arbor/application";
import {
  Actor,
  CommandId,
  type Execution,
  ExecutionId,
  FormationProposalId,
  LeaseGeneration,
  Principal,
  ProjectId,
  parse,
  SessionId,
  WorkspaceId,
} from "@arbor/domain";
import {
  FormationFulfillmentStoreLive,
  FormationProposalStoreLive,
} from "@arbor/persistence-sqlite";
import {
  Clock,
  FormationFulfillmentStore,
  FormationProposalStore,
  InboxProjectionStore,
  TransactionPort,
  WorkspaceRepository,
} from "@arbor/ports";
import { it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
} from "vitest";
import { ensureLegacyProjectResourceSourceFixture } from "../../../tests/support/legacy-project-resource-source.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../../tests/support/schema44-database.js";
import { ProductionDaemonService } from "../src/index.js";
import {
  MAX_DIRECT_CHILDREN_PER_LEVEL,
  proposeChildWorkspaceHandler,
} from "../src/runtime/control-actions/workspace.js";
import { buildTestSingleWorkspaceLayer } from "./support/test-composition.js";

const projectId = parse(ProjectId)("prj_018f2b3c-4d5e-7abc-8def-012345678a21");
const rootWorkspaceId = parse(WorkspaceId)(
  "ws_018f2b3c-4d5e-7abc-8def-012345678a21",
);
const proposalId = parse(FormationProposalId)(
  "fpr_018f2b3c-4d5e-7abc-8def-012345678a22",
);
const principal = parse(Principal)("user:mac-p2-governor");
const actor = parse(Actor)("user:mac-p2-governor");
let fixtureFactory:
  | Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>
  | undefined;
let fixture:
  | ReturnType<NonNullable<typeof fixtureFactory>["create"]>
  | undefined;

beforeAll(async () => {
  fixtureFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".mac-p2-formation-current-schema-",
  });
}, 120_000);

beforeEach(() => {
  if (fixtureFactory === undefined)
    throw new Error("Current schema factory is missing");
  fixture = fixtureFactory.create();
});

describe("MAC-formation fulfillment", () => {
  it.effect(
    "separates Approved from asynchronously Applied and replays without duplicates",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined)
          throw new Error("Current schema fixture is missing");
        const baseLayer = buildTestSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          projectId,
          providerTurns: [],
        });
        const app = Layer.mergeAll(
          baseLayer,
          Layer.provide(FormationProposalStoreLive, baseLayer),
          Layer.provide(FormationFulfillmentStoreLive, baseLayer),
        );
        const result = yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,'{}',0,'{}','local','Open',0,'t','t')",
                  [projectId, "formation", rootWorkspaceId],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES ('ses_018f2b3c-4d5e-7abc-8def-012345678a21','WorkspacePrimary',?,NULL,0,'t')",
                  [rootWorkspaceId],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'root',?,0,?,0,'{}','ses_018f2b3c-4d5e-7abc-8def-012345678a21',NULL,'{}',0,0,'Active','t','t')",
                  [
                    rootWorkspaceId,
                    projectId,
                    JSON.stringify({
                      purpose: "own root",
                      ownedResponsibilities: [],
                      obligations: [],
                      includes: [],
                      excludes: [],
                      interfaces: [],
                    }),
                    JSON.stringify({
                      basisResponsibilityRevision: 0,
                      addresses: [],
                    }),
                  ],
                );
                const proposal = {
                  name: "research",
                  rationale: "long-lived responsibility",
                  responsibilityDraft: {
                    purpose: "own research",
                    ownedResponsibilities: [],
                    obligations: [],
                    includes: [],
                    excludes: [],
                    interfaces: [],
                  },
                  resourceBoundaryDraft: {
                    basisResponsibilityRevision: 0,
                    addresses: [],
                  },
                  initialWork: {
                    objective: "produce first research report",
                    why: "bootstrap",
                    constraints: ["do not place real orders"],
                    completionExpectation: "verified report",
                    verificationMission: {
                      goal: "verify report",
                      criteria: [
                        {
                          criterionId: "report",
                          requirement: "report exists",
                          required: true,
                        },
                      ],
                      riskRequirements: ["no real orders"],
                    },
                  },
                };
                yield* sql.unsafe(
                  "INSERT INTO formation_proposals (proposal_id, parent_workspace_id, proposal_json, revision, state, created_at, updated_at) VALUES (?,?,?,1,'Pending','t','t')",
                  [proposalId, rootWorkspaceId, JSON.stringify(proposal)],
                );
                yield* sql.unsafe(
                  "INSERT INTO formation_fulfillments (proposal_id, proposal_revision, expected_child_workspace_id, expected_initial_work_id, state, typed_block, last_attempt_at, revision) VALUES (?,1,'ws_018f2b3c-4d5e-7abc-8def-012345678a22','wrk_018f2b3c-4d5e-7abc-8def-012345678a22','AwaitingDecision',NULL,NULL,0)",
                  [proposalId],
                );
                yield* sql.unsafe(
                  "INSERT INTO inbox_entries (workspace_id, entry_key, kind, summary, admitted_at, consumed_at, revision, updated_at) VALUES (?,?,'Governance','awaiting','t',NULL,1,'t')",
                  [rootWorkspaceId, `gov:${proposalId}:1`],
                );
              }),
            );
            yield* ensureLegacyProjectResourceSourceFixture();
            const gateway = yield* CommandGateway;
            const commandId = parse(CommandId)(
              "cmd_018f2b3c-4d5e-7abc-8def-012345678a22",
            );
            const payload = {
              proposalId,
              expectedProposalRevision: 1,
              outcome: { _tag: "Approve" as const },
            };
            const decision = yield* gateway.execute(
              {
                commandType: "RecordDecision",
                commandId,
                projectId,
                actor,
                issuedAt: "2026-10-04T00:00:00.000Z",
                payload,
              },
              { _tag: "External", principal },
              {
                _tag: "RecordDecisionAuthority",
                principal,
                commandId,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType: "RecordDecision",
                  projectId,
                  actor,
                  schemaVersion: "1",
                  payload,
                }),
                projectId,
                proposalId,
              },
            );
            const before = yield* sql.unsafe<{ state: string }>(
              "SELECT state FROM formation_fulfillments WHERE proposal_id = ?",
              [proposalId],
            );
            const daemon = yield* ProductionDaemonService;
            yield* daemon.recovery.startup;
            const afterRecovery = yield* sql.unsafe<{
              state: string;
              revision: number;
            }>(
              "SELECT state, revision FROM formation_fulfillments WHERE proposal_id = ?",
              [proposalId],
            );
            yield* daemon.daemon.pollConsumers;
            const after = yield* sql.unsafe<{
              state: string;
              revision: number;
              typed_block: string | null;
            }>(
              "SELECT state, revision, typed_block FROM formation_fulfillments WHERE proposal_id = ?",
              [proposalId],
            );
            const counts = yield* sql.unsafe<{
              workspaces: number;
              works: number;
            }>(
              "SELECT (SELECT COUNT(*) FROM workspaces) AS workspaces, (SELECT COUNT(*) FROM works) AS works",
            );
            return {
              decision: decision.resolution._tag,
              before,
              afterRecovery,
              after,
              counts,
            };
          }),
          app,
        );
        expect(result.decision).toBe("Committed");
        expect(result.before).toEqual([{ state: "PendingApplication" }]);
        expect(result.afterRecovery).toEqual([
          { state: "Applied", revision: 3 },
        ]);
        expect(result.after).toEqual([
          { state: "Applied", revision: 3, typed_block: null },
        ]);
        expect(result.counts).toEqual([{ workspaces: 2, works: 1 }]);
      }),
    120_000,
  );

  it.effect(
    "supersedes Pending proposals atomically on 1-to-1 revision at cap, N-to-1 merge, 1-to-N split, and skips Approved or foreign proposals",
    () =>
      Effect.gen(function* () {
        if (fixture === undefined)
          throw new Error("Current schema fixture is missing");
        const otherWorkspaceId = parse(WorkspaceId)(
          "ws_018f2b3c-4d5e-7abc-8def-012345678a99",
        );
        const rootSessionId = parse(SessionId)(
          "ses_018f2b3c-4d5e-7abc-8def-012345678a21",
        );
        const rootExecutionId = parse(ExecutionId)(
          "exe_018f2b3c-4d5e-7abc-8def-012345678a21",
        );
        const foreignProposalId = parse(FormationProposalId)(
          "fpr_018f2b3c-4d5e-7abc-8def-012345678a91",
        );
        const approvedProposalId = parse(FormationProposalId)(
          "fpr_018f2b3c-4d5e-7abc-8def-012345678a92",
        );
        const baseLayer = buildTestSingleWorkspaceLayer({
          databaseFile: fixture.databaseFilename,
          projectId,
          providerTurns: [],
        });
        const app = Layer.mergeAll(
          baseLayer,
          Layer.provide(FormationProposalStoreLive, baseLayer),
          Layer.provide(FormationFulfillmentStoreLive, baseLayer),
        );
        yield* Effect.provide(
          Effect.gen(function* () {
            const sql = yield* SqlClient;
            const respJson = JSON.stringify({
              purpose: "own root",
              ownedResponsibilities: [],
              obligations: [],
              includes: [],
              excludes: [],
              interfaces: [],
            });
            const boundaryJson = JSON.stringify({
              basisResponsibilityRevision: 0,
              addresses: [{ _tag: "FileTree", path: "." }],
            });
            const seedProposalJson = JSON.stringify({
              name: "seeded",
              rationale: "seeded",
              responsibilityDraft: {
                purpose: "seeded",
                ownedResponsibilities: [],
                obligations: [],
                includes: ["packages/seeded/**"],
                excludes: [],
                interfaces: [],
              },
              resourceBoundaryDraft: {
                basisResponsibilityRevision: 0,
                addresses: [{ _tag: "FileTree", path: "packages/seeded" }],
              },
            });
            yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(
                  "INSERT INTO projects (project_id, name, root_workspace_id, project_policy, project_policy_revision, default_configuration, environment_ref, lifecycle, revision, created_at, updated_at) VALUES (?,?,?,'{}',0,'{}','local','Open',0,'t','t')",
                  [projectId, "formation-supersede", rootWorkspaceId],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES (?,'WorkspacePrimary',?,NULL,0,'t')",
                  [rootSessionId, rootWorkspaceId],
                );
                yield* sql.unsafe(
                  "INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at) VALUES ('ses_018f2b3c-4d5e-7abc-8def-012345678a99','WorkspacePrimary',?,NULL,0,'t')",
                  [otherWorkspaceId],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'root',?,0,?,0,'{}',?,NULL,'{}',0,0,'Active','t','t')",
                  [
                    rootWorkspaceId,
                    projectId,
                    respJson,
                    boundaryJson,
                    rootSessionId,
                  ],
                );
                yield* sql.unsafe(
                  "INSERT INTO workspaces (workspace_id, project_id, parent_workspace_id, name, responsibility_definition, responsibility_revision, resource_boundary, resource_boundary_revision, agent_binding, primary_session_id, current_work_id, workspace_policy, workspace_policy_revision, revision, lifecycle, created_at, updated_at) VALUES (?,?,NULL,'other',?,0,?,0,'{}','ses_018f2b3c-4d5e-7abc-8def-012345678a99',NULL,'{}',0,0,'Active','t','t')",
                  [otherWorkspaceId, projectId, respJson, boundaryJson],
                );
                // Seed foreign Pending proposal (different workspace) and Approved proposal (same workspace)
                yield* sql.unsafe(
                  "INSERT INTO formation_proposals (proposal_id, parent_workspace_id, proposal_json, revision, state, created_at, updated_at) VALUES (?,?,?,1,'Pending','t','t')",
                  [foreignProposalId, otherWorkspaceId, seedProposalJson],
                );
                yield* sql.unsafe(
                  "INSERT INTO formation_fulfillments (proposal_id, proposal_revision, expected_child_workspace_id, expected_initial_work_id, state, typed_block, last_attempt_at, revision) VALUES (?,1,'ws_018f2b3c-4d5e-7abc-8def-012345678a91',NULL,'AwaitingDecision',NULL,NULL,0)",
                  [foreignProposalId],
                );
                yield* sql.unsafe(
                  "INSERT INTO inbox_entries (workspace_id, entry_key, kind, summary, admitted_at, consumed_at, revision, updated_at) VALUES (?,?,'Governance','foreign pending','t',NULL,1,'t')",
                  [otherWorkspaceId, `gov:${foreignProposalId}:1`],
                );
                yield* sql.unsafe(
                  "INSERT INTO formation_proposals (proposal_id, parent_workspace_id, proposal_json, revision, state, created_at, updated_at) VALUES (?,?,?,1,'Approved','t','t')",
                  [approvedProposalId, rootWorkspaceId, seedProposalJson],
                );
                yield* sql.unsafe(
                  "INSERT INTO formation_fulfillments (proposal_id, proposal_revision, expected_child_workspace_id, expected_initial_work_id, state, typed_block, last_attempt_at, revision) VALUES (?,1,'ws_018f2b3c-4d5e-7abc-8def-012345678a92',NULL,'PendingApplication',NULL,NULL,1)",
                  [approvedProposalId],
                );
              }),
            );

            const proposals = yield* FormationProposalStore;
            const fulfillments = yield* FormationFulfillmentStore;
            const inbox = yield* InboxProjectionStore;
            const workspaces = yield* WorkspaceRepository;
            const tx = yield* TransactionPort;
            const clock = yield* Clock;
            const handler = proposeChildWorkspaceHandler({
              proposals,
              fulfillments,
              inbox,
              workspaces,
              tx,
              clock,
            });
            const rootExecution: Execution = {
              executionId: rootExecutionId,
              projectId,
              workspaceId: rootWorkspaceId,
              binding: {
                _tag: "WorkspaceExecution",
                workspaceId: rootWorkspaceId,
                focus: { _tag: "Coordination" },
              },
              sessionId: rootSessionId,
              admittedAt: "2026-10-04T00:00:00.000Z",
              stopRequestedAt: null,
              state: { status: "Active", settlement: null },
            };
            const makeInput = (
              name: string,
              supersedesProposalIds?: ReadonlyArray<string>,
            ): AgentActionHandlerInput => {
              const draft = {
                name,
                rationale: `Own ${name}`,
                responsibilityDraft: {
                  purpose: `Own ${name}`,
                  ownedResponsibilities: [`Own ${name}`],
                  obligations: [],
                  includes: [`packages/${name}/**`],
                  excludes: [],
                  interfaces: [],
                },
                resourceBoundaryDraft: {
                  addresses: [
                    { _tag: "FileTree" as const, path: `packages/${name}` },
                  ],
                },
                ...(supersedesProposalIds === undefined
                  ? {}
                  : { supersedesProposalIds }),
              };
              return {
                action: { _tag: "ProposeChildWorkspace", proposal: draft },
                invocation: {
                  providerTurnId:
                    "ptn_018f2b3c-4d5e-7abc-8def-012345678a21" as never,
                  outputPosition: 0,
                  callRef: `call_${name}`,
                  toolName: "propose_workspace",
                  argumentsJson: JSON.stringify(draft),
                },
                execution: rootExecution,
                context: {
                  _tag: "ExecutionOrigin",
                  principal: parse(Principal)(`workspace:${rootWorkspaceId}`),
                  executionId: rootExecutionId,
                  fencingGeneration: parse(LeaseGeneration)(0),
                },
              };
            };
            const extractId = (text: string): FormationProposalId => {
              const match = /ProposalRecorded\((fpr_[A-Za-z0-9_-]+)\)/u.exec(
                text,
              );
              if (match?.[1] === undefined) {
                throw new Error(`Missing ProposalRecorded id in: ${text}`);
              }
              return parse(FormationProposalId)(match[1]);
            };

            // Seed 6 pending proposals (hit MAX_DIRECT_CHILDREN_PER_LEVEL cap)
            const seededIds: FormationProposalId[] = [];
            for (let i = 1; i <= MAX_DIRECT_CHILDREN_PER_LEVEL; i += 1) {
              const out = yield* handler.handle(makeInput(`domain-${i}`));
              expect(out._tag).toBe("Observation");
              if (out._tag !== "Observation") return;
              seededIds.push(extractId(out.observation.text));
            }
            const capBlocked = yield* handler.handle(makeInput("domain-7"));
            expect(
              capBlocked._tag === "Observation" && capBlocked.observation.text,
            ).toContain("SpanOfControlLimitReached");

            // 1. 1-to-1 revision succeeds even at cap of 6
            const firstProposalId = seededIds[0] as FormationProposalId;
            const revised = yield* handler.handle(
              makeInput("domain-1-v2", [firstProposalId]),
            );
            expect(revised._tag).toBe("Observation");
            if (revised._tag !== "Observation") return;
            expect(revised.observation.text).toContain(
              `superseded=[${firstProposalId}]`,
            );
            const revisedFirstId = extractId(revised.observation.text);
            const firstRow = yield* tx.transact(
              proposals.findById(firstProposalId),
            );
            expect(Option.isSome(firstRow) && firstRow.value.state).toBe(
              "Rejected",
            );
            const firstFulfillment = yield* tx.transact(
              fulfillments.findByProposal(firstProposalId, 1),
            );
            expect(
              Option.isSome(firstFulfillment) && firstFulfillment.value,
            ).toMatchObject({
              state: "Blocked",
              typedBlock: "FormationSuperseded",
              revision: 1,
            });
            const rootUnconsumedAfterRevise = yield* tx.transact(
              inbox.listUnconsumed(rootWorkspaceId),
            );
            expect(
              rootUnconsumedAfterRevise.some(
                (entry) => entry.entryKey === `gov:${firstProposalId}:1`,
              ),
            ).toBe(false);
            expect(
              rootUnconsumedAfterRevise.some(
                (entry) => entry.entryKey === `gov:${revisedFirstId}:1`,
              ),
            ).toBe(true);
            if (inbox.findStoredByKey !== undefined) {
              const storedFirstInbox = yield* tx.transact(
                inbox.findStoredByKey(
                  rootWorkspaceId,
                  `gov:${firstProposalId}:1`,
                ),
              );
              expect(
                Option.isSome(storedFirstInbox) &&
                  storedFirstInbox.value.consumedAt !== null,
              ).toBe(true);
            }

            // 2. N-to-1 merge supersedes two pending proposals in one call (6 -> 5 pending)
            const secondProposalId = seededIds[1] as FormationProposalId;
            const thirdProposalId = seededIds[2] as FormationProposalId;
            const merged = yield* handler.handle(
              makeInput("domain-2-3-merged", [
                secondProposalId,
                thirdProposalId,
              ]),
            );
            expect(merged._tag).toBe("Observation");
            if (merged._tag !== "Observation") return;
            expect(merged.observation.text).toContain(
              `superseded=[${secondProposalId}, ${thirdProposalId}]`,
            );
            const secondRow = yield* tx.transact(
              proposals.findById(secondProposalId),
            );
            const thirdRow = yield* tx.transact(
              proposals.findById(thirdProposalId),
            );
            expect(Option.isSome(secondRow) && secondRow.value.state).toBe(
              "Rejected",
            );
            expect(Option.isSome(thirdRow) && thirdRow.value.state).toBe(
              "Rejected",
            );
            const pendingAfterMerge = (yield* tx.transact(
              proposals.listByParent(rootWorkspaceId),
            )).filter((item) => item.state === "Pending");
            expect(pendingAfterMerge).toHaveLength(
              MAX_DIRECT_CHILDREN_PER_LEVEL - 1,
            );

            // 3. 1-to-N split idempotency + Security guard (Approved & foreign workspace skipped)
            const fourthProposalId = seededIds[3] as FormationProposalId;
            const splitA = yield* handler.handle(
              makeInput("domain-4-a", [
                fourthProposalId,
                approvedProposalId,
                foreignProposalId,
              ]),
            );
            expect(splitA._tag).toBe("Observation");
            if (splitA._tag !== "Observation") return;
            expect(splitA.observation.text).toContain(
              `superseded=[${fourthProposalId}]`,
            );
            expect(splitA.observation.text).not.toContain(approvedProposalId);
            expect(splitA.observation.text).not.toContain(foreignProposalId);

            // Second sibling referencing already-superseded fourth proposal succeeds idempotently
            const splitB = yield* handler.handle(
              makeInput("domain-4-b", [fourthProposalId]),
            );
            expect(splitB._tag).toBe("Observation");
            if (splitB._tag !== "Observation") return;
            expect(splitB.observation.text).toContain("ProposalRecorded(");
            expect(splitB.observation.text).not.toContain("superseded=");

            // Verify security guard: Approved and foreign proposals untouched
            const approvedRow = yield* tx.transact(
              proposals.findById(approvedProposalId),
            );
            expect(Option.isSome(approvedRow) && approvedRow.value.state).toBe(
              "Approved",
            );
            const approvedFulfillment = yield* tx.transact(
              fulfillments.findByProposal(approvedProposalId, 1),
            );
            expect(
              Option.isSome(approvedFulfillment) && approvedFulfillment.value,
            ).toMatchObject({ state: "PendingApplication", typedBlock: null });

            const foreignRow = yield* tx.transact(
              proposals.findById(foreignProposalId),
            );
            expect(Option.isSome(foreignRow) && foreignRow.value.state).toBe(
              "Pending",
            );
            const foreignUnconsumed = yield* tx.transact(
              inbox.listUnconsumed(otherWorkspaceId),
            );
            expect(
              foreignUnconsumed.some(
                (entry) => entry.entryKey === `gov:${foreignProposalId}:1`,
              ),
            ).toBe(true);
          }),
          app,
        );
      }),
    120_000,
  );
});

afterEach(() => {
  fixture?.cleanup();
  fixture = undefined;
});

afterAll(() => {
  fixtureFactory?.cleanup();
  fixtureFactory = undefined;
});
