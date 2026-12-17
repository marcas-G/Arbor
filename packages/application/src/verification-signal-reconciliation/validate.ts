import type {
  CommandId,
  EventId,
  ProjectId,
  Verification,
  VerificationId,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { decodeSupportedEventPayload } from "@arbor/domain";
import type {
  StoredCommandResolution,
  TransactionScope,
  VerificationSignalReconciliationCandidate,
  VerificationSignalReconciliationFailureCode,
} from "@arbor/ports";
import { sha256Hex } from "@arbor/ports";
import { Effect, Option, Result } from "effect";
import { decodeRegisteredCommandReceipt } from "../command-result-codec.js";
import type { ConcludeVerificationResult } from "../commands/conclude-verification.js";
import type { RetryVerificationResult } from "../commands/retry-verification.js";
import { deriveVerificationConclusionEffectPlan } from "../verification-signal-plan.js";
import {
  canonicalUtc,
  expectedWakeSignals,
  isRecord,
  type Proof,
  receiptErrorIsCorruption,
  stableJson,
  type VerificationSignalReconciliationDependencies,
} from "./types.js";

const verifiedActivationHighwater = (
  projectId: ProjectId,
  raw: {
    readonly projectIdRaw: unknown;
    readonly maxEventSequenceRaw: unknown;
    readonly capturedAtRaw: unknown;
    readonly factDigestRaw: unknown;
  },
) => {
  if (
    raw.projectIdRaw !== projectId ||
    typeof raw.maxEventSequenceRaw !== "number" ||
    !Number.isSafeInteger(raw.maxEventSequenceRaw) ||
    raw.maxEventSequenceRaw < 0 ||
    !canonicalUtc(raw.capturedAtRaw) ||
    typeof raw.factDigestRaw !== "string"
  ) {
    return null;
  }
  const expectedDigest = sha256Hex(
    `f18-v2-activation-highwater-v1\0${projectId}\0${raw.maxEventSequenceRaw}\0${raw.capturedAtRaw}`,
  );
  return raw.factDigestRaw === expectedDigest
    ? {
        projectId,
        maxEventSequence: raw.maxEventSequenceRaw,
        capturedAt: raw.capturedAtRaw,
        factDigest: raw.factDigestRaw,
      }
    : null;
};

const payloadFieldsMatch = (
  payload: Record<string, unknown>,
  verification: Verification,
): boolean => {
  const canonicalEvidenceRefs =
    verification.criteriaResults?.flatMap(
      (criterion) => criterion.evidenceRefs,
    ) ?? [];
  return (
    payload.verificationId === verification.verificationId &&
    payload.workId === verification.workId &&
    payload.targetWorkRevision === verification.targetWorkRevision &&
    payload.verdict ===
      (verification.state.status === "Concluded"
        ? verification.state.verdict
        : null) &&
    payload.conclusionReason ===
      (verification.state.status === "Concluded"
        ? (verification.state.conclusionReason ?? null)
        : null) &&
    payload.summaryRef === verification.summaryRef &&
    stableJson(payload.evidenceRefs) === stableJson(canonicalEvidenceRefs) &&
    stableJson(payload.missionSnapshot) ===
      stableJson(verification.missionSnapshot) &&
    stableJson(payload.criteriaResults) ===
      stableJson(verification.criteriaResults ?? []) &&
    payload.snapshotStatus === verification.snapshotStatus
  );
};

const eventPayloadOf = (
  candidate: VerificationSignalReconciliationCandidate,
): Record<string, unknown> | null => {
  if (typeof candidate.payloadJsonRaw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(candidate.payloadJsonRaw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const validateCandidateEnvelope = (
  candidate: VerificationSignalReconciliationCandidate,
  projectId: ProjectId,
):
  | {
      readonly ok: true;
      readonly rawPayload: Record<string, unknown>;
      readonly sequenceRaw: number;
      readonly occurredAtRaw: string;
      readonly eventIdRaw: string;
    }
  | {
      readonly ok: false;
      readonly failureCode: VerificationSignalReconciliationFailureCode;
    } => {
  if (
    candidate.deadLetterReason !== "unsupported eventVersion 2" &&
    candidate.deadLetterReason !== "malformed event payload"
  ) {
    return { ok: false, failureCode: "DeadLetterBindingMismatch" };
  }
  if (
    candidate.projectIdRaw !== projectId ||
    typeof candidate.sequenceRaw !== "number" ||
    !Number.isSafeInteger(candidate.sequenceRaw) ||
    candidate.sequenceRaw <= 0 ||
    candidate.eventTypeRaw !== "VerificationConcluded" ||
    candidate.eventVersionRaw !== 2
  ) {
    return { ok: false, failureCode: "UnsupportedSourcePair" };
  }
  if (
    typeof candidate.eventIdRaw !== "string" ||
    candidate.eventIdRaw.length === 0 ||
    !canonicalUtc(candidate.occurredAtRaw) ||
    typeof candidate.aggregateRefRaw !== "string" ||
    typeof candidate.actorRaw !== "string" ||
    candidate.actorRaw.length === 0 ||
    typeof candidate.causedByCommandIdRaw !== "string" ||
    candidate.causedByEventIdRaw !== null ||
    candidate.correlationRefRaw !== null
  ) {
    return { ok: false, failureCode: "EventEnvelopeMalformed" };
  }
  const rawPayload = eventPayloadOf(candidate);
  if (rawPayload === null) {
    return { ok: false, failureCode: "EventEnvelopeMalformed" };
  }
  return {
    ok: true,
    rawPayload,
    sequenceRaw: candidate.sequenceRaw,
    occurredAtRaw: candidate.occurredAtRaw,
    eventIdRaw: candidate.eventIdRaw,
  };
};

const decodeCandidatePayload = (
  candidate: VerificationSignalReconciliationCandidate,
  sequenceRaw: number,
  projectId: ProjectId,
  rawPayload: Record<string, unknown>,
  deps: VerificationSignalReconciliationDependencies,
): Effect.Effect<
  | {
      readonly ok: true;
      readonly payload: Record<string, unknown>;
      readonly legacyAbsentReason: boolean;
      readonly legacyActivationHighwater: ReturnType<
        typeof verifiedActivationHighwater
      >;
    }
  | {
      readonly ok: false;
      readonly failureCode: VerificationSignalReconciliationFailureCode;
    },
  unknown,
  TransactionScope
> =>
  Effect.gen(function* () {
    const rawDecode = yield* deps.journal.decodeRaw(candidate);
    let payload = rawPayload;
    let legacyAbsentReason = false;
    let legacyActivationHighwater: ReturnType<
      typeof verifiedActivationHighwater
    > = null;
    if (rawDecode._tag !== "Decoded") {
      if (
        candidate.deadLetterReason === "malformed event payload" &&
        rawPayload.conclusionReason === "" &&
        Object.hasOwn(rawPayload, "conclusionReason")
      ) {
        const highwaterRaw = yield* deps.store.activationHighwater(projectId);
        if (highwaterRaw !== null) {
          legacyActivationHighwater = verifiedActivationHighwater(
            projectId,
            highwaterRaw,
          );
          if (legacyActivationHighwater === null) {
            return { ok: false, failureCode: "StateCorruption" as const };
          }
        }
        if (
          legacyActivationHighwater !== null &&
          sequenceRaw <= legacyActivationHighwater.maxEventSequence
        ) {
          payload = { ...rawPayload, conclusionReason: null };
          const compatibilityDecode = decodeSupportedEventPayload(
            "VerificationConcluded",
            2,
            payload,
          );
          legacyAbsentReason = compatibilityDecode._tag === "Decoded";
        }
      }
      if (!legacyAbsentReason) {
        return {
          ok: false,
          failureCode:
            rawDecode.reason === "UnsupportedEventPair"
              ? ("UnsupportedSourcePair" as const)
              : ("EventDecodeFailed" as const),
        };
      }
    }
    return {
      ok: true,
      payload,
      legacyAbsentReason,
      legacyActivationHighwater,
    };
  });

const verifyCanonicalVerificationAndRoute = (
  candidate: VerificationSignalReconciliationCandidate,
  projectId: ProjectId,
  payload: Record<string, unknown>,
  legacyAbsentReason: boolean,
  deps: VerificationSignalReconciliationDependencies,
): Effect.Effect<
  | {
      readonly ok: true;
      readonly verification: Verification;
      readonly ownerWorkspaceId: WorkspaceId;
      readonly ownerWorkspace: Workspace;
    }
  | {
      readonly ok: false;
      readonly failureCode: VerificationSignalReconciliationFailureCode;
    },
  unknown,
  TransactionScope
> =>
  Effect.gen(function* () {
    const payloadId = payload.verificationId;
    if (
      typeof payloadId !== "string" ||
      candidate.aggregateRefRaw !== payloadId ||
      typeof payload.workId !== "string" ||
      typeof payload.targetWorkRevision !== "number" ||
      !Number.isSafeInteger(payload.targetWorkRevision) ||
      typeof payload.verdict !== "string" ||
      (payload.verdict !== "Pass" &&
        payload.verdict !== "Fail" &&
        payload.verdict !== "Unknown")
    ) {
      return { ok: false, failureCode: "EventDecodeFailed" as const };
    }
    const verificationResult = yield* deps.verifications.findById(
      payloadId as VerificationId,
    );
    if (Option.isNone(verificationResult)) {
      return { ok: false, failureCode: "CanonicalMismatch" as const };
    }
    const verification = verificationResult.value;
    if (
      verification.state.status !== "Concluded" ||
      !payloadFieldsMatch(
        legacyAbsentReason ? { ...payload, conclusionReason: null } : payload,
        verification,
      ) ||
      (legacyAbsentReason &&
        (verification.state.conclusionReason !== undefined ||
          verification.snapshotStatus !== "Available" ||
          payload.conclusionReason !== "" ||
          verification.criteriaResults === null))
    ) {
      return { ok: false, failureCode: "CanonicalMismatch" as const };
    }
    if (verification.workId === null) {
      return { ok: false, failureCode: "UnsupportedSourcePair" as const };
    }
    const workResult = yield* deps.works.findById(verification.workId);
    const ownerWorkspaceId = verification.ownerWorkspaceId;
    if (
      Option.isNone(workResult) ||
      ownerWorkspaceId === undefined ||
      ownerWorkspaceId !== workResult.value.workspaceId
    ) {
      return { ok: false, failureCode: "RouteMismatch" as const };
    }
    const ownerResult = yield* deps.workspaces.findById(ownerWorkspaceId);
    const projectResult = yield* deps.projects.findById(projectId);
    if (
      Option.isNone(ownerResult) ||
      ownerResult.value.projectId !== projectId ||
      Option.isNone(projectResult) ||
      projectResult.value.rootWorkspaceId.length === 0
    ) {
      return { ok: false, failureCode: "RouteMismatch" as const };
    }
    if (ownerResult.value.parentWorkspaceId !== null) {
      const parentResult = yield* deps.workspaces.findById(
        ownerResult.value.parentWorkspaceId,
      );
      if (
        Option.isNone(parentResult) ||
        parentResult.value.projectId !== projectId
      ) {
        return { ok: false, failureCode: "RouteMismatch" as const };
      }
    }
    return {
      ok: true,
      verification,
      ownerWorkspaceId,
      ownerWorkspace: ownerResult.value,
    };
  });

const verifyReceiptForSource = (
  candidate: VerificationSignalReconciliationCandidate,
  projectId: ProjectId,
  payload: Record<string, unknown>,
  legacyAbsentReason: boolean,
  verification: Verification,
  ownerWorkspaceId: WorkspaceId,
  stored: StoredCommandResolution,
  deps: VerificationSignalReconciliationDependencies,
): Effect.Effect<
  | { readonly ok: true }
  | { readonly ok: false; readonly failureCode: "ReceiptMismatch" },
  unknown,
  TransactionScope
> =>
  Effect.gen(function* () {
    const commandId = candidate.causedByCommandIdRaw as CommandId;
    let receiptResultData: unknown;
    if (payload.conclusionReason === "Orphaned") {
      if (stored.schemaVersion !== "1") {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      const decoded = yield* Effect.result(
        decodeRegisteredCommandReceipt<RetryVerificationResult>(
          stored,
          "RetryVerification",
          "1",
        ),
      );
      if (Result.isFailure(decoded)) {
        if (!receiptErrorIsCorruption(decoded.failure)) {
          return yield* Effect.fail(decoded.failure);
        }
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      const retryResult = decoded.success.resolution;
      if (retryResult._tag !== "Committed") {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      const origin = yield* deps.retryOrigins.findOrigin(commandId);
      if (
        Option.isNone(origin) ||
        origin.value.projectId !== projectId ||
        origin.value.sourceVerificationId !== verification.verificationId ||
        origin.value.sourceWorkId !== verification.workId ||
        origin.value.actor !== candidate.actorRaw ||
        retryResult.result.state !== "OrphanedAndRetried" ||
        retryResult.result.workId !== verification.workId ||
        retryResult.result.orphanedVerificationId !==
          verification.verificationId ||
        retryResult.result.successorVerificationId !==
          origin.value.successorVerificationId ||
        retryResult.result.verifierExecutionId !==
          origin.value.successorVerifierExecutionId
      ) {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      receiptResultData = {
        verificationId: verification.verificationId,
        state: "Concluded",
        verdict:
          verification.state.status === "Concluded"
            ? verification.state.verdict
            : null,
        summaryRef: verification.summaryRef,
        conclusionReason: "Orphaned",
        wakeSignals: expectedWakeSignals(verification, ownerWorkspaceId),
        channel1Release: {
          workId: verification.workId,
          targetWorkRevision: verification.targetWorkRevision,
        },
      };
    } else if (legacyAbsentReason) {
      if (stored.schemaVersion !== "2" || stored.resultJson === null) {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(stored.resultJson);
      } catch {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      const expected = {
        verificationId: verification.verificationId,
        state: "Concluded",
        verdict:
          verification.state.status === "Concluded"
            ? verification.state.verdict
            : null,
        summaryRef: verification.summaryRef,
        wakeSignals: expectedWakeSignals(verification, ownerWorkspaceId),
        channel1Release: {
          workId: verification.workId,
          targetWorkRevision: verification.targetWorkRevision,
        },
        missionSnapshot: verification.missionSnapshot,
        criteriaResults: verification.criteriaResults,
        snapshotStatus: verification.snapshotStatus,
      };
      if (!isRecord(parsed) || stableJson(parsed) !== stableJson(expected)) {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      receiptResultData = { ...expected, conclusionReason: null };
    } else {
      if (stored.schemaVersion !== "2") {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      const decoded = yield* Effect.result(
        decodeRegisteredCommandReceipt<ConcludeVerificationResult>(
          stored,
          "ConcludeVerification",
          "2",
        ),
      );
      if (Result.isFailure(decoded)) {
        if (!receiptErrorIsCorruption(decoded.failure)) {
          return yield* Effect.fail(decoded.failure);
        }
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      const committed = decoded.success.resolution;
      if (committed._tag !== "Committed") {
        return { ok: false, failureCode: "ReceiptMismatch" as const };
      }
      receiptResultData = committed.result;
    }
    const concluded =
      verification.state.status === "Concluded" ? verification.state : null;
    const expectedReceipt = {
      verificationId: verification.verificationId,
      state: "Concluded",
      verdict: concluded?.verdict ?? null,
      summaryRef: verification.summaryRef,
      conclusionReason: concluded?.conclusionReason ?? null,
      wakeSignals: expectedWakeSignals(verification, ownerWorkspaceId),
      channel1Release: {
        workId: verification.workId,
        targetWorkRevision: verification.targetWorkRevision,
      },
      ...(stored.schemaVersion === "2"
        ? {
            missionSnapshot: verification.missionSnapshot,
            criteriaResults: verification.criteriaResults,
            snapshotStatus: verification.snapshotStatus,
          }
        : {}),
    };
    if (stableJson(receiptResultData) !== stableJson(expectedReceipt)) {
      return { ok: false, failureCode: "ReceiptMismatch" as const };
    }
    return { ok: true };
  });

export const validateCandidate = (
  candidate: VerificationSignalReconciliationCandidate,
  projectId: ProjectId,
  deps: VerificationSignalReconciliationDependencies,
): Effect.Effect<Proof, unknown, TransactionScope> =>
  Effect.gen(function* () {
    const envelopeCheck = validateCandidateEnvelope(candidate, projectId);
    if (!envelopeCheck.ok) {
      return { _tag: "Rejected", failureCode: envelopeCheck.failureCode };
    }
    const decoded = yield* decodeCandidatePayload(
      candidate,
      envelopeCheck.sequenceRaw,
      projectId,
      envelopeCheck.rawPayload,
      deps,
    );
    if (!decoded.ok) {
      return { _tag: "Rejected", failureCode: decoded.failureCode };
    }
    const { payload, legacyAbsentReason, legacyActivationHighwater } = decoded;
    const routeCheck = yield* verifyCanonicalVerificationAndRoute(
      candidate,
      projectId,
      payload,
      legacyAbsentReason,
      deps,
    );
    if (!routeCheck.ok) {
      return { _tag: "Rejected", failureCode: routeCheck.failureCode };
    }
    const { verification, ownerWorkspaceId, ownerWorkspace } = routeCheck;
    const commandId = candidate.causedByCommandIdRaw as string;
    const receiptResult = yield* deps.commands.findResolution(
      commandId as CommandId,
    );
    if (Option.isNone(receiptResult)) {
      return { _tag: "Rejected", failureCode: "ReceiptMissing" };
    }
    const stored = receiptResult.value;
    if (
      stored.projectId !== projectId ||
      stored.resolution !== "Committed" ||
      stored.resultJson === null
    ) {
      return { _tag: "Rejected", failureCode: "ReceiptMismatch" };
    }
    const receiptCheck = yield* verifyReceiptForSource(
      candidate,
      projectId,
      payload,
      legacyAbsentReason,
      verification,
      ownerWorkspaceId,
      stored,
      deps,
    );
    if (!receiptCheck.ok) {
      return { _tag: "Rejected", failureCode: receiptCheck.failureCode };
    }
    if (
      verification.state.status !== "Concluded" ||
      verification.workId === null
    ) {
      return { _tag: "Rejected", failureCode: "CanonicalMismatch" };
    }
    const eventExpected = {
      verificationId: verification.verificationId,
      workId: verification.workId,
      targetWorkRevision: verification.targetWorkRevision,
      verdict: verification.state.verdict,
      conclusionReason: verification.state.conclusionReason ?? null,
      evidenceRefs:
        verification.criteriaResults?.flatMap(
          (criterion) => criterion.evidenceRefs,
        ) ?? [],
      summaryRef: verification.summaryRef,
      missionSnapshot: verification.missionSnapshot,
      criteriaResults: verification.criteriaResults ?? [],
      snapshotStatus: verification.snapshotStatus,
    };
    const normalizedEvent = legacyAbsentReason
      ? { ...payload, conclusionReason: null }
      : payload;
    if (stableJson(normalizedEvent) !== stableJson(eventExpected)) {
      return { _tag: "Rejected", failureCode: "CanonicalMismatch" };
    }
    const effectPlan = deriveVerificationConclusionEffectPlan(
      verification.state.verdict,
      ownerWorkspace.parentWorkspaceId,
    );
    const sourceDigest = sha256Hex(
      stableJson({
        candidate,
        originalPayloadJson: candidate.payloadJsonRaw,
        legacyActivationHighwater,
        storedReceipt: stored,
        verification,
        ownerWorkspace,
      }),
    );
    const effectPlanDigest = sha256Hex(
      stableJson({
        version: 1,
        effectPlan,
        occurredAt: envelopeCheck.occurredAtRaw,
      }),
    );
    return {
      _tag: "Proven",
      source: {
        identity: {
          consumerId: "workflow-signals",
          projectId,
          eventSequence: envelopeCheck.sequenceRaw,
        },
        eventId: envelopeCheck.eventIdRaw as EventId,
        sourceCommandId: commandId,
        verificationId: verification.verificationId,
        workId: verification.workId,
        workRevision: verification.targetWorkRevision,
        verdict: verification.state.verdict,
        ownerWorkspaceId,
        parentWorkspaceId: ownerWorkspace.parentWorkspaceId,
        sourceDigest,
        effectPlanDigest,
      },
      occurredAt: envelopeCheck.occurredAtRaw,
      legacyAbsentReason,
    };
  });
