import { DatabaseSync } from "node:sqlite";
import {
  AuthorityResolverPort,
  type AuthorizeWorkspaceSandboxPayload,
  CommandGateway,
  CommandHandlerRegistry,
  decodeExternalCommand,
  loadWorkspaceSandboxAuthorizationSnapshot,
  type RevokeWorkspaceSandboxAuthorizationPayload,
  resolveCurrentWorkspaceSandboxAuthorization,
  semanticRequestFingerprint,
  type WorkspaceSandboxAuthorizationResult,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  type CommandSubmissionContext,
  ExecutionId,
  effectiveWorkspaceSshAgentForwarding,
  executionEpisode,
  LeaseGeneration,
  type NetworkPolicyV1,
  Principal,
  ProjectId,
  parse,
  providerTurnInferenceId,
  SessionId,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  ActionApprovalStore,
  Clock,
  CommandStore,
  ExecutionRepository,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCurrentSchemaTestDatabaseFactory,
  type Schema42TestDatabase,
} from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/index.js";
import { allocateWorkspaceSandboxHandler } from "../src/runtime/control-actions/workspace.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";

const projectId = parse(ProjectId)("prj_01960000-0000-7000-8000-000000004271");
const rootId = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000004272");
const childId = parse(WorkspaceId)("ws_01960000-0000-7000-8000-000000004273");
const rootSessionId = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000004274",
);
const childSessionId = parse(SessionId)(
  "ses_01960000-0000-7000-8000-000000004275",
);
const parentWorkId = parse(WorkId)("wrk_01960000-0000-7000-8000-000000004276");
const parentExecutionId = parse(ExecutionId)(
  "exe_01960000-0000-7000-8000-000000004277",
);
const humanPrincipal = parse(Principal)("user:local");
const humanActor = parse(Actor)("user:local");
const parentPrincipal = parse(Principal)("agent:parent");
const parentActor = parse(Actor)("agent:parent");
const NOW = "2026-12-20T12:00:00.000Z";
const LATER = "2099-06-20T18:00:00.000Z";
const MUCH_LATER = "2099-12-21T18:00:00.000Z";
const EXPIRES = "2099-12-20T12:05:00.000Z";

const humanContext: CommandSubmissionContext = {
  _tag: "External",
  principal: humanPrincipal,
};

const parentContext: CommandSubmissionContext = {
  _tag: "ExecutionOrigin",
  principal: parentPrincipal,
  executionId: parentExecutionId,
  fencingGeneration: parse(LeaseGeneration)(1),
};

const cmdId = (n: number) =>
  parse(CommandId)(
    `cmd_01960000-0000-7000-8000-${String(n).padStart(12, "0")}`,
  );

let factory: Awaited<ReturnType<typeof createCurrentSchemaTestDatabaseFactory>>;

const seedProjectAndWorkspaces = (databaseFilename: string) => {
  const db = new DatabaseSync(databaseFilename);
  try {
    db.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    db.prepare(
      `INSERT INTO projects (
         project_id, name, root_workspace_id, project_policy,
         project_policy_revision, default_configuration, environment_ref,
         lifecycle, revision, created_at, updated_at
       ) VALUES (?, 'V4 Ledger Test', ?, '{}', 0, '{}', 'env:local', 'Open', 0, ?, ?)`,
    ).run(projectId, rootId, NOW, NOW);

    for (const [workspaceId, parentWorkspaceId, sessionId, name] of [
      [rootId, null, rootSessionId, "Root"],
      [childId, rootId, childSessionId, "Child"],
    ] as const) {
      db.prepare(
        `INSERT INTO sessions (session_id, binding_kind, workspace_id, execution_id, context_epoch, created_at)
         VALUES (?, 'WorkspacePrimary', ?, NULL, 0, ?)`,
      ).run(sessionId, workspaceId, NOW);
      db.prepare(
        `INSERT INTO workspaces (
           workspace_id, project_id, parent_workspace_id, name,
           responsibility_definition, responsibility_revision,
           resource_boundary, resource_boundary_revision,
           agent_binding, primary_session_id, current_work_id,
           workspace_policy, workspace_policy_revision, revision, lifecycle,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, '{}', 0, '{"basisResponsibilityRevision":0,"addresses":[]}', 0,
                   ?, ?, NULL, '{}', 0, 0, 'Active', ?, ?)`,
      ).run(
        workspaceId,
        projectId,
        parentWorkspaceId,
        name,
        JSON.stringify({
          _tag: "ResponsibilityBoundAgentBinding",
          workspaceId,
        }),
        sessionId,
        NOW,
        NOW,
      );
    }

    db.prepare(
      `INSERT INTO works (
         work_id, project_id, workspace_id, objective, why,
         constraints, completion_expectation, verification_mission,
         provenance, revision, lifecycle, created_at, updated_at
       ) VALUES (?, ?, ?, 'obj', 'why', '[]', 'done',
                 '{"goal":"g","criteria":[],"riskRequirements":[]}',
                 '{"predecessorWorkId":null,"reason":"root"}', 0, 'Open', ?, ?)`,
    ).run(parentWorkId, projectId, rootId, NOW, NOW);

    db.prepare(
      `INSERT INTO executions (
         execution_id, project_id, binding_kind, workspace_id, session_id,
         episode_kind, episode_ref, episode_revision, parent_execution_id,
         mission, admitted_at, stop_requested_at, settlement_kind, settlement_json, settled_at
       ) VALUES (?, ?, 'workspace', ?, ?, 'WorkEpisode', ?, 0, NULL, NULL, ?, NULL, NULL, NULL, NULL)`,
    ).run(
      parentExecutionId,
      projectId,
      rootId,
      rootSessionId,
      parentWorkId,
      NOW,
    );

    db.prepare(
      `INSERT INTO execution_leases (
         execution_id, worker_id, worker_incarnation_id, generation, expires_at, updated_at
       ) VALUES (?, 'worker:test', 'inc:test', 1, ?, ?)`,
    ).run(parentExecutionId, EXPIRES, NOW);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
};

const makeAuthorizePayload = (
  overrides: Partial<AuthorizeWorkspaceSandboxPayload> & {
    readonly workspaceId?: WorkspaceId;
  } = {},
): AuthorizeWorkspaceSandboxPayload => ({
  workspaceId: overrides.workspaceId ?? rootId,
  expectedAuthorizationRevision: overrides.expectedAuthorizationRevision ?? 0,
  expectedResourceBoundaryRevision:
    overrides.expectedResourceBoundaryRevision ?? 0,
  expectedWorkspacePolicyRevision:
    overrides.expectedWorkspacePolicyRevision ?? 0,
  profile: overrides.profile ?? "WorkspaceWrite",
  providerId: overrides.providerId ?? "linux-bwrap",
  networkPolicy: overrides.networkPolicy ?? {
    version: 1,
    mode: "Enabled",
    destinations: [],
  },
  ...(overrides.sshAgentForwarding === undefined
    ? {}
    : { sshAgentForwarding: overrides.sshAgentForwarding }),
  expiresAt: overrides.expiresAt === undefined ? null : overrides.expiresAt,
  source: overrides.source ?? { kind: "Human" },
});

const governance = {
  authenticatedHumans: [humanPrincipal],
  directParentOf: [],
};

const withApp = <A>(
  fn: (helpers: {
    readonly authorize: (
      n: number,
      payload: AuthorizeWorkspaceSandboxPayload,
      context?: CommandSubmissionContext,
    ) => Effect.Effect<
      import("@arbor/domain").CommandReceipt<
        WorkspaceSandboxAuthorizationResult,
        import("@arbor/application").CommandRejection
      >,
      unknown,
      never
    >;
    readonly revoke: (
      n: number,
      payload: RevokeWorkspaceSandboxAuthorizationPayload,
    ) => Effect.Effect<
      import("@arbor/domain").CommandReceipt<
        WorkspaceSandboxAuthorizationResult,
        import("@arbor/application").CommandRejection
      >,
      unknown,
      never
    >;
    readonly resolveCurrent: (
      workspaceId: WorkspaceId,
    ) => Effect.Effect<
      import("@arbor/domain").WorkspaceSandboxAuthorizationResolution,
      unknown,
      never
    >;
    readonly allocateChild: (input: {
      readonly position: number;
      readonly profile: "ReadOnly" | "WorkspaceWrite";
      readonly networkPolicy: NetworkPolicyV1;
      readonly sshAgentForwarding?: boolean;
      readonly expiresAt: string | null;
    }) => Effect.Effect<unknown, unknown, never>;
    readonly perms: import("@arbor/ports").WorkspacePermissionStoreService;
    readonly actionApprovals: import("@arbor/ports").ActionApprovalStoreService;
    readonly tx: import("@arbor/ports").TransactionPortService;
  }) => Effect.Effect<A, unknown, never>,
): Promise<A> => {
  const dbFixture: Schema42TestDatabase = factory.create();
  seedProjectAndWorkspaces(dbFixture.databaseFilename);
  const appLayer = buildSingleWorkspaceLayer({
    databaseFile: dbFixture.databaseFilename,
    governance,
  });
  return Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const gateway = yield* CommandGateway;
          const resolver = yield* AuthorityResolverPort;
          const registry = yield* CommandHandlerRegistry;
          const commandStore = yield* CommandStore;
          const workspaces = yield* WorkspaceRepository;
          const executions = yield* ExecutionRepository;
          const authorizations = yield* WorkspaceSandboxAuthorizationStore;
          const perms = yield* WorkspacePermissionStore;
          const actionApprovals = yield* ActionApprovalStore;
          const clock = yield* Clock;
          const loadInputs =
            yield* makeFallibleRepositoryInputsLoader(governance);

          const dispatch = <P extends { readonly workspaceId: WorkspaceId }, R>(
            n: number,
            commandType:
              | "AuthorizeWorkspaceSandbox"
              | "RevokeWorkspaceSandboxAuthorization",
            payload: P,
            context: CommandSubmissionContext = humanContext,
          ) =>
            Effect.gen(function* () {
              const currentNow = yield* clock.now();
              const commandId = cmdId(n);
              const actor =
                context._tag === "External" ? humanActor : parentActor;
              const envelope = {
                commandType,
                commandId,
                projectId,
                actor,
                issuedAt: currentNow,
                payload,
              };
              if (context._tag === "External") {
                const decoded = decodeExternalCommand({
                  ...envelope,
                  actor: String(actor),
                });
                expect(decoded.ok).toBe(true);
              }
              const loaded = yield* loadInputs(envelope as never);
              const parentFacts =
                context._tag === "ExecutionOrigin"
                  ? yield* tx.transact(
                      Effect.gen(function* () {
                        const exec = Option.getOrThrow(
                          yield* executions.findById(context.executionId),
                        );
                        const snapshot =
                          yield* loadWorkspaceSandboxAuthorizationSnapshot(
                            { workspaces, authorizations },
                            projectId,
                            exec.workspaceId,
                          );
                        const episodeBinding = executionEpisode(exec);
                        return {
                          execution: {
                            executionId: exec.executionId,
                            projectId: exec.projectId,
                            workspaceId: exec.workspaceId,
                            status: exec.state.status,
                            ...(episodeBinding === undefined
                              ? {}
                              : { episodeBinding }),
                          },
                          snapshot,
                        };
                      }),
                    )
                  : undefined;
              const authority = yield* resolver.resolve({
                envelope,
                principal: context.principal,
                submissionContext: context,
                semanticRequestFingerprint: semanticRequestFingerprint({
                  commandType,
                  projectId,
                  actor,
                  schemaVersion: "1",
                  payload,
                }),
                canonicalFacts: {
                  ...loaded.canonicalFacts,
                  ...(parentFacts === undefined
                    ? {}
                    : { execution: parentFacts.execution }),
                },
                grants: loaded.grants,
                governance: loaded.governance,
                policy: loaded.policy,
                ...(parentFacts === undefined
                  ? {}
                  : {
                      workspaceSandboxAuthorizationSnapshot:
                        parentFacts.snapshot,
                      workspaceSandboxAuthorizationNow: currentNow,
                    }),
              });
              return yield* gateway.execute<P, R>(envelope, context, authority);
            });

          const resolveCurrent = (workspaceId: WorkspaceId) =>
            Effect.gen(function* () {
              const currentNow = yield* clock.now();
              return yield* tx.transact(
                resolveCurrentWorkspaceSandboxAuthorization(
                  { workspaces, authorizations },
                  { projectId, workspaceId, now: currentNow },
                ),
              );
            });

          const allocateChild = (input: {
            readonly position: number;
            readonly profile: "ReadOnly" | "WorkspaceWrite";
            readonly networkPolicy: NetworkPolicyV1;
            readonly sshAgentForwarding?: boolean;
            readonly expiresAt: string | null;
          }) =>
            Effect.gen(function* () {
              const execution = Option.getOrThrow(
                yield* tx.transact(executions.findById(parentExecutionId)),
              );
              const handler = allocateWorkspaceSandboxHandler({
                gateway,
                commandHandlerRegistry: registry,
                commandReceipts: commandStore,
                workspaces,
                authorizations,
                clock,
                tx,
                placement: {
                  resolveChildRef: (_parent: WorkspaceId, ref: string) =>
                    Effect.succeed(
                      ref === "wref_child"
                        ? Option.some({
                            _tag: "ResolvedChildPlacementRef",
                            projectId,
                            targetWorkspaceId: childId,
                            targetWorkspaceRevision: 0,
                            refEncodingVersion: 1,
                          })
                        : Option.none(),
                    ),
                } as never,
              });
              return yield* handler.handle({
                execution,
                context: parentContext,
                action: {
                  _tag: "AllocateWorkspaceSandbox",
                  targetWorkspaceRef: "wref_child",
                  profile: input.profile,
                  networkPolicy: input.networkPolicy,
                  ...(input.sshAgentForwarding === undefined
                    ? {}
                    : { sshAgentForwarding: input.sshAgentForwarding }),
                  expiresAt: input.expiresAt,
                },
                invocation: {
                  providerTurnId: providerTurnInferenceId(parentExecutionId, 0),
                  outputPosition: input.position,
                  callRef: `alloc-${input.position}`,
                  toolName: "allocate_workspace_sandbox",
                  argumentsJson: "{}",
                },
              });
            });

          return yield* fn({
            authorize: (n, payload, context) =>
              dispatch<
                AuthorizeWorkspaceSandboxPayload,
                WorkspaceSandboxAuthorizationResult
              >(n, "AuthorizeWorkspaceSandbox", payload, context),
            revoke: (n, payload) =>
              dispatch<
                RevokeWorkspaceSandboxAuthorizationPayload,
                WorkspaceSandboxAuthorizationResult
              >(
                n,
                "RevokeWorkspaceSandboxAuthorization",
                payload,
                humanContext,
              ),
            resolveCurrent,
            allocateChild,
            perms,
            actionApprovals,
            tx,
          });
        }),
        appLayer,
      ),
    ),
  ).finally(() => dbFixture.cleanup());
};

describe("V4-S1 #427 WorkspaceSandboxAuthorization ledger, human partial-tightening lock, and revocation cleanup", () => {
  beforeAll(async () => {
    factory = await createCurrentSchemaTestDatabaseFactory();
  }, 120_000);

  afterAll(() => {
    factory?.cleanup();
  });

  it("enforces sshAgentForwarding ceiling on Parent allocation and persists sshAgentForwarding cleanly", async () => {
    await withApp(({ authorize, resolveCurrent, allocateChild }) =>
      Effect.gen(function* () {
        // Human grants Root with sshAgentForwarding = false (default)
        const rootRev1 = yield* authorize(
          1,
          makeAuthorizePayload({ workspaceId: rootId }),
        );
        expect(rootRev1.resolution._tag).toBe("Committed");
        if (rootRev1.resolution._tag === "Committed") {
          expect(
            effectiveWorkspaceSshAgentForwarding(
              rootRev1.resolution.result.authorization as never,
            ),
          ).toBe(false);
        }

        // Parent tries to delegate sshAgentForwarding = true when Parent lacks it -> rejected
        const deniedNoSsh = yield* authorize(
          2,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 0,
            sshAgentForwarding: true,
            source: { kind: "Parent", expectedParentAuthorizationRevision: 1 },
          }),
          parentContext,
        );
        expect(deniedNoSsh.resolution._tag).toBe("TerminalRejected");

        // Human grants Root sshAgentForwarding = true (rev 2)
        const rootRev2 = yield* authorize(
          3,
          makeAuthorizePayload({
            workspaceId: rootId,
            expectedAuthorizationRevision: 1,
            sshAgentForwarding: true,
          }),
        );
        expect(rootRev2.resolution._tag).toBe("Committed");

        // Parent can now delegate sshAgentForwarding = true to Child via allocate_workspace_sandbox
        const allocObs = yield* allocateChild({
          position: 0,
          profile: "WorkspaceWrite",
          networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
          sshAgentForwarding: true,
          expiresAt: null,
        });
        expect(allocObs).toMatchObject({ _tag: "Observation" });

        const resolvedChild = yield* resolveCurrent(childId);
        expect(resolvedChild._tag).toBe("Authorized");
        if (resolvedChild._tag === "Authorized") {
          expect(
            effectiveWorkspaceSshAgentForwarding(resolvedChild.authorization),
          ).toBe(true);
        }

        // Exact replay of the same allocate_workspace_sandbox call succeeds idempotently
        const replayObs = yield* allocateChild({
          position: 0,
          profile: "WorkspaceWrite",
          networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
          sshAgentForwarding: true,
          expiresAt: null,
        });
        expect(replayObs).toMatchObject({ _tag: "Observation" });
      }),
    );
  });

  it("blocks Parent re-widening across every dimension after Human partial tightening, including 2-step narrow-then-widen bypass", async () => {
    await withApp(({ authorize, resolveCurrent, allocateChild }) =>
      Effect.gen(function* () {
        // Human grants Root full ceiling: WorkspaceWrite x Enabled x sshAgentForwarding=true x persistent
        expect(
          (yield* authorize(
            10,
            makeAuthorizePayload({
              workspaceId: rootId,
              sshAgentForwarding: true,
            }),
          )).resolution._tag,
        ).toBe("Committed");

        // Parent initially grants Child full ceiling (rev 1)
        expect(
          (yield* authorize(
            11,
            makeAuthorizePayload({
              workspaceId: childId,
              expectedAuthorizationRevision: 0,
              sshAgentForwarding: true,
              source: {
                kind: "Parent",
                expectedParentAuthorizationRevision: 1,
              },
            }),
            parentContext,
          )).resolution._tag,
        ).toBe("Committed");

        // Human partially tightens Child (rev 2):
        //   profile: ReadOnly (was WorkspaceWrite)
        //   networkPolicy: Restricted(["https://api.example.com"]) (was Enabled)
        //   sshAgentForwarding: false (was true)
        //   expiresAt: LATER (was null)
        const humanTighten = yield* authorize(
          12,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 1,
            profile: "ReadOnly",
            networkPolicy: {
              version: 1,
              mode: "Restricted",
              destinations: ["https://api.example.com"],
            },
            sshAgentForwarding: false,
            expiresAt: LATER,
            source: { kind: "Human" },
          }),
        );
        expect(humanTighten.resolution._tag).toBe("Committed");

        const baseWithinHuman: Partial<AuthorizeWorkspaceSandboxPayload> = {
          workspaceId: childId,
          expectedAuthorizationRevision: 2,
          profile: "ReadOnly",
          networkPolicy: {
            version: 1,
            mode: "Restricted",
            destinations: ["https://api.example.com"],
          },
          sshAgentForwarding: false,
          expiresAt: LATER,
          source: { kind: "Parent", expectedParentAuthorizationRevision: 1 },
        };

        // Parent attempts to widen each individual dimension -> ALL deterministically rejected!
        const wideningAttempts: ReadonlyArray<
          Partial<AuthorizeWorkspaceSandboxPayload>
        > = [
          { profile: "WorkspaceWrite" },
          { networkPolicy: { version: 1, mode: "Enabled", destinations: [] } },
          {
            networkPolicy: {
              version: 1,
              mode: "Restricted",
              destinations: [
                "https://api.example.com",
                "https://extra.example.com",
              ],
            },
          },
          { sshAgentForwarding: true },
          { expiresAt: null },
          { expiresAt: MUCH_LATER },
        ];

        for (const [idx, patch] of wideningAttempts.entries()) {
          const receipt = yield* authorize(
            20 + idx,
            makeAuthorizePayload({ ...baseWithinHuman, ...patch }),
            parentContext,
          );
          expect(receipt.resolution).toMatchObject({
            _tag: "TerminalRejected",
            error: {
              _tag: "AuthorityDenied",
              reason:
                "Parent allocation cannot widen a Human Workspace authorization ceiling",
            },
          });
        }

        // Parent narrows further within Human ceiling (Restricted -> Disabled, rev 3) -> ALLOWED
        const parentNarrow = yield* authorize(
          30,
          makeAuthorizePayload({
            ...baseWithinHuman,
            networkPolicy: { version: 1, mode: "Disabled", destinations: [] },
          }),
          parentContext,
        );
        expect(parentNarrow.resolution._tag).toBe("Committed");

        // 2-step bypass attempt: now head (rev 3) has origin=Parent; Parent tries to widen back past rev 2 Human ceiling -> STILL REJECTED!
        const twoStepBypass = yield* authorize(
          31,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 3,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            sshAgentForwarding: true,
            expiresAt: null,
            source: { kind: "Parent", expectedParentAuthorizationRevision: 1 },
          }),
          parentContext,
        );
        expect(twoStepBypass.resolution).toMatchObject({
          _tag: "TerminalRejected",
          error: {
            _tag: "AuthorityDenied",
            reason:
              "Parent allocation cannot widen a Human Workspace authorization ceiling",
          },
        });

        // Model-facing allocate_workspace_sandbox control action is also rejected against the Human ceiling
        const allocRejected = yield* Effect.flip(
          allocateChild({
            position: 7,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            sshAgentForwarding: true,
            expiresAt: null,
          }),
        );
        expect(allocRejected).toMatchObject({
          _tag: "AgentActionRejected",
          code: "action/canonical-rejected",
        });

        // Only Human can widen Child back (rev 4)
        const humanRestore = yield* authorize(
          32,
          makeAuthorizePayload({
            workspaceId: childId,
            expectedAuthorizationRevision: 3,
            profile: "WorkspaceWrite",
            networkPolicy: { version: 1, mode: "Enabled", destinations: [] },
            sshAgentForwarding: true,
            expiresAt: null,
            source: { kind: "Human" },
          }),
        );
        expect(humanRestore.resolution._tag).toBe("Committed");

        const finalChild = yield* resolveCurrent(childId);
        expect(finalChild._tag).toBe("Authorized");
        if (finalChild._tag === "Authorized") {
          expect(finalChild.authorization.profile).toBe("WorkspaceWrite");
          expect(finalChild.authorization.networkPolicy.mode).toBe("Enabled");
          expect(
            effectiveWorkspaceSshAgentForwarding(finalChild.authorization),
          ).toBe(true);
        }
      }),
    );
  });

  it("preserves remembered Domain rules on partial tightening and clears them (plus pending Domain approvals) on full revocation", async () => {
    await withApp(({ authorize, revoke, perms, actionApprovals, tx }) =>
      Effect.gen(function* () {
        // Human authorizes Child with Enabled (rev 1)
        expect(
          (yield* authorize(
            50,
            makeAuthorizePayload({
              workspaceId: childId,
              expectedAuthorizationRevision: 0,
            }),
          )).resolution._tag,
        ).toBe("Committed");

        // Seed remembered Domain, Command, and Tool rules + a pending Domain approval for Child
        yield* tx.transact(
          Effect.gen(function* () {
            yield* perms.putRule({
              ruleId: "rule_domain_1",
              projectId,
              workspaceId: childId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "api.example.com",
              toolName: "network",
              commandPattern: "api.example.com",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: null,
              revokedAt: null,
              revokedBy: null,
            });
            yield* perms.putRule({
              ruleId: "rule_domain_2",
              projectId,
              workspaceId: childId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "docs.example.com",
              toolName: "network",
              commandPattern: "docs.example.com",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: EXPIRES,
              revokedAt: null,
              revokedBy: null,
            });
            yield* perms.putRule({
              ruleId: "rule_cmd_1",
              projectId,
              workspaceId: childId,
              ruleKind: "Command",
              matchMode: "Prefix",
              targetPattern: "pnpm test",
              toolName: "shell",
              commandPattern: "pnpm test",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: null,
              revokedAt: null,
              revokedBy: null,
            });
            yield* perms.putRule({
              ruleId: "rule_tool_1",
              projectId,
              workspaceId: childId,
              ruleKind: "Tool",
              matchMode: "Exact",
              targetPattern: "mcp__github__list_issues",
              toolName: "mcp__github__list_issues",
              commandPattern: "mcp__github__list_issues",
              createdAt: NOW,
              createdBy: humanPrincipal,
              expiresAt: null,
              revokedAt: null,
              revokedBy: null,
            });
            yield* actionApprovals.putPendingDomain({
              approvalId: "dap_pending_1",
              projectId,
              workspaceId: childId,
              executionId: null,
              targetDomain: "pending.example.com",
              argumentsJson: JSON.stringify({
                host: "pending.example.com",
                port: 443,
              }),
              requestedAt: NOW,
              expiresAt: EXPIRES,
            });
          }),
        );

        // Step 1: Human partially tightens Child from Enabled -> Restricted (rev 2)
        // Remembered Domain rules MUST be preserved!
        expect(
          (yield* authorize(
            51,
            makeAuthorizePayload({
              workspaceId: childId,
              expectedAuthorizationRevision: 1,
              networkPolicy: {
                version: 1,
                mode: "Restricted",
                destinations: ["https://api.example.com"],
              },
            }),
          )).resolution._tag,
        ).toBe("Committed");

        const afterTighten = yield* tx.transact(
          Effect.all({
            domains: perms.listRules(childId, { ruleKind: "Domain" }),
            commands: perms.listRules(childId, { ruleKind: "Command" }),
            tools: perms.listRules(childId, { ruleKind: "Tool" }),
            pendingApproval: actionApprovals.findById("dap_pending_1"),
          }),
        );
        expect(afterTighten.domains).toHaveLength(2);
        expect(afterTighten.commands).toHaveLength(1);
        expect(afterTighten.tools).toHaveLength(1);
        expect(Option.getOrThrow(afterTighten.pendingApproval).state).toBe(
          "Pending",
        );

        // Step 2: Human executes full revocation (RevokeWorkspaceSandboxAuthorization, rev 3)
        // All active Domain rules MUST be revoked AND pending Domain approvals cancelled;
        // Command and Tool rules MUST remain active!
        expect(
          (yield* revoke(52, {
            workspaceId: childId,
            expectedAuthorizationRevision: 2,
          })).resolution._tag,
        ).toBe("Committed");

        const afterRevoke = yield* tx.transact(
          Effect.all({
            activeDomains: perms.listRules(childId, { ruleKind: "Domain" }),
            allDomains: perms.listRules(childId, {
              ruleKind: "Domain",
              includeRevoked: true,
            }),
            commands: perms.listRules(childId, { ruleKind: "Command" }),
            tools: perms.listRules(childId, { ruleKind: "Tool" }),
            pendingApproval: actionApprovals.findById("dap_pending_1"),
          }),
        );
        expect(afterRevoke.activeDomains).toHaveLength(0);
        expect(afterRevoke.allDomains).toHaveLength(2);
        for (const rule of afterRevoke.allDomains) {
          expect(rule.revokedAt).not.toBeNull();
          expect(rule.revokedBy).toBe(humanPrincipal);
        }
        expect(afterRevoke.commands).toHaveLength(1);
        expect(afterRevoke.tools).toHaveLength(1);
        expect(Option.getOrThrow(afterRevoke.pendingApproval).state).toBe(
          "Cancelled",
        );
      }),
    );
  });
});
