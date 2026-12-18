import {
  type CommandGatewayService,
  type ConcludeVerificationPayload,
  newUuid7,
  type StartWorkspaceVerificationPayload,
  type StartWorkspaceVerificationResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import type {
  Actor,
  CommandId,
  ExecutionId,
  ExecutionSettlement,
  ProjectId,
  Verification,
  VerificationId,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type {
  BlobStorePortService,
  ClockService,
  ConversationResponseJobStoreService,
  ExecutionRepositoryService,
  IdGeneratorService,
  SandboxProviderUnavailableStoreService,
  TransactionPortService,
  VerificationRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  cleanupOrphanVerificationDirectories,
  MAX_ORPHAN_VERIFICATION_RETRIES,
  resolveVerificationRuntimeDirectory,
  shouldAutoRetryOrphanedVerification,
} from "../sandbox/verification-runtime-directory.js";
import type { ProductionDaemonConfig } from "./daemon-types.js";

export { MAX_ORPHAN_VERIFICATION_RETRIES };

const NON_RETRYABLE_PROVIDER_FAILURE_PREFIXES = new Set([
  "ProviderFailure:ProviderUnavailable",
  "ProviderFailure:AuthenticationFailed",
  "ProviderFailure:AuthorizationFailed",
  "ProviderFailure:QuotaExceeded",
  "ProviderFailure:RequestRejected",
  "ProviderFailure:ContextLimitExceeded",
]);

const NON_RETRYABLE_CONTROLLED_INTERRUPTION_REASONS = new Set([
  "ExecutableToolInvocationRejected",
  "SandboxProviderUnavailable",
  "ToolAuthorityDenied",
  "PermissionDenied",
]);

const isAutoRetryableOrphanSettlement = (
  settlement: ExecutionSettlement | undefined,
): boolean => {
  if (settlement === undefined) return true;
  if (settlement._tag === "OutcomeUnknown") return false;
  if (
    settlement._tag === "Interrupted" &&
    settlement.result._tag === "ControlledInterruption" &&
    NON_RETRYABLE_CONTROLLED_INTERRUPTION_REASONS.has(settlement.result.reason)
  ) {
    return false;
  }
  if (
    settlement._tag === "Failed" &&
    NON_RETRYABLE_PROVIDER_FAILURE_PREFIXES.has(settlement.failure.reason)
  ) {
    return false;
  }
  return true;
};

const concludeOrphanedWorkspaceVerification = (input: {
  readonly verification: Verification;
  readonly projectId: ProjectId;
  readonly ownerWorkspaceId: WorkspaceId;
  readonly summaryText: string;
  readonly blobs?: Pick<BlobStorePortService, "put">;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly principal: ProductionDaemonConfig["principal"];
}) =>
  Effect.gen(function* () {
    let summaryRef = `orphan://workspace/${input.verification.verificationId}`;
    if (input.blobs !== undefined) {
      const stored = yield* Effect.match(
        input.blobs.put(new TextEncoder().encode(input.summaryText)),
        {
          onFailure: () => null,
          onSuccess: (ref) => ref,
        },
      );
      if (stored !== null) {
        summaryRef = stored;
      }
    }
    const commandId =
      `cmd_${newUuid7("orphan-ws-conclude", String(input.verification.verificationId))}` as CommandId;
    const now = yield* input.clock.now();
    const actor = String(input.principal) as Actor;
    const payload: ConcludeVerificationPayload = {
      verificationId: input.verification.verificationId,
      verdict: "Unknown",
      criteriaResults: [],
      summaryRef,
      conclusionReason: "Orphaned",
    };
    const outcome = yield* input.gateway
      .execute(
        {
          commandType: "ConcludeVerification",
          commandId,
          projectId: input.projectId,
          actor,
          issuedAt: now,
          payload,
        },
        {
          _tag: "System",
          principal: input.principal,
          causationRef: `orphan-workspace-verification-conclude:${input.verification.verificationId}`,
        },
        {
          _tag: "OrphanConclusionAuthority",
          principal: input.principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "ConcludeVerification",
            projectId: input.projectId,
            actor,
            schemaVersion: "2",
            payload,
          }),
          projectId: input.projectId,
          targetWorkspaceId: input.ownerWorkspaceId,
          verificationId: input.verification.verificationId,
        },
      )
      .pipe(Effect.result);
    return (
      outcome._tag === "Success" &&
      outcome.success.resolution._tag === "Committed"
    );
  });

const rebindRunningConversationJobsForVerification = (input: {
  readonly projectId: ProjectId;
  readonly previousVerificationId: VerificationId;
  readonly successorVerificationId: VerificationId;
  readonly tx: TransactionPortService;
  readonly clock: ClockService;
  readonly conversationJobs: ConversationResponseJobStoreService;
}): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const runningJobs = yield* input.tx.transact(
      input.conversationJobs.listRunning(input.projectId),
    );
    const rebindNow = yield* input.clock.now();
    for (const job of runningJobs) {
      if (
        job.state._tag !== "Running" ||
        job.verificationId !== input.previousVerificationId
      ) {
        continue;
      }
      yield* Effect.match(
        input.tx.transact(
          input.conversationJobs.transition({
            messageId: job.messageId,
            expectedRevision: job.revision,
            expectedState: "Running",
            next: {
              ...job,
              verificationId: input.successorVerificationId,
              verificationVerdict: null,
              revision: job.revision + 1,
              updatedAt: rebindNow,
            },
          }),
        ),
        {
          onSuccess: () => undefined,
          onFailure: () => undefined,
        },
      );
    }
  });

export const makeOrphanVerificationRecovery = (deps: {
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly verifications: VerificationRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly conversationJobs?: ConversationResponseJobStoreService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly ids: IdGeneratorService;
  readonly blobs?: Pick<BlobStorePortService, "put">;
  readonly principal: ProductionDaemonConfig["principal"];
  readonly sandboxUnavailableFacts?: Option.Option<SandboxProviderUnavailableStoreService>;
  readonly runtimeDirectory?: string;
}): Effect.Effect<
  {
    readonly cleanedDirectories: ReadonlyArray<string>;
    readonly retriedVerificationIds: ReadonlyArray<string>;
    readonly escalatedVerificationIds: ReadonlyArray<string>;
  },
  unknown
> =>
  Effect.gen(function* () {
    const runtimeDirectory =
      deps.runtimeDirectory ?? resolveVerificationRuntimeDirectory();
    const openRows = yield* withSerializedSqliteRead(
      deps.sql,
      deps.sql.unsafe<{
        readonly verification_id: string;
        readonly project_id: string;
      }>(
        "SELECT verification_id, project_id FROM verifications WHERE state = 'Open' ORDER BY created_at, verification_id",
      ),
    );
    const activeVerificationIds = new Set<string>();
    const retriedVerificationIds: string[] = [];
    const escalatedVerificationIds: string[] = [];
    const unavailableWorkspaceCache = new Map<string, Set<string>>();

    for (const row of openRows) {
      const verification = yield* deps.tx.transact(
        deps.verifications.findById(row.verification_id as VerificationId),
      );
      if (Option.isNone(verification)) continue;
      const v = verification.value;
      const boundIds = v.verificationExecutionIds;
      if (boundIds.length === 0) {
        activeVerificationIds.add(String(v.verificationId));
        continue;
      }
      let hasActiveExecution = false;
      let hasNonRetryableSettlement = false;
      const settledIds: ExecutionId[] = [];
      for (const executionId of boundIds) {
        const execution = yield* deps.tx.transact(
          deps.executions.findById(executionId),
        );
        if (
          Option.isNone(execution) ||
          execution.value.state.status === "Active"
        ) {
          hasActiveExecution = true;
        } else {
          settledIds.push(executionId);
          if (
            !isAutoRetryableOrphanSettlement(execution.value.state.settlement)
          ) {
            hasNonRetryableSettlement = true;
          }
        }
      }
      if (hasActiveExecution) {
        activeVerificationIds.add(String(v.verificationId));
        continue;
      }
      const ownerWorkspaceId = v.ownerWorkspaceId;
      if (ownerWorkspaceId === undefined || settledIds.length === 0) {
        continue;
      }
      const sandboxFactsOption = deps.sandboxUnavailableFacts ?? Option.none();
      let sandboxUnavailable = false;
      if (Option.isSome(sandboxFactsOption)) {
        let workspaceSet = unavailableWorkspaceCache.get(row.project_id);
        if (workspaceSet === undefined) {
          const facts = yield* deps.tx.transact(
            sandboxFactsOption.value.list(row.project_id as ProjectId),
          );
          workspaceSet = new Set(facts.map((fact) => String(fact.workspaceId)));
          unavailableWorkspaceCache.set(row.project_id, workspaceSet);
        }
        sandboxUnavailable = workspaceSet.has(String(ownerWorkspaceId));
      }

      const projectId = row.project_id as ProjectId;
      const actor = String(deps.principal) as Actor;

      // Workspace-level verifications (`work_id IS NULL`: DeliveryGate /
      // HumanManual) must NEVER remain permanently Open when orphaned, or
      // the OS Delivery Gate would wedge. Retry up to the cap; once exhausted
      // or non-retryable, conclude Unknown(Orphaned) so the Delivery Gate can
      // settle transparently with a Verification Unknown badge.
      if (v.workId === null) {
        const wsHistory =
          deps.verifications.listByWorkspace !== undefined
            ? yield* deps.tx.transact(
                deps.verifications.listByWorkspace(ownerWorkspaceId, 20),
              )
            : [];
        const priorWsRetries = wsHistory.filter(
          (candidate) =>
            candidate.workId === null &&
            candidate.verificationId !== v.verificationId &&
            candidate.changesetDigest === v.changesetDigest &&
            candidate.state.status === "Concluded" &&
            candidate.state.conclusionReason === "Orphaned",
        ).length;
        const canRetry =
          !hasNonRetryableSettlement &&
          !sandboxUnavailable &&
          shouldAutoRetryOrphanedVerification(priorWsRetries);
        const concluded = yield* concludeOrphanedWorkspaceVerification({
          verification: v,
          projectId,
          ownerWorkspaceId,
          summaryText: canRetry
            ? "Automatic recovery retry after orphaned workspace verifier execution."
            : "Workspace verification could not complete (verifier execution settled without concluding; retry budget exhausted or provider/sandbox unavailable).",
          ...(deps.blobs === undefined ? {} : { blobs: deps.blobs }),
          gateway: deps.gateway,
          clock: deps.clock,
          principal: deps.principal,
        });
        if (!concluded) {
          escalatedVerificationIds.push(String(v.verificationId));
          continue;
        }
        if (!canRetry) {
          escalatedVerificationIds.push(String(v.verificationId));
          continue;
        }
        const successorVerificationId =
          `ver_${newUuid7("orphan-ws-retry-ver", String(v.verificationId))}` as VerificationId;
        const verifierExecutionId =
          `exe_${newUuid7("orphan-ws-retry-exec", String(v.verificationId))}` as ExecutionId;
        const startCommandId =
          `cmd_${newUuid7("orphan-ws-retry-start", String(v.verificationId))}` as CommandId;
        const triggerKind =
          v.triggerKind === "HumanManual" ? "HumanManual" : "DeliveryGate";
        const startPayload: StartWorkspaceVerificationPayload = {
          verificationId: successorVerificationId,
          workspaceId: ownerWorkspaceId,
          triggerKind,
          tier: v.verificationTier ?? "Standard",
          missionSnapshot: v.missionSnapshot,
          verifierExecutionId,
          sourceExecutionId: v.sourceExecutionId ?? null,
          changesetDigest: v.changesetDigest ?? null,
          force: true,
        };
        const restarted = yield* deps.gateway
          .execute<
            StartWorkspaceVerificationPayload,
            StartWorkspaceVerificationResult
          >(
            {
              commandType: "StartWorkspaceVerification",
              commandId: startCommandId,
              projectId,
              actor,
              issuedAt: yield* deps.clock.now(),
              payload: startPayload,
            },
            {
              _tag: "System",
              principal: deps.principal,
              causationRef: `orphan-workspace-verification-retry:${v.verificationId}`,
            },
            {
              _tag: "StartWorkspaceVerificationAuthority",
              principal: deps.principal,
              commandId: startCommandId,
              semanticRequestFingerprint: semanticRequestFingerprint({
                commandType: "StartWorkspaceVerification",
                projectId,
                actor,
                schemaVersion: "1",
                payload: startPayload,
              }),
              projectId,
              targetWorkspaceId: ownerWorkspaceId,
              triggerKind,
            },
          )
          .pipe(Effect.result);
        if (
          restarted._tag === "Success" &&
          restarted.success.resolution._tag === "Committed"
        ) {
          const boundSuccessorId =
            restarted.success.resolution.result?.verificationId ??
            successorVerificationId;
          if (deps.conversationJobs !== undefined) {
            yield* rebindRunningConversationJobsForVerification({
              projectId,
              previousVerificationId: v.verificationId,
              successorVerificationId: boundSuccessorId,
              tx: deps.tx,
              clock: deps.clock,
              conversationJobs: deps.conversationJobs,
            });
          }
          retriedVerificationIds.push(String(v.verificationId));
          activeVerificationIds.add(String(boundSuccessorId));
        } else {
          escalatedVerificationIds.push(String(v.verificationId));
        }
        continue;
      }

      if (hasNonRetryableSettlement || sandboxUnavailable) {
        escalatedVerificationIds.push(String(v.verificationId));
        continue;
      }
      const workVerifications = yield* deps.tx.transact(
        deps.verifications.listByWork(v.workId),
      );
      const priorRetries = workVerifications.filter(
        (candidate) =>
          candidate.targetWorkRevision === v.targetWorkRevision &&
          candidate.verificationId !== v.verificationId &&
          (candidate.state === undefined ||
            (candidate.state.status === "Concluded" &&
              candidate.state.conclusionReason === "Orphaned")),
      ).length;
      if (!shouldAutoRetryOrphanedVerification(priorRetries)) {
        escalatedVerificationIds.push(String(v.verificationId));
        continue;
      }
      void deps.ids;
      const commandId =
        `cmd_${newUuid7("orphan-retry-command", String(v.verificationId))}` as CommandId;
      const successorVerificationId =
        `ver_${newUuid7("orphan-retry-verification", String(v.verificationId))}` as VerificationId;
      const verifierExecutionId =
        `exe_${newUuid7("orphan-retry-execution", String(v.verificationId))}` as ExecutionId;
      const now = yield* deps.clock.now();
      const payload = {
        workId: v.workId,
        verificationId: v.verificationId,
        expectedWorkRevision: v.targetWorkRevision,
        summaryContent:
          "Automatic recovery retry after orphaned verifier execution.",
        successorVerificationId,
        verifierExecutionId,
      };
      const sortedSettledIds = settledIds.toSorted();
      const outcome = yield* deps.gateway
        .execute(
          {
            commandType: "RetryVerification",
            commandId,
            projectId,
            actor,
            issuedAt: now,
            payload,
          },
          {
            _tag: "System",
            principal: deps.principal,
            causationRef: `orphan-verification-recovery:${v.verificationId}`,
          },
          {
            _tag: "RetryVerificationAuthority",
            principal: deps.principal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "RetryVerification",
              projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId,
            targetWorkspaceId: ownerWorkspaceId,
            currentOwnerId: ownerWorkspaceId,
            workId: v.workId,
            expectedWorkRevision: v.targetWorkRevision,
            verificationId: v.verificationId,
            settledVerifierExecutionIds: sortedSettledIds,
          },
        )
        .pipe(Effect.result);
      if (
        outcome._tag === "Success" &&
        outcome.success.resolution._tag === "Committed"
      ) {
        retriedVerificationIds.push(String(v.verificationId));
        activeVerificationIds.add(String(successorVerificationId));
      }
    }

    const cleanedDirectories = yield* Effect.sync(() =>
      cleanupOrphanVerificationDirectories(
        runtimeDirectory,
        activeVerificationIds,
      ),
    );
    return {
      cleanedDirectories,
      retriedVerificationIds,
      escalatedVerificationIds,
    };
  });
