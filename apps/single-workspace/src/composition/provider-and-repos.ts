import type { makeBlobStorePortLive } from "@arbor/blob-local";
import {
  EnvironmentResolverLocalLive,
  ProjectEnvironmentPortFromResolverLive,
} from "@arbor/environment-resolver-local";
import {
  AcceptanceRepositoryLive,
  AgentExecutionStateStoreLive,
  AgentLoopStepStoreLive,
  ArtifactMetadataRepositoryLive,
  AssignWorkTargetBindingRepositoryLive,
  AttentionPollStoreLive,
  CommandStoreLive,
  ConsumerDeadLetterStoreLive,
  ConsumerOffsetStoreLive,
  ControlApprovalStoreLive,
  ConversationAttemptStoreLive,
  ConversationCheckpointStoreLive,
  ConversationResponseJobStoreLive,
  DecisionRequestStoreLive,
  DeliverableRepositoryLive,
  DependencyRepositoryLive,
  DomainEventJournalLive,
  EnvironmentRevisionStoreLive,
  EvidenceRepositoryLive,
  ExecutableApprovalStoreLive,
  ExecutionRepositoryLive,
  FormationFulfillmentStoreLive,
  FormationProposalStoreLive,
  HumanMessageStoreLive,
  InboxProjectionStoreLive,
  LeaseServiceLive,
  LocalPlanStoreLive,
  MessageStoreLive,
  makeAttentionProjectionStoreLive,
  makeRecoveryAttentionFactStoreLive,
  OutcomeUnknownDispositionStoreLive,
  PermissionGrantRepositoryLive,
  ProjectDirectoryLive,
  ProjectionStoreLive,
  ProjectRepositoryLive,
  ProjectToolRegistryLive,
  ProviderDeploymentBreakerLive,
  ProviderTurnStoreLive,
  ResourceOwnershipRepositoryLive,
  RetryVerificationOriginRepositoryLive,
  SandboxOutcomeReadPortLive,
  SandboxPolicyDecisionStoreLive,
  SandboxPolicyRequirementReadPortLive,
  SandboxProviderUnavailableAttentionQueueLive,
  SandboxProviderUnavailableStoreLive,
  SchedulerTimerStoreLive,
  SessionRepositoryLive,
  ToolInvocationStoreLive,
  ToolReconciliationFactStoreLive,
  VerificationRepositoryLive,
  VerificationSignalReconciliationStoreLive,
  WorkBlockerStoreLive,
  WorkContractRevisionRepositoryLive,
  WorkReadmissionGateStoreLive,
  WorkRepositoryLive,
  WorkspacePermissionStoreLive,
  WorkspaceRepositoryLive,
  WorkspaceResourceActivationStoreLive,
  WorkspaceSandboxAuthorizationStoreLive,
  WorktreeStoreLive,
  WorkWaitStoreLive,
} from "@arbor/persistence-sqlite";
import {
  type Clock,
  type IdGenerator,
  type RuntimeClock,
  SkillRegistry,
} from "@arbor/ports";
import { SandboxPortLive } from "@arbor/sandbox-local";
import {
  ToolCatalogPortLive,
  ToolDefinitionStoreLive,
} from "@arbor/tool-runtime";
import { Effect, Layer } from "effect";
import type { SqlClient as SqlClientService } from "effect/unstable/sql/SqlClient";
import type { RuntimeIdentity } from "../runtime/runtime-info.js";
import { CurrentSandboxAuthoritySnapshotPortLive } from "../sandbox/current-sandbox-authority-snapshot-port.js";
import { SandboxAuthoritySnapshotLive } from "../sandbox/sandbox-authority-bundle.js";
import { SandboxPolicyCandidateBoundaryReadPortLive } from "../sandbox/sandbox-policy-candidate-boundary-read-port.js";
import { makeExternalServiceSettings } from "../settings/external-service-settings.js";
import { defaultArborConfigPath } from "../settings/provider-config.js";
import type { SingleWorkspaceConfig } from "./config.js";

export { makeProviderHotReloadController } from "./provider-hot-reload.js";
export {
  buildSecretStoreLayer,
  resolveProviderSelection,
  wrapModelCapabilityHotReload,
} from "./provider-selection.js";
export {
  buildNativePosixSandboxPort,
  createProjectGitCredentialConfig,
  isAuthorizedGitRemoteOperation,
} from "./sandbox-git-credentials.js";

export type InfraLayer = Layer.Layer<
  SqlClientService | RuntimeIdentity | Clock | RuntimeClock | IdGenerator,
  unknown
>;

export const buildEmptySkillRegistryLayer = () =>
  Layer.succeed(SkillRegistry, {
    available: () => Effect.succeed([]),
    load: (skillId) =>
      Effect.fail({
        _tag: "SkillRegistryError" as const,
        cause: `skill not available: ${skillId}`,
      }),
  });

export const buildBaseRepositoryLayers = (
  config: SingleWorkspaceConfig,
  base: Layer.Layer<SqlClientService, unknown>,
  infra: InfraLayer,
  blobStore: ReturnType<typeof makeBlobStorePortLive>,
  nativeOsSupportedTupleAvailable: boolean,
  allowTrustedLocalForFunctionalTests: boolean,
) => {
  const sandboxAuthoritySnapshotLayer = Layer.provide(
    SandboxAuthoritySnapshotLive(config.trustedHostConfigurationSource),
    infra,
  );
  const currentAuthoritySnapshotPortLayer = Layer.provide(
    CurrentSandboxAuthoritySnapshotPortLive(
      config.trustedHostConfigurationSource,
    ),
    infra,
  );
  const environmentResolver = Layer.provide(EnvironmentResolverLocalLive, base);
  const workspaceRepositoryLayer = Layer.provide(
    WorkspaceRepositoryLive,
    infra,
  );
  const ownershipRepositoryLayer = Layer.provide(
    ResourceOwnershipRepositoryLive,
    infra,
  );
  const worktreeStoreLayer = Layer.provide(WorktreeStoreLive, infra);
  const candidateBoundarySources = Layer.mergeAll(
    workspaceRepositoryLayer,
    ownershipRepositoryLayer,
    worktreeStoreLayer,
    environmentResolver,
  );
  const candidateBoundaryReadPortLayer = Layer.provide(
    SandboxPolicyCandidateBoundaryReadPortLive,
    candidateBoundarySources,
  );
  const projectEnvironment = Layer.provide(
    ProjectEnvironmentPortFromResolverLive,
    environmentResolver,
  );
  const repo = Layer.provide(ExecutionRepositoryLive, infra);
  const projectToolRegistry = Layer.provide(ProjectToolRegistryLive, infra);
  const toolCatalog = Layer.provide(
    ToolCatalogPortLive({
      ...(config.projectId !== undefined
        ? { projectId: config.projectId }
        : {}),
      webSearchConfigured: () =>
        makeExternalServiceSettings({
          configPath: defaultArborConfigPath(
            config.databaseFile,
            config.explicitConfigPath,
          ),
        }).getWebSearchSettings()?.enabled === true,
      processExecutionMode:
        config.processExecutionMode ??
        (nativeOsSupportedTupleAvailable
          ? "NativeOsSupportedOnly"
          : "Disabled"),
      nativeOsSupportedTupleAvailable,
      testOnlyAllowTrustedLocalProcessExecution:
        allowTrustedLocalForFunctionalTests,
    }),
    projectToolRegistry,
  );
  const domainEventJournal = Layer.provide(DomainEventJournalLive, infra);
  const sandboxUnavailableStore = Layer.provide(
    SandboxProviderUnavailableStoreLive,
    Layer.mergeAll(infra, domainEventJournal),
  );
  const inboxProjection = Layer.provide(InboxProjectionStoreLive, infra);
  const executableApprovalStore = Layer.provide(
    ExecutableApprovalStoreLive,
    Layer.mergeAll(infra, domainEventJournal, inboxProjection),
  );
  const baseRepos = Layer.mergeAll(
    currentAuthoritySnapshotPortLayer,
    Layer.provide(CommandStoreLive, infra),
    domainEventJournal,
    Layer.provide(ProjectRepositoryLive, infra),
    Layer.provide(ProjectDirectoryLive, infra),
    workspaceRepositoryLayer,
    Layer.provide(WorkspaceResourceActivationStoreLive, infra),
    Layer.provide(WorkRepositoryLive, infra),
    Layer.provide(WorkContractRevisionRepositoryLive, infra),
    Layer.provide(
      WorkReadmissionGateStoreLive,
      Layer.mergeAll(infra, sandboxUnavailableStore),
    ),
    Layer.provide(WorkBlockerStoreLive, infra),
    Layer.provide(LocalPlanStoreLive, infra),
    Layer.provide(SessionRepositoryLive, infra),
    Layer.provide(AgentExecutionStateStoreLive, infra),
    Layer.provide(AgentLoopStepStoreLive, infra),
    Layer.provide(ProviderTurnStoreLive, infra),
    Layer.provide(ToolInvocationStoreLive, infra),
    Layer.provide(ToolReconciliationFactStoreLive, infra),
    Layer.provide(SandboxOutcomeReadPortLive, infra),
    Layer.provide(ArtifactMetadataRepositoryLive, infra),
    Layer.provide(WorkWaitStoreLive, infra),
    Layer.provide(SchedulerTimerStoreLive, infra),
    ownershipRepositoryLayer,
    worktreeStoreLayer,
    Layer.provide(EnvironmentRevisionStoreLive, infra),
    Layer.provide(FormationProposalStoreLive, infra),
    Layer.provide(FormationFulfillmentStoreLive, infra),
    Layer.provide(MessageStoreLive, infra),
    inboxProjection,
    executableApprovalStore,
    Layer.provide(DependencyRepositoryLive, infra),
    Layer.provide(DeliverableRepositoryLive, infra),
    Layer.provide(DecisionRequestStoreLive, infra),
    Layer.provide(VerificationRepositoryLive, infra),
    Layer.provide(VerificationSignalReconciliationStoreLive, infra),
    Layer.provide(RetryVerificationOriginRepositoryLive, infra),
    Layer.provide(EvidenceRepositoryLive, infra),
    Layer.provide(AcceptanceRepositoryLive, infra),
    Layer.provide(PermissionGrantRepositoryLive, infra),
    Layer.provide(SandboxPolicyDecisionStoreLive, infra),
    Layer.provide(WorkspaceSandboxAuthorizationStoreLive, infra),
    Layer.provide(WorkspacePermissionStoreLive, infra),
    Layer.provide(OutcomeUnknownDispositionStoreLive, infra),
    Layer.provide(SandboxPolicyRequirementReadPortLive, infra),
    candidateBoundarySources,
    candidateBoundaryReadPortLayer,
    Layer.provide(HumanMessageStoreLive, infra),
    Layer.provide(ConversationResponseJobStoreLive, infra),
    Layer.provide(ConversationCheckpointStoreLive, infra),
    Layer.provide(ControlApprovalStoreLive, infra),
    Layer.provide(AssignWorkTargetBindingRepositoryLive, infra),
    Layer.provide(
      makeRecoveryAttentionFactStoreLive(
        config.recoveryAttentionFactQualificationProbe,
      ),
      Layer.mergeAll(infra, Layer.provide(DomainEventJournalLive, infra)),
    ),
    sandboxUnavailableStore,
    Layer.provide(SandboxProviderUnavailableAttentionQueueLive, infra),
    Layer.provide(ConversationAttemptStoreLive, infra),
    Layer.provide(ProviderDeploymentBreakerLive, infra),
    Layer.provide(ConsumerOffsetStoreLive, infra),
    Layer.provide(ConsumerDeadLetterStoreLive, infra),
    Layer.provide(AttentionPollStoreLive, infra),
    Layer.provide(
      makeAttentionProjectionStoreLive(
        config.attentionProjectionQualificationProbe,
      ),
      infra,
    ),
    Layer.provide(ProjectionStoreLive, infra),
    repo,
    Layer.provide(LeaseServiceLive, Layer.merge(infra, repo)),
    projectEnvironment,
    environmentResolver,
    projectToolRegistry,
    toolCatalog,
    ToolDefinitionStoreLive,
    SandboxPortLive,
    blobStore,
  );
  return {
    sandboxAuthoritySnapshotLayer,
    environmentResolver,
    candidateBoundaryReadPortLayer,
    repo,
    toolCatalog,
    baseRepos,
  };
};
