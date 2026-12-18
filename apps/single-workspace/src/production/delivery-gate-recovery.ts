import type { Verification, WorkspaceId } from "@arbor/domain";
import type {
  ConversationResponseJob,
  ConversationResponseJobStoreService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { DeliveryGateDeps } from "./delivery-gate.js";

export const DEFAULT_DELIVERY_GATE_MAX_START_RETRIES = 5;

const MAX_START_RETRY_ENTRIES = 1_024;

// Per-job-store bounded transient retry counter so a failed or racing
// `StartWorkspaceVerification` never traps on a cached `TerminalRejected`
// commandId and never silently fails open on the first transient error.
const startRetryCountsByStore = new WeakMap<object, Map<string, number>>();

export const getStartRetryMap = (
  jobs: ConversationResponseJobStoreService,
): Map<string, number> => {
  let map = startRetryCountsByStore.get(jobs);
  if (map === undefined) {
    map = new Map<string, number>();
    startRetryCountsByStore.set(jobs, map);
  }
  if (map.size > MAX_START_RETRY_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  return map;
};

const isWorkspaceVerificationAlreadyOpenRejection = (
  rejection: unknown,
): boolean => {
  if (typeof rejection !== "object" || rejection === null) return false;
  const record = rejection as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
  };
  return (
    record._tag === "AuthorityDenied" &&
    typeof record.reason === "string" &&
    record.reason.startsWith("WorkspaceVerificationAlreadyOpen:")
  );
};

const DETERMINISTIC_UNRECOVERABLE_START_REJECTION_TAGS = new Set([
  "WorkspaceNotFound",
  "WorkspaceNotActive",
  "InvalidVerificationMission",
  "ProjectNotFound",
  "ProjectArchived",
  "AuthorityDenied",
  "InvalidCommandPayload",
]);

const isDeterministicUnrecoverableStartRejection = (
  rejection: unknown,
): boolean => {
  if (typeof rejection !== "object" || rejection === null) return false;
  if (isWorkspaceVerificationAlreadyOpenRejection(rejection)) return false;
  const tag = (rejection as { readonly _tag?: unknown })._tag;
  return (
    typeof tag === "string" &&
    DETERMINISTIC_UNRECOVERABLE_START_REJECTION_TAGS.has(tag)
  );
};

export const findOrphanSuccessorVerification = (input: {
  readonly deps: DeliveryGateDeps;
  readonly rootWorkspaceId: WorkspaceId;
  readonly orphaned: Verification;
}): Effect.Effect<Verification | null, unknown> =>
  Effect.gen(function* () {
    const { deps, rootWorkspaceId, orphaned } = input;
    const matchesDigest = (candidate: Verification): boolean =>
      orphaned.changesetDigest == null ||
      candidate.changesetDigest === orphaned.changesetDigest;

    if (deps.verifications.findOpenByWorkspace !== undefined) {
      const openOpt = yield* deps.tx.transact(
        deps.verifications.findOpenByWorkspace(rootWorkspaceId),
      );
      if (
        Option.isSome(openOpt) &&
        openOpt.value.verificationId !== orphaned.verificationId &&
        matchesDigest(openOpt.value)
      ) {
        return openOpt.value;
      }
    }

    if (deps.verifications.listByWorkspace !== undefined) {
      const recent = yield* deps.tx.transact(
        deps.verifications.listByWorkspace(rootWorkspaceId, 10),
      );
      const successor = recent.find(
        (candidate) =>
          candidate.workId === null &&
          candidate.verificationId !== orphaned.verificationId &&
          (orphaned.createdAt === undefined ||
            candidate.createdAt === undefined ||
            candidate.createdAt >= orphaned.createdAt) &&
          matchesDigest(candidate) &&
          (orphaned.sourceExecutionId == null ||
            candidate.sourceExecutionId === orphaned.sourceExecutionId) &&
          !(
            candidate.state.status === "Concluded" &&
            candidate.state.verdict === "Unknown" &&
            candidate.state.conclusionReason === "Orphaned"
          ),
      );
      if (successor !== undefined) return successor;
    }

    return null;
  });

const stampJobVerificationUnknown = (input: {
  readonly deps: DeliveryGateDeps;
  readonly job: ConversationResponseJob;
  readonly now: string;
}): Effect.Effect<void, unknown> =>
  input.deps.tx.transact(
    input.deps.jobs.transition({
      messageId: input.job.messageId,
      expectedRevision: input.job.revision,
      expectedState: "Running",
      next: {
        ...input.job,
        verificationVerdict: "Unknown",
        revision: input.job.revision + 1,
        updatedAt: input.now,
      },
    }),
  );

export const handleStartVerificationNonCommitted = (input: {
  readonly deps: DeliveryGateDeps;
  readonly job: ConversationResponseJob;
  readonly rootWorkspaceId: WorkspaceId;
  readonly currentDigest: string;
  readonly baseSeed: string;
  readonly retryMap: Map<string, number>;
  readonly retryAttempt: number;
  readonly now: string;
  readonly held: Set<string>;
  readonly failureReason:
    | { readonly kind: "Rejected"; readonly error: unknown }
    | { readonly kind: "Failure"; readonly error: unknown };
}): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const {
      deps,
      job,
      rootWorkspaceId,
      currentDigest,
      baseSeed,
      retryMap,
      retryAttempt,
      now,
      held,
      failureReason,
    } = input;

    if (
      failureReason.kind === "Rejected" &&
      isWorkspaceVerificationAlreadyOpenRejection(failureReason.error)
    ) {
      if (deps.verifications.findOpenByWorkspace !== undefined) {
        const existingOpen = yield* deps.tx.transact(
          deps.verifications.findOpenByWorkspace(rootWorkspaceId),
        );
        if (
          Option.isSome(existingOpen) &&
          existingOpen.value.changesetDigest === currentDigest
        ) {
          retryMap.delete(baseSeed);
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationId: existingOpen.value.verificationId,
                verificationVerdict: null,
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          held.add(String(job.messageId));
          return;
        }
      }
      retryMap.set(baseSeed, retryAttempt + 1);
      yield* Effect.logWarning(
        "delivery gate start verification hit concurrent open verification; holding job for retry",
        { messageId: job.messageId, workspaceId: rootWorkspaceId },
      );
      held.add(String(job.messageId));
      return;
    }

    if (
      failureReason.kind === "Rejected" &&
      isDeterministicUnrecoverableStartRejection(failureReason.error)
    ) {
      retryMap.delete(baseSeed);
      yield* Effect.logWarning(
        "delivery gate start verification deterministically rejected; stamping Unknown",
        {
          messageId: job.messageId,
          workspaceId: rootWorkspaceId,
          rejection: failureReason.error,
        },
      );
      yield* stampJobVerificationUnknown({ deps, job, now });
      return;
    }

    const nextAttempt = retryAttempt + 1;
    if (nextAttempt < DEFAULT_DELIVERY_GATE_MAX_START_RETRIES) {
      retryMap.set(baseSeed, nextAttempt);
      yield* Effect.logWarning(
        "delivery gate start verification failed transiently; holding job for retry",
        {
          messageId: job.messageId,
          workspaceId: rootWorkspaceId,
          attempt: nextAttempt,
          maxRetries: DEFAULT_DELIVERY_GATE_MAX_START_RETRIES,
          reason: failureReason.error,
        },
      );
      held.add(String(job.messageId));
      return;
    }

    retryMap.delete(baseSeed);
    yield* Effect.logWarning(
      "delivery gate start verification exhausted transient retries; stamping Unknown",
      {
        messageId: job.messageId,
        workspaceId: rootWorkspaceId,
        maxRetries: DEFAULT_DELIVERY_GATE_MAX_START_RETRIES,
        reason: failureReason.error,
      },
    );
    yield* stampJobVerificationUnknown({ deps, job, now });
  });
