import type {
  InboxEntry,
  VerificationId,
  VerificationVerdict,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type { VerificationSignalReconciliationRow } from "@arbor/ports";
import { Effect, Option, Result } from "effect";
import { deliverVerificationWake } from "../verification-wake.js";
import { deliverWakeSignal } from "../wake-sink.js";
import {
  advanceReconciliationPhase,
  isRecord,
  type Proof,
  probeBoundary,
  type VerificationSignalReconciliationDependencies,
} from "./types.js";

const exactChildResultInbox = (
  entry: InboxEntry,
  parentWorkspaceId: WorkspaceId,
  verificationId: VerificationId,
  workId: WorkId,
  workRevision: number,
  occurredAt: string,
): boolean =>
  entry.recipientWorkspaceId === parentWorkspaceId &&
  entry.entryKey === `child-result:${verificationId}:${workRevision}` &&
  entry.kind === "Message" &&
  entry.summary ===
    `Child result ready for Work ${workId} revision ${workRevision}` &&
  entry.admittedAt === occurredAt &&
  entry.correlationId === undefined;

const checkParentInboxExact = (
  deps: VerificationSignalReconciliationDependencies,
  parentWorkspaceId: WorkspaceId | null,
  entryKey: string,
  verificationId: VerificationId,
  workId: WorkId,
  workRevision: number,
  occurredAt: string,
): Effect.Effect<boolean, unknown> =>
  Effect.gen(function* () {
    if (parentWorkspaceId === null) return false;
    const findStored = deps.inbox.findStoredByKey;
    if (findStored === undefined) return false;
    const stored = yield* deps.tx.transact(
      findStored.call(deps.inbox, parentWorkspaceId, entryKey),
    );
    return (
      Option.isSome(stored) &&
      exactChildResultInbox(
        stored.value.entry,
        parentWorkspaceId,
        verificationId,
        workId,
        workRevision,
        occurredAt,
      )
    );
  });

const acquireLeaseRow = (
  proof: Extract<Proof, { readonly _tag: "Proven" }>,
  current: VerificationSignalReconciliationRow | null,
  deps: VerificationSignalReconciliationDependencies,
  config: { readonly leaseOwner: string; readonly leaseTtlMs: number },
  now: string,
): Effect.Effect<
  | {
      readonly status: "Ready";
      readonly row: VerificationSignalReconciliationRow;
    }
  | { readonly status: "Deferred" | "StateCorruption" },
  unknown
> =>
  Effect.gen(function* () {
    let row: VerificationSignalReconciliationRow;
    let leaseAcquired = false;
    if (current === null) {
      row = yield* deps.tx.transact(
        deps.store.insertPending(
          proof.source,
          config.leaseOwner,
          new Date(Date.parse(now) + config.leaseTtlMs).toISOString(),
          now,
        ),
      );
      leaseAcquired = true;
    } else {
      if (
        current.sourceDigest !== proof.source.sourceDigest ||
        current.effectPlanDigest !== proof.source.effectPlanDigest ||
        current.eventId !== proof.source.eventId
      ) {
        return { status: "StateCorruption" as const };
      }
      if (
        current.leaseOwner === config.leaseOwner &&
        current.leaseExpiresAt !== null &&
        Date.parse(current.leaseExpiresAt) > Date.parse(now)
      ) {
        row = current;
      } else {
        const claimed = yield* deps.tx.transact(
          deps.store.claim({
            identity: proof.source.identity,
            leaseOwner: config.leaseOwner,
            now,
            leaseTtlMs: config.leaseTtlMs,
          }),
        );
        if (claimed === null) return { status: "Deferred" as const };
        row = claimed;
        leaseAcquired = true;
      }
    }
    if (leaseAcquired) {
      yield* probeBoundary(deps, "AfterReconciliationLeaseClaimCommit", row);
    }
    if (
      row.leaseOwner !== config.leaseOwner ||
      row.leaseExpiresAt === null ||
      Date.parse(row.leaseExpiresAt) <= Date.parse(now)
    ) {
      return { status: "Deferred" as const };
    }
    return { status: "Ready" as const, row };
  });

const commitParentInboxPhase = (
  proof: Extract<Proof, { readonly _tag: "Proven" }>,
  row: VerificationSignalReconciliationRow,
  parentWorkspaceId: WorkspaceId,
  verificationId: VerificationId,
  workId: WorkId,
  entryKey: string,
  deps: VerificationSignalReconciliationDependencies,
): Effect.Effect<"Committed" | "Conflict" | "Lost", unknown> =>
  Effect.gen(function* () {
    const inboxResult = yield* Effect.result(
      deps.tx.transact(
        Effect.gen(function* () {
          const findStored = deps.inbox.findStoredByKey;
          if (findStored === undefined) return "Conflict" as const;
          let stored = yield* findStored.call(
            deps.inbox,
            parentWorkspaceId,
            entryKey,
          );
          if (Option.isSome(stored)) {
            if (
              !exactChildResultInbox(
                stored.value.entry,
                parentWorkspaceId,
                verificationId,
                workId,
                proof.source.workRevision,
                proof.occurredAt,
              )
            ) {
              return "Conflict" as const;
            }
          } else {
            yield* deps.inbox.admitUpsert({
              recipientWorkspaceId: parentWorkspaceId,
              entryKey,
              kind: "Message",
              summary: `Child result ready for Work ${workId} revision ${proof.source.workRevision}`,
              admittedAt: proof.occurredAt,
            });
            stored = yield* findStored.call(
              deps.inbox,
              parentWorkspaceId,
              entryKey,
            );
            if (
              Option.isNone(stored) ||
              !exactChildResultInbox(
                stored.value.entry,
                parentWorkspaceId,
                verificationId,
                workId,
                proof.source.workRevision,
                proof.occurredAt,
              )
            ) {
              return "Conflict" as const;
            }
          }
          const committed = yield* deps.store.advance({
            identity: row,
            expectedPhase: "VerificationWakeDelivered",
            nextPhase: "ParentInboxCommitted",
            leaseOwner: row.leaseOwner ?? "",
            leaseGeneration: row.leaseGeneration,
            now: yield* deps.clock.now(),
          });
          if (!committed) {
            return yield* Effect.fail({
              _tag: "F18InboxPhaseCASLost" as const,
            });
          }
          yield* probeBoundary(deps, "BeforeParentInboxDispositionCommit", row);
          return "Committed" as const;
        }),
      ),
    );
    if (Result.isSuccess(inboxResult)) return inboxResult.success;
    if (
      isRecord(inboxResult.failure) &&
      inboxResult.failure._tag === "F18InboxPhaseCASLost"
    ) {
      return "Lost";
    }
    return yield* Effect.fail(inboxResult.failure);
  });

export const handleProvenSource = (
  proof: Extract<Proof, { readonly _tag: "Proven" }>,
  deps: VerificationSignalReconciliationDependencies,
  config: {
    readonly leaseOwner: string;
    readonly leaseTtlMs: number;
  },
): Effect.Effect<
  | "Completed"
  | "Attention:InboxConflict"
  | "Attention:StateCorruption"
  | "Deferred",
  unknown
> =>
  Effect.gen(function* () {
    const current = yield* deps.tx.transact(
      deps.store.find(proof.source.identity),
    );
    const childPass =
      proof.source.verdict === "Pass" &&
      proof.source.parentWorkspaceId !== null;
    const parentWorkspaceId = proof.source.parentWorkspaceId;
    const verificationId = proof.source.verificationId as VerificationId;
    const workId = proof.source.workId as WorkId;
    const entryKey = `child-result:${verificationId}:${proof.source.workRevision}`;
    const inboxIsExact = () =>
      checkParentInboxExact(
        deps,
        parentWorkspaceId,
        entryKey,
        verificationId,
        workId,
        proof.source.workRevision,
        proof.occurredAt,
      );
    if (current?.phase === "Completed") {
      if (childPass && !(yield* inboxIsExact())) {
        return "Attention:InboxConflict";
      }
      return "Completed";
    }
    if (current?.phase === "Attention") return "Deferred";

    const now = yield* deps.clock.now();
    const lease = yield* acquireLeaseRow(proof, current, deps, config, now);
    if (lease.status !== "Ready") {
      return lease.status === "StateCorruption"
        ? "Attention:StateCorruption"
        : "Deferred";
    }
    let row = lease.row;

    if (
      childPass &&
      (row.phase === "ParentInboxCommitted" ||
        row.phase === "ParentWakeDelivered") &&
      !(yield* inboxIsExact())
    ) {
      return "Attention:InboxConflict";
    }
    const wakeDeps = {
      tx: deps.tx,
      waits: deps.waits,
      works: deps.works,
      scheduler: deps.scheduler,
    };
    if (row.phase === "Pending") {
      const verificationOpt = yield* deps.tx.transact(
        deps.verifications.findById(verificationId),
      );
      const isOrphanedConclusion =
        Option.isSome(verificationOpt) &&
        verificationOpt.value.state.status === "Concluded" &&
        verificationOpt.value.state.conclusionReason === "Orphaned";
      if (!isOrphanedConclusion) {
        yield* deliverVerificationWake(
          {
            verificationId,
            workId,
            targetWorkRevision: proof.source.workRevision as never,
            verdict: proof.source.verdict as VerificationVerdict,
            ownerWorkspaceId: proof.source.ownerWorkspaceId,
          },
          wakeDeps,
        );
      }
      yield* probeBoundary(
        deps,
        "AfterVerificationWakeEffectBeforeDisposition",
        row,
      );
      const advanced = yield* advanceReconciliationPhase(
        deps,
        row,
        "Pending",
        "VerificationWakeDelivered",
        yield* deps.clock.now(),
      );
      if (!advanced) return "Deferred";
      yield* probeBoundary(deps, "AfterVerificationWakeDispositionCommit", row);
      row = {
        ...row,
        phase: "VerificationWakeDelivered",
        updatedAt: yield* deps.clock.now(),
      };
    }
    if (!childPass) {
      if (row.phase !== "VerificationWakeDelivered") return "Deferred";
      const completed = yield* advanceReconciliationPhase(
        deps,
        row,
        "VerificationWakeDelivered",
        "Completed",
        yield* deps.clock.now(),
      );
      return completed ? "Completed" : "Deferred";
    }
    if (parentWorkspaceId === null) return "Deferred";
    if (row.phase === "VerificationWakeDelivered") {
      const inboxOutcome = yield* commitParentInboxPhase(
        proof,
        row,
        parentWorkspaceId,
        verificationId,
        workId,
        entryKey,
        deps,
      );
      if (inboxOutcome === "Conflict") return "Attention:InboxConflict";
      if (inboxOutcome === "Lost") return "Deferred";
      yield* probeBoundary(deps, "AfterParentInboxDispositionCommit", row);
      row = { ...row, phase: "ParentInboxCommitted" };
    }
    if (row.phase === "ParentInboxCommitted") {
      if (!(yield* inboxIsExact())) return "Attention:InboxConflict";
      yield* deliverWakeSignal(
        {
          workspaceId: parentWorkspaceId,
          reason: "InputArrived",
          detail: {
            verificationId,
            workId,
            targetWorkRevision: proof.source.workRevision,
          },
        },
        wakeDeps,
      );
      yield* probeBoundary(deps, "AfterParentWakeEffectBeforeDisposition", row);
      const advanced = yield* advanceReconciliationPhase(
        deps,
        row,
        "ParentInboxCommitted",
        "ParentWakeDelivered",
        yield* deps.clock.now(),
      );
      if (!advanced) return "Deferred";
      yield* probeBoundary(deps, "AfterParentWakeDispositionCommit", row);
      row = { ...row, phase: "ParentWakeDelivered" };
    }
    if (row.phase === "ParentWakeDelivered") {
      const completedAt = yield* deps.clock.now();
      const completed = yield* deps.tx.transact(
        Effect.gen(function* () {
          const committed = yield* deps.store.advance({
            identity: row,
            expectedPhase: "ParentWakeDelivered",
            nextPhase: "Completed",
            leaseOwner: row.leaseOwner ?? "",
            leaseGeneration: row.leaseGeneration,
            now: completedAt,
          });
          if (committed) {
            yield* probeBoundary(deps, "BeforeCompletedDispositionCommit", row);
          }
          return committed;
        }),
      );
      if (completed) {
        yield* probeBoundary(deps, "AfterCompletedDispositionCommit", row);
      }
      return completed ? "Completed" : "Deferred";
    }
    return "Deferred";
  });
