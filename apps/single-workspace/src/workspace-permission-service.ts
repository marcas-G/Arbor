import {
  AuthorityResolverPort,
  type CanonicalAuthorityFacts,
  CommandGateway,
  type CommandGatewayError,
  type CommandRejection,
  type GatewayEnvelope,
  loadWorkspaceSandboxAuthorizationSnapshot,
  newUuid7,
  type ParentUserGovernanceFacts,
  type ResolveOutcomeUnknownActionPayload,
  type ResolveOutcomeUnknownActionResult,
  type RevokeWorkspacePermissionRulePayload,
  type RevokeWorkspacePermissionRuleResult,
  type SetWorkspacePermissionModePayload,
  type SetWorkspacePermissionModeResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  type Actor,
  CommandId,
  DEFAULT_WORKSPACE_PERMISSION_MODE,
  type ExecutionId,
  type OutcomeUnknownDisposition,
  type OutcomeUnknownDispositionRecord,
  type Principal,
  type ProjectId,
  parse,
  resolveEffectiveWorkspacePermissionMode,
  resolveWorkspaceSandboxAuthorization,
  type WorkId,
  type Workspace,
  type WorkspaceId,
  type WorkspacePermissionLineageEntry,
  type WorkspacePermissionMode,
  type WorkspacePermissionRule,
  workEpisode,
} from "@arbor/domain";
import {
  Clock,
  DomainEventJournal,
  ExecutionRepository,
  IdGenerator,
  OutcomeUnknownDispositionStore,
  ProjectRepository,
  TransactionPort,
  WorkRepository,
  WorkspacePermissionStore,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { Context, Effect, Layer, Option } from "effect";

export interface WorkspacePermissionStateView {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly configuredMode: WorkspacePermissionMode;
  readonly effectiveMode: WorkspacePermissionMode;
  readonly parentEffectiveCeiling: WorkspacePermissionMode;
  readonly humanLocked: boolean;
  readonly sandboxRevoked: boolean;
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly updatedBy: Principal | null;
  readonly reason: string | null;
  readonly rules: ReadonlyArray<WorkspacePermissionRule>;
}

export interface OutcomeUnknownActionSummary {
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly workId: WorkId | null;
  readonly executionId: ExecutionId;
  readonly actionId: string;
  readonly invocationRefs: ReadonlyArray<string>;
  readonly occurredAt: string;
  readonly resolved: boolean;
  readonly disposition: OutcomeUnknownDispositionRecord | null;
}

export type WorkspacePermissionCommandOutcome<R> =
  | { readonly _tag: "Committed"; readonly result: R }
  | { readonly _tag: "Rejected"; readonly rejection: CommandRejection }
  | { readonly _tag: "Denied"; readonly reason: string };

export interface WorkspacePermissionServiceShape {
  readonly getWorkspacePermissions: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
  }) => Effect.Effect<
    Option.Option<WorkspacePermissionStateView>,
    CommandGatewayError
  >;
  readonly setWorkspacePermissionMode: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly permissionMode: WorkspacePermissionMode;
    readonly expectedRevision?: number;
    readonly reason?: string | null;
    readonly principal: Principal;
    readonly actor: Actor;
    readonly commandId?: CommandId;
    readonly governance?: ParentUserGovernanceFacts;
  }) => Effect.Effect<
    WorkspacePermissionCommandOutcome<SetWorkspacePermissionModeResult>,
    CommandGatewayError
  >;
  readonly listPermissionRules: (input: {
    readonly workspaceId: WorkspaceId;
    readonly includeRevoked?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<WorkspacePermissionRule>,
    CommandGatewayError
  >;
  readonly revokePermissionRule: (input: {
    readonly projectId: ProjectId;
    readonly workspaceId: WorkspaceId;
    readonly ruleId: string;
    readonly principal: Principal;
    readonly actor: Actor;
    readonly commandId?: CommandId;
    readonly governance?: ParentUserGovernanceFacts;
  }) => Effect.Effect<
    WorkspacePermissionCommandOutcome<RevokeWorkspacePermissionRuleResult>,
    CommandGatewayError
  >;
  readonly listOutcomeUnknownActions: (input: {
    readonly projectId: ProjectId;
    readonly workId?: WorkId;
    readonly includeResolved?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<OutcomeUnknownActionSummary>,
    CommandGatewayError
  >;
  readonly resolveOutcomeUnknownAction: (input: {
    readonly projectId: ProjectId;
    readonly workId: WorkId;
    readonly executionId: ExecutionId;
    readonly actionId: string;
    readonly disposition: OutcomeUnknownDisposition;
    readonly note?: string | null;
    readonly principal: Principal;
    readonly actor: Actor;
    readonly commandId?: CommandId;
    readonly governance?: ParentUserGovernanceFacts;
  }) => Effect.Effect<
    WorkspacePermissionCommandOutcome<ResolveOutcomeUnknownActionResult>,
    CommandGatewayError
  >;
}

export class WorkspacePermissionService extends Context.Service<
  WorkspacePermissionService,
  WorkspacePermissionServiceShape
>()("arbor/WorkspacePermissionService") {}

const defaultGovernanceForPrincipal = (
  principal: Principal,
): ParentUserGovernanceFacts => ({
  authenticatedHumans: [principal],
  directParentOf: [],
});

export const WorkspacePermissionServiceLive: Layer.Layer<
  WorkspacePermissionService,
  never,
  | CommandGateway
  | AuthorityResolverPort
  | TransactionPort
  | ProjectRepository
  | WorkspaceRepository
  | WorkRepository
  | ExecutionRepository
  | WorkspacePermissionStore
  | OutcomeUnknownDispositionStore
  | DomainEventJournal
  | Clock
  | IdGenerator
> = Layer.effect(
  WorkspacePermissionService,
  Effect.gen(function* () {
    const gateway = yield* CommandGateway;
    const resolver = yield* AuthorityResolverPort;
    const tx = yield* TransactionPort;
    const projects = yield* ProjectRepository;
    const workspaces = yield* WorkspaceRepository;
    const works = yield* WorkRepository;
    const executions = yield* ExecutionRepository;
    const permissionStore = yield* WorkspacePermissionStore;
    const dispositionStore = yield* OutcomeUnknownDispositionStore;
    const journal = yield* DomainEventJournal;
    const authorizations = yield* Effect.serviceOption(
      WorkspaceSandboxAuthorizationStore,
    );
    const clock = yield* Clock;
    const ids = yield* IdGenerator;

    const toGatewayOpFailure = (cause: unknown): CommandGatewayError => ({
      _tag: "TransactionOperationalFailure",
      cause,
    });

    const loadLineageMode = (input: {
      readonly projectId: ProjectId;
      readonly workspaceId: WorkspaceId;
      readonly now: string;
    }) =>
      Effect.gen(function* () {
        const modes = yield* permissionStore.listModesByProject(
          input.projectId,
        );
        const modeMap = new Map(modes.map((m) => [m.workspaceId, m]));
        const lineage: Array<WorkspacePermissionLineageEntry> = [];
        const visited = new Set<WorkspaceId>();
        let cursor: WorkspaceId | null = input.workspaceId;
        while (cursor !== null && !visited.has(cursor)) {
          visited.add(cursor);
          const ws: Option.Option<Workspace> =
            yield* workspaces.findById(cursor);
          if (Option.isNone(ws) || ws.value.projectId !== input.projectId) {
            break;
          }
          const modeRow = modeMap.get(ws.value.workspaceId);
          let sandboxRevoked = false;
          if (Option.isSome(authorizations)) {
            const sandboxSnap =
              yield* loadWorkspaceSandboxAuthorizationSnapshot(
                { workspaces, authorizations: authorizations.value },
                input.projectId,
                ws.value.workspaceId,
              );
            const resolvedAuth = resolveWorkspaceSandboxAuthorization({
              ...sandboxSnap,
              projectId: input.projectId,
              workspaceId: ws.value.workspaceId,
              now: input.now,
            });
            sandboxRevoked =
              resolvedAuth._tag === "Denied" &&
              resolvedAuth.reason === "Revoked";
          }
          lineage.push({
            workspaceId: ws.value.workspaceId,
            parentWorkspaceId: ws.value.parentWorkspaceId,
            mode: modeRow?.mode ?? DEFAULT_WORKSPACE_PERMISSION_MODE,
            humanLocked: modeRow?.humanLocked === true,
            sandboxRevoked,
          });
          cursor = ws.value.parentWorkspaceId;
        }
        return { modeMap, lineage };
      });

    const submitViaGateway = <C, R>(input: {
      readonly commandType: string;
      readonly projectId: ProjectId;
      readonly principal: Principal;
      readonly actor: Actor;
      readonly payload: C;
      readonly commandId?: CommandId;
      readonly governance?: ParentUserGovernanceFacts;
      readonly loadFacts: Effect.Effect<
        {
          readonly canonicalFacts: CanonicalAuthorityFacts;
          readonly policy: import("@arbor/domain").WorkspacePolicy;
        },
        CommandGatewayError
      >;
    }): Effect.Effect<
      WorkspacePermissionCommandOutcome<R>,
      CommandGatewayError
    > =>
      Effect.gen(function* () {
        const issuedAt = yield* clock.now();
        const entropy = yield* ids.generate<string>("cmd");
        const commandId =
          input.commandId ??
          parse(CommandId)(
            `cmd_${newUuid7("workspace-permission", `${issuedAt}:${entropy}`)}`,
          );
        const { canonicalFacts, policy } = yield* input.loadFacts;
        const envelope: GatewayEnvelope<C> = {
          commandType: input.commandType,
          commandId,
          projectId: input.projectId,
          actor: input.actor,
          issuedAt,
          payload: input.payload,
        };
        const fingerprint = semanticRequestFingerprint({
          commandType: input.commandType,
          projectId: input.projectId,
          actor: String(input.actor),
          schemaVersion: "1",
          payload: input.payload,
        });
        const resolved = yield* Effect.match(
          resolver.resolve({
            principal: input.principal,
            submissionContext: { _tag: "External", principal: input.principal },
            envelope,
            semanticRequestFingerprint: fingerprint,
            canonicalFacts,
            grants: [],
            governance:
              input.governance ??
              defaultGovernanceForPrincipal(input.principal),
            policy,
          }),
          {
            onFailure: (error) => ({ _tag: "denied" as const, error }),
            onSuccess: (fact) => ({ _tag: "fact" as const, fact }),
          },
        );
        if (resolved._tag === "denied") {
          return {
            _tag: "Denied" as const,
            reason: `${resolved.error._tag}:${input.commandType}`,
          };
        }
        const receipt = yield* gateway.execute<C, R>(
          envelope,
          { _tag: "External", principal: input.principal },
          resolved.fact,
        );
        if (receipt.resolution._tag === "Committed") {
          return {
            _tag: "Committed" as const,
            result: receipt.resolution.result,
          };
        }
        return {
          _tag: "Rejected" as const,
          rejection: receipt.resolution.error,
        };
      }).pipe(
        Effect.mapError(
          (cause): CommandGatewayError =>
            typeof cause === "object" && cause !== null && "_tag" in cause
              ? (cause as CommandGatewayError)
              : toGatewayOpFailure(cause),
        ),
      );

    return WorkspacePermissionService.of({
      getWorkspacePermissions: (input) =>
        Effect.gen(function* () {
          const now = yield* clock.now();
          return yield* tx.transact(
            Effect.gen(function* () {
              const ws = yield* workspaces.findById(input.workspaceId);
              if (Option.isNone(ws) || ws.value.projectId !== input.projectId) {
                return Option.none();
              }
              const { modeMap, lineage } = yield* loadLineageMode({
                projectId: input.projectId,
                workspaceId: input.workspaceId,
                now,
              });
              const resolved = resolveEffectiveWorkspacePermissionMode({
                projectId: input.projectId,
                workspaceId: input.workspaceId,
                lineage,
              });
              const own = modeMap.get(input.workspaceId);
              const rules = yield* permissionStore.listRules(input.workspaceId);
              return Option.some({
                projectId: input.projectId,
                workspaceId: input.workspaceId,
                configuredMode: resolved.configuredMode,
                effectiveMode: resolved.effectiveMode,
                parentEffectiveCeiling: resolved.parentEffectiveCeiling,
                humanLocked: resolved.humanLocked,
                sandboxRevoked: resolved.sandboxRevoked,
                revision: own?.revision ?? 0,
                updatedAt: own?.updatedAt ?? null,
                updatedBy: own?.updatedBy ?? null,
                reason: own?.reason ?? null,
                rules,
              });
            }),
          );
        }).pipe(Effect.mapError(toGatewayOpFailure)),

      setWorkspacePermissionMode: (input) =>
        submitViaGateway<
          SetWorkspacePermissionModePayload,
          SetWorkspacePermissionModeResult
        >({
          commandType: "SetWorkspacePermissionMode",
          projectId: input.projectId,
          principal: input.principal,
          actor: input.actor,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId }),
          ...(input.governance === undefined
            ? {}
            : { governance: input.governance }),
          payload: {
            workspaceId: input.workspaceId,
            permissionMode: input.permissionMode,
            ...(input.expectedRevision === undefined
              ? {}
              : { expectedRevision: input.expectedRevision }),
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          },
          loadFacts: tx
            .transact(
              Effect.gen(function* () {
                const now = yield* clock.now();
                const project = yield* projects.findById(input.projectId);
                const ws = yield* workspaces.findById(input.workspaceId);
                const { modeMap, lineage } = yield* loadLineageMode({
                  projectId: input.projectId,
                  workspaceId: input.workspaceId,
                  now,
                });
                const resolved = resolveEffectiveWorkspacePermissionMode({
                  projectId: input.projectId,
                  workspaceId: input.workspaceId,
                  lineage,
                });
                const own = modeMap.get(input.workspaceId);
                const fallbackPolicy = Option.isSome(ws)
                  ? ws.value.workspacePolicy
                  : ({} as import("@arbor/domain").WorkspacePolicy);
                return {
                  canonicalFacts: {
                    projectId: input.projectId,
                    ...(Option.isSome(project)
                      ? {
                          project: {
                            rootWorkspaceId: project.value.rootWorkspaceId,
                          },
                        }
                      : {}),
                    ...(Option.isSome(ws)
                      ? {
                          workspace: {
                            workspaceId: ws.value.workspaceId,
                            projectId: ws.value.projectId,
                            parentWorkspaceId: ws.value.parentWorkspaceId,
                            lifecycle: ws.value.lifecycle,
                            revision: ws.value.revision,
                          },
                        }
                      : {}),
                    workspacePermission: {
                      workspaceId: input.workspaceId,
                      effectiveMode: resolved.effectiveMode,
                      parentEffectiveCeiling: resolved.parentEffectiveCeiling,
                      humanLocked: own?.humanLocked === true,
                      sandboxRevoked: resolved.sandboxRevoked,
                    },
                  },
                  policy: fallbackPolicy,
                };
              }),
            )
            .pipe(Effect.mapError(toGatewayOpFailure)),
        }),

      listPermissionRules: (input) =>
        tx
          .transact(
            permissionStore.listRules(input.workspaceId, {
              ...(input.includeRevoked === undefined
                ? {}
                : { includeRevoked: input.includeRevoked }),
            }),
          )
          .pipe(Effect.mapError(toGatewayOpFailure)),

      revokePermissionRule: (input) =>
        submitViaGateway<
          RevokeWorkspacePermissionRulePayload,
          RevokeWorkspacePermissionRuleResult
        >({
          commandType: "RevokeWorkspacePermissionRule",
          projectId: input.projectId,
          principal: input.principal,
          actor: input.actor,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId }),
          ...(input.governance === undefined
            ? {}
            : { governance: input.governance }),
          payload: {
            workspaceId: input.workspaceId,
            ruleId: input.ruleId,
          },
          loadFacts: tx
            .transact(
              Effect.gen(function* () {
                const project = yield* projects.findById(input.projectId);
                const ws = yield* workspaces.findById(input.workspaceId);
                return {
                  canonicalFacts: {
                    projectId: input.projectId,
                    ...(Option.isSome(project)
                      ? {
                          project: {
                            rootWorkspaceId: project.value.rootWorkspaceId,
                          },
                        }
                      : {}),
                    ...(Option.isSome(ws)
                      ? {
                          workspace: {
                            workspaceId: ws.value.workspaceId,
                            projectId: ws.value.projectId,
                            parentWorkspaceId: ws.value.parentWorkspaceId,
                            lifecycle: ws.value.lifecycle,
                            revision: ws.value.revision,
                          },
                        }
                      : {}),
                  },
                  policy: Option.isSome(ws)
                    ? ws.value.workspacePolicy
                    : ({} as import("@arbor/domain").WorkspacePolicy),
                };
              }),
            )
            .pipe(Effect.mapError(toGatewayOpFailure)),
        }),

      listOutcomeUnknownActions: (input) =>
        tx
          .transact(
            Effect.gen(function* () {
              const events = yield* journal.readAfter(
                input.projectId,
                0,
                1_000_000,
              );
              const dispositionsByKey = new Map<
                string,
                OutcomeUnknownDispositionRecord
              >();
              const resolvedExecutionIds = new Set(
                yield* dispositionStore.listResolvedExecutionIds(
                  input.projectId,
                ),
              );
              if (input.workId !== undefined) {
                const workRows = yield* dispositionStore.listByWork(
                  input.workId,
                );
                for (const row of workRows) {
                  dispositionsByKey.set(
                    `${row.executionId}:${row.actionId}`,
                    row,
                  );
                }
              }

              const candidates = new Map<
                string,
                {
                  readonly executionId: ExecutionId;
                  readonly invocationRefs: ReadonlyArray<string>;
                  readonly occurredAt: string;
                }
              >();
              for (const event of events) {
                if (event.eventType === "ReconciliationEscalated") {
                  const payload = event.payload as {
                    readonly executionId?: string;
                    readonly refs?: ReadonlyArray<string>;
                  };
                  const execId = (payload.executionId ??
                    event.aggregateRef) as ExecutionId;
                  const refs = Array.isArray(payload.refs) ? payload.refs : [];
                  candidates.set(execId, {
                    executionId: execId,
                    invocationRefs: refs,
                    occurredAt: event.occurredAt,
                  });
                } else if (event.eventType === "ExecutionSettled") {
                  const payload = event.payload as {
                    readonly settlement?: {
                      readonly _tag?: string;
                      readonly reconciliation?: {
                        readonly invocationRefs?: ReadonlyArray<string>;
                      };
                    };
                  };
                  if (payload.settlement?._tag === "OutcomeUnknown") {
                    const execId = event.aggregateRef as ExecutionId;
                    const refs =
                      payload.settlement.reconciliation?.invocationRefs ?? [];
                    if (!candidates.has(execId)) {
                      candidates.set(execId, {
                        executionId: execId,
                        invocationRefs: refs,
                        occurredAt: event.occurredAt,
                      });
                    }
                  }
                }
              }

              const results: Array<OutcomeUnknownActionSummary> = [];
              for (const candidate of candidates.values()) {
                const execOpt = yield* executions.findById(
                  candidate.executionId,
                );
                if (Option.isNone(execOpt)) continue;
                const episode = workEpisode(execOpt.value);
                const workId = episode?.workId ?? null;
                if (input.workId !== undefined && workId !== input.workId) {
                  continue;
                }
                const execDispositions =
                  yield* dispositionStore.findByExecution(
                    candidate.executionId,
                  );
                for (const row of execDispositions) {
                  dispositionsByKey.set(
                    `${row.executionId}:${row.actionId}`,
                    row,
                  );
                }
                const actionId =
                  candidate.invocationRefs[0] ?? candidate.executionId;
                const disposition =
                  dispositionsByKey.get(
                    `${candidate.executionId}:${actionId}`,
                  ) ??
                  execDispositions[0] ??
                  null;
                const resolved =
                  disposition !== null ||
                  resolvedExecutionIds.has(candidate.executionId);
                if (resolved && input.includeResolved !== true) continue;
                results.push({
                  projectId: input.projectId,
                  workspaceId: execOpt.value.workspaceId,
                  workId,
                  executionId: candidate.executionId,
                  actionId,
                  invocationRefs: candidate.invocationRefs,
                  occurredAt: candidate.occurredAt,
                  resolved,
                  disposition,
                });
              }
              return results;
            }),
          )
          .pipe(Effect.mapError(toGatewayOpFailure)),

      resolveOutcomeUnknownAction: (input) =>
        submitViaGateway<
          ResolveOutcomeUnknownActionPayload,
          ResolveOutcomeUnknownActionResult
        >({
          commandType: "ResolveOutcomeUnknownAction",
          projectId: input.projectId,
          principal: input.principal,
          actor: input.actor,
          ...(input.commandId === undefined
            ? {}
            : { commandId: input.commandId }),
          ...(input.governance === undefined
            ? {}
            : { governance: input.governance }),
          payload: {
            workId: input.workId,
            executionId: input.executionId,
            actionId: input.actionId,
            disposition: input.disposition,
            ...(input.note === undefined ? {} : { note: input.note }),
          },
          loadFacts: tx
            .transact(
              Effect.gen(function* () {
                const project = yield* projects.findById(input.projectId);
                const work = yield* works.findById(input.workId);
                const execution = yield* executions.findById(input.executionId);
                const ws = Option.isSome(work)
                  ? yield* workspaces.findById(work.value.workspaceId)
                  : Option.none<Workspace>();
                return {
                  canonicalFacts: {
                    projectId: input.projectId,
                    ...(Option.isSome(project)
                      ? {
                          project: {
                            rootWorkspaceId: project.value.rootWorkspaceId,
                          },
                        }
                      : {}),
                    ...(Option.isSome(work)
                      ? {
                          work: {
                            workId: work.value.workId,
                            projectId: work.value.projectId,
                            workspaceId: work.value.workspaceId,
                            lifecycle: work.value.lifecycle,
                            revision: work.value.revision,
                          },
                        }
                      : {}),
                    ...(Option.isSome(execution)
                      ? {
                          execution: {
                            executionId: execution.value.executionId,
                            projectId: execution.value.projectId,
                            workspaceId: execution.value.workspaceId,
                            status: execution.value.state.status,
                          },
                        }
                      : {}),
                  },
                  policy: Option.isSome(ws)
                    ? ws.value.workspacePolicy
                    : ({} as import("@arbor/domain").WorkspacePolicy),
                };
              }),
            )
            .pipe(Effect.mapError(toGatewayOpFailure)),
        }),
    });
  }),
);
