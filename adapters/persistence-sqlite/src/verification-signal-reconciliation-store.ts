import type { VerificationSignalReconciliationStoreService } from "@arbor/ports";
import {
  TransactionScope,
  VerificationSignalReconciliationStore,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { persistenceCorruption } from "./repository-error.js";
import {
  type ActivationHighwaterDbRow,
  canonicalUtc,
  claimReconciliationAttentionQueue,
  type DbRow,
  type DeadLetterCandidateDbRow,
  identityArgs,
  makeReconciliationSqlHelpers,
  projectReconciliationAttentionClaim,
  recordReconciliationAttention,
  toActivationHighwaterRow,
  toDeadLetterCandidateRow,
  toRow,
} from "./verification-signal-reconciliation-sql.js";

export const VerificationSignalReconciliationStoreLive = Layer.effect(
  VerificationSignalReconciliationStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const helpers = makeReconciliationSqlHelpers(sql);
    const { run, inSerializedRead, inSerializedWrite, find } = helpers;

    return VerificationSignalReconciliationStore.of({
      listDeadLetterCandidates: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedRead(
            "list-dead-letter-candidates",
            Effect.gen(function* () {
              if (!Number.isSafeInteger(input.limit) || input.limit <= 0) {
                return yield* Effect.fail(
                  persistenceCorruption(
                    "VerificationSignalReconciliationStore",
                    "list-dead-letter-candidates",
                    "candidate batch limit must be a positive safe integer",
                  ),
                );
              }
              const rows = yield* run(
                sql.unsafe<DeadLetterCandidateDbRow>(
                  `SELECT event.event_id, event.project_id, event.sequence,
                          event.event_type, event.event_version, event.occurred_at,
                          event.aggregate_ref, event.actor,
                          event.caused_by_command_id, event.caused_by_event_id,
                          event.correlation_ref, event.payload_json,
                          dead_letter.reason
                     FROM consumer_dead_letters AS dead_letter
                     JOIN domain_events AS event
                       ON event.project_id = dead_letter.project_id
                      AND event.sequence = dead_letter.sequence
                    WHERE dead_letter.consumer_id = 'workflow-signals'
                      AND dead_letter.project_id = ?
                      AND NOT EXISTS (
                        SELECT 1 FROM verification_signal_reconciliations AS reconciliation
                         WHERE reconciliation.consumer_id = dead_letter.consumer_id
                           AND reconciliation.project_id = dead_letter.project_id
                           AND reconciliation.event_sequence = dead_letter.sequence
                           AND (
                             reconciliation.phase IN ('Completed', 'Attention')
                             OR reconciliation.lease_expires_at > ?
                           )
                      )
                      AND dead_letter.reason IN (
                        'unsupported eventVersion 2', 'malformed event payload'
                      )
                      AND event.event_type = 'VerificationConcluded'
                      AND event.event_version = 2
                    ORDER BY event.sequence LIMIT ?`,
                  [input.projectId, input.now, input.limit],
                ),
              );
              return rows.map(toDeadLetterCandidateRow);
            }),
          );
        }),
      activationHighwater: (projectId) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedRead(
            "activation-highwater",
            Effect.gen(function* () {
              const rows = yield* run(
                sql.unsafe<ActivationHighwaterDbRow>(
                  `SELECT project_id, max_event_sequence, captured_at, fact_digest
                     FROM verification_conclusion_v2_activation_highwaters
                    WHERE project_id = ?`,
                  [projectId],
                ),
              );
              const row = rows[0];
              return row === undefined ? null : toActivationHighwaterRow(row);
            }),
          );
        }),
      find: (identity) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedRead("find", find(identity));
        }),
      insertPending: (source, leaseOwner, leaseExpiresAt, now) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedWrite(
            "insert-pending",
            Effect.gen(function* () {
              const { identity } = source;
              yield* run(
                sql.unsafe(
                  `INSERT INTO verification_signal_reconciliations (
                    consumer_id, project_id, event_sequence, event_id,
                    source_command_id, verification_id, work_id, work_revision,
                    verdict, owner_workspace_id, parent_workspace_id,
                    source_digest, effect_plan_digest, phase, failure_code,
                    attention_fact_id, lease_owner, lease_generation,
                    lease_expires_at, created_at, updated_at
                  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'Pending',NULL,NULL,?,1,?,?,?)
                  ON CONFLICT(consumer_id, project_id, event_sequence) DO NOTHING`,
                  [
                    identity.consumerId,
                    identity.projectId,
                    identity.eventSequence,
                    source.eventId,
                    source.sourceCommandId,
                    source.verificationId,
                    source.workId,
                    source.workRevision,
                    source.verdict,
                    source.ownerWorkspaceId,
                    source.parentWorkspaceId,
                    source.sourceDigest,
                    source.effectPlanDigest,
                    leaseOwner,
                    leaseExpiresAt,
                    now,
                    now,
                  ],
                ),
                "insert-pending",
              );
              const stored = yield* find(identity);
              if (
                stored === null ||
                stored.eventId !== source.eventId ||
                stored.sourceCommandId !== source.sourceCommandId ||
                stored.verificationId !== source.verificationId ||
                stored.workId !== source.workId ||
                stored.workRevision !== source.workRevision ||
                stored.verdict !== source.verdict ||
                stored.ownerWorkspaceId !== source.ownerWorkspaceId ||
                stored.parentWorkspaceId !== source.parentWorkspaceId ||
                stored.sourceDigest !== source.sourceDigest ||
                stored.effectPlanDigest !== source.effectPlanDigest
              ) {
                return yield* Effect.fail(
                  persistenceCorruption(
                    "VerificationSignalReconciliationStore",
                    "insert-pending",
                    "workflow reconciliation identity is bound to a different source",
                  ),
                );
              }
              return stored;
            }),
          );
        }),
      claimBatch: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedWrite(
            "claim-batch",
            Effect.gen(function* () {
              if (
                input.leaseOwner.length === 0 ||
                !canonicalUtc(input.now) ||
                !Number.isSafeInteger(input.leaseTtlMs) ||
                input.leaseTtlMs <= 0 ||
                !Number.isSafeInteger(input.limit) ||
                input.limit <= 0
              ) {
                return yield* Effect.fail(
                  persistenceCorruption(
                    "VerificationSignalReconciliationStore",
                    "claim-batch",
                    "invalid lease or batch policy",
                  ),
                );
              }
              const expiresAt = new Date(
                Date.parse(input.now) + input.leaseTtlMs,
              ).toISOString();
              const candidates = yield* run(
                sql.unsafe<{
                  readonly project_id: string;
                  readonly event_sequence: number;
                  readonly lease_generation: number;
                }>(
                  `SELECT project_id, event_sequence, lease_generation
                     FROM verification_signal_reconciliations
                    WHERE project_id = ?
                      AND phase NOT IN ('Completed','Attention')
                      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                    ORDER BY event_sequence LIMIT ?`,
                  [input.projectId, input.now, input.limit],
                ),
              );
              for (const candidate of candidates) {
                yield* run(
                  sql.unsafe(
                    `UPDATE verification_signal_reconciliations
                        SET lease_owner = ?, lease_generation = lease_generation + 1,
                            lease_expires_at = ?, updated_at = ?
                      WHERE consumer_id = 'workflow-signals' AND project_id = ?
                        AND event_sequence = ? AND lease_generation = ?
                        AND phase NOT IN ('Completed','Attention')
                        AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
                    [
                      input.leaseOwner,
                      expiresAt,
                      input.now,
                      candidate.project_id,
                      candidate.event_sequence,
                      candidate.lease_generation,
                      input.now,
                    ],
                  ),
                );
              }
              const rows = yield* run(
                sql.unsafe<DbRow>(
                  `SELECT * FROM verification_signal_reconciliations
                    WHERE project_id = ? AND lease_owner = ? AND lease_expires_at = ?
                      AND phase NOT IN ('Completed','Attention')
                    ORDER BY event_sequence LIMIT ?`,
                  [input.projectId, input.leaseOwner, expiresAt, input.limit],
                ),
              );
              return rows.map(toRow);
            }),
          );
        }),
      claim: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedWrite(
            "claim",
            Effect.gen(function* () {
              if (
                input.leaseOwner.length === 0 ||
                !canonicalUtc(input.now) ||
                !Number.isSafeInteger(input.leaseTtlMs) ||
                input.leaseTtlMs <= 0
              ) {
                return yield* Effect.fail(
                  persistenceCorruption(
                    "VerificationSignalReconciliationStore",
                    "claim",
                    "invalid lease policy",
                  ),
                );
              }
              const expiresAt = new Date(
                Date.parse(input.now) + input.leaseTtlMs,
              ).toISOString();
              yield* run(
                sql.unsafe(
                  `UPDATE verification_signal_reconciliations
                      SET lease_owner = ?, lease_generation = lease_generation + 1,
                          lease_expires_at = ?, updated_at = ?
                    WHERE consumer_id = ? AND project_id = ? AND event_sequence = ?
                      AND phase NOT IN ('Completed','Attention')
                      AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
                    RETURNING event_sequence`,
                  [
                    input.leaseOwner,
                    expiresAt,
                    input.now,
                    ...identityArgs(input.identity),
                    input.now,
                  ],
                ),
              );
              const claimed = yield* find(input.identity);
              return claimed?.leaseOwner === input.leaseOwner &&
                claimed.leaseExpiresAt === expiresAt
                ? claimed
                : null;
            }),
          );
        }),
      advance: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* inSerializedWrite(
            "advance",
            Effect.gen(function* () {
              const allowed: Readonly<Record<string, ReadonlyArray<string>>> = {
                Pending: ["VerificationWakeDelivered"],
                VerificationWakeDelivered: [
                  "ParentInboxCommitted",
                  "Completed",
                ],
                ParentInboxCommitted: ["ParentWakeDelivered"],
                ParentWakeDelivered: ["Completed"],
              };
              if (
                !allowed[input.expectedPhase]?.includes(input.nextPhase) ||
                !canonicalUtc(input.now)
              ) {
                return yield* Effect.fail(
                  persistenceCorruption(
                    "VerificationSignalReconciliationStore",
                    "advance",
                    "illegal reconciliation phase transition or timestamp",
                  ),
                );
              }
              const rows = yield* run(
                sql.unsafe(
                  `UPDATE verification_signal_reconciliations
                      SET phase = ?,
                          lease_owner = CASE WHEN ? = 'Completed' THEN NULL ELSE lease_owner END,
                          lease_expires_at = CASE WHEN ? = 'Completed' THEN NULL ELSE lease_expires_at END,
                          updated_at = ?
                    WHERE consumer_id = ? AND project_id = ? AND event_sequence = ?
                      AND phase = ? AND lease_owner = ? AND lease_generation = ?
                      AND lease_expires_at > ?
                    RETURNING event_sequence`,
                  [
                    input.nextPhase,
                    input.nextPhase,
                    input.nextPhase,
                    input.now,
                    ...identityArgs(input.identity),
                    input.expectedPhase,
                    input.leaseOwner,
                    input.leaseGeneration,
                    input.now,
                  ],
                ),
              );
              return rows.length === 1;
            }),
          );
        }),
      recordAttention: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* recordReconciliationAttention(sql, helpers, input);
        }),
      claimAttentionQueue: (input) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* claimReconciliationAttentionQueue(sql, helpers, input);
        }),
      projectAttentionClaim: (claim, now) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          return yield* projectReconciliationAttentionClaim(
            sql,
            helpers,
            claim,
            now,
          );
        }),
    } satisfies VerificationSignalReconciliationStoreService);
  }),
);
