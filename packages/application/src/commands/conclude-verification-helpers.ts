import {
  aggregateVerdict,
  type CommandReceipt,
  type EvidenceId,
  type Verification,
} from "@arbor/domain";
import { Effect, Option } from "effect";
import { commandErr } from "../command-result.js";
import type { GatewayEnvelope } from "../gateway.js";
import type {
  ConcludeVerificationDependencies,
  ConcludeVerificationPayload,
  ConcludeVerificationResult,
  ConcludeVerificationWakeSignal,
} from "./conclude-verification.js";

const VERDICTS: ReadonlySet<string> = new Set(["Pass", "Fail", "Unknown"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasExactKeys = (
  value: unknown,
  keys: ReadonlyArray<string>,
): value is Record<string, unknown> =>
  isRecord(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const conclusionReplayFailure = () =>
  Effect.fail({
    _tag: "PersistenceCorruption" as const,
    repository: "CommandStore" as const,
    operation: "conclude-verification-replay-binding",
    reason:
      "ConcludeVerification receipt does not match canonical row/event/evidence truth",
  });

const readReplayConcludedEvent = (
  dependencies: ConcludeVerificationDependencies,
  receipt: CommandReceipt<ConcludeVerificationResult, unknown>,
) =>
  Effect.gen(function* () {
    const journal = dependencies.journal;
    if (journal === undefined) return yield* conclusionReplayFailure();
    const finalSequence = yield* journal.lastSequence(receipt.projectId);
    const events = [];
    let sequence = 0;
    while (sequence < finalSequence) {
      const page = yield* journal.readAfter(receipt.projectId, sequence, 1000);
      if (page.length === 0) break;
      events.push(...page);
      const next = Number(page[page.length - 1]?.sequence ?? sequence);
      if (next <= sequence) return yield* conclusionReplayFailure();
      sequence = next;
    }
    const matching = events.filter(
      (event) =>
        event.eventType === "VerificationConcluded" &&
        event.causedByCommandId === receipt.commandId,
    );
    if (matching.length !== 1 || matching[0] === undefined) {
      return yield* conclusionReplayFailure();
    }
    return matching[0];
  });

export const validateConcludeVerificationReplay = (
  dependencies: ConcludeVerificationDependencies,
  receipt: CommandReceipt<ConcludeVerificationResult, unknown>,
  payload: ConcludeVerificationPayload,
  envelope: GatewayEnvelope<ConcludeVerificationPayload>,
) =>
  Effect.gen(function* () {
    if (receipt.resolution._tag !== "Committed") return;
    if (dependencies.journal === undefined) {
      return yield* conclusionReplayFailure();
    }
    const result = receipt.resolution.result as ConcludeVerificationResult;
    const found = yield* dependencies.verifications.findById(
      payload.verificationId,
    );
    if (Option.isNone(found)) return yield* conclusionReplayFailure();
    const verification = found.value;
    const evidence = yield* dependencies.evidence.listByVerification(
      payload.verificationId,
    );
    const evidenceById = new Map(
      evidence.map((record) => [record.evidenceId as string, record]),
    );
    const referenced =
      payload.conclusionReason === "Orphaned"
        ? []
        : payload.criteriaResults.flatMap((criterion) =>
            criterion.evidenceRefs.map((evidenceId) => ({
              criterionId: criterion.criterionId,
              evidenceId: evidenceId as string,
            })),
          );
    const expectedEvidenceRefs = referenced.map(({ evidenceId }) => evidenceId);
    if (
      verification.state.status !== "Concluded" ||
      verification.state.verdict !== payload.verdict ||
      verification.summaryRef !== payload.summaryRef ||
      verification.state.conclusionReason !== payload.conclusionReason ||
      (receipt.schemaVersion === "2" &&
        (verification.snapshotStatus !==
          (payload.conclusionReason === "Orphaned"
            ? "NotApplicableOrphaned"
            : "Available") ||
          JSON.stringify(verification.criteriaResults) !==
            JSON.stringify(
              payload.conclusionReason === "Orphaned"
                ? []
                : payload.criteriaResults,
            ))) ||
      (receipt.schemaVersion === "1" &&
        (verification.snapshotStatus !== "UnavailableLegacy" ||
          verification.criteriaResults !== null)) ||
      referenced.some(
        ({ criterionId, evidenceId }) =>
          evidenceById.get(evidenceId)?.criterionId !== criterionId,
      )
    ) {
      return yield* conclusionReplayFailure();
    }
    const event = yield* readReplayConcludedEvent(dependencies, receipt);
    const eventPayload = event.payload;
    const baseFields = [
      "verificationId",
      "workId",
      "targetWorkRevision",
      "verdict",
      "conclusionReason",
      "evidenceRefs",
      "summaryRef",
    ];
    const eventKeys =
      receipt.schemaVersion === "2"
        ? [
            ...baseFields,
            "missionSnapshot",
            "criteriaResults",
            "snapshotStatus",
          ]
        : baseFields;
    if (
      event.projectId !== receipt.projectId ||
      String(event.actor) !== String(envelope.actor) ||
      event.aggregateRef !== payload.verificationId ||
      event.eventVersion !== (receipt.schemaVersion === "2" ? 2 : 1) ||
      !hasExactKeys(eventPayload, eventKeys) ||
      eventPayload.verificationId !== payload.verificationId ||
      eventPayload.workId !== verification.workId ||
      eventPayload.targetWorkRevision !== verification.targetWorkRevision ||
      eventPayload.verdict !== payload.verdict ||
      eventPayload.conclusionReason !==
        (receipt.schemaVersion === "2"
          ? (payload.conclusionReason ?? null)
          : (payload.conclusionReason ?? "")) ||
      eventPayload.summaryRef !== payload.summaryRef ||
      JSON.stringify(eventPayload.evidenceRefs) !==
        JSON.stringify(expectedEvidenceRefs)
    ) {
      return yield* conclusionReplayFailure();
    }
    if (receipt.schemaVersion === "2") {
      const expectedCriteria =
        payload.conclusionReason === "Orphaned" ? [] : payload.criteriaResults;
      if (
        JSON.stringify(eventPayload.missionSnapshot) !==
          JSON.stringify(verification.missionSnapshot) ||
        JSON.stringify(eventPayload.criteriaResults) !==
          JSON.stringify(expectedCriteria) ||
        eventPayload.snapshotStatus !== verification.snapshotStatus
      ) {
        return yield* conclusionReplayFailure();
      }
    }
    const channel1Matches =
      verification.workId === null
        ? result.channel1Release === null
        : result.channel1Release !== null &&
          result.channel1Release.workId === verification.workId &&
          result.channel1Release.targetWorkRevision ===
            verification.targetWorkRevision;
    if (
      result.verificationId !== payload.verificationId ||
      result.state !== "Concluded" ||
      result.verdict !== payload.verdict ||
      result.summaryRef !== payload.summaryRef ||
      result.conclusionReason !==
        (receipt.schemaVersion === "2"
          ? (payload.conclusionReason ?? null)
          : payload.conclusionReason) ||
      !channel1Matches
    ) {
      return yield* conclusionReplayFailure();
    }
    if (receipt.schemaVersion === "2") {
      let expectedWakeSignals: ReadonlyArray<ConcludeVerificationWakeSignal> =
        [];
      if (verification.workId !== null) {
        const ownerWork = yield* dependencies.works.findById(
          verification.workId,
        );
        if (Option.isNone(ownerWork)) return yield* conclusionReplayFailure();
        expectedWakeSignals =
          payload.verdict === "Pass"
            ? []
            : [
                {
                  workspaceId: ownerWork.value.workspaceId,
                  reason: { _tag: "VerificationReturned" },
                  detail: {
                    verificationId: payload.verificationId,
                    workId: verification.workId,
                    workRevision: verification.targetWorkRevision,
                    verdict: payload.verdict,
                  },
                },
              ];
      }
      if (
        JSON.stringify(result.missionSnapshot) !==
          JSON.stringify(verification.missionSnapshot) ||
        JSON.stringify(result.criteriaResults) !==
          JSON.stringify(verification.criteriaResults) ||
        result.snapshotStatus !== verification.snapshotStatus ||
        JSON.stringify(result.wakeSignals) !==
          JSON.stringify(expectedWakeSignals)
      ) {
        return yield* conclusionReplayFailure();
      }
    }
  });

export const validateConcludeCriteriaResults = (
  dependencies: ConcludeVerificationDependencies,
  verification: Verification,
  payload: ConcludeVerificationPayload,
) =>
  Effect.gen(function* () {
    const evidenceRefs: EvidenceId[] = [];
    if (payload.conclusionReason === "Orphaned") {
      return { ok: true as const, evidenceRefs };
    }
    const invalid = (reason: string) => ({
      ok: false as const,
      error: commandErr({
        _tag: "InvalidVerificationMission" as const,
        reason,
      }),
    });
    const criteria = verification.missionSnapshot.criteria;
    const resultsByCriterion = new Map(
      payload.criteriaResults.map((result) => [result.criterionId, result]),
    );
    if (resultsByCriterion.size !== payload.criteriaResults.length) {
      return invalid("criteriaResults contains duplicate criterion results");
    }
    for (const [index, criterion] of criteria.entries()) {
      const result = resultsByCriterion.get(criterion.criterionId);
      if (result === undefined) {
        return invalid(
          `criteriaResults missing criterion ${criterion.criterionId}`,
        );
      }
      if (
        payload.criteriaResults[index]?.criterionId !== criterion.criterionId
      ) {
        return invalid("criteriaResults must preserve mission order");
      }
      if (
        result.requirement !== criterion.requirement ||
        result.required !== criterion.required
      ) {
        return invalid(
          `criterion ${criterion.criterionId} result must snapshot the mission criterion (P8 04 §2)`,
        );
      }
    }
    for (const result of payload.criteriaResults) {
      if (
        !criteria.some(
          (criterion) => criterion.criterionId === result.criterionId,
        )
      ) {
        return invalid(
          `criteriaResults references unknown criterion ${result.criterionId}`,
        );
      }
      if (!VERDICTS.has(result.verdict)) {
        return invalid(
          `criterion ${result.criterionId} verdict must be Pass | Fail | Unknown`,
        );
      }
      if (result.evidenceRefs.length === 0) {
        return invalid(
          `criterion ${result.criterionId} binds no evidence (invariant 26)`,
        );
      }
      if (
        new Set(result.evidenceRefs).size !== result.evidenceRefs.length ||
        result.evidenceRefs.some((evidenceId, index) => {
          const previous = result.evidenceRefs[index - 1];
          return index > 0 && previous !== undefined && previous > evidenceId;
        })
      ) {
        return invalid(
          `criterion ${result.criterionId} evidenceRefs must be duplicate-free and lexicographically ordered (P8 04 §2)`,
        );
      }
      evidenceRefs.push(...result.evidenceRefs);
    }
    const appended = yield* dependencies.evidence.listByVerification(
      payload.verificationId,
    );
    const appendedById = new Map(
      appended.map((row) => [row.evidenceId as string, row]),
    );
    for (const result of payload.criteriaResults) {
      for (const evidenceId of result.evidenceRefs) {
        const record = appendedById.get(evidenceId);
        if (record === undefined || record.criterionId !== result.criterionId) {
          return invalid(
            `evidenceRef ${evidenceId} is not appended evidence for criterion ${result.criterionId} (invariant 26)`,
          );
        }
      }
    }
    const aggregated = aggregateVerdict(payload.criteriaResults);
    if (payload.verdict !== aggregated) {
      return invalid(
        `verdict mismatch: payload ${payload.verdict} != deterministic aggregation ${aggregated} (v1.11 G1)`,
      );
    }
    return { ok: true as const, evidenceRefs };
  });
