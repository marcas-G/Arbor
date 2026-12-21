import type {
  AgentActionHandler,
  AgentActionOutcome,
} from "@arbor/agent-runtime";
import {
  type AuthorizeWorkspaceSandboxPayload,
  type CommandGatewayService,
  type CommandHandlerRegistryService,
  deriveFormationIds,
  findOutOfScopeChildGlobs,
  formationPathOf,
  hasFormationInitialWork,
  isChildWorkspaceProposal,
  isResponsibilityScopeWithinCeiling,
  newFormationProposalId,
  resolveChildResponsibilityScope,
  resolveCurrentWorkspaceSandboxAuthorization,
  semanticRequestFingerprint,
  type WorkspaceSandboxAuthorizationResult,
} from "@arbor/application";
import {
  admitFormationProposal,
  type ChildWorkspaceProposal,
  decodeWorkspaceSandboxAuthorization,
  encodeNetworkPolicyV1,
  encodeSandboxEnforcementRuleSetV2,
  formatW2WProtocolError,
  MAX_WORKSPACE_DEPTH,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import {
  type AgentLoopStepStoreService,
  type ClockService,
  type CommandStoreService,
  type CurrentSandboxAuthoritySnapshotPortService,
  type FormationFulfillmentStoreService,
  type FormationProposalStoreService,
  type InboxProjectionStoreService,
  type OwnershipWriteServiceService,
  type ProjectEnvironmentPortService,
  type ProviderTurnStoreService,
  type SessionRepositoryService,
  sha256Hex,
  type TransactionPortService,
  type WorkspacePlacementPortService,
  type WorkspaceRepositoryService,
  type WorkspaceSandboxAuthorizationStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { executeDeepLayerFormation } from "../deep-layer-formation.js";
import { commitDurableControlActionEffect } from "../durable-control-action-effect.js";
import {
  formatProposalRecordedObservation,
  supersedePendingProposals,
} from "../proposal-supersede.js";
import {
  actionError,
  actionOperationalFailure,
  findPriorCommandReceipt,
  generationScopedCommandId,
} from "./command-receipts.js";

/** Maximum active direct children + pending proposals allowed at one layer. */
export const MAX_DIRECT_CHILDREN_PER_LEVEL = 6;

export interface WorkspacePlacementDependencies {
  readonly placement: WorkspacePlacementPortService;
}

export interface AllocateWorkspaceSandboxDependencies {
  readonly gateway: CommandGatewayService;
  readonly commandHandlerRegistry: CommandHandlerRegistryService;
  readonly commandReceipts: Pick<CommandStoreService, "findResolution">;
  readonly workspaces: WorkspaceRepositoryService;
  readonly authorizations: WorkspaceSandboxAuthorizationStoreService;
  readonly placement: WorkspacePlacementPortService;
  readonly currentAuthoritySnapshot?: Pick<
    CurrentSandboxAuthoritySnapshotPortService,
    "loadCurrentVerifiedV2"
  >;
  readonly clock: ClockService;
  readonly tx: TransactionPortService;
}

export interface ProposeChildDependencies {
  readonly proposals: FormationProposalStoreService;
  readonly fulfillments?: Pick<FormationFulfillmentStoreService, "put">;
  readonly inbox: Pick<InboxProjectionStoreService, "admitUpsert"> &
    Partial<Pick<InboxProjectionStoreService, "findByKey" | "markConsumed">>;
  readonly clock: ClockService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly tx: TransactionPortService;
  readonly gateway?: CommandGatewayService;
  readonly ownershipWrite?: Partial<
    Pick<OwnershipWriteServiceService, "activatePendingWorkspaceResource">
  >;
  readonly environment?: Pick<ProjectEnvironmentPortService, "resolve">;
  readonly loopSteps?: AgentLoopStepStoreService;
  readonly providerTurns?: Pick<
    ProviderTurnStoreService,
    "findManifestByTurn" | "findSettledResult"
  >;
  readonly sessions?: Pick<SessionRepositoryService, "appendItemIdempotent">;
}

/** Allocates capability only. The existing Gateway owns the ledger, current
 * Parent ceiling, human-revocation priority and transaction fencing. */
export const allocateWorkspaceSandboxHandler = (
  dependencies: AllocateWorkspaceSandboxDependencies,
): AgentActionHandler => ({
  action: "AllocateWorkspaceSandbox",
  handle: ({ action, execution, context, invocation }) =>
    Effect.gen(function* () {
      if (
        action._tag !== "AllocateWorkspaceSandbox" ||
        context._tag !== "ExecutionOrigin" ||
        context.executionId !== execution.executionId ||
        execution.binding._tag !== "WorkspaceExecution" ||
        execution.state.status !== "Active"
      )
        return yield* Effect.fail(
          actionError(
            "Allocation requires the current active Parent Workspace execution",
          ),
        );
      const occurrence = `${invocation.providerTurnId}:${invocation.outputPosition}`;
      const namespace = "allocate-workspace-sandbox-command";
      const observation = (workspaceId: string, revision: number) => ({
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: `WorkspaceSandboxAllocated(${workspaceId}, revision ${revision}); recorded allocation only, current authority and resources are checked before use`,
          truncated: false,
        },
      });
      const prior = yield* findPriorCommandReceipt({
        context,
        namespace,
        occurrence,
        includeCurrent: true,
        commandReceipts: dependencies.commandReceipts,
        commandHandlerRegistry: dependencies.commandHandlerRegistry,
        tx: dependencies.tx,
        projectId: execution.projectId,
        commandType: "AuthorizeWorkspaceSandbox",
        operation: "AllocateWorkspaceSandbox.receiptFirst",
      });
      if (prior._tag === "TerminalRejected")
        return yield* Effect.fail(
          actionError(
            "The allocation was rejected; inspect the Child and current Parent authority before a new request",
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      if (prior._tag === "Committed") {
        const result = prior.receipt.resolution
          .result as Partial<WorkspaceSandboxAuthorizationResult> | null;
        const fact = decodeWorkspaceSandboxAuthorization(result?.authorization);
        if (
          fact?.state !== "Granted" ||
          fact.origin.kind !== "Parent" ||
          fact.projectId !== execution.projectId ||
          fact.origin.parentWorkspaceId !== execution.workspaceId ||
          fact.origin.parentExecutionId !== execution.executionId ||
          fact.commandId !== prior.receipt.commandId ||
          fact.actorPrincipal !== context.principal ||
          fact.profile !== action.profile ||
          fact.sshAgentForwarding !== action.sshAgentForwarding ||
          fact.expiresAt !== action.expiresAt ||
          encodeNetworkPolicyV1(fact.networkPolicy) !==
            encodeNetworkPolicyV1(action.networkPolicy)
        )
          return yield* Effect.fail(
            actionOperationalFailure("AllocateWorkspaceSandbox.receiptFirst")(
              "Committed allocation does not match the pinned action",
            ),
          );
        const replayPayload: AuthorizeWorkspaceSandboxPayload = {
          workspaceId: fact.workspaceId,
          expectedAuthorizationRevision: fact.authorizationRevision - 1,
          expectedResourceBoundaryRevision: fact.resourceBoundaryRevision,
          expectedWorkspacePolicyRevision: fact.workspacePolicyRevision,
          profile: fact.profile,
          providerId: fact.providerId,
          networkPolicy: fact.networkPolicy,
          ...(fact.sshAgentForwarding === undefined
            ? {}
            : { sshAgentForwarding: fact.sshAgentForwarding }),
          expiresAt: fact.expiresAt,
          source: {
            kind: "Parent",
            expectedParentAuthorizationRevision:
              fact.origin.parentAuthorizationRevision,
          },
        };
        if (
          prior.receipt.semanticRequestFingerprint !==
          semanticRequestFingerprint({
            commandType: "AuthorizeWorkspaceSandbox",
            projectId: execution.projectId,
            actor: context.principal as never,
            schemaVersion: "1",
            payload: replayPayload,
          })
        )
          return yield* Effect.fail(
            actionOperationalFailure("AllocateWorkspaceSandbox.receiptFirst")(
              "Committed allocation fingerprint mismatch",
            ),
          );
        // Replay reports the old effect; it never overwrites a newer human head.
        return observation(fact.workspaceId, fact.authorizationRevision);
      }
      // Resolve before any new write, using the existing scoped placement port.
      const resolved = yield* dependencies.placement.resolveChildRef(
        execution.workspaceId,
        action.targetWorkspaceRef,
      );
      if (Option.isNone(resolved))
        return yield* Effect.fail(
          actionError(
            "Target ref is stale, foreign, retired or not an active direct Child",
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      const targetWorkspaceId = resolved.value.targetWorkspaceId;
      const now = yield* dependencies.clock.now();
      if (
        action.expiresAt !== null &&
        (Number.isNaN(Date.parse(action.expiresAt)) ||
          Date.parse(action.expiresAt) <= Date.parse(now))
      ) {
        return yield* Effect.fail(
          actionError(
            formatW2WProtocolError({
              code: "InvalidSandboxExpiration",
              reason:
                "expiresAt must be null or a valid ISO timestamp strictly in the future; refusing to overwrite child sandbox authorization with an expired grant",
              allowedNextActions: [
                "allocate_workspace_sandbox (with expiresAt: null or future ISO timestamp)",
              ],
            }),
            "action/precondition",
            "RetryWithChangedInput",
          ),
        );
      }
      const captured = yield* dependencies.tx.transact(
        Effect.gen(function* () {
          const target =
            yield* dependencies.workspaces.findById(targetWorkspaceId);
          const parent = yield* resolveCurrentWorkspaceSandboxAuthorization(
            dependencies,
            {
              projectId: execution.projectId,
              workspaceId: execution.workspaceId,
              now,
            },
          );
          const head = yield* dependencies.authorizations.findCurrent(
            execution.projectId,
            targetWorkspaceId,
          );
          return { target, parent, head };
        }),
      );
      if (
        Option.isNone(captured.target) ||
        captured.target.value.projectId !== execution.projectId ||
        captured.target.value.parentWorkspaceId !== execution.workspaceId ||
        captured.target.value.lifecycle !== "Active" ||
        captured.parent._tag !== "Authorized"
      )
        return yield* Effect.fail(
          actionError(
            "Current direct Child or Parent authorization is unavailable",
            "action/precondition",
            "WaitForStateChange",
          ),
        );
      if (
        Option.isSome(captured.head) &&
        captured.head.value.state === "Revoked"
      )
        return yield* Effect.fail(
          actionError(
            "The user revoked this Child. Only the user can restore its authority",
            "action/precondition",
            "WaitForStateChange",
          ),
        );
      const parent = captured.parent.authorization;
      const target = captured.target.value;
      if (dependencies.currentAuthoritySnapshot !== undefined) {
        const host =
          yield* dependencies.currentAuthoritySnapshot.loadCurrentVerifiedV2();
        if (host._tag === "Available") {
          const ruleSet = sandboxEnforcementRuleSetV2ForProvider(
            parent.providerId,
          );
          const ruleDigest =
            ruleSet === undefined
              ? undefined
              : sha256Hex(encodeSandboxEnforcementRuleSetV2(ruleSet));
          const supported =
            host.currentHost.osFamily === "Linux" &&
            ruleDigest !== undefined &&
            host.snapshot.bundle.providerRegistry.entries.some(
              (entry) =>
                entry.status === "Supported" &&
                entry.providerId === parent.providerId &&
                entry.osFamily === "Linux" &&
                entry.osBuild === host.currentHost.osBuild &&
                entry.tuple.profile === action.profile &&
                entry.tuple.networkMode === action.networkPolicy.mode &&
                entry.tuple.networkPolicyCodecVersion === 1 &&
                entry.tuple.enforcementRuleSetDigest === ruleDigest &&
                entry.qualificationEvidenceRef !== null,
            );
          if (!supported) {
            const supportedTuples =
              host.snapshot.bundle.providerRegistry.entries
                .filter(
                  (entry) =>
                    entry.status === "Supported" &&
                    entry.providerId === parent.providerId &&
                    entry.osFamily === host.currentHost.osFamily &&
                    entry.osBuild === host.currentHost.osBuild &&
                    entry.qualificationEvidenceRef !== null,
                )
                .map(
                  (entry) =>
                    `${entry.tuple.profile}×network=${entry.tuple.networkMode}`,
                );
            return yield* Effect.fail(
              actionError(
                formatW2WProtocolError({
                  code: "AuthorityBindingFailed",
                  reason: `Requested sandbox tuple (${action.profile}, network=${action.networkPolicy.mode}) is not qualified on current host for provider ${parent.providerId}. Supported tuples: ${supportedTuples.length > 0 ? supportedTuples.join(", ") : "none"}. Refusing to overwrite child sandbox authorization with an unqualified tuple.`,
                  allowedNextActions: [
                    "allocate_workspace_sandbox (using a host-supported profile/networkPolicy tuple)",
                    "assign_work / guide_child (keep existing baseline authorization)",
                  ],
                }),
                "action/precondition",
                "RetryWithChangedInput",
              ),
            );
          }
        }
      }
      const payload: AuthorizeWorkspaceSandboxPayload = {
        workspaceId: targetWorkspaceId,
        expectedAuthorizationRevision: Option.isSome(captured.head)
          ? captured.head.value.authorizationRevision
          : 0,
        expectedResourceBoundaryRevision: target.resourceBoundaryRevision,
        expectedWorkspacePolicyRevision: target.workspacePolicyRevision,
        profile: action.profile,
        providerId: parent.providerId,
        networkPolicy: action.networkPolicy,
        ...(action.sshAgentForwarding === undefined
          ? {}
          : { sshAgentForwarding: action.sshAgentForwarding }),
        expiresAt: action.expiresAt,
        source: {
          kind: "Parent",
          expectedParentAuthorizationRevision: parent.authorizationRevision,
        },
      };
      const commandId = generationScopedCommandId(
        namespace,
        occurrence,
        context,
      );
      const receipt = yield* dependencies.gateway.execute<
        AuthorizeWorkspaceSandboxPayload,
        WorkspaceSandboxAuthorizationResult
      >(
        {
          commandType: "AuthorizeWorkspaceSandbox",
          commandId,
          projectId: execution.projectId,
          actor: context.principal as never,
          issuedAt: now,
          payload,
        },
        context,
        {
          _tag: "WorkspaceSandboxAuthorizationAuthority",
          principal: context.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "AuthorizeWorkspaceSandbox",
            projectId: execution.projectId,
            actor: context.principal as never,
            schemaVersion: "1",
            payload,
          }),
          projectId: execution.projectId,
          workspaceId: targetWorkspaceId,
          commandKind: "AuthorizeWorkspaceSandbox",
          source: {
            kind: "Parent",
            parentWorkspaceId: execution.workspaceId,
            parentAuthorizationRevision: parent.authorizationRevision,
            parentExecutionId: execution.executionId,
          },
        },
      );
      if (receipt.resolution._tag !== "Committed")
        return yield* Effect.fail(
          actionError(
            "Allocation rejected: the requested capabilities must fit current Parent authority, Child scope, and any Human ceiling; a human revocation requires human restoration",
            "action/canonical-rejected",
            "RetryWithChangedInput",
          ),
        );
      return observation(
        targetWorkspaceId,
        receipt.resolution.result.authorization.authorizationRevision,
      );
    }).pipe(
      Effect.mapError(actionOperationalFailure("AllocateWorkspaceSandbox")),
    ),
});

export const listWorkspacesHandler = (
  dependencies: WorkspacePlacementDependencies,
): AgentActionHandler => ({
  action: "ListWorkspaces",
  handle: ({ action, execution }) =>
    Effect.gen(function* () {
      if (action._tag !== "ListWorkspaces") {
        return yield* Effect.fail(
          actionOperationalFailure("ListWorkspaces.dispatch")(
            "ListWorkspaces handler received a different AgentAction",
          ),
        );
      }
      const snapshot = yield* dependencies.placement.list({
        rootWorkspaceId: execution.workspaceId,
        ...(action.cursor === undefined ? {} : { cursor: action.cursor }),
        ...(action.query === undefined ? {} : { query: action.query }),
      });
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: JSON.stringify(snapshot),
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("ListWorkspaces"))),
});

export const readWorkspaceHandler = (
  dependencies: WorkspacePlacementDependencies,
): AgentActionHandler => ({
  action: "ReadWorkspace",
  handle: ({ action, execution }) =>
    Effect.gen(function* () {
      if (action._tag !== "ReadWorkspace") {
        return yield* Effect.fail(
          actionOperationalFailure("ReadWorkspace.dispatch")(
            "ReadWorkspace handler received a different AgentAction",
          ),
        );
      }
      const candidate = yield* dependencies.placement.read(
        execution.workspaceId,
        action.workspaceRef,
      );
      if (Option.isNone(candidate)) {
        return yield* Effect.fail(
          actionError(
            "workspaceRef is stale, foreign, retired, or outside direct-child scope",
            "action/target-unavailable",
            "RetryWithChangedInput",
          ),
        );
      }
      return {
        _tag: "Observation" as const,
        source: "Runtime" as const,
        observation: {
          text: JSON.stringify(candidate.value),
          truncated: false,
        },
      };
    }).pipe(Effect.mapError(actionOperationalFailure("ReadWorkspace"))),
});

const proposeObservation = (text: string): AgentActionOutcome => ({
  _tag: "Observation",
  source: "Runtime",
  observation: { text, truncated: false },
});

/** Dual-path formation handler (H-ReAct Wave A):
 * - FirstLayer (Root L0 -> L1): persists Pending proposal + AwaitingDecision
 *   fulfillment + `gov:<proposalId>:<rev>` inbox entry for human RecordDecision.
 * - DeepLayer (L1+ -> L2+): executes bounded autonomous formation via
 *   `executeDeepLayerFormation` under the parent workspace's ceiling. */
export const proposeChildWorkspaceHandler = (
  dependencies: ProposeChildDependencies,
): AgentActionHandler => ({
  action: "ProposeChildWorkspace",
  handle: (input) =>
    Effect.gen(function* () {
      const { action, execution } = input;
      if (action._tag !== "ProposeChildWorkspace") {
        return yield* Effect.fail(
          actionOperationalFailure("ProposeChildWorkspace.dispatch")(
            "ProposeChildWorkspace handler received a different AgentAction",
          ),
        );
      }
      const supersedeSet = new Set(action.proposal.supersedesProposalIds ?? []);
      const preflight = yield* dependencies.tx.transact(
        Effect.gen(function* () {
          const sender = yield* dependencies.workspaces.findById(
            execution.workspaceId,
          );
          if (Option.isNone(sender)) return null;
          const activeChildren =
            typeof dependencies.workspaces.listActiveChildren === "function"
              ? yield* dependencies.workspaces.listActiveChildren(
                  execution.workspaceId,
                )
              : [];
          const existingProposals =
            typeof dependencies.proposals.listByParent === "function"
              ? yield* dependencies.proposals.listByParent(
                  execution.workspaceId,
                )
              : [];
          return {
            sender: sender.value,
            activeCount: activeChildren.length,
            pendingCount: existingProposals.filter(
              (p) => p.state === "Pending" && !supersedeSet.has(p.proposalId),
            ).length,
          };
        }),
      );
      if (preflight === null) {
        return yield* Effect.fail(
          actionError("proposing Workspace is missing"),
        );
      }
      const { sender, activeCount, pendingCount } = preflight;
      const proposal: ChildWorkspaceProposal = {
        name: action.proposal.name,
        rationale: action.proposal.rationale,
        responsibilityDraft: action.proposal.responsibilityDraft,
        resourceBoundaryDraft: {
          basisResponsibilityRevision: sender.responsibilityRevision,
          addresses: action.proposal.resourceBoundaryDraft.addresses,
        },
        ...(action.proposal.responsibilityScope === undefined
          ? {}
          : { responsibilityScope: action.proposal.responsibilityScope }),
        ...(action.proposal.resourceOwnershipDelegation === undefined
          ? {}
          : {
              resourceOwnershipDelegation:
                action.proposal.resourceOwnershipDelegation,
            }),
        ...(action.proposal.initialPrompt === undefined
          ? {}
          : { initialPrompt: action.proposal.initialPrompt }),
        ...(action.proposal.requireVerification === undefined
          ? {}
          : { requireVerification: action.proposal.requireVerification }),
        ...(action.proposal.initialWork === undefined
          ? {}
          : { initialWork: action.proposal.initialWork }),
        ...(action.proposal.formationDepthHint === undefined
          ? {}
          : { formationDepthHint: action.proposal.formationDepthHint }),
        ...(action.proposal.plannedSubdivisions === undefined
          ? {}
          : { plannedSubdivisions: action.proposal.plannedSubdivisions }),
      };
      if (!isChildWorkspaceProposal(proposal)) {
        return yield* Effect.fail(
          actionOperationalFailure("ProposeChildWorkspace.domainGuard")(
            "decoded proposal failed the domain proposal guard",
          ),
        );
      }

      const nextDepth = (sender.depth ?? 0) + 1;
      if (nextDepth > MAX_WORKSPACE_DEPTH) {
        return proposeObservation(
          `WorkspaceDepthLimitExceeded(depth=${nextDepth}, max=${MAX_WORKSPACE_DEPTH}): Maximum workspace hierarchy depth (${MAX_WORKSPACE_DEPTH}) reached; cannot subdivide further.`,
        );
      }
      if (activeCount + pendingCount >= MAX_DIRECT_CHILDREN_PER_LEVEL) {
        return proposeObservation(
          `SpanOfControlLimitReached(limit=${MAX_DIRECT_CHILDREN_PER_LEVEL}, active=${activeCount}, pending=${pendingCount}): Do not flatten more than ${MAX_DIRECT_CHILDREN_PER_LEVEL} direct child workspaces at one layer. Consolidate into 3-5 cohesive higher-level domain workspaces (formationDepthHint="Recursive") and let each domain subdivide L2+ on demand.`,
        );
      }
      const childScope = resolveChildResponsibilityScope({
        payloadScope: proposal.responsibilityScope,
        responsibilityDefinition: proposal.responsibilityDraft,
        parentScope: sender.responsibilityScope,
      });
      if (
        sender.responsibilityScope !== undefined &&
        !isResponsibilityScopeWithinCeiling(
          childScope,
          sender.responsibilityScope,
        )
      ) {
        const outOfScope = findOutOfScopeChildGlobs(
          childScope,
          sender.responsibilityScope,
        );
        const globsText =
          outOfScope.length > 0
            ? outOfScope.join(", ")
            : childScope.allowedWriteGlobs.join(", ");
        return proposeObservation(
          `ResponsibilityScopeViolation(outOfScopeGlobs=[${globsText}]): Proposed child responsibilityScope exceeds parent workspace ceiling ([${sender.responsibilityScope.allowedWriteGlobs.join(", ")}]). Narrow responsibilityScope.allowedWriteGlobs and responsibilityDraft.includes to stay within the parent scope.`,
        );
      }

      if (
        formationPathOf(sender) === "DeepLayer" &&
        dependencies.gateway !== undefined
      ) {
        return yield* executeDeepLayerFormation({
          handlerInput: input,
          sender,
          proposal,
          rawActionProposal: action.proposal,
          nextDepth,
          dependencies: {
            gateway: dependencies.gateway,
            workspaces: dependencies.workspaces,
            tx: dependencies.tx,
            clock: dependencies.clock,
            ...(dependencies.ownershipWrite === undefined
              ? {}
              : { ownershipWrite: dependencies.ownershipWrite }),
            ...(dependencies.environment === undefined
              ? {}
              : { environment: dependencies.environment }),
            ...(dependencies.loopSteps === undefined
              ? {}
              : { loopSteps: dependencies.loopSteps }),
            ...(dependencies.providerTurns === undefined
              ? {}
              : { providerTurns: dependencies.providerTurns }),
            ...(dependencies.sessions === undefined
              ? {}
              : { sessions: dependencies.sessions }),
          },
        });
      }

      const persistProposal = () =>
        Effect.gen(function* () {
          const currentSender = yield* dependencies.workspaces.findById(
            execution.workspaceId,
          );
          if (Option.isNone(currentSender)) {
            return yield* Effect.fail(
              actionError("proposing Workspace is missing"),
            );
          }
          const latestProposal: ChildWorkspaceProposal = {
            ...proposal,
            resourceBoundaryDraft: {
              basisResponsibilityRevision:
                currentSender.value.responsibilityRevision,
              addresses: proposal.resourceBoundaryDraft.addresses,
            },
          };
          const record = admitFormationProposal({
            proposalId: newFormationProposalId(
              `${execution.executionId}:${JSON.stringify(action.proposal)}`,
            ),
            parentWorkspaceId: execution.workspaceId,
            proposal: latestProposal,
          });
          const admittedAt = yield* dependencies.clock.now();
          const formationIds = deriveFormationIds(
            record.proposalId,
            record.revision,
          );
          const supersededIds = yield* supersedePendingProposals({
            parentWorkspaceId: execution.workspaceId,
            targetIds: action.proposal.supersedesProposalIds ?? [],
            proposals: dependencies.proposals,
            ...(dependencies.fulfillments === undefined
              ? {}
              : { fulfillments: dependencies.fulfillments }),
            inbox: dependencies.inbox,
          });
          yield* dependencies.proposals.insert(record);
          if (dependencies.fulfillments !== undefined) {
            yield* dependencies.fulfillments.put({
              proposalId: record.proposalId,
              proposalRevision: record.revision,
              expectedChildWorkspaceId: formationIds.workspaceId,
              expectedInitialWorkId: hasFormationInitialWork(record.proposal)
                ? formationIds.workId
                : null,
              state: "AwaitingDecision",
              typedBlock: null,
              lastAttemptAt: null,
              revision: 0,
            });
          }
          yield* dependencies.inbox.admitUpsert({
            recipientWorkspaceId: record.parentWorkspaceId,
            entryKey: `gov:${record.proposalId}:${record.revision}`,
            kind: "Governance",
            summary: `formation proposal "${record.proposal.name}" revision ${record.revision} awaiting human decision`,
            admittedAt,
          });
          return { record, supersededIds };
        });
      if (
        dependencies.loopSteps !== undefined &&
        dependencies.sessions !== undefined &&
        dependencies.providerTurns !== undefined
      ) {
        const committed = yield* commitDurableControlActionEffect({
          handlerInput: input,
          expectedToolName: "propose_workspace",
          tx: dependencies.tx,
          loopSteps: dependencies.loopSteps,
          providerTurns: dependencies.providerTurns,
          sessions: dependencies.sessions,
          clock: dependencies.clock,
          effect: () =>
            persistProposal().pipe(
              Effect.map(({ record, supersededIds }) => ({
                value: record,
                result: {
                  observation: {
                    text: formatProposalRecordedObservation(
                      record.proposalId,
                      supersededIds,
                    ),
                    truncated: false as const,
                  },
                  canonicalRefs: [record.proposalId],
                },
              })),
            ),
        });
        return committed.outcome;
      }
      if (
        dependencies.loopSteps !== undefined ||
        dependencies.sessions !== undefined
      ) {
        return yield* Effect.fail(
          actionOperationalFailure("ProposeWorkspace.commit")(
            "P9 Control commit requires the exact ProviderTurn manifest store",
          ),
        );
      }
      const { record, supersededIds } = yield* dependencies.tx.transact(
        persistProposal(),
      );
      return proposeObservation(
        formatProposalRecordedObservation(record.proposalId, supersededIds),
      );
    }).pipe(Effect.mapError(actionOperationalFailure("ProposeChildWorkspace"))),
});
