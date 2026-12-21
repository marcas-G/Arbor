import { DatabaseSync } from "node:sqlite";
import {
  AuthorityResolverPort,
  type AuthorizeWorkspaceSandboxPayload,
  CommandGateway,
  CommandHandlerRegistry,
  type CommandRejection,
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
  type CommandReceipt,
  type CommandSubmissionContext,
  ExecutionId,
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
  type WorkspaceSandboxAuthorizationResolution,
} from "@arbor/domain";
import {
  ActionApprovalStore,
  type ActionApprovalStoreService,
  Clock,
  CommandStore,
  ExecutionRepository,
  TransactionPort,
  type TransactionPortService,
  WorkspacePermissionStore,
  type WorkspacePermissionStoreService,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { expect } from "vitest";
import type {
  CurrentSchemaTestDatabaseFactory,
  Schema42TestDatabase,
} from "../../../tests/support/schema44-database.js";
import { buildSingleWorkspaceLayer } from "../src/index.js";
import { allocateWorkspaceSandboxHandler } from "../src/runtime/control-actions/workspace.js";
import { makeFallibleRepositoryInputsLoader } from "../src/transport/composition/repository-inputs-loader.js";

export const projectId = parse(ProjectId)(
  "prj_01960000-0000-7000-8000-000000004271",
);
export const rootId = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000004272",
);
export const childId = parse(WorkspaceId)(
  "ws_01960000-0000-7000-8000-000000004273",
);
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
export const humanPrincipal = parse(Principal)("user:local");
const humanActor = parse(Actor)("user:local");
const parentPrincipal = parse(Principal)("agent:parent");
const parentActor = parse(Actor)("agent:parent");
export const NOW = "2026-12-20T12:00:00.000Z";
export const LATER = "2099-06-20T18:00:00.000Z";
export const MUCH_LATER = "2099-12-21T18:00:00.000Z";
export const EXPIRES = "2099-12-20T12:05:00.000Z";

export const humanContext: CommandSubmissionContext = {
  _tag: "External",
  principal: humanPrincipal,
};

export const parentContext: CommandSubmissionContext = {
  _tag: "ExecutionOrigin",
  principal: parentPrincipal,
  executionId: parentExecutionId,
  fencingGeneration: parse(LeaseGeneration)(1),
};

const cmdId = (n: number) =>
  parse(CommandId)(
    `cmd_01960000-0000-7000-8000-${String(n).padStart(12, "0")}`,
  );

const governance = {
  authenticatedHumans: [humanPrincipal],
  directParentOf: [],
};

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

export const makeAuthorizePayload = (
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

export interface V4LedgerAppHelpers {
  readonly authorize: (
    n: number,
    payload: AuthorizeWorkspaceSandboxPayload,
    context?: CommandSubmissionContext,
  ) => Effect.Effect<
    CommandReceipt<WorkspaceSandboxAuthorizationResult, CommandRejection>,
    unknown,
    never
  >;
  readonly revoke: (
    n: number,
    payload: RevokeWorkspaceSandboxAuthorizationPayload,
  ) => Effect.Effect<
    CommandReceipt<WorkspaceSandboxAuthorizationResult, CommandRejection>,
    unknown,
    never
  >;
  readonly resolveCurrent: (
    workspaceId: WorkspaceId,
  ) => Effect.Effect<WorkspaceSandboxAuthorizationResolution, unknown, never>;
  readonly allocateChild: (input: {
    readonly position: number;
    readonly profile: "ReadOnly" | "WorkspaceWrite";
    readonly networkPolicy: NetworkPolicyV1;
    readonly sshAgentForwarding?: boolean;
    readonly expiresAt: string | null;
  }) => Effect.Effect<unknown, unknown, never>;
  readonly perms: WorkspacePermissionStoreService;
  readonly actionApprovals: ActionApprovalStoreService;
  readonly tx: TransactionPortService;
}

export const runWithV4LedgerApp = <A>(
  factory: CurrentSchemaTestDatabaseFactory,
  fn: (helpers: V4LedgerAppHelpers) => Effect.Effect<A, unknown, never>,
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

          const allocateChild: V4LedgerAppHelpers["allocateChild"] = (input) =>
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
