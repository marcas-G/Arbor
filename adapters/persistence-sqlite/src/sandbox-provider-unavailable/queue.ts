import { encodeExecutionEpisodeBinding, type WorkspaceId } from "@arbor/domain";
import {
  IdGenerator,
  SANDBOX_UNAVAILABLE_ATTENTION_BATCH_MAX,
  SANDBOX_UNAVAILABLE_ATTENTION_CLAIM_TTL_MS,
  SandboxProviderUnavailableAttentionQueue,
  type SandboxProviderUnavailableAttentionQueueClaim,
  type SandboxProviderUnavailableAttentionQueueService,
  type SandboxProviderUnavailableFactV1,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  persistenceCorruption,
  repositoryFailure,
} from "../repository-error.js";
import {
  canonicalUtc,
  FACT_COLUMNS,
  type FactDbRow,
  invariant,
  toFact,
} from "./codec.js";

export const makeQueueLayer = () =>
  Layer.effect(
    SandboxProviderUnavailableAttentionQueue,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const ids = yield* IdGenerator;
      const run = <A>(effect: Effect.Effect<A, SqlError>) =>
        effect.pipe(
          Effect.mapError(
            repositoryFailure(
              "SandboxProviderUnavailableStore",
              "provider-unavailable-attention-queue",
            ),
          ),
        );
      const claimBatch: SandboxProviderUnavailableAttentionQueueService["claimBatch"] =
        (input) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            if (
              !canonicalUtc(input.now) ||
              !Number.isSafeInteger(input.claimTtlMs) ||
              input.claimTtlMs !== SANDBOX_UNAVAILABLE_ATTENTION_CLAIM_TTL_MS ||
              !Number.isSafeInteger(input.limit) ||
              input.limit <= 0 ||
              input.limit > SANDBOX_UNAVAILABLE_ATTENTION_BATCH_MAX
            ) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "SandboxProviderUnavailableStore",
                  "queue-claim",
                  "claim time, TTL or batch size is invalid",
                ),
              );
            }
            const expiresAtMillis =
              Date.parse(input.now) +
              SANDBOX_UNAVAILABLE_ATTENTION_CLAIM_TTL_MS;
            if (
              !Number.isFinite(expiresAtMillis) ||
              Math.abs(expiresAtMillis) > 8.64e15
            ) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "SandboxProviderUnavailableStore",
                  "queue-claim",
                  "claim expiry exceeds the finite canonical UTC date range",
                ),
              );
            }
            const claimExpiresAt = new Date(expiresAtMillis).toISOString();
            const rows = yield* run(
              sql.unsafe<{
                readonly attention_fact_id: string;
                readonly workspace_id: string;
                readonly enqueued_at: string;
                readonly attempt_count: number;
              }>(
                `SELECT attention_fact_id, workspace_id, enqueued_at, attempt_count
                 FROM sandbox_provider_unavailable_attention_queue
                WHERE project_id = ? AND (
                      (state = 'Pending' AND enqueued_at <= ?) OR
                      (state = 'Claimed' AND claim_expires_at <= ?))
                ORDER BY enqueued_at, project_id, attention_fact_id LIMIT ?`,
                [input.projectId, input.now, input.now, input.limit],
              ),
            );
            const claims: SandboxProviderUnavailableAttentionQueueClaim[] = [];
            for (const row of rows) {
              const claimId = yield* ids.generate<string>(
                "sandbox-attention-claim",
              );
              const updated = yield* run(
                sql.unsafe<{ readonly claim_id: string }>(
                  `UPDATE sandbox_provider_unavailable_attention_queue
                    SET state = 'Claimed', claim_id = ?, claim_expires_at = ?,
                        attempt_count = attempt_count + 1
                  WHERE project_id = ? AND attention_fact_id = ?
                    AND (state = 'Pending' OR
                         (state = 'Claimed' AND claim_expires_at <= ?))
                 RETURNING claim_id`,
                  [
                    claimId,
                    claimExpiresAt,
                    input.projectId,
                    row.attention_fact_id,
                    input.now,
                  ],
                ),
              );
              if (updated.length !== 0) {
                claims.push({
                  projectId: input.projectId,
                  attentionFactId: row.attention_fact_id,
                  workspaceId: row.workspace_id as WorkspaceId,
                  claimId,
                  claimExpiresAt,
                  attemptCount: row.attempt_count + 1,
                  enqueuedAt: row.enqueued_at,
                });
              }
            }
            return claims;
          });
      const consume: SandboxProviderUnavailableAttentionQueueService["consume"] =
        (input) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const { claim } = input;
            if (!canonicalUtc(input.now)) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "SandboxProviderUnavailableStore",
                  "queue-consume",
                  "consume time is invalid",
                ),
              );
            }
            const rows = yield* run(
              sql.unsafe<{
                readonly attention_fact_id: string;
                readonly workspace_id: string;
                readonly state: string;
                readonly claim_id: string | null;
                readonly claim_expires_at: string | null;
                readonly attempt_count: number;
                readonly enqueued_at: string;
              }>(
                `SELECT attention_fact_id, workspace_id, state, claim_id,
                      claim_expires_at, attempt_count, enqueued_at
                 FROM sandbox_provider_unavailable_attention_queue
                WHERE project_id = ? AND attention_fact_id = ?`,
                [claim.projectId, claim.attentionFactId],
              ),
            );
            const queue = rows[0];
            if (
              queue === undefined ||
              queue.state !== "Claimed" ||
              queue.claim_id !== claim.claimId ||
              queue.claim_expires_at !== claim.claimExpiresAt ||
              queue.claim_expires_at <= input.now ||
              queue.workspace_id !== claim.workspaceId
            ) {
              return undefined;
            }
            const factRows = yield* run(
              sql.unsafe<FactDbRow>(
                `SELECT ${FACT_COLUMNS}
                 FROM sandbox_provider_unavailable_facts
                WHERE project_id = ? AND attention_fact_id = ?
                  AND workspace_id = ?`,
                [claim.projectId, claim.attentionFactId, claim.workspaceId],
              ),
            );
            if (factRows.length !== 1) {
              return yield* Effect.fail(
                invariant("claimed queue row has no unique P9 source fact"),
              );
            }
            let fact: SandboxProviderUnavailableFactV1;
            try {
              fact = toFact(factRows[0] as FactDbRow);
            } catch (cause) {
              return yield* Effect.fail(
                persistenceCorruption(
                  "SandboxProviderUnavailableStore",
                  "queue-consume",
                  cause instanceof TypeError
                    ? cause.message
                    : "source fact failed strict decoding",
                ),
              );
            }
            const currentRows = yield* run(
              sql.unsafe<{
                readonly workspace_id: string;
                readonly episode_json: string;
                readonly settled_at: string | null;
                readonly stop_requested_at: string | null;
                readonly policy_digest: string;
                readonly profile_id: string;
                readonly provider_id: string;
                readonly policy_revision: number;
              }>(
                `SELECT e.workspace_id, s.episode_json, e.settled_at,
                      e.stop_requested_at, d.policy_digest, d.profile_id,
                      d.provider_id, d.policy_revision
                 FROM executions e
                 JOIN agent_execution_state s ON s.execution_id = e.execution_id
                 JOIN sandbox_policy_decisions d ON d.execution_id = e.execution_id
                  AND d.workspace_id = e.workspace_id AND d.project_id = e.project_id
                  AND d.episode_binding_json = s.episode_json
                  AND d.policy_revision = (
                    SELECT MAX(d2.policy_revision) FROM sandbox_policy_decisions d2
                     WHERE d2.execution_id = e.execution_id
                       AND d2.episode_binding_json = s.episode_json
                  )
                WHERE e.execution_id = ? AND e.project_id = ?`,
                [fact.executionId, fact.projectId],
              ),
            );
            const current = currentRows[0];
            const currentStale =
              current === undefined ||
              current.policy_revision !== fact.policyRevision ||
              current.workspace_id !== fact.workspaceId ||
              current.episode_json !==
                encodeExecutionEpisodeBinding(fact.episodeBinding) ||
              current.settled_at !== null ||
              current.stop_requested_at !== null;
            if (
              !currentStale &&
              (current.policy_digest !== fact.policyDigest ||
                current.profile_id !== fact.profileId ||
                current.provider_id !== fact.providerId)
            ) {
              return yield* Effect.fail(
                invariant(
                  "current policy decision conflicts with the unavailable source fact",
                ),
              );
            }
            if (currentStale) {
              yield* run(
                sql.unsafe<{ readonly attention_fact_id: string }>(
                  `UPDATE sandbox_provider_unavailable_attention_queue
                    SET state = 'Consumed', claim_id = NULL,
                        claim_expires_at = NULL, consumed_at = ?
                  WHERE project_id = ? AND attention_fact_id = ?
                    AND state = 'Claimed' AND claim_id = ?
                 RETURNING attention_fact_id`,
                  [
                    input.now,
                    claim.projectId,
                    claim.attentionFactId,
                    claim.claimId,
                  ],
                ),
              );
              return undefined;
            }
            yield* run(
              sql.unsafe(
                `INSERT INTO sandbox_provider_unavailable_attention_rows
                 (project_id, attention_fact_id, workspace_id)
               VALUES (?,?,?) ON CONFLICT(project_id, attention_fact_id) DO NOTHING`,
                [fact.projectId, fact.attentionFactId, fact.workspaceId],
              ),
            );
            const markerRows = yield* run(
              sql.unsafe<{ readonly workspace_id: string }>(
                `SELECT workspace_id FROM sandbox_provider_unavailable_attention_rows
                WHERE project_id = ? AND attention_fact_id = ?`,
                [fact.projectId, fact.attentionFactId],
              ),
            );
            if (
              markerRows.length !== 1 ||
              markerRows[0]?.workspace_id !== fact.workspaceId
            ) {
              return yield* Effect.fail(
                invariant(
                  "sandbox attention marker binding conflicts with source fact",
                ),
              );
            }
            yield* run(
              sql.unsafe(
                `UPDATE sandbox_provider_unavailable_attention_queue
                  SET state = 'Consumed', claim_id = NULL,
                      claim_expires_at = NULL, consumed_at = ?
                WHERE project_id = ? AND attention_fact_id = ?
                  AND state = 'Claimed' AND claim_id = ?`,
                [
                  input.now,
                  claim.projectId,
                  claim.attentionFactId,
                  claim.claimId,
                ],
              ),
            );
            return fact;
          });
      const rearm: SandboxProviderUnavailableAttentionQueueService["rearm"] = (
        fact,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const sourceRows = yield* run(
            sql.unsafe<FactDbRow>(
              `SELECT ${FACT_COLUMNS}
                 FROM sandbox_provider_unavailable_facts
                WHERE project_id = ? AND attention_fact_id = ?`,
              [fact.projectId, fact.attentionFactId],
            ),
          );
          if (sourceRows.length !== 1) {
            return yield* Effect.fail(
              invariant("queue re-arm has no unique P9 source fact"),
            );
          }
          let source: SandboxProviderUnavailableFactV1;
          try {
            source = toFact(sourceRows[0] as FactDbRow);
          } catch {
            return yield* Effect.fail(
              persistenceCorruption(
                "SandboxProviderUnavailableStore",
                "queue-rearm",
                "source fact failed strict decoding",
              ),
            );
          }
          if (
            source.eventId !== fact.eventId ||
            source.projectId !== fact.projectId ||
            source.executionId !== fact.executionId ||
            source.workspaceId !== fact.workspaceId ||
            encodeExecutionEpisodeBinding(source.episodeBinding) !==
              encodeExecutionEpisodeBinding(fact.episodeBinding) ||
            source.policyRevision !== fact.policyRevision ||
            source.policyDigest !== fact.policyDigest ||
            source.profileId !== fact.profileId ||
            source.providerId !== fact.providerId ||
            source.providerVersion !== fact.providerVersion ||
            source.probeEvidenceRef !== fact.probeEvidenceRef ||
            source.failureCode !== fact.failureCode ||
            source.firstDetectedAt !== fact.firstDetectedAt
          ) {
            return yield* Effect.fail(
              invariant(
                "queue re-arm fact binding conflicts with the immutable P9 row",
              ),
            );
          }
          const rows = yield* run(
            sql.unsafe<{
              readonly workspace_id: string;
              readonly enqueued_at: string;
            }>(
              `SELECT workspace_id, enqueued_at
                 FROM sandbox_provider_unavailable_attention_queue
                WHERE project_id = ? AND attention_fact_id = ?`,
              [fact.projectId, fact.attentionFactId],
            ),
          );
          if (rows.length === 0) {
            yield* run(
              sql.unsafe(
                `INSERT INTO sandbox_provider_unavailable_attention_queue
                   (project_id, attention_fact_id, workspace_id, state,
                    claim_id, claim_expires_at, attempt_count, enqueued_at,
                    consumed_at)
                 VALUES (?,?,?,'Pending',NULL,NULL,0,?,NULL)`,
                [
                  fact.projectId,
                  fact.attentionFactId,
                  fact.workspaceId,
                  fact.firstDetectedAt,
                ],
              ),
            );
            return;
          }
          const row = rows[0];
          if (
            rows.length !== 1 ||
            row?.workspace_id !== fact.workspaceId ||
            row.enqueued_at !== fact.firstDetectedAt
          ) {
            return yield* Effect.fail(
              invariant("sandbox queue identity conflicts with source fact"),
            );
          }
          yield* run(
            sql.unsafe(
              `UPDATE sandbox_provider_unavailable_attention_queue
                  SET state = 'Pending', claim_id = NULL,
                      claim_expires_at = NULL, consumed_at = NULL
                WHERE project_id = ? AND attention_fact_id = ?`,
              [fact.projectId, fact.attentionFactId],
            ),
          );
        });
      return SandboxProviderUnavailableAttentionQueue.of({
        claimBatch,
        consume,
        rearm,
      });
    }),
  );
