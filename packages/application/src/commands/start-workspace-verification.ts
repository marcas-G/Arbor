import type {
  ExecutionId,
  VerificationId,
  VerificationMission,
  VerificationTier,
  WorkRevision,
  WorkspaceId,
} from "@arbor/domain";
import {
  parse,
  startVerification,
  WorkRevision as WorkRevisionSchema,
} from "@arbor/domain";
import type {
  EnvironmentRevisionStoreService,
  PendingDomainEvent,
  VerificationRepositoryError,
  VerificationRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import { commandErr, commandOk } from "../command-result.js";
import type { CommandHandler } from "../gateway.js";
import { invalidVerificationMissionReason } from "../verification-mission-validation.js";

/**
 * v3.1 Scheme B unified workspace-level verification command (`work_id = NULL`).
 *
 * Used exclusively by:
 * - `DeliveryGate` (OS-managed post-execution verification for mutated Root
 *   deliveries — never model-invoked)
 * - `HumanManual` (explicit user-triggered verification via
 *   `POST /api/v1/workspaces/:id/verify`)
 *
 * When `changesetDigest` is provided and `force !== true`, reuses any existing
 * canonical `Concluded(Pass)` verification for `(workspaceId, changesetDigest)`
 * with zero duplicate snapshot copy, test execution, or LLM tokens.
 */
export interface StartWorkspaceVerificationPayload {
  readonly verificationId: VerificationId;
  readonly workspaceId: WorkspaceId;
  readonly triggerKind: "DeliveryGate" | "HumanManual";
  readonly tier: VerificationTier;
  readonly missionSnapshot: VerificationMission;
  readonly verifierExecutionId: ExecutionId;
  readonly sourceExecutionId?: ExecutionId | null;
  readonly changesetDigest?: string | null;
  readonly force?: boolean;
}

export interface StartWorkspaceVerificationResult {
  readonly verificationId: VerificationId;
  readonly ownerWorkspaceId: WorkspaceId;
  readonly triggerKind: "DeliveryGate" | "HumanManual";
  readonly verificationTier: VerificationTier;
  readonly state: "Open" | "ReusedPass";
  readonly reusedVerificationId?: VerificationId;
  readonly verifierExecutionId: ExecutionId;
}

export interface StartWorkspaceVerificationDependencies {
  readonly workspaces: Pick<WorkspaceRepositoryService, "findById">;
  readonly verifications: Pick<
    VerificationRepositoryService,
    "insert" | "findOpenByWorkspace" | "findLatestPassedByWorkspaceAndDigest"
  >;
  readonly environmentRevisions?: Pick<
    EnvironmentRevisionStoreService,
    "current"
  >;
}

const missionDigest = (mission: VerificationMission): string => {
  const required = mission.criteria.filter(
    (criterion) => criterion.required,
  ).length;
  return `${mission.goal} [criteria=${mission.criteria.length} required=${required}]`;
};

const isUniqueViolation = (failure: VerificationRepositoryError): boolean =>
  failure._tag === "PersistenceConstraintViolation" &&
  failure.repository === "VerificationRepository" &&
  failure.constraintKind === "Unique";

export const makeStartWorkspaceVerificationHandler = (
  dependencies: StartWorkspaceVerificationDependencies,
): CommandHandler<
  StartWorkspaceVerificationPayload,
  StartWorkspaceVerificationResult
> => ({
  commandType: "StartWorkspaceVerification",
  schemaVersion: "1",
  authority: {
    tag: "StartWorkspaceVerificationAuthority",
    targetMatches: (authority, payload) =>
      authority._tag === "StartWorkspaceVerificationAuthority" &&
      authority.targetWorkspaceId === payload.workspaceId &&
      authority.triggerKind === payload.triggerKind,
  },
  stopAdmission: { _tag: "NormalExecutionMutation" },
  execute: (envelope) =>
    Effect.gen(function* () {
      const payload = envelope.payload;

      const workspaceOption = yield* dependencies.workspaces.findById(
        payload.workspaceId,
      );
      if (
        Option.isNone(workspaceOption) ||
        workspaceOption.value.projectId !== envelope.projectId
      ) {
        return commandErr({
          _tag: "WorkspaceNotFound",
          workspaceId: payload.workspaceId,
        });
      }
      if (workspaceOption.value.lifecycle !== "Active") {
        return commandErr({
          _tag: "WorkspaceNotActive",
          workspaceId: payload.workspaceId,
          lifecycle: "Retired",
        });
      }

      const invalidMission = invalidVerificationMissionReason(
        payload.missionSnapshot,
      );
      if (invalidMission !== null) {
        return commandErr({
          _tag: "InvalidVerificationMission",
          reason: invalidMission,
        });
      }

      // Content-addressed canonical Pass reuse (zero duplicate verification).
      const normalizedDigest =
        typeof payload.changesetDigest === "string" &&
        payload.changesetDigest.trim().length > 0
          ? payload.changesetDigest.trim()
          : null;
      if (
        payload.force !== true &&
        normalizedDigest !== null &&
        dependencies.verifications.findLatestPassedByWorkspaceAndDigest !==
          undefined
      ) {
        const cachedPass =
          yield* dependencies.verifications.findLatestPassedByWorkspaceAndDigest(
            payload.workspaceId,
            normalizedDigest,
          );
        if (Option.isSome(cachedPass)) {
          return commandOk({
            result: {
              verificationId: cachedPass.value.verificationId,
              ownerWorkspaceId: payload.workspaceId,
              triggerKind: payload.triggerKind,
              verificationTier: payload.tier,
              state: "ReusedPass",
              reusedVerificationId: cachedPass.value.verificationId,
              verifierExecutionId: payload.verifierExecutionId,
            },
            events: [],
          });
        }
      }

      // Enforce one-Open-per-workspace for `work_id IS NULL`.
      if (dependencies.verifications.findOpenByWorkspace !== undefined) {
        const existingOpen =
          yield* dependencies.verifications.findOpenByWorkspace(
            payload.workspaceId,
          );
        if (Option.isSome(existingOpen)) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: `WorkspaceVerificationAlreadyOpen:${existingOpen.value.verificationId}`,
          });
        }
      }

      let targetEnvironmentRevision: string | null = null;
      if (dependencies.environmentRevisions !== undefined) {
        const currentEnv = yield* dependencies.environmentRevisions.current(
          envelope.projectId,
        );
        if (Option.isSome(currentEnv)) {
          targetEnvironmentRevision = currentEnv.value;
        }
      }

      const zeroRevision: WorkRevision = parse(WorkRevisionSchema)(0);
      const verification = startVerification({
        verificationId: payload.verificationId,
        workId: null,
        ownerWorkspaceId: payload.workspaceId,
        targetWorkRevision: zeroRevision,
        missionSnapshot: payload.missionSnapshot,
        targetEnvironmentRevision,
        verificationExecutionIds: [payload.verifierExecutionId],
        triggerKind: payload.triggerKind,
        verificationTier: payload.tier,
        sourceExecutionId: payload.sourceExecutionId ?? null,
        changesetDigest: normalizedDigest,
      });

      const insertResult = yield* Effect.match(
        dependencies.verifications.insert(
          verification,
          envelope.projectId,
          payload.workspaceId,
        ),
        {
          onFailure: (error) => ({ _tag: "Failed" as const, error }),
          onSuccess: () => ({ _tag: "Inserted" as const }),
        },
      );
      if (insertResult._tag === "Failed") {
        if (isUniqueViolation(insertResult.error)) {
          return commandErr({
            _tag: "AuthorityDenied",
            reason: `WorkspaceVerificationAlreadyOpen:${payload.workspaceId}`,
          });
        }
        return yield* Effect.fail(insertResult.error);
      }

      const events: PendingDomainEvent[] = [
        {
          projectId: envelope.projectId,
          eventType: "VerificationStarted",
          eventVersion: 1,
          occurredAt: envelope.issuedAt,
          aggregateRef: payload.verificationId,
          actor: envelope.actor,
          causedByCommandId: envelope.commandId,
          payload: {
            verificationId: verification.verificationId,
            workId: null,
            targetWorkRevision: verification.targetWorkRevision,
            missionDigest: missionDigest(verification.missionSnapshot),
          },
        },
      ];

      return commandOk({
        result: {
          verificationId: verification.verificationId,
          ownerWorkspaceId: payload.workspaceId,
          triggerKind: payload.triggerKind,
          verificationTier: payload.tier,
          state: "Open",
          verifierExecutionId: payload.verifierExecutionId,
        },
        events,
      });
    }),
});
