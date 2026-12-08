import {
  CommandGateway,
  type CommandRejection,
  newUuid7,
  semanticRequestFingerprint,
  type VerifiedCommandAuthority,
  type VerifiedRuntimeCommandAuthority,
} from "@arbor/application";
import type {
  CommandSubmissionContext,
  ExecutionSettlement,
  InboxEntry,
  Principal,
  WakeReason,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import { CommandId, DecisionId, ExecutionId, parse } from "@arbor/domain";
import type { LeaseFencingRejected } from "@arbor/ports";
import {
  Clock,
  DecisionRequestStore,
  ExecutionScheduler,
  IdGenerator,
  InboxProjectionStore,
  TransactionPort,
  WorkReadmissionGateStore,
  WorkRepository,
  WorkspaceRepository,
} from "@arbor/ports";
import { Effect, Option } from "effect";
import type { AdmitExecutionPayload } from "./commands/admit-execution.js";
import type { LeaseLost } from "./execution/lease.js";
import {
  type ExecutionLeaseQualificationProbe,
  type ExecutionSettlementQualificationProbe,
  runExecution,
} from "./execution-runtime.js";
import {
  classifyWorkspaceRun,
  decideWorkspaceWakeContinuation,
} from "./workspace-run-policy.js";

const systemContext = (principal: Principal): CommandSubmissionContext => ({
  _tag: "System",
  principal,
  causationRef: "execution-scheduler",
});

/** The existing InboxEpisode boundary admits only canonical important-input
 * kinds. WorkBlocked is a typed Parent input, not an Agent Session message. */
export const selectWorkspaceInboxEpisode = (
  entries: ReadonlyArray<InboxEntry>,
): InboxEntry | undefined =>
  entries.find(
    (entry) =>
      entry.kind === "Message" ||
      entry.kind === "SpecialistSettled" ||
      entry.kind === "WorkBlocked",
  );

type FencingRejection =
  | LeaseFencingRejected
  | LeaseLost
  | Extract<CommandRejection, { readonly _tag: "FencingRejected" }>;

/** A worker that lost its lease must stop this wake without failing the daemon. */
export const containFencingRejection = <A, E, R>(
  effect: Effect.Effect<A, FencingRejection | E, R>,
): Effect.Effect<A | undefined, E, R> =>
  effect.pipe(
    Effect.catchTag("LeaseFencingRejected", () => Effect.succeed(undefined)),
    Effect.catchTag("LeaseLost", () => Effect.succeed(undefined)),
    Effect.catchTag("FencingRejected", () => Effect.succeed(undefined)),
  );

/** @deprecated Use containFencingRejection for both lease failure shapes. */
export const containLeaseFencingRejected = containFencingRejection;

/** Default finite auto-continuation budget for healthy MAX_TURNS handoffs. */
export const DEFAULT_MAX_AUTO_CONTINUATIONS = 5;

/** Hard upper bound ensuring auto-continuation can never be configured as unlimited. */
export const MAX_AUTO_CONTINUATIONS_CEILING = 50;

export interface ConsumeWorkspaceWakeOptions {
  readonly maxAutoContinuations?: number;
}

export const normalizeMaxAutoContinuations = (
  value: number | undefined,
): number => {
  if (value === undefined) return DEFAULT_MAX_AUTO_CONTINUATIONS;
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(Math.floor(value), MAX_AUTO_CONTINUATIONS_CEILING);
};

const isExecutionSettlement = (
  outcome: unknown,
): outcome is ExecutionSettlement =>
  typeof outcome === "object" &&
  outcome !== null &&
  "_tag" in outcome &&
  (outcome._tag === "Completed" ||
    outcome._tag === "Interrupted" ||
    outcome._tag === "Failed" ||
    outcome._tag === "OutcomeUnknown");

/**
 * P2 production wake consumer. The scheduler remains the only decision
 * authority; this function applies its canonical Work selection, admits the
 * selected focus through CommandGateway, then hands the durable Execution to
 * the P2 worker lifecycle (`runExecution`).
 *
 * The daemon calls this one boundary for a Workspace wake. It does not carry a
 * second decision table, lease owner, or Agent loop.
 */
export const consumeWorkspaceWake = (
  workspaceId: WorkspaceId,
  wakeReason: WakeReason,
  principal: Principal,
  qualificationProbe?: ExecutionSettlementQualificationProbe,
  leaseQualificationProbe?: ExecutionLeaseQualificationProbe,
  options?: ConsumeWorkspaceWakeOptions,
) =>
  Effect.gen(function* () {
    const scheduler = yield* ExecutionScheduler;
    const gateway = yield* CommandGateway;
    const workspaces = yield* WorkspaceRepository;
    const tx = yield* TransactionPort;
    const clock = yield* Clock;
    const ids = yield* IdGenerator;
    const works = yield* WorkRepository;
    const decisions = yield* DecisionRequestStore;
    const inbox = yield* InboxProjectionStore;
    const readmissionGate = yield* Effect.serviceOption(
      WorkReadmissionGateStore,
    );
    const maxAutoContinuations = normalizeMaxAutoContinuations(
      options?.maxAutoContinuations,
    );
    let lastContinuedWorkId: WorkId | undefined;
    let consecutiveAutoContinuations = 0;

    while (true) {
      const decision = yield* scheduler.reevaluate(workspaceId, wakeReason);

      if (decision._tag === "Noop") {
        return;
      }

      if (decision._tag === "SelectCurrentWork") {
        const workspace = yield* tx.transact(workspaces.findById(workspaceId));
        if (Option.isNone(workspace)) {
          return;
        }
        const current = workspace.value;
        const now = yield* clock.now();
        const payload = {
          workspaceId,
          workId: decision.workId,
          expectedWorkspaceRevision: current.revision,
        };
        const commandSeed = yield* ids.generate<string>("CommandId");
        const commandId = parse(CommandId)(
          `cmd_${newUuid7("execution-scheduler-select", commandSeed)}`,
        );
        const authority: VerifiedCommandAuthority = {
          _tag: "SelectCurrentWorkAuthority",
          principal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SelectCurrentWork",
            projectId: current.projectId,
            actor: principal as never,
            schemaVersion: "1",
            payload,
          }),
          projectId: current.projectId,
          targetWorkspaceId: workspaceId,
        };
        const receipt = yield* gateway.execute(
          {
            commandType: "SelectCurrentWork",
            commandId,
            projectId: current.projectId,
            actor: principal as never,
            issuedAt: now,
            payload,
          },
          systemContext(principal),
          authority,
        );
        // A stale candidate/revision is re-evaluated on the next wake. Do not
        // turn a terminal command receipt into an Agent dispatch.
        if (receipt.resolution._tag === "TerminalRejected") {
          return;
        }
        continue;
      }

      const workspace = yield* tx.transact(workspaces.findById(workspaceId));
      if (Option.isNone(workspace)) {
        return;
      }
      const current = workspace.value;
      const now = yield* clock.now();
      const inboxEntry =
        decision._tag === "Idle"
          ? selectWorkspaceInboxEpisode(
              yield* tx.transact(inbox.listUnconsumed(workspaceId)),
            )
          : undefined;
      if (decision._tag === "Idle" && inboxEntry === undefined) {
        return;
      }
      const decisionRequest =
        decision._tag === "RequestWorkSelection"
          ? {
              decisionId: parse(DecisionId)(
                `dec_${newUuid7(
                  "work-selection-decision",
                  `${workspaceId}:${String(current.revision)}:${decision.candidateWorkIds.join(",")}`,
                )}`,
              ),
              workspaceId,
              candidateWorkIds: decision.candidateWorkIds,
              workspaceRevision: Number(current.revision),
              state: { _tag: "Pending" as const },
              revision: 0,
              createdAt: now,
              updatedAt: now,
            }
          : undefined;
      if (
        decisionRequest !== undefined &&
        Option.isSome(readmissionGate) &&
        readmissionGate.value.hasDecisionBlockingSource !== undefined
      ) {
        const decisionHold = yield* tx.transact(
          readmissionGate.value.hasDecisionBlockingSource({
            projectId: current.projectId,
            workspaceId,
            decisionId: decisionRequest.decisionId,
            requestRevision: decisionRequest.revision,
          }),
        );
        if (Option.isSome(decisionHold)) {
          return;
        }
      }
      if (decisionRequest !== undefined) {
        yield* tx.transact(decisions.upsertPending(decisionRequest));
      }
      const executionSeed = yield* ids.generate<string>("ExecutionId");
      const executionId = parse(ExecutionId)(
        `exe_${newUuid7("execution-scheduler-execution", executionSeed)}`,
      );
      const workEpisode =
        decision._tag === "AdmitWork"
          ? yield* tx.transact(works.findById(decision.workId))
          : Option.none();
      if (decision._tag === "AdmitWork" && Option.isNone(workEpisode)) {
        return;
      }
      const payload: AdmitExecutionPayload = {
        _tag: "WorkspaceMain",
        executionId,
        workspaceId,
        ...(decision._tag === "AdmitWork"
          ? {
              episode: {
                _tag: "WorkEpisode" as const,
                workId: decision.workId,
                targetWorkRevision: Option.getOrThrow(workEpisode).revision,
              },
            }
          : decisionRequest !== undefined
            ? {
                episode: {
                  _tag: "DecisionEpisode" as const,
                  decisionId: decisionRequest.decisionId,
                  decisionKind: "SelectCurrentWork" as const,
                  requestRevision: decisionRequest.revision,
                },
              }
            : inboxEntry !== undefined
              ? {
                  episode: {
                    _tag: "InboxEpisode" as const,
                    entryKey: inboxEntry.entryKey,
                    inputKind: inboxEntry.kind,
                  },
                }
              : {}),
      };
      const commandSeed = yield* ids.generate<string>("CommandId");
      const commandId = parse(CommandId)(
        `cmd_${newUuid7("execution-scheduler-admit", commandSeed)}`,
      );
      const authority: VerifiedRuntimeCommandAuthority = {
        _tag: "AdmitExecutionAuthority",
        submissionOrigin: "System",
        principal,
        commandId,
        semanticRequestFingerprint: semanticRequestFingerprint({
          commandType: "AdmitExecution",
          projectId: current.projectId,
          actor: principal as never,
          schemaVersion: "1",
          payload,
        }),
        projectId: current.projectId,
        commandKind: "AdmitExecution",
        workspaceId,
        bindingKind: "WorkspaceMain",
      };
      const receipt = yield* gateway.execute(
        {
          commandType: "AdmitExecution",
          commandId,
          projectId: current.projectId,
          actor: principal as never,
          issuedAt: now,
          payload,
        },
        systemContext(principal),
        authority,
      );
      if (receipt.resolution._tag === "TerminalRejected") {
        return;
      }

      const outcome = yield* containFencingRejection(
        runExecution(
          executionId,
          wakeReason,
          principal,
          undefined,
          qualificationProbe,
          leaseQualificationProbe,
        ),
      );
      const runPolicy = classifyWorkspaceRun({
        episode: payload.episode ?? null,
        ...(decision._tag === "AdmitWork"
          ? { initiatedOpenWorkId: decision.workId }
          : {}),
      });
      const continuation = decideWorkspaceWakeContinuation({
        runPolicy,
        settlement:
          outcome !== undefined && isExecutionSettlement(outcome)
            ? outcome
            : undefined,
        workId: decision._tag === "AdmitWork" ? decision.workId : undefined,
        lastContinuedWorkId,
        consecutiveAutoContinuations,
        maxAutoContinuations,
      });
      lastContinuedWorkId = continuation.nextContinuedWorkId;
      consecutiveAutoContinuations =
        continuation.nextConsecutiveAutoContinuations;
      if (continuation.shouldContinue) {
        continue;
      }
      return;
    }
  });
