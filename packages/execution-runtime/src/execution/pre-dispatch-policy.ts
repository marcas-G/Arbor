import {
  resolveCurrentWorkspaceSandboxAuthorization,
  workspaceSandboxPolicyBindingIsAuthorized,
} from "@arbor/application";
import {
  type Execution,
  type ExecutionId,
  encodeExecutionEpisodeBinding,
  encodeNetworkPolicyV1,
  executionEpisode,
  type SandboxAuthorityBundleSnapshotCurrent,
} from "@arbor/domain";
import {
  type AttentionProjectionStoreService,
  type ClockService,
  type CommittedSandboxPolicyDecisionV1,
  type CurrentSandboxAuthoritySnapshotPortService,
  ExecutionScheduler,
  InboxProjectionStore,
  type RecoveryEvidenceStoreService,
  type SandboxPolicyDecisionStoreService,
  type SandboxPolicyRequirementReadPortService,
  type SandboxProviderUnavailableStoreService,
  type TransactionPortService,
  WorkReadmissionGateStore,
  type WorkspaceRepositoryService,
  type WorkspaceSandboxAuthorizationStoreService,
  WorkspaceSandboxPolicyBindingPort,
} from "@arbor/ports";
import { Effect, Option } from "effect";

/** P2 pre-dispatch check. P4 still performs the final currentness check at
 * effect admission; this earlier guard prevents a known-stale policy from
 * acquiring a lease or dispatching a Worker. */
const sandboxPolicyDecisionIsCurrentForRequirement = (input: {
  readonly execution: Execution;
  readonly requirement: import("@arbor/ports").SandboxPolicyRequirementV1;
  readonly committed: CommittedSandboxPolicyDecisionV1;
  readonly authority: SandboxAuthorityBundleSnapshotCurrent;
  readonly now: string;
}): boolean => {
  const { execution, requirement, committed, authority } = input;
  const decision = committed.decision;
  const result = committed.result;
  const snapshot = result.effectivePolicySnapshot;
  const currentEpisode = executionEpisode(execution);
  if (currentEpisode === undefined) return false;
  const episodeJson = encodeExecutionEpisodeBinding(currentEpisode);
  const bundle = authority.bundle;
  const commonCurrent =
    execution.projectId === requirement.projectId &&
    execution.workspaceId === requirement.workspaceId &&
    execution.executionId === requirement.executionId &&
    encodeExecutionEpisodeBinding(requirement.episodeBinding) === episodeJson &&
    decision.projectId === requirement.projectId &&
    decision.workspaceId === requirement.workspaceId &&
    decision.executionId === requirement.executionId &&
    encodeExecutionEpisodeBinding(decision.episodeBinding) === episodeJson &&
    decision.expectedExecutionRevision ===
      requirement.expectedEpisodeRevision &&
    result.commandId === decision.decisionCommandId &&
    result.projectId === decision.projectId &&
    result.workspaceId === decision.workspaceId &&
    result.executionId === decision.executionId &&
    encodeExecutionEpisodeBinding(result.episodeBinding) === episodeJson &&
    result.policyRevision === decision.policyRevision &&
    result.policyDigest === decision.policyDigest &&
    snapshot.projectId === decision.projectId &&
    snapshot.workspaceId === decision.workspaceId &&
    snapshot.executionId === decision.executionId &&
    encodeExecutionEpisodeBinding(snapshot.episodeBinding) === episodeJson &&
    snapshot.policyRevision === decision.policyRevision &&
    snapshot.expiresAt === decision.expiresAt &&
    Date.parse(decision.expiresAt) > Date.parse(input.now) &&
    snapshot.authorityBundleRevision === bundle.bundleRevision &&
    snapshot.authorityBundleDigest === authority.bundleDigest;
  if (!commonCurrent) return false;

  if (snapshot.kind === "TrustedLocalUnconfinedV1") {
    const trustedMatches =
      snapshot.trustedRuntimeIdentity === "TrustedLocal" &&
      snapshot.trustedRuntimeVersion === "builtin-v1" &&
      snapshot.profile === "FullAccess" &&
      snapshot.networkBoundary === "Unconfined" &&
      decision.providerId === "TrustedLocal" &&
      decision.profile === "FullAccess" &&
      decision.networkPolicy.kind === "TrustedLocalUnconfinedV1" &&
      decision.networkPolicy.version === 1;
    return trustedMatches;
  }

  return (
    decision.providerId === snapshot.providerId &&
    decision.profile === snapshot.profile &&
    decision.networkPolicy.kind === "OsEnforced" &&
    JSON.stringify(decision.networkPolicy.policy) ===
      JSON.stringify(snapshot.networkPolicy) &&
    snapshot.providerRegistryRevision === bundle.providerRegistryRevision &&
    snapshot.providerRegistryDigest === bundle.providerRegistryDigest
  );
};

const checkActiveSandboxUnavailableFact = (input: {
  readonly execution: Execution;
  readonly executionId: ExecutionId;
  readonly tx: TransactionPortService;
  readonly sandboxUnavailableStore: SandboxProviderUnavailableStoreService;
  readonly sandboxPolicyDecisions: SandboxPolicyDecisionStoreService;
}) =>
  Effect.gen(function* () {
    const currentPolicy = yield* input.tx.transact(
      input.sandboxPolicyDecisions.findCurrentForExecution(
        input.execution.projectId,
        input.execution.workspaceId,
        input.executionId,
      ),
    );
    if (Option.isNone(currentPolicy)) return undefined;
    const decision = currentPolicy.value.decision;
    const snapshot = currentPolicy.value.result.effectivePolicySnapshot;
    const fact = yield* input.tx.transact(
      input.sandboxUnavailableStore.findByExecutionAndRevision(
        input.executionId,
        decision.policyRevision,
      ),
    );
    if (fact === undefined) return undefined;
    if (
      snapshot.kind !== "OsEnforced" ||
      fact.projectId !== decision.projectId ||
      fact.workspaceId !== decision.workspaceId ||
      encodeExecutionEpisodeBinding(fact.episodeBinding) !==
        encodeExecutionEpisodeBinding(decision.episodeBinding) ||
      fact.policyDigest !== decision.policyDigest ||
      fact.profileId !== snapshot.profile ||
      fact.providerId !== snapshot.providerId ||
      fact.providerVersion !== snapshot.providerVersion
    ) {
      return yield* Effect.fail({
        _tag: "SandboxProviderUnavailableFactInvariantConflict" as const,
        reason:
          "current policy head conflicts with its immutable unavailable fact",
      });
    }
    return { committed: currentPolicy.value, fact } as const;
  });

const environmentOrAuthorizationChangedSinceUnavailable = (input: {
  readonly execution: Execution;
  readonly committed: CommittedSandboxPolicyDecisionV1;
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly currentAuthoritySnapshotPort: Option.Option<CurrentSandboxAuthoritySnapshotPortService>;
  readonly workspaceAuthorizations: Option.Option<WorkspaceSandboxAuthorizationStoreService>;
  readonly policyWorkspaces: Option.Option<WorkspaceRepositoryService>;
}) =>
  Effect.gen(function* () {
    const { decision, result } = input.committed;
    const snapshot = result.effectivePolicySnapshot;
    if (snapshot.version !== 2) return false;
    if (Option.isNone(input.currentAuthoritySnapshotPort)) return false;
    const host =
      yield* input.currentAuthoritySnapshotPort.value.loadCurrentVerifiedV2();
    if (host._tag !== "Available" || host.currentHost.osFamily !== "Linux") {
      return false;
    }
    const bundle = host.snapshot.bundle;
    const bundleChanged =
      snapshot.authorityBundleRevision !== bundle.bundleRevision ||
      snapshot.authorityBundleDigest !== host.snapshot.bundleDigest ||
      snapshot.operatorConfigRevision !== bundle.operatorConfigRevision ||
      snapshot.operatorConfigDigest !== bundle.operatorConfigDigest ||
      snapshot.providerRegistryRevision !== bundle.providerRegistryRevision ||
      snapshot.providerRegistryDigest !== bundle.providerRegistryDigest ||
      snapshot.osBuild !== host.currentHost.osBuild;
    if (bundleChanged) return true;
    const matchingEntries = bundle.providerRegistry.entries.filter(
      (entry) =>
        entry.status === "Supported" &&
        entry.providerId === snapshot.providerId &&
        entry.osFamily === "Linux" &&
        entry.osBuild === host.currentHost.osBuild &&
        entry.tuple.profile === snapshot.profile &&
        entry.tuple.networkMode === snapshot.networkPolicy.mode &&
        entry.qualificationEvidenceRef !== null,
    );
    const entry = matchingEntries[0];
    if (
      matchingEntries.length === 1 &&
      entry !== undefined &&
      (snapshot.providerVersion !== entry.providerVersion ||
        snapshot.capabilityRevision !== entry.capabilityRevision ||
        snapshot.qualificationEvidenceRef !== entry.qualificationEvidenceRef)
    ) {
      return true;
    }
    if (
      decision.authorityKind === "WorkspaceAuthorization" &&
      Option.isSome(input.workspaceAuthorizations) &&
      Option.isSome(input.policyWorkspaces)
    ) {
      const now = yield* input.clock.now();
      const auth = yield* input.tx.transact(
        resolveCurrentWorkspaceSandboxAuthorization(
          {
            workspaces: input.policyWorkspaces.value,
            authorizations: input.workspaceAuthorizations.value,
          },
          {
            projectId: input.execution.projectId,
            workspaceId: input.execution.workspaceId,
            now,
          },
        ),
      );
      if (
        auth._tag === "Authorized" &&
        (auth.authorization.authorizationRevision !==
          decision.workspaceAuthorizationRevision ||
          auth.authorization.profile !== decision.profile ||
          auth.authorization.providerId !== decision.providerId ||
          decision.networkPolicy.kind !== "OsEnforced" ||
          encodeNetworkPolicyV1(auth.authorization.networkPolicy) !==
            encodeNetworkPolicyV1(decision.networkPolicy.policy))
      ) {
        return true;
      }
    }
    return false;
  });

/** Surface a child execution's pre-dispatch policy block to its direct Parent
 * Workspace Inbox as a sequenced W2W Alert once per executionId so the Parent
 * never stalls unaware and is re-evaluated immediately. */
const notifyParentOfChildPolicyAlert = (input: {
  readonly execution: Execution;
  readonly executionId: ExecutionId;
  readonly reason: string;
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly policyWorkspaces: Option.Option<WorkspaceRepositoryService>;
}) =>
  Effect.gen(function* () {
    const inboxStore = yield* Effect.serviceOption(InboxProjectionStore);
    if (
      Option.isNone(inboxStore) ||
      Option.isNone(input.policyWorkspaces) ||
      input.execution.binding._tag !== "WorkspaceExecution"
    ) {
      return;
    }
    const now = yield* input.clock.now();
    const workspaces = input.policyWorkspaces.value;
    const inbox = inboxStore.value;
    const admitInbox = inbox.admitUpsertSequenced ?? inbox.admitUpsert;
    const notifiedParent = yield* Effect.match(
      input.tx.transact(
        Effect.gen(function* () {
          const child = yield* workspaces.findById(input.execution.workspaceId);
          if (Option.isNone(child) || child.value.parentWorkspaceId === null) {
            return undefined;
          }
          const parentWorkspaceId = child.value.parentWorkspaceId;
          const entryKey = `w2w-alert:policy:${input.executionId}`;
          const existing = yield* inbox.findByKey(parentWorkspaceId, entryKey);
          if (Option.isSome(existing)) return undefined;
          yield* admitInbox({
            recipientWorkspaceId: parentWorkspaceId,
            entryKey,
            kind: "WorkBlocked",
            envelopeKind: "Alert",
            summary: `[W2W Alert:SandboxPolicyBlocked] Child Workspace "${child.value.name}" (${child.value.workspaceId}) execution ${input.executionId} is blocked at pre-dispatch (${input.reason}). Check child sandbox authorization/expiration or escalate to Human.`,
            admittedAt: now,
          });
          return parentWorkspaceId;
        }),
      ),
      {
        onFailure: () => undefined,
        onSuccess: (parentId) => parentId,
      },
    );
    if (notifiedParent !== undefined) {
      const scheduler = yield* Effect.serviceOption(ExecutionScheduler);
      if (Option.isSome(scheduler)) {
        yield* Effect.match(
          scheduler.value.reevaluate(notifiedParent, { _tag: "InputArrived" }),
          {
            onFailure: () => undefined,
            onSuccess: () => undefined,
          },
        );
      }
    }
  });

/** The pre-dispatch policy gate never grants authority or admits a tool effect. */
export const checkExecutionPolicyBeforeDispatch = (
  execution: Execution,
  executionId: ExecutionId,
  tx: TransactionPortService,
  clock: ClockService,
  sandboxPolicyRequirements: Option.Option<SandboxPolicyRequirementReadPortService>,
  currentAuthoritySnapshotPort: Option.Option<CurrentSandboxAuthoritySnapshotPortService>,
  sandboxPolicyDecisions: Option.Option<SandboxPolicyDecisionStoreService>,
  workspaceAuthorizations: Option.Option<WorkspaceSandboxAuthorizationStoreService>,
  policyWorkspaces: Option.Option<WorkspaceRepositoryService>,
  attentionProjection: Option.Option<AttentionProjectionStoreService>,
  p39RecoveryEvidence: Option.Option<RecoveryEvidenceStoreService>,
  sandboxUnavailableStore: Option.Option<SandboxProviderUnavailableStoreService>,
) =>
  Effect.gen(function* () {
    const blocked = (reason: string) =>
      Effect.map(
        notifyParentOfChildPolicyAlert({
          execution,
          executionId,
          reason,
          tx,
          clock,
          policyWorkspaces,
        }),
        () => ({ _tag: "RecoveryBlocked" as const }),
      );
    // Check for an active SandboxProviderUnavailable fact BEFORE attempting to
    // bind or renew a workspace sandbox policy. Without this guard, each
    // scheduler tick would auto-mint policyRevision + 1 under the same broken
    // environment and loop indefinitely.
    const activeUnavailableBeforeBind =
      Option.isSome(sandboxUnavailableStore) &&
      Option.isSome(sandboxPolicyDecisions)
        ? yield* checkActiveSandboxUnavailableFact({
            execution,
            executionId,
            tx,
            sandboxUnavailableStore: sandboxUnavailableStore.value,
            sandboxPolicyDecisions: sandboxPolicyDecisions.value,
          })
        : undefined;
    let allowPolicyBind = true;
    if (activeUnavailableBeforeBind !== undefined) {
      const canAttemptRebind =
        yield* environmentOrAuthorizationChangedSinceUnavailable({
          execution,
          committed: activeUnavailableBeforeBind.committed,
          tx,
          clock,
          currentAuthoritySnapshotPort,
          workspaceAuthorizations,
          policyWorkspaces,
        });
      if (!canAttemptRebind) {
        return yield* blocked("sandbox provider unavailable");
      }
      const readmissionGate = yield* Effect.serviceOption(
        WorkReadmissionGateStore,
      );
      const currentEpisode = executionEpisode(execution);
      if (
        Option.isSome(readmissionGate) &&
        currentEpisode?._tag === "WorkEpisode"
      ) {
        const holdResult = yield* Effect.result(
          tx.transact(
            readmissionGate.value.hasBlockingSource({
              projectId: execution.projectId,
              workspaceId: execution.workspaceId,
              workId: currentEpisode.workId,
              workRevision: currentEpisode.targetWorkRevision,
            }),
          ),
        );
        if (
          holdResult._tag === "Success" &&
          Option.isSome(holdResult.success) &&
          holdResult.success.value.sourceKind !==
            "SandboxProviderUnavailableFact"
        ) {
          allowPolicyBind = false;
        }
      }
      if (!allowPolicyBind) {
        return yield* blocked("readmission gate active");
      }
    }
    // Standing authority is converted to an exact execution snapshot before
    // any policy-dependent recovery gate can block the same admitted episode.
    const workspacePolicyBinding = yield* Effect.serviceOption(
      WorkspaceSandboxPolicyBindingPort,
    );
    if (Option.isSome(workspacePolicyBinding)) {
      const bindingOutcome =
        yield* workspacePolicyBinding.value.ensureForExecution(executionId);
      if (
        bindingOutcome._tag === "Unavailable" &&
        activeUnavailableBeforeBind !== undefined
      ) {
        return yield* blocked("sandbox policy binding unavailable");
      }
    }
    if (Option.isSome(sandboxPolicyRequirements)) {
      const pendingRequirement = yield* tx.transact(
        sandboxPolicyRequirements.value.findPendingByExecution({
          projectId: execution.projectId,
          workspaceId: execution.workspaceId,
          executionId,
        }),
      );
      let policyMustWaitForHuman = false;
      if (
        Option.isSome(pendingRequirement) &&
        pendingRequirement.value._tag === "SandboxPolicyRequirementV1"
      ) {
        const currentAuthority = Option.isSome(currentAuthoritySnapshotPort)
          ? yield* currentAuthoritySnapshotPort.value.loadCurrentVerifiedV2()
          : { _tag: "Unavailable" as const, failure: "SourceMissing" as const };
        const now = yield* clock.now();
        policyMustWaitForHuman = yield* tx.transact(
          Effect.gen(function* () {
            // Re-read the exact proof after the effectful P5 source/high-water
            // load. This closes a requirement change during that read window.
            const requirement =
              yield* sandboxPolicyRequirements.value.findPendingByExecution({
                projectId: execution.projectId,
                workspaceId: execution.workspaceId,
                executionId,
              });
            if (
              Option.isNone(requirement) ||
              requirement.value._tag !== "SandboxPolicyRequirementV1"
            )
              return false;
            if (
              currentAuthority._tag !== "Available" ||
              Option.isNone(sandboxPolicyDecisions)
            ) {
              return true;
            }
            const current =
              yield* sandboxPolicyDecisions.value.findCurrentForExecution(
                execution.projectId,
                execution.workspaceId,
                executionId,
              );
            if (Option.isNone(current)) return true;
            if (
              current.value.decision.authorityKind === "WorkspaceAuthorization"
            ) {
              if (
                Option.isNone(workspaceAuthorizations) ||
                Option.isNone(policyWorkspaces)
              )
                return true;
              const authorized =
                yield* workspaceSandboxPolicyBindingIsAuthorized(
                  {
                    workspaces: policyWorkspaces.value,
                    authorizations: workspaceAuthorizations.value,
                  },
                  { ...current.value, now },
                );
              if (!authorized) return true;
            }
            return !sandboxPolicyDecisionIsCurrentForRequirement({
              execution: execution,
              requirement: requirement.value,
              committed: current.value,
              authority: currentAuthority.snapshot,
              now,
            });
          }),
        );
      }
      if (policyMustWaitForHuman) {
        return yield* blocked(
          "missing, expired, or unapproved sandbox policy authorization",
        );
      }
    }
    if (
      Option.isSome(attentionProjection) &&
      Option.isSome(p39RecoveryEvidence) &&
      attentionProjection.value.listSandboxPolicyDecisionRequired !== undefined
    ) {
      const now = yield* clock.now();
      const required = yield* tx.transact(
        attentionProjection.value.listSandboxPolicyDecisionRequired(
          execution.projectId,
          now,
        ),
      );
      if (required.some((item) => item.executionId === executionId)) {
        return yield* blocked("sandbox policy decision required");
      }
    }
    if (
      Option.isSome(sandboxUnavailableStore) &&
      Option.isSome(sandboxPolicyDecisions)
    ) {
      const activeUnavailableAfterBind =
        yield* checkActiveSandboxUnavailableFact({
          execution,
          executionId,
          tx,
          sandboxUnavailableStore: sandboxUnavailableStore.value,
          sandboxPolicyDecisions: sandboxPolicyDecisions.value,
        });
      if (activeUnavailableAfterBind !== undefined) {
        return yield* blocked("sandbox provider unavailable after bind");
      }
    }
    return undefined;
  });
