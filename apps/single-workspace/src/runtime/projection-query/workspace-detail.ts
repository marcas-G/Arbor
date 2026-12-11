import {
  encodeExecutionEpisodeBinding,
  executionEpisode,
  isWorkspacePermissionMode,
  resolveEffectiveWorkspacePermissionMode,
  sandboxPolicyCommittedViewOfCurrent,
  type WorkspaceId,
  type WorkspacePermissionMode,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import {
  projectionReadError,
  type WorkspaceDetailDeps,
} from "@arbor/projection-runtime";
import { Effect, Option } from "effect";
import { buildSandboxPolicyCandidateReadV2 } from "../../sandbox/sandbox-policy-candidate-read.js";
import type { buildIntegrityAndBaseReaders } from "./terminal-provider-integrity.js";
import {
  type ProjectionQueryServices,
  sameSandboxPolicyRequirement,
} from "./types-and-helpers.js";

export const buildWorkspaceDetailDeps = (
  ctx: ProjectionQueryServices,
  readers: ReturnType<typeof buildIntegrityAndBaseReaders>,
): WorkspaceDetailDeps => {
  const {
    sql,
    clock,
    inTx,
    workspaces,
    works,
    executions,
    verifications,
    evidence,
    acceptances,
    retryVerificationOrigins,
    journal,
    attentionProjection,
    workspaceAuthorizations,
    sandboxPolicyStore,
    sandboxPolicyCandidateBoundary,
    sandboxPolicyRequirement,
    currentSandboxAuthority,
    sandboxOutcomeReadPort,
    sandboxUnavailableStore,
    sandboxAuthoritySnapshot,
    localPlans,
  } = ctx;

  const proposalOriginWorkspace = (proposalId: string) =>
    inTx(
      Effect.gen(function* () {
        const rows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{ parent_workspace_id: string }>(
            "SELECT parent_workspace_id FROM formation_proposals WHERE proposal_id = ?",
            [proposalId],
          ),
        );
        const parent = rows[0]?.parent_workspace_id as WorkspaceId | undefined;
        return parent !== undefined ? Option.some(parent) : Option.none();
      }),
    );

  const readCandidatePolicy = (
    execution: Parameters<
      NonNullable<WorkspaceDetailDeps["sandboxPolicyForExecution"]>
    >[0],
    pendingRequirement: NonNullable<
      Option.Option.Value<
        Effect.Success<
          ReturnType<
            NonNullable<
              Option.Option.Value<typeof sandboxPolicyRequirement>
            >["findPendingByExecution"]
          >
        >
      >
    >,
  ) =>
    Effect.gen(function* () {
      const requirementReadPort = Option.isSome(sandboxPolicyRequirement)
        ? sandboxPolicyRequirement.value
        : undefined;
      if (requirementReadPort === undefined)
        return yield* Effect.fail(
          projectionReadError({
            _tag: "SandboxPolicyCandidateReadPortUnavailable",
          }),
        );
      const authorityResult = Option.isSome(currentSandboxAuthority)
        ? yield* currentSandboxAuthority.value.loadCurrentVerifiedV2()
        : {
            _tag: "Unavailable" as const,
            failure: "SourceMissing" as const,
          };
      if (authorityResult._tag !== "Available")
        return yield* Effect.fail(
          projectionReadError({
            _tag: "SandboxPolicyCandidateAuthorityUnavailable",
            failure: authorityResult.failure,
          }),
        );
      return yield* inTx(
        Effect.gen(function* () {
          const requirement = yield* requirementReadPort
            .findPendingByExecution({
              projectId: execution.projectId,
              workspaceId: execution.workspaceId,
              executionId: execution.executionId,
            })
            .pipe(Effect.mapError(projectionReadError));
          if (
            Option.isNone(requirement) ||
            !sameSandboxPolicyRequirement(pendingRequirement, requirement.value)
          )
            return yield* Effect.fail(
              projectionReadError({
                _tag: "SandboxPolicyCandidateRequirementChanged",
              }),
            );
          const currentExecution = yield* executions.findById(
            execution.executionId,
          );
          if (
            Option.isNone(currentExecution) ||
            currentExecution.value.state.status !== "Active"
          )
            return yield* Effect.fail(
              projectionReadError({
                _tag: "SandboxPolicyCandidateExecutionUnavailable",
              }),
            );
          const currentEpisode = executionEpisode(currentExecution.value);
          const suppliedEpisode = executionEpisode(execution);
          if (
            currentEpisode === undefined ||
            suppliedEpisode === undefined ||
            encodeExecutionEpisodeBinding(currentEpisode) !==
              encodeExecutionEpisodeBinding(suppliedEpisode)
          )
            return yield* Effect.fail(
              projectionReadError({
                _tag: "SandboxPolicyCandidateExecutionChanged",
              }),
            );
          const episodeRevision = yield* executions.findEpisodeRevision(
            execution.executionId,
          );
          if (
            Option.isNone(episodeRevision) ||
            episodeRevision.value !== requirement.value.expectedEpisodeRevision
          )
            return yield* Effect.fail(
              projectionReadError({
                _tag: "SandboxPolicyCandidateEpisodeRevisionChanged",
              }),
            );
          if (
            Option.isNone(sandboxPolicyStore) ||
            Option.isNone(sandboxPolicyCandidateBoundary)
          )
            return yield* Effect.fail(
              projectionReadError({
                _tag: "SandboxPolicyCandidateReadPortUnavailable",
              }),
            );
          const currentDecision =
            yield* sandboxPolicyStore.value.findCurrentForExecution(
              currentExecution.value.projectId,
              currentExecution.value.workspaceId,
              currentExecution.value.executionId,
            );
          const boundary = yield* sandboxPolicyCandidateBoundary.value
            .readCurrentForWorkspace({
              projectId: currentExecution.value.projectId,
              workspaceId: currentExecution.value.workspaceId,
            })
            .pipe(Effect.mapError(projectionReadError));
          const built = buildSandboxPolicyCandidateReadV2({
            reason: Option.isSome(currentDecision)
              ? "RefreshStaleCommittedPolicy"
              : "InitialDecision",
            execution: currentExecution.value,
            requirement: requirement.value,
            latestCommittedPolicyRevision: Option.isSome(currentDecision)
              ? currentDecision.value.decision.policyRevision
              : 0,
            expectedEpisodeRevision: episodeRevision.value,
            boundary,
            authority: authorityResult.snapshot,
            currentHost: authorityResult.currentHost,
          });
          if (built._tag !== "Ready")
            return yield* Effect.fail(projectionReadError(built));
          return {
            ...(Option.isSome(currentDecision)
              ? {
                  sandboxPolicy: {
                    ...sandboxPolicyCommittedViewOfCurrent(
                      currentDecision.value.result,
                    ),
                    status: "NeedsDecision" as const,
                  },
                }
              : {}),
            sandboxPolicyCandidateRead: built.value,
          };
        }),
      );
    });

  const readCommittedPolicy = (
    execution: Parameters<
      NonNullable<WorkspaceDetailDeps["sandboxPolicyForExecution"]>
    >[0],
  ) =>
    inTx(
      Effect.gen(function* () {
        if (
          Option.isNone(sandboxPolicyStore) ||
          Option.isNone(sandboxUnavailableStore)
        ) {
          return {};
        }
        const episode = executionEpisode(execution);
        if (episode === undefined) return {};
        const decision =
          yield* sandboxPolicyStore.value.findCurrentForExecution(
            execution.projectId,
            execution.workspaceId,
            execution.executionId,
          );
        if (Option.isNone(decision)) return {};
        const { decision: committed, result } = decision.value;
        const snapshot = result.effectivePolicySnapshot;
        if (
          committed.projectId !== execution.projectId ||
          committed.workspaceId !== execution.workspaceId ||
          committed.executionId !== execution.executionId ||
          encodeExecutionEpisodeBinding(committed.episodeBinding) !==
            encodeExecutionEpisodeBinding(episode) ||
          snapshot.projectId !== execution.projectId ||
          snapshot.workspaceId !== execution.workspaceId ||
          snapshot.executionId !== execution.executionId ||
          encodeExecutionEpisodeBinding(snapshot.episodeBinding) !==
            encodeExecutionEpisodeBinding(episode)
        ) {
          return yield* Effect.fail(
            projectionReadError({
              _tag: "SandboxProviderUnavailableDecisionMismatch",
            }),
          );
        }
        const unavailable =
          yield* sandboxUnavailableStore.value.findByExecutionAndRevision(
            execution.executionId,
            committed.policyRevision,
          );
        const exactUnavailable =
          unavailable !== undefined &&
          unavailable.projectId === execution.projectId &&
          unavailable.workspaceId === execution.workspaceId &&
          encodeExecutionEpisodeBinding(unavailable.episodeBinding) ===
            encodeExecutionEpisodeBinding(committed.episodeBinding) &&
          unavailable.policyDigest === committed.policyDigest &&
          snapshot.kind === "OsEnforced" &&
          unavailable.profileId === snapshot.profile &&
          unavailable.providerId === snapshot.providerId &&
          unavailable.providerVersion === snapshot.providerVersion;
        if (unavailable !== undefined && !exactUnavailable) {
          return yield* Effect.fail(
            projectionReadError({
              _tag: "SandboxProviderUnavailableDecisionMismatch",
            }),
          );
        }
        const now = yield* clock.now();
        const committedView = sandboxPolicyCommittedViewOfCurrent(result);
        if (
          unavailable === undefined &&
          Option.isSome(sandboxOutcomeReadPort)
        ) {
          const outcomes = yield* sandboxOutcomeReadPort.value
            .findUnavailableByExecutionAndRevision(
              execution.executionId,
              committed.policyRevision,
            )
            .pipe(Effect.mapError(projectionReadError));
          const exactOutcome = outcomes.find(
            (candidate) =>
              snapshot.kind === "OsEnforced" &&
              candidate.policyRevision === committed.policyRevision &&
              candidate.policyDigest === committed.policyDigest &&
              candidate.profile === snapshot.profile &&
              candidate.providerId === snapshot.providerId &&
              candidate.providerVersion === snapshot.providerVersion &&
              String(snapshot.capabilityRevision) ===
                candidate.capabilityRevision,
          );
          if (
            outcomes.length > 1 ||
            (outcomes.length > 0 && exactOutcome === undefined)
          ) {
            return yield* Effect.fail(
              projectionReadError({
                _tag: "SandboxProviderUnavailableDecisionMismatch",
              }),
            );
          }
          if (exactOutcome !== undefined) {
            return yield* Effect.fail({
              _tag: "SandboxProviderUnavailableProjection" as const,
              code: "sandbox/provider-unavailable" as const,
              category: "unavailable" as const,
              correlationId: null,
              retryDisposition: "retryable" as const,
              message:
                "required sandbox capability was unavailable or could not be verified; execution did not start" as const,
              safeDetails: {
                executionId: execution.executionId,
                workspaceId: execution.workspaceId,
                policyRevision: committed.policyRevision,
              },
            });
          }
        }
        const workspace = yield* workspaces.findById(execution.workspaceId);
        if (Option.isNone(workspace)) return {};
        const episodeRevisionRows = yield* withSerializedSqliteRead(
          sql,
          sql.unsafe<{
            readonly episode_revision: number;
          }>("SELECT episode_revision FROM executions WHERE execution_id = ?", [
            execution.executionId,
          ]),
        );
        const expectedEpisodeRevision =
          episodeRevisionRows[0]?.episode_revision;
        if (
          expectedEpisodeRevision === undefined ||
          !Number.isSafeInteger(expectedEpisodeRevision) ||
          expectedEpisodeRevision < 0
        ) {
          return yield* Effect.fail(
            projectionReadError({
              _tag: "SandboxProviderUnavailableDecisionMismatch",
            }),
          );
        }
        const authoritySnapshot = sandboxAuthoritySnapshot;
        const preconditions =
          authoritySnapshot === undefined
            ? undefined
            : {
                kind:
                  snapshot.kind === "OsEnforced"
                    ? ("OsEnforced" as const)
                    : ("TrustedLocalUnconfinedV1" as const),
                expectedEpisodeRevision,
                latestCommittedPolicyRevision: committed.policyRevision,
                episodeBinding: episode,
                workspaceRevision: workspace.value.revision,
                resourceBoundaryRevision:
                  workspace.value.resourceBoundaryRevision,
                sandboxHandleBindingDigest: snapshot.sandboxHandleBindingDigest,
                authorityBundleRevision:
                  authoritySnapshot.authorityBundleRevision,
                authorityBundleDigest: authoritySnapshot.authorityBundleDigest,
                operatorConfigRevision:
                  authoritySnapshot.operatorConfigRevision,
                operatorConfigDigest: authoritySnapshot.operatorConfigDigest,
                ...(snapshot.kind === "OsEnforced"
                  ? {
                      providerRegistryRevision:
                        authoritySnapshot.providerRegistryRevision,
                      providerRegistryDigest:
                        authoritySnapshot.providerRegistryDigest,
                    }
                  : {}),
              };
        const sourceCurrent =
          snapshot.workspaceRevision === workspace.value.revision &&
          snapshot.resourceBoundaryRevision ===
            workspace.value.resourceBoundaryRevision &&
          authoritySnapshot !== undefined &&
          snapshot.authorityBundleRevision ===
            authoritySnapshot.authorityBundleRevision &&
          snapshot.authorityBundleDigest ===
            authoritySnapshot.authorityBundleDigest &&
          snapshot.operatorConfigRevision ===
            authoritySnapshot.operatorConfigRevision &&
          snapshot.operatorConfigDigest ===
            authoritySnapshot.operatorConfigDigest &&
          (snapshot.kind !== "OsEnforced" ||
            (snapshot.providerRegistryRevision ===
              authoritySnapshot.providerRegistryRevision &&
              snapshot.providerRegistryDigest ===
                authoritySnapshot.providerRegistryDigest));
        if (!sourceCurrent || snapshot.expiresAt <= now) {
          const pendingPolicyRequired =
            attentionProjection.listSandboxPolicyDecisionRequired === undefined
              ? []
              : yield* attentionProjection.listSandboxPolicyDecisionRequired(
                  execution.projectId,
                  now,
                );
          const hasPendingAction = pendingPolicyRequired.some(
            (pending) =>
              pending.executionId === execution.executionId &&
              pending.workspaceId === execution.workspaceId,
          );
          if (!hasPendingAction) return {};
          return {
            sandboxPolicy: {
              ...committedView,
              status: "NeedsDecision" as const,
            },
            ...(preconditions === undefined
              ? {}
              : { sandboxPolicyPreconditions: preconditions }),
          };
        }
        return {
          sandboxPolicy: {
            ...committedView,
            status: exactUnavailable
              ? ("Unavailable" as const)
              : ("Committed" as const),
          },
          ...(preconditions === undefined
            ? {}
            : { sandboxPolicyPreconditions: preconditions }),
        };
      }),
    );

  return {
    workspaceSandboxAuthorizationForWorkspace: (workspace) =>
      Option.isNone(workspaceAuthorizations)
        ? Effect.succeed(undefined)
        : inTx(
            Effect.gen(function* () {
              const current = yield* workspaceAuthorizations.value.findCurrent(
                workspace.projectId,
                workspace.workspaceId,
              );
              return {
                expectedAuthorizationRevision: Option.isSome(current)
                  ? current.value.authorizationRevision
                  : 0,
                resourceBoundaryRevision: workspace.resourceBoundaryRevision,
                workspacePolicyRevision: workspace.workspacePolicyRevision,
                current: Option.getOrNull(current),
              };
            }),
          ),
    workspacePermissionModeForWorkspace: (workspace) =>
      inTx(
        Effect.gen(function* () {
          const projectWorkspaces = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              readonly workspace_id: string;
              readonly parent_workspace_id: string | null;
            }>(
              "SELECT workspace_id, parent_workspace_id FROM workspaces WHERE project_id = ?",
              [workspace.projectId],
            ),
          );
          const modeRows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              readonly workspace_id: string;
              readonly mode: string;
              readonly human_locked: number;
            }>(
              `SELECT workspace_id, mode, human_locked
                 FROM workspace_permission_modes
                WHERE project_id = ?`,
              [workspace.projectId],
            ),
          );
          const modesByWs = new Map<
            WorkspaceId,
            {
              readonly mode: WorkspacePermissionMode;
              readonly humanLocked: boolean;
            }
          >();
          for (const row of modeRows) {
            if (isWorkspacePermissionMode(row.mode)) {
              modesByWs.set(row.workspace_id as WorkspaceId, {
                mode: row.mode,
                humanLocked: row.human_locked === 1,
              });
            }
          }
          const lineage = projectWorkspaces.map((ws) => {
            const wsId = ws.workspace_id as WorkspaceId;
            const rec = modesByWs.get(wsId);
            return {
              workspaceId: wsId,
              parentWorkspaceId:
                ws.parent_workspace_id === null
                  ? null
                  : (ws.parent_workspace_id as WorkspaceId),
              ...(rec === undefined
                ? {}
                : { mode: rec.mode, humanLocked: rec.humanLocked }),
            };
          });
          if (
            !lineage.some((item) => item.workspaceId === workspace.workspaceId)
          ) {
            const rec = modesByWs.get(workspace.workspaceId);
            lineage.push({
              workspaceId: workspace.workspaceId,
              parentWorkspaceId: workspace.parentWorkspaceId,
              ...(rec === undefined
                ? {}
                : { mode: rec.mode, humanLocked: rec.humanLocked }),
            });
          }
          const resolved = resolveEffectiveWorkspacePermissionMode({
            projectId: workspace.projectId,
            workspaceId: workspace.workspaceId,
            lineage,
          });
          return {
            permissionMode: resolved.effectiveMode,
            permissionCeiling: resolved.parentEffectiveCeiling,
          };
        }),
      ),
    findWorkspace: (workspaceId) => inTx(workspaces.findById(workspaceId)),
    findWork: (workId) => inTx(works.findById(workId)),
    listWorksByWorkspace: (workspaceId) =>
      inTx(works.listByWorkspace(workspaceId)),
    findActiveMainExecution: (workspaceId) =>
      inTx(executions.findActiveMainByWorkspace(workspaceId)),
    sandboxPolicyForExecution: (execution) =>
      Effect.gen(function* () {
        const pendingRequirement = Option.isSome(sandboxPolicyRequirement)
          ? yield* inTx(
              sandboxPolicyRequirement.value
                .findPendingByExecution({
                  projectId: execution.projectId,
                  workspaceId: execution.workspaceId,
                  executionId: execution.executionId,
                })
                .pipe(Effect.mapError(projectionReadError)),
            )
          : Option.none();
        if (Option.isSome(pendingRequirement)) {
          return yield* readCandidatePolicy(
            execution,
            pendingRequirement.value,
          );
        }
        return yield* readCommittedPolicy(execution);
      }),
    listDependenciesByWorkspace: readers.listDependenciesByWorkspace,
    listUnconsumedInbox: (workspaceId) =>
      inTx(
        Effect.gen(function* () {
          const rows = yield* withSerializedSqliteRead(
            sql,
            sql.unsafe<{
              workspace_id: string;
              entry_key: string;
              kind: string;
              summary: string;
              correlation_id: string | null;
              admitted_at: string;
              revision: number;
              updated_at: string;
            }>(
              "SELECT workspace_id, entry_key, kind, summary, correlation_id, admitted_at, revision, updated_at FROM inbox_entries WHERE workspace_id = ? AND consumed_at IS NULL ORDER BY admitted_at",
              [workspaceId],
            ),
          );
          return rows.map((row) => ({
            recipientWorkspaceId: row.workspace_id as WorkspaceId,
            entryKey: row.entry_key,
            kind: row.kind as never,
            summary: row.summary,
            correlationId: row.correlation_id ?? undefined,
            admittedAt: row.admitted_at,
            revision: Number(row.revision),
            updatedAt: row.updated_at,
          }));
        }),
      ),
    listUnboundLegacyInbox: (workspaceId) =>
      Option.isSome(retryVerificationOrigins)
        ? inTx(
            retryVerificationOrigins.value.listCurrentUnboundLegacyInbox(
              workspaceId,
            ),
          )
        : Effect.succeed([]),
    listVerificationsByWork: (workId) => inTx(verifications.listByWork(workId)),
    listEvidenceByVerification: (verificationId) =>
      inTx(evidence.listByVerification(verificationId as never)),
    findAcceptanceByWorkRevision: (workId, targetWorkRevision) =>
      inTx(acceptances.findByWorkRevision(workId, targetWorkRevision)),
    journalLastSequence: readers.journalLastSequence,
    readEventsAfter: (projectId, sequence, limit) =>
      inTx(journal.readAfter(projectId, sequence, limit)),
    proposalOriginWorkspace,
    ...(localPlans === undefined
      ? {}
      : { findWorkPlan: (workId) => inTx(localPlans.findByWork(workId)) }),
  };
};
