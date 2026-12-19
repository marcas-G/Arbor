import {
  type CommandGatewayService,
  newUuid7,
  type StartWorkspaceVerificationPayload,
  type StartWorkspaceVerificationResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import type {
  Actor,
  CommandId,
  ExecutionId,
  ProjectId,
  Verification,
  VerificationId,
  VerificationMission,
  Workspace,
  WorkspaceId,
} from "@arbor/domain";
import { withSerializedSqliteRead } from "@arbor/persistence-sqlite";
import type {
  BlobStorePortService,
  ClockService,
  ConversationAttemptStoreService,
  ConversationResponseJob,
  ConversationResponseJobStoreService,
  CpuIrqStoreService,
  CpuRunStoreService,
  ExecutionRepositoryService,
  InboxProjectionStoreService,
  ProjectRepositoryService,
  TransactionPortService,
  VerificationRepositoryService,
  WorkspaceRepositoryService,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { resolveWorkspaceTreePath } from "../sandbox/workspace-isolation-materializer.js";
import type { ProductionDaemonConfig } from "./daemon-types.js";
import {
  DEFAULT_DELIVERY_GATE_MAX_START_RETRIES,
  findOrphanSuccessorVerification,
  getStartRetryMap,
  handleStartVerificationNonCommitted,
} from "./delivery-gate-recovery.js";
import {
  computeWorkspaceChangesetDigest,
  detectSafePreflightCommands,
} from "./delivery-gate-snapshot.js";

export {
  computeWorkspaceChangesetDigest,
  DEFAULT_DELIVERY_GATE_MAX_START_RETRIES,
  detectSafePreflightCommands,
};

export const DEFAULT_DELIVERY_GATE_MAX_AUTO_REWORK_ROUNDS = 2;

const MAX_REQUEST_SNIPPET_CHARS = 1_500;
const MAX_REWORK_SUMMARY_CHARS = 6_000;
const MAX_IRQ_PREVIEW_CHARS = 2_000;
const DELIVERY_GATE_FAIL_FINGERPRINT_PREFIX = "delivery-gate-fail:";

export const buildDeliveryGateMission = (input: {
  readonly humanRequest: string;
  readonly treePath: string;
}): VerificationMission => {
  const clippedRequest =
    input.humanRequest.trim().length > MAX_REQUEST_SNIPPET_CHARS
      ? `${input.humanRequest.trim().slice(0, MAX_REQUEST_SNIPPET_CHARS)}...`
      : input.humanRequest.trim() || "Satisfy the user's request accurately.";
  const preflightCommands = detectSafePreflightCommands(input.treePath);
  return {
    goal: "Independently verify that the workspace changes satisfy the user's request without regressions.",
    criteria: [
      {
        criterionId: "user-request",
        requirement: `Satisfies the stated user request: ${clippedRequest}`,
        required: true,
      },
      {
        criterionId: "build-and-tests",
        requirement:
          "All relevant builds, typechecks, and tests pass in the isolated copy without regressions.",
        required: true,
      },
    ],
    riskRequirements: [
      "Inspect and run checks strictly inside the isolated temporary copy; never modify producer source.",
      "Fail ONLY for objective, falsifiable defects (failing tests/build, unmet stated requirements, broken behavior). Never fail for subjective style preferences or unsolicited refactors.",
    ],
    ...(preflightCommands.length > 0 ? { preflightCommands } : {}),
  };
};

export const formatVerificationFailureFeedback = (input: {
  readonly verification: Verification;
  readonly summaryText: string | null;
  readonly reworkRound: number;
  readonly maxReworkRounds: number;
}): string => {
  const failedCriteria = (input.verification.criteriaResults ?? []).filter(
    (c) => c.verdict !== "Pass",
  );
  const lines = [
    `[Independent Verifier Report — Delivery Gate Failed (Auto-Rework ${input.reworkRound}/${input.maxReworkRounds})]`,
    `Verification ID: ${input.verification.verificationId}`,
  ];
  if (failedCriteria.length > 0) {
    lines.push("Failed/Unknown Criteria:");
    for (const c of failedCriteria) {
      lines.push(`- [${c.verdict}] ${c.criterionId}: ${c.requirement}`);
    }
  }
  if (input.summaryText !== null && input.summaryText.trim().length > 0) {
    const clipped =
      input.summaryText.trim().length > MAX_REWORK_SUMMARY_CHARS
        ? `${input.summaryText.trim().slice(0, MAX_REWORK_SUMMARY_CHARS)}\n...[truncated]`
        : input.summaryText.trim();
    lines.push("Verifier Evidence & Summary:", clipped);
  }
  lines.push(
    "Action Required: Fix the objective failures identified above, verify locally that they pass, and provide an updated final response.",
  );
  return lines.join("\n\n");
};

export interface DeliveryGateDeps {
  readonly config: ProductionDaemonConfig;
  readonly sql: SqlClient;
  readonly tx: TransactionPortService;
  readonly jobs: ConversationResponseJobStoreService;
  readonly attempts: ConversationAttemptStoreService;
  readonly projects: ProjectRepositoryService;
  readonly workspaces: WorkspaceRepositoryService;
  readonly executions: ExecutionRepositoryService;
  readonly verifications: VerificationRepositoryService;
  readonly gateway: CommandGatewayService;
  readonly clock: ClockService;
  readonly blobs?: Pick<BlobStorePortService, "get">;
  readonly cpuIrqs?: Pick<
    CpuIrqStoreService,
    "enqueueIdempotent" | "listPending"
  >;
  readonly cpuRuns?: Partial<
    Pick<
      CpuRunStoreService,
      "findActiveByWorkspace" | "getWorkspaceFrontierEpoch"
    >
  >;
  readonly inbox?: Pick<InboxProjectionStoreService, "listUnconsumed">;
}

export const computeWorkspaceDigestEffect = (
  workspaces: Pick<WorkspaceRepositoryService, "findById">,
  tx: TransactionPortService,
  workspaceId: WorkspaceId,
): Effect.Effect<{
  readonly digest: string;
  readonly treePath: string;
} | null> =>
  Effect.gen(function* () {
    const wsOpt = yield* Effect.match(
      tx.transact(workspaces.findById(workspaceId)),
      {
        onFailure: () => Option.none<Workspace>(),
        onSuccess: (found) => found,
      },
    );
    if (Option.isNone(wsOpt) || wsOpt.value.lifecycle !== "Active") return null;
    const treePath = resolveWorkspaceTreePath(wsOpt.value);
    if (treePath === null) return null;
    const digest = yield* Effect.sync(() =>
      computeWorkspaceChangesetDigest(treePath),
    );
    return digest === null ? null : { digest, treePath };
  });

/**
 * Predicate used by `runConversationResponseTrigger` for jobs yielded via
 * `wait_external`: returns true (stay silently suspended, 0 tokens) while
 * `cpu_runs.status === 'SUSPENDED_WAIT_EXTERNAL'`, no pending IRQs exist, and
 * no unconsumed inbox entries arrived after the job yielded.
 */
export const makeWaitExternalPredicate =
  (deps: {
    readonly tx: TransactionPortService;
    readonly cpuRuns?: Pick<CpuRunStoreService, "findActiveByWorkspace">;
    readonly cpuIrqs?: Pick<CpuIrqStoreService, "listPending">;
    readonly inbox?: Pick<InboxProjectionStoreService, "listUnconsumed">;
  }) =>
  (job: ConversationResponseJob): Effect.Effect<boolean, never, never> =>
    Effect.gen(function* () {
      if (deps.cpuRuns === undefined) return false;
      const runs = yield* Effect.match(
        deps.tx.transact(
          deps.cpuRuns.findActiveByWorkspace(job.rootWorkspaceId),
        ),
        {
          onFailure: () => [],
          onSuccess: (found) => found,
        },
      );
      const activeRun = runs[0];
      if (activeRun === undefined) return false;
      if (activeRun.status !== "SUSPENDED_WAIT_EXTERNAL") return false;
      if (deps.cpuIrqs !== undefined) {
        const pendingIrqs = yield* Effect.match(
          deps.tx.transact(deps.cpuIrqs.listPending(job.rootWorkspaceId)),
          {
            onFailure: () => [],
            onSuccess: (rows) => rows,
          },
        );
        if (pendingIrqs.length > 0) return false;
      }
      if (deps.inbox !== undefined) {
        const unconsumed = yield* Effect.match(
          deps.tx.transact(deps.inbox.listUnconsumed(job.rootWorkspaceId)),
          {
            onFailure: () => [],
            onSuccess: (rows) => rows,
          },
        );
        const hasNewerInbox = unconsumed.some(
          (entry) =>
            entry.entryKey !== `humanmsg:${job.messageId}` &&
            entry.admittedAt >= job.updatedAt,
        );
        if (hasNewerInbox) return false;
      }
      return true;
    });

/**
 * OS Delivery Gate (Scheme B) pre-sweep for Root conversation jobs.
 *
 * Returns the set of `messageId`s that MUST be held out of
 * `runConversationResponseSettlementSweep` on this tick (either because an
 * external Verification is currently Open, or because an Auto-Rework round was
 * just queued). Jobs that pass, hit rework cap, conclude Unknown, or made 0
 * workspace mutations are left eligible for `runConversationResponseSettlementSweep`
 * (with `verificationId` / `verificationVerdict` already stamped when verified).
 */
export const evaluateDeliveryGateForProject = (
  deps: DeliveryGateDeps,
  projectId: ProjectId,
): Effect.Effect<ReadonlySet<string>, unknown> =>
  Effect.gen(function* () {
    const held = new Set<string>();
    if (deps.config.deliveryGateEnabled === false) {
      return held;
    }
    const maxAutoReworkRounds = Math.max(
      0,
      deps.config.deliveryGateMaxAutoReworkRounds ??
        DEFAULT_DELIVERY_GATE_MAX_AUTO_REWORK_ROUNDS,
    );
    const projectOpt = yield* deps.tx.transact(
      deps.projects.findById(projectId),
    );
    if (Option.isNone(projectOpt)) return held;
    const rootWorkspaceId = projectOpt.value.rootWorkspaceId;

    const runningJobs = yield* deps.tx.transact(
      deps.jobs.listRunning(projectId),
    );
    for (const job of runningJobs) {
      if (job.state._tag !== "Running") continue;
      // Delivery Gate gates Root -> Human deliveries only; Child workspaces
      // verify via WorkCompletion / Parent opt-in or unified Parent merge.
      if (job.rootWorkspaceId !== rootWorkspaceId) continue;

      const runningState = job.state;
      const executionOpt = yield* deps.tx.transact(
        deps.executions.findById(runningState.executionId),
      );
      if (Option.isNone(executionOpt)) continue;
      const execution = executionOpt.value;
      if (execution.state.status !== "Settled") continue;
      const settlement = execution.state.settlement;
      if (
        settlement._tag !== "Completed" ||
        settlement.result._tag !== "ConversationResponseProduced"
      ) {
        continue;
      }

      // Case 1: A DeliveryGate Verification is already attached to this job.
      if (job.verificationId !== undefined && job.verificationId !== null) {
        const verOpt = yield* deps.tx.transact(
          deps.verifications.findById(job.verificationId),
        );
        if (Option.isNone(verOpt)) {
          // Verification disappeared unexpectedly; settle transparently Unknown.
          const now = yield* deps.clock.now();
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationVerdict: "Unknown",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
        let currentJob = job;
        let verification = verOpt.value;
        if (
          verification.state.status === "Concluded" &&
          verification.state.verdict === "Unknown" &&
          verification.state.conclusionReason === "Orphaned"
        ) {
          const successor = yield* findOrphanSuccessorVerification({
            deps,
            rootWorkspaceId,
            orphaned: verification,
          });
          if (successor !== null) {
            const rebindNow = yield* deps.clock.now();
            currentJob = {
              ...currentJob,
              verificationId: successor.verificationId,
              verificationVerdict: null,
              revision: currentJob.revision + 1,
              updatedAt: rebindNow,
            };
            yield* deps.tx.transact(
              deps.jobs.transition({
                messageId: job.messageId,
                expectedRevision: job.revision,
                expectedState: "Running",
                next: currentJob,
              }),
            );
            verification = successor;
          }
        }
        if (verification.state.status === "Open") {
          held.add(String(currentJob.messageId));
          continue;
        }
        const verdict = verification.state.verdict;
        const now = yield* deps.clock.now();
        const reworkCount = currentJob.verificationReworkCount ?? 0;

        if (verdict === "Fail" && reworkCount < maxAutoReworkRounds) {
          let summaryText: string | null = null;
          if (deps.blobs !== undefined && verification.summaryRef !== null) {
            summaryText = yield* Effect.match(
              deps.blobs.get(verification.summaryRef as never),
              {
                onFailure: () => null,
                onSuccess: (bytes) => new TextDecoder().decode(bytes),
              },
            );
          }
          const reworkRound = reworkCount + 1;
          const failedCriteria = (verification.criteriaResults ?? [])
            .filter((c) => c.verdict !== "Pass")
            .map((c) => ({
              criterionId: c.criterionId,
              verdict: c.verdict,
              requirement: c.requirement,
              required: c.required,
            }));
          const clippedSummary =
            summaryText !== null && summaryText.trim().length > 0
              ? summaryText.trim().length > MAX_REWORK_SUMMARY_CHARS
                ? `${summaryText.trim().slice(0, MAX_REWORK_SUMMARY_CHARS)}\n...[truncated]`
                : summaryText.trim()
              : null;
          const feedbackText = formatVerificationFailureFeedback({
            verification,
            summaryText,
            reworkRound,
            maxReworkRounds: maxAutoReworkRounds,
          });
          if (deps.cpuIrqs !== undefined) {
            const cpuIrqs = deps.cpuIrqs;
            const cpuRuns = deps.cpuRuns;
            const hasBlobRef =
              verification.summaryRef !== null &&
              String(verification.summaryRef).trim().length > 0;
            const previewText =
              feedbackText.length > MAX_IRQ_PREVIEW_CHARS
                ? `${feedbackText.slice(0, MAX_IRQ_PREVIEW_CHARS - 14)}...[truncated]`
                : feedbackText;
            yield* Effect.match(
              deps.tx.transact(
                Effect.gen(function* () {
                  let originFrontierEpoch = 0;
                  if (cpuRuns?.getWorkspaceFrontierEpoch !== undefined) {
                    originFrontierEpoch =
                      yield* cpuRuns.getWorkspaceFrontierEpoch(rootWorkspaceId);
                  } else if (cpuRuns?.findActiveByWorkspace !== undefined) {
                    const activeRuns =
                      yield* cpuRuns.findActiveByWorkspace(rootWorkspaceId);
                    originFrontierEpoch = activeRuns[0]?.frontierEpoch ?? 0;
                  }
                  yield* cpuIrqs.enqueueIdempotent({
                    irqId: `irq_dg_rework_${verification.verificationId}_${reworkRound}`,
                    executionId: null,
                    workspaceId: rootWorkspaceId,
                    originFrontierEpoch,
                    priority: 1,
                    sourceKind: "VERIFIER_FAIL",
                    trust: {
                      trustLevel: "CONTROL",
                      externalTainted: false,
                    },
                    dedupKey: `dg-rework:${verification.verificationId}:${reworkRound}`,
                    payloadMode: hasBlobRef ? "BLOB_REF" : "INLINE",
                    inlineJson: JSON.stringify({
                      verificationId: verification.verificationId,
                      reworkRound,
                      maxAutoReworkRounds,
                      changesetDigest: verification.changesetDigest ?? null,
                      summaryRef: verification.summaryRef,
                      failedCriteria,
                      summaryText: clippedSummary,
                    }),
                    blobId: hasBlobRef ? String(verification.summaryRef) : null,
                    previewText,
                    payloadRegRef: null,
                    status: "PENDING",
                    createdAt: now,
                    consumedAt: null,
                  });
                }),
              ),
              {
                onFailure: () => undefined,
                onSuccess: () => undefined,
              },
            );
          }
          yield* deps.tx.transact(
            Effect.gen(function* () {
              yield* deps.attempts.settle({
                messageId: currentJob.messageId,
                attemptNo: runningState.attemptNo,
                settledAt: now,
                settlementKind: "DeliveryGateRework",
                failureClass: null,
                failureFingerprint: `delivery-gate-fail:${verification.verificationId}`,
                retryDecision: { _tag: "RetryAt", nextEligibleAt: now },
              });
              yield* deps.jobs.transition({
                messageId: currentJob.messageId,
                expectedRevision: currentJob.revision,
                expectedState: "Running",
                next: {
                  ...currentJob,
                  state: { _tag: "Queued" },
                  verificationId: null,
                  verificationVerdict: null,
                  verificationReworkCount: reworkRound,
                  revision: currentJob.revision + 1,
                  updatedAt: now,
                },
              });
            }),
          );
          held.add(String(currentJob.messageId));
          continue;
        }

        // Pass, Unknown, or Fail at rework cap -> stamp verdict and allow
        // settlement to Answered transparently.
        if (currentJob.verificationVerdict !== verdict) {
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: currentJob.messageId,
              expectedRevision: currentJob.revision,
              expectedState: "Running",
              next: {
                ...currentJob,
                verificationVerdict: verdict,
                revision: currentJob.revision + 1,
                updatedAt: now,
              },
            }),
          );
        }
        continue;
      }

      // Case 2: No Verification attached yet — detect whether workspace files
      // were mutated relative to the job's baseline digest.
      const baseline = job.baselineChangesetDigest ?? null;
      if (baseline === null) continue;
      const currentSnapshot = yield* computeWorkspaceDigestEffect(
        deps.workspaces,
        deps.tx,
        rootWorkspaceId,
      );
      if (currentSnapshot === null || currentSnapshot.digest === baseline) {
        // Pure Q&A / 0 workspace mutations -> settle immediately, 0 overhead.
        continue;
      }

      // Mutated delivery! First check canonical Pass cache for this exact digest.
      if (
        deps.verifications.findLatestPassedByWorkspaceAndDigest !== undefined
      ) {
        const cachedPass = yield* deps.tx.transact(
          deps.verifications.findLatestPassedByWorkspaceAndDigest(
            rootWorkspaceId,
            currentSnapshot.digest,
          ),
        );
        if (Option.isSome(cachedPass)) {
          const now = yield* deps.clock.now();
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationId: cachedPass.value.verificationId,
                verificationVerdict: "Pass",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
      }

      // Unchanged-digest Fail short-circuit: if a prior DeliveryGateRework
      // attempt for this same job already failed verification on this exact
      // workspace changesetDigest (no files modified during rework), converge
      // transparently on that canonical Fail without re-running verification.
      if (typeof deps.attempts.list === "function") {
        const priorAttempts = yield* Effect.match(
          deps.tx.transact(deps.attempts.list(job.messageId)),
          {
            onFailure: () => [],
            onSuccess: (rows) => rows,
          },
        );
        const reworkAttemptsDesc = [...priorAttempts]
          .filter(
            (attempt) =>
              attempt.settlementKind === "DeliveryGateRework" &&
              typeof attempt.failureFingerprint === "string" &&
              attempt.failureFingerprint.startsWith(
                DELIVERY_GATE_FAIL_FINGERPRINT_PREFIX,
              ),
          )
          .sort((a, b) => b.attemptNo - a.attemptNo);
        let matchedFailedVerification: Verification | null = null;
        for (const priorAttempt of reworkAttemptsDesc) {
          const priorVerId = priorAttempt.failureFingerprint?.slice(
            DELIVERY_GATE_FAIL_FINGERPRINT_PREFIX.length,
          );
          if (!priorVerId) continue;
          const priorVerOpt = yield* Effect.match(
            deps.tx.transact(
              deps.verifications.findById(priorVerId as VerificationId),
            ),
            {
              onFailure: () => Option.none<Verification>(),
              onSuccess: (found) => found,
            },
          );
          if (
            Option.isSome(priorVerOpt) &&
            priorVerOpt.value.state.status === "Concluded" &&
            priorVerOpt.value.state.verdict === "Fail" &&
            priorVerOpt.value.changesetDigest === currentSnapshot.digest
          ) {
            matchedFailedVerification = priorVerOpt.value;
            break;
          }
        }
        if (matchedFailedVerification !== null) {
          const now = yield* deps.clock.now();
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationId: matchedFailedVerification.verificationId,
                verificationVerdict: "Fail",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
      }

      // Check if an Open workspace verification already exists (e.g. concurrent
      // manual trigger) before starting a new one.
      if (deps.verifications.findOpenByWorkspace !== undefined) {
        const existingOpen = yield* deps.tx.transact(
          deps.verifications.findOpenByWorkspace(rootWorkspaceId),
        );
        if (Option.isSome(existingOpen)) {
          if (existingOpen.value.changesetDigest === currentSnapshot.digest) {
            const now = yield* deps.clock.now();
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
          }
          held.add(String(job.messageId));
          continue;
        }
      }

      // Read authoritative human prompt for kernel-built missionSnapshot.
      const promptRows = yield* withSerializedSqliteRead(
        deps.sql,
        deps.sql.unsafe<{ readonly body_ref: string }>(
          "SELECT body_ref FROM human_messages WHERE message_id = ? LIMIT 1",
          [job.messageId],
        ),
      );
      const humanRequest = promptRows[0]?.body_ref ?? "";
      const missionSnapshot = buildDeliveryGateMission({
        humanRequest,
        treePath: currentSnapshot.treePath,
      });

      const baseSeed = `${job.messageId}:${runningState.executionId}:${currentSnapshot.digest}`;
      const retryMap = getStartRetryMap(deps.jobs);
      const retryAttempt = retryMap.get(baseSeed) ?? 0;
      const seed =
        retryAttempt === 0 ? baseSeed : `${baseSeed}:retry:${retryAttempt}`;
      const verificationId =
        `ver_${newUuid7("delivery-gate-ver", seed)}` as VerificationId;
      const verifierExecutionId =
        `exe_${newUuid7("delivery-gate-exec", seed)}` as ExecutionId;
      const commandId =
        `cmd_${newUuid7("delivery-gate-cmd", seed)}` as CommandId;
      const now = yield* deps.clock.now();
      const actor = String(deps.config.principal) as Actor;
      const payload: StartWorkspaceVerificationPayload = {
        verificationId,
        workspaceId: rootWorkspaceId,
        triggerKind: "DeliveryGate",
        tier: "Standard",
        missionSnapshot,
        verifierExecutionId,
        sourceExecutionId: runningState.executionId,
        changesetDigest: currentSnapshot.digest,
      };
      const outcome = yield* deps.gateway
        .execute<
          StartWorkspaceVerificationPayload,
          StartWorkspaceVerificationResult
        >(
          {
            commandType: "StartWorkspaceVerification",
            commandId,
            projectId,
            actor,
            issuedAt: now,
            causationRef: String(job.messageId),
            payload,
          },
          {
            _tag: "System",
            principal: deps.config.principal,
            causationRef: `delivery-gate:${job.messageId}`,
          },
          {
            _tag: "StartWorkspaceVerificationAuthority",
            principal: deps.config.principal,
            commandId,
            semanticRequestFingerprint: semanticRequestFingerprint({
              commandType: "StartWorkspaceVerification",
              projectId,
              actor,
              schemaVersion: "1",
              payload,
            }),
            projectId,
            targetWorkspaceId: rootWorkspaceId,
            triggerKind: "DeliveryGate",
          },
        )
        .pipe(Effect.result);

      if (
        outcome._tag === "Success" &&
        outcome.success.resolution._tag === "Committed"
      ) {
        retryMap.delete(baseSeed);
        const started = outcome.success.resolution.result;
        if (started.state === "ReusedPass") {
          yield* deps.tx.transact(
            deps.jobs.transition({
              messageId: job.messageId,
              expectedRevision: job.revision,
              expectedState: "Running",
              next: {
                ...job,
                verificationId: started.verificationId,
                verificationVerdict: "Pass",
                revision: job.revision + 1,
                updatedAt: now,
              },
            }),
          );
          continue;
        }
        yield* deps.tx.transact(
          deps.jobs.transition({
            messageId: job.messageId,
            expectedRevision: job.revision,
            expectedState: "Running",
            next: {
              ...job,
              verificationId: started.verificationId,
              verificationVerdict: null,
              revision: job.revision + 1,
              updatedAt: now,
            },
          }),
        );
        held.add(String(job.messageId));
      } else {
        yield* handleStartVerificationNonCommitted({
          deps,
          job,
          rootWorkspaceId,
          currentDigest: currentSnapshot.digest,
          baseSeed,
          retryMap,
          retryAttempt,
          now,
          held,
          failureReason:
            outcome._tag === "Success" &&
            outcome.success.resolution._tag === "TerminalRejected"
              ? {
                  kind: "Rejected",
                  error: outcome.success.resolution.error,
                }
              : {
                  kind: "Failure",
                  error:
                    outcome._tag === "Failure"
                      ? outcome.failure
                      : outcome.success.resolution,
                },
        });
      }
    }
    return held;
  });
