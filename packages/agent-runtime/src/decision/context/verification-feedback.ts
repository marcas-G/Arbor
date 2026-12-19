import {
  ExecutionId,
  type MessageId,
  parse,
  ToolInvocationId,
  type Verification,
  VerificationId,
  type Work,
} from "@arbor/domain";
import {
  BlobStorePort,
  type BlobStorePortService,
  type ConversationAttempt,
  type EvidenceRecordRow,
  EvidenceRepository,
  type EvidenceRepositoryError,
  ExecutionRepository,
  type ExecutionRepositoryError,
  type PortableInputItem,
  type SessionEntryRecord,
  SessionRepository,
  type SessionRepositoryError,
  ToolInvocationStore,
  type ToolInvocationStoreError,
  type TransactionOperationalFailure,
  VerificationRepository,
  type VerificationRepositoryError,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { ModelDecisionDependencies } from "../contract.js";
import type { DecisionWorkspaceContextError } from "./errors.js";

const MAX_SUMMARY_CHARS = 8_000;
const MAX_EVIDENCE_ITEMS = 6;
const MAX_COMMAND_PREVIEW_CHARS = 240;
const MAX_EXCERPT_CHARS = 2_500;
const EXCERPT_HEAD_CHARS = 1_000;
const EXCERPT_TAIL_CHARS = 1_450;

export const DELIVERY_GATE_FAIL_FINGERPRINT_PREFIX = "delivery-gate-fail:";
export const DELIVERY_GATE_REWORK_SOURCE_PREFIX = "delivery-gate-rework:";

export interface VerificationFeedbackEvidenceLog {
  readonly evidenceId: string;
  readonly criterionId: string;
  readonly kind: string;
  readonly toolName: string | null;
  readonly commandPreview: string | null;
  readonly excerpt: string;
  readonly truncated: boolean;
}

const boundHeadTail = (
  text: string,
  maxChars: number,
  headChars: number,
  tailChars: number,
): { readonly text: string; readonly truncated: boolean } => {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false };
  }
  const omitted = trimmed.length - headChars - tailChars;
  return {
    text: `${trimmed.slice(0, headChars)}\n...[${omitted} chars omitted]...\n${trimmed.slice(-tailChars)}`,
    truncated: true,
  };
};

const summarizeToolArguments = (
  toolName: string | null,
  argumentsJson: string | null,
): string | null => {
  if (argumentsJson === null || argumentsJson.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(argumentsJson) as Readonly<
      Record<string, unknown>
    >;
    if (toolName === "shell" && typeof parsed.command === "string") {
      return parsed.command.length > MAX_COMMAND_PREVIEW_CHARS
        ? `${parsed.command.slice(0, MAX_COMMAND_PREVIEW_CHARS)}…`
        : parsed.command;
    }
    const target =
      typeof parsed.target === "object" && parsed.target !== null
        ? (parsed.target as Readonly<Record<string, unknown>>)
        : undefined;
    const rawTarget =
      typeof target?.path === "string"
        ? target.path
        : typeof parsed.path === "string"
          ? parsed.path
          : typeof parsed.pattern === "string"
            ? parsed.pattern
            : null;
    if (rawTarget === null) return null;
    return rawTarget.length > MAX_COMMAND_PREVIEW_CHARS
      ? `${rawTarget.slice(0, MAX_COMMAND_PREVIEW_CHARS)}…`
      : rawTarget;
  } catch {
    return null;
  }
};

type OptionalRepoReadError =
  | TransactionOperationalFailure
  | EvidenceRepositoryError
  | ExecutionRepositoryError
  | SessionRepositoryError
  | ToolInvocationStoreError
  | VerificationRepositoryError;

const catchOptionalRepoRead = <A>(
  effect: Effect.Effect<A, OptionalRepoReadError>,
  fallback: A,
): Effect.Effect<A> =>
  effect.pipe(
    Effect.catchTags({
      PersistenceUnavailable: () => Effect.succeed(fallback),
      PersistenceConstraintViolation: () => Effect.succeed(fallback),
      PersistenceCorruption: () => Effect.succeed(fallback),
      TransactionOperationalFailure: () => Effect.succeed(fallback),
      EvidenceRepositoryRevisionConflict: () => Effect.succeed(fallback),
      ExecutionRepositoryRevisionConflict: () => Effect.succeed(fallback),
      SessionRepositoryRevisionConflict: () => Effect.succeed(fallback),
      ToolInvocationStoreRevisionConflict: () => Effect.succeed(fallback),
      VerificationRepositoryRevisionConflict: () => Effect.succeed(fallback),
      LeaseFencingRejected: () => Effect.succeed(fallback),
    }),
  );

const readUtf8BlobBounded = (
  blobStore: Option.Option<Pick<BlobStorePortService, "get">>,
  ref: string | null,
  maxChars: number,
  headTail = false,
): Effect.Effect<{
  readonly text: string;
  readonly truncated: boolean;
} | null> =>
  Effect.gen(function* () {
    if (ref === null || Option.isNone(blobStore)) return null;
    const bytes = yield* blobStore.value
      .get(ref as never)
      .pipe(Effect.catchTag("BlobStoreError", () => Effect.succeed(null)));
    if (bytes === null) return null;
    const decoded = new TextDecoder().decode(bytes);
    if (decoded.trim().length === 0) return null;
    if (headTail) {
      return boundHeadTail(
        decoded,
        MAX_EXCERPT_CHARS,
        EXCERPT_HEAD_CHARS,
        EXCERPT_TAIL_CHARS,
      );
    }
    return decoded.length > maxChars
      ? { text: `${decoded.slice(0, maxChars)}…[truncated]`, truncated: true }
      : { text: decoded, truncated: false };
  });

const selectFailureEvidenceRows = (
  evidenceRows: ReadonlyArray<EvidenceRecordRow>,
  failedOrUnknownCriteria: ReadonlyArray<{
    readonly evidenceRefs: ReadonlyArray<string>;
    readonly verdict: string;
  }>,
): ReadonlyArray<EvidenceRecordRow> => {
  const referenced = new Set<string>();
  for (const criterion of failedOrUnknownCriteria) {
    if (criterion.verdict === "Pass") continue;
    for (const ref of criterion.evidenceRefs) {
      referenced.add(String(ref));
    }
  }
  const preferred =
    referenced.size > 0
      ? evidenceRows.filter((row) => referenced.has(String(row.evidenceId)))
      : [];
  const ordered = preferred.length > 0 ? preferred : evidenceRows;
  return ordered.slice(0, MAX_EVIDENCE_ITEMS);
};

const extractDeliveryGateVerificationId = (
  failureFingerprint: string | null,
): VerificationId | null => {
  if (
    failureFingerprint === null ||
    !failureFingerprint.startsWith(DELIVERY_GATE_FAIL_FINGERPRINT_PREFIX)
  ) {
    return null;
  }
  const raw = failureFingerprint
    .slice(DELIVERY_GATE_FAIL_FINGERPRINT_PREFIX.length)
    .trim();
  if (raw.length === 0) return null;
  try {
    return parse(VerificationId)(raw);
  } catch {
    return null;
  }
};

interface VerificationAttemptFeedbackEntry {
  readonly verificationId: string;
  readonly verdict: "Fail" | "Unknown";
  readonly changesetDigest?: string | null;
  readonly summary: string | null;
  readonly failedOrUnknownCriteria: ReadonlyArray<{
    readonly criterionId: string;
    readonly requirement: string;
    readonly required: boolean;
    readonly verdict: string;
  }>;
  readonly evidenceLogs?: ReadonlyArray<VerificationFeedbackEvidenceLog>;
}

const buildVerificationAttemptFeedback = (input: {
  readonly entry: Verification;
  readonly tx: Pick<ModelDecisionDependencies, "tx">["tx"];
  readonly blobStore: Option.Option<Pick<BlobStorePortService, "get">>;
  readonly evidenceRepo: Option.Option<
    Effect.Success<typeof EvidenceRepository>
  >;
  readonly toolInvocationRepo: Option.Option<
    Effect.Success<typeof ToolInvocationStore>
  >;
  readonly loadSessionEntriesForExecution: (
    executionId: string,
  ) => Effect.Effect<ReadonlyArray<SessionEntryRecord>>;
}): Effect.Effect<VerificationAttemptFeedbackEntry | null> =>
  Effect.gen(function* () {
    const {
      entry,
      tx,
      blobStore,
      evidenceRepo,
      toolInvocationRepo,
      loadSessionEntriesForExecution,
    } = input;
    if (entry.state.status !== "Concluded" || entry.state.verdict === "Pass") {
      return null;
    }
    const decodedSummary = yield* readUtf8BlobBounded(
      blobStore,
      entry.summaryRef,
      MAX_SUMMARY_CHARS,
    );
    const criteriaResults = entry.criteriaResults ?? [];
    const evidenceLogs: VerificationFeedbackEvidenceLog[] = [];

    if (Option.isSome(evidenceRepo)) {
      const rows = yield* catchOptionalRepoRead(
        tx.transact(
          evidenceRepo.value.listByVerification(entry.verificationId),
        ),
        [],
      );
      const selectedRows = selectFailureEvidenceRows(rows, criteriaResults);
      for (const row of selectedRows) {
        let toolName: string | null = null;
        let commandPreview: string | null = null;
        if (row.toolInvocationId != null && Option.isSome(toolInvocationRepo)) {
          const invocationOpt = yield* catchOptionalRepoRead(
            tx.transact(
              toolInvocationRepo.value.findById(
                parse(ToolInvocationId)(String(row.toolInvocationId)),
              ),
            ),
            Option.none(),
          );
          if (Option.isSome(invocationOpt)) {
            toolName = invocationOpt.value.toolName;
            commandPreview = summarizeToolArguments(
              invocationOpt.value.toolName,
              invocationOpt.value.argumentsJson,
            );
          }
        }
        const blobExcerpt = yield* readUtf8BlobBounded(
          blobStore,
          row.artifactRef,
          MAX_EXCERPT_CHARS,
          true,
        );
        let resolvedExcerpt = blobExcerpt;
        if (resolvedExcerpt === null && row.callRef != null) {
          const entries = yield* loadSessionEntriesForExecution(
            String(row.recordedByExecutionId),
          );
          const matched = entries.find((candidate) => {
            const payload = candidate.payload as {
              readonly _tag?: unknown;
              readonly callRef?: unknown;
            };
            return (
              payload._tag === "ToolResult" && payload.callRef === row.callRef
            );
          });
          const payload = matched?.payload as
            | {
                readonly toolName?: unknown;
                readonly outputText?: unknown;
              }
            | undefined;
          if (toolName === null && typeof payload?.toolName === "string") {
            toolName = payload.toolName;
          }
          if (
            typeof payload?.outputText === "string" &&
            payload.outputText.trim().length > 0
          ) {
            resolvedExcerpt = boundHeadTail(
              payload.outputText,
              MAX_EXCERPT_CHARS,
              EXCERPT_HEAD_CHARS,
              EXCERPT_TAIL_CHARS,
            );
          }
        }
        if (resolvedExcerpt !== null) {
          evidenceLogs.push({
            evidenceId: String(row.evidenceId),
            criterionId: row.criterionId,
            kind: row.kind,
            toolName,
            commandPreview,
            excerpt: resolvedExcerpt.text,
            truncated: resolvedExcerpt.truncated,
          });
        }
      }
    }

    return {
      verificationId: String(entry.verificationId),
      verdict: entry.state.verdict,
      ...(entry.changesetDigest !== undefined
        ? { changesetDigest: entry.changesetDigest }
        : {}),
      summary: decodedSummary?.text ?? null,
      failedOrUnknownCriteria: criteriaResults
        .filter((criterion) => criterion.verdict !== "Pass")
        .map((criterion) => ({
          criterionId: criterion.criterionId,
          requirement: criterion.requirement,
          required: criterion.required,
          verdict: criterion.verdict,
        })),
      ...(evidenceLogs.length > 0 ? { evidenceLogs } : {}),
    };
  });

/** Load failed/unknown Verification summaries and dereferenced evidence logs
 * for the active WorkRevision and append them as canonical ContextUpdate feedback. */
export const loadVerificationFailureFeedback = (input: {
  readonly dependencies: Pick<ModelDecisionDependencies, "tx">;
  readonly work: Work;
  readonly inputItems: PortableInputItem[];
  readonly messageContextRefs: string[];
}): Effect.Effect<void, DecisionWorkspaceContextError> =>
  Effect.gen(function* () {
    const { dependencies, work, inputItems, messageContextRefs } = input;
    const verificationRepo = yield* Effect.serviceOption(
      VerificationRepository,
    );
    if (Option.isNone(verificationRepo)) return;

    const blobStore = yield* Effect.serviceOption(BlobStorePort);
    const evidenceRepo = yield* Effect.serviceOption(EvidenceRepository);
    const executionRepo = yield* Effect.serviceOption(ExecutionRepository);
    const sessionRepo = yield* Effect.serviceOption(SessionRepository);
    const toolInvocationRepo = yield* Effect.serviceOption(ToolInvocationStore);

    const history = yield* catchOptionalRepoRead(
      dependencies.tx.transact(verificationRepo.value.listByWork(work.workId)),
      [],
    );
    const failedOrUnknown = history.filter(
      (entry) =>
        entry.targetWorkRevision === work.revision &&
        entry.state.status === "Concluded" &&
        (entry.state.verdict === "Fail" || entry.state.verdict === "Unknown"),
    );
    if (failedOrUnknown.length === 0) return;

    const sessionEntriesByExecution = new Map<
      string,
      ReadonlyArray<SessionEntryRecord>
    >();
    const loadSessionEntriesForExecution = (
      executionId: string,
    ): Effect.Effect<ReadonlyArray<SessionEntryRecord>> =>
      Effect.gen(function* () {
        const cached = sessionEntriesByExecution.get(executionId);
        if (cached !== undefined) return cached;
        if (Option.isNone(executionRepo) || Option.isNone(sessionRepo)) {
          sessionEntriesByExecution.set(executionId, []);
          return [];
        }
        const execution = yield* catchOptionalRepoRead(
          dependencies.tx.transact(
            executionRepo.value.findById(parse(ExecutionId)(executionId)),
          ),
          Option.none(),
        );
        if (Option.isNone(execution)) {
          sessionEntriesByExecution.set(executionId, []);
          return [];
        }
        const entries = yield* catchOptionalRepoRead(
          dependencies.tx.transact(
            sessionRepo.value.listEntries(execution.value.sessionId, -1, 500),
          ),
          [],
        );
        sessionEntriesByExecution.set(executionId, entries);
        return entries;
      });

    const attempts: VerificationAttemptFeedbackEntry[] = [];
    for (const entry of failedOrUnknown) {
      const built = yield* buildVerificationAttemptFeedback({
        entry,
        tx: dependencies.tx,
        blobStore,
        evidenceRepo,
        toolInvocationRepo,
        loadSessionEntriesForExecution,
      });
      if (built !== null) attempts.push(built);
    }

    const feedbackPayload = {
      scope: "verification-feedback",
      provenance: "CanonicalVerification",
      workId: String(work.workId),
      workRevision: Number(work.revision),
      attempts,
      guidance:
        "Independent Verification did not pass on the current WorkRevision. Inspect the failedOrUnknownCriteria, summary, and evidenceLogs above, change your implementation strategy rather than repeating the same attempt, re-verify locally, and only then call claim_completion again (or call wait with disposition Blocked if requirements conflict or local remedies are exhausted).",
    };
    inputItems.push({
      _tag: "ContextUpdate",
      sourceRef: `verification-feedback:${work.workId}`,
      revision: failedOrUnknown.length,
      updateKind: "Full",
      text: JSON.stringify(feedbackPayload),
    });
    messageContextRefs.push(
      `verification-feedback:${work.workId}:${Number(work.revision)}:${failedOrUnknown.length}`,
    );
  });

/** Load structured Delivery Gate verification failure feedback for prior
 * `DeliveryGateRework` attempts on the current `ConversationResponseJob`.
 * Keeps `belongsToConversationExecution` strict isolation intact by projecting
 * exclusively from canonical `conversation_attempts` + `verifications` + `.blobs`. */
export const loadDeliveryGateReworkFeedback = (input: {
  readonly tx: Pick<ModelDecisionDependencies, "tx">["tx"];
  readonly blobs?: Pick<BlobStorePortService, "get">;
  readonly messageId: MessageId;
  readonly attempts: ReadonlyArray<ConversationAttempt>;
}): Effect.Effect<{
  readonly items: ReadonlyArray<PortableInputItem>;
  readonly contextRefs: ReadonlyArray<string>;
}> =>
  Effect.gen(function* () {
    const reworkAttempts = [...input.attempts]
      .filter(
        (attempt) =>
          attempt.messageId === input.messageId &&
          attempt.settlementKind === "DeliveryGateRework",
      )
      .sort((a, b) => a.attemptNo - b.attemptNo);
    if (reworkAttempts.length === 0) {
      return { items: [], contextRefs: [] };
    }

    const verificationRepo = yield* Effect.serviceOption(
      VerificationRepository,
    );
    const envBlobStore = yield* Effect.serviceOption(BlobStorePort);
    const blobStore: Option.Option<Pick<BlobStorePortService, "get">> =
      input.blobs !== undefined ? Option.some(input.blobs) : envBlobStore;
    const evidenceRepo = yield* Effect.serviceOption(EvidenceRepository);
    const executionRepo = yield* Effect.serviceOption(ExecutionRepository);
    const sessionRepo = yield* Effect.serviceOption(SessionRepository);
    const toolInvocationRepo = yield* Effect.serviceOption(ToolInvocationStore);

    const sessionEntriesByExecution = new Map<
      string,
      ReadonlyArray<SessionEntryRecord>
    >();
    const loadSessionEntriesForExecution = (
      executionId: string,
    ): Effect.Effect<ReadonlyArray<SessionEntryRecord>> =>
      Effect.gen(function* () {
        const cached = sessionEntriesByExecution.get(executionId);
        if (cached !== undefined) return cached;
        if (Option.isNone(executionRepo) || Option.isNone(sessionRepo)) {
          sessionEntriesByExecution.set(executionId, []);
          return [];
        }
        const execution = yield* catchOptionalRepoRead(
          input.tx.transact(
            executionRepo.value.findById(parse(ExecutionId)(executionId)),
          ),
          Option.none(),
        );
        if (Option.isNone(execution)) {
          sessionEntriesByExecution.set(executionId, []);
          return [];
        }
        const entries = yield* catchOptionalRepoRead(
          input.tx.transact(
            sessionRepo.value.listEntries(execution.value.sessionId, -1, 500),
          ),
          [],
        );
        sessionEntriesByExecution.set(executionId, entries);
        return entries;
      });

    const reworkReports: Array<
      VerificationAttemptFeedbackEntry & {
        readonly attemptNo: number;
        readonly reworkRound: number;
      }
    > = [];

    for (let idx = 0; idx < reworkAttempts.length; idx += 1) {
      const attempt = reworkAttempts[idx];
      if (attempt === undefined) continue;
      const reworkRound = idx + 1;
      const verId = extractDeliveryGateVerificationId(
        attempt.failureFingerprint,
      );
      let built: VerificationAttemptFeedbackEntry | null = null;
      if (verId !== null && Option.isSome(verificationRepo)) {
        const verOpt = yield* catchOptionalRepoRead(
          input.tx.transact(verificationRepo.value.findById(verId)),
          Option.none(),
        );
        if (Option.isSome(verOpt)) {
          built = yield* buildVerificationAttemptFeedback({
            entry: verOpt.value,
            tx: input.tx,
            blobStore,
            evidenceRepo,
            toolInvocationRepo,
            loadSessionEntriesForExecution,
          });
        }
      }
      reworkReports.push({
        attemptNo: attempt.attemptNo,
        reworkRound,
        verificationId:
          built?.verificationId ??
          (verId !== null
            ? String(verId)
            : (attempt.failureFingerprint ?? "unknown")),
        verdict: built?.verdict ?? "Fail",
        ...(built?.changesetDigest !== undefined
          ? { changesetDigest: built.changesetDigest }
          : {}),
        summary: built?.summary ?? null,
        failedOrUnknownCriteria: built?.failedOrUnknownCriteria ?? [],
        ...(built?.evidenceLogs !== undefined
          ? { evidenceLogs: built.evidenceLogs }
          : {}),
      });
    }

    const payload = {
      scope: "delivery-gate-rework",
      provenance: "CanonicalVerification",
      messageId: String(input.messageId),
      reworkRound: reworkAttempts.length,
      attempts: reworkReports,
      guidance:
        "OS Independent Verification (Delivery Gate) failed on your previous delivery attempt. Inspect failedOrUnknownCriteria, summary, and evidenceLogs above, fix the objective defects in the workspace, verify locally that builds and tests pass, and provide an updated response. Do not repeat the same unmodified workspace state.",
    };
    const sourceRef = `${DELIVERY_GATE_REWORK_SOURCE_PREFIX}${input.messageId}`;
    return {
      items: [
        {
          _tag: "ContextUpdate",
          sourceRef,
          revision: reworkAttempts.length,
          updateKind: "Full",
          text: JSON.stringify(payload),
        },
      ],
      contextRefs: [`${sourceRef}:${reworkAttempts.length}`],
    };
  });
