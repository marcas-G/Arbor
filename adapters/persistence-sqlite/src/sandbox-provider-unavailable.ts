import {
  type EventId,
  type ExecutionId,
  encodeExecutionEpisodeBinding,
} from "@arbor/domain";
import {
  DomainEventJournal,
  IdGenerator,
  type SandboxProviderUnavailableFactV1,
  SandboxProviderUnavailableStore,
  type SandboxProviderUnavailableStoreError,
  type SandboxProviderUnavailableStoreService,
  TransactionScope,
} from "@arbor/ports";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import {
  persistenceCorruption,
  repositoryFailure,
} from "./repository-error.js";
import {
  canonicalUtc,
  digestPattern,
  FACT_COLUMNS,
  type FactDbRow,
  invariant,
  profiles,
  rowMatchesInput,
  sandboxProviderUnavailableFactIdV1,
  toFact,
  validFailureCode,
} from "./sandbox-provider-unavailable/codec.js";
import { makeQueueLayer } from "./sandbox-provider-unavailable/queue.js";

export { sandboxProviderUnavailableFactIdV1 } from "./sandbox-provider-unavailable/codec.js";

const makeFactLayer = () =>
  Layer.effect(
    SandboxProviderUnavailableStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const journal = yield* DomainEventJournal;
      const ids = yield* IdGenerator;
      const run = <A>(effect: Effect.Effect<A, SqlError>) =>
        effect.pipe(
          Effect.mapError(
            repositoryFailure(
              "SandboxProviderUnavailableStore",
              "provider-unavailable-fact",
            ),
          ),
        );
      const readByTuple = (executionId: ExecutionId, policyRevision: number) =>
        run(
          sql.unsafe<FactDbRow>(
            `SELECT ${FACT_COLUMNS}
               FROM sandbox_provider_unavailable_facts
              WHERE execution_id = ? AND policy_revision = ?`,
            [executionId, policyRevision],
          ),
        );
      const readByEvent = (eventId: EventId) =>
        run(
          sql.unsafe<FactDbRow>(
            `SELECT ${FACT_COLUMNS}
               FROM sandbox_provider_unavailable_facts WHERE event_id = ?`,
            [eventId],
          ),
        );
      const decodeRows = (rows: ReadonlyArray<FactDbRow>, operation: string) =>
        Effect.try({
          try: () => rows.map(toFact),
          catch: (cause) =>
            persistenceCorruption(
              "SandboxProviderUnavailableStore",
              operation,
              cause instanceof TypeError
                ? cause.message
                : "persisted sandbox provider unavailable fact failed strict decoding",
            ),
        });
      const assertFence = (input: {
        readonly executionId: ExecutionId;
        readonly workerId: string;
        readonly workerIncarnationId: string;
        readonly fencingGeneration: number;
        readonly now: string;
      }) =>
        Effect.gen(function* () {
          const rows = yield* run(
            sql.unsafe<{ readonly ok: number }>(
              `SELECT 1 AS ok
                 FROM executions AS e
                 JOIN execution_leases AS l ON l.execution_id = e.execution_id
                WHERE e.execution_id = ? AND e.settled_at IS NULL
                  AND e.stop_requested_at IS NULL
                  AND l.worker_id = ? AND l.worker_incarnation_id = ?
                  AND l.generation = ? AND l.expires_at > ?`,
              [
                input.executionId,
                input.workerId,
                input.workerIncarnationId,
                input.fencingGeneration,
                input.now,
              ],
            ),
          );
          if (rows.length !== 1) {
            return yield* Effect.fail<SandboxProviderUnavailableStoreError>({
              _tag: "LeaseFencingRejected",
              executionId: input.executionId,
              generation: input.fencingGeneration,
            });
          }
        });

      const record: SandboxProviderUnavailableStoreService["record"] = (
        input,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const { outcome, fence, firstDetectedAt } = input;
          if (
            outcome.executionId !== fence.executionId ||
            !Number.isSafeInteger(outcome.policyRevision) ||
            outcome.policyRevision < 1 ||
            !digestPattern.test(outcome.policyDigest) ||
            !profiles.includes(outcome.profileId) ||
            outcome.providerId.trim() !== outcome.providerId ||
            outcome.providerId.length === 0 ||
            outcome.providerVersion.trim() !== outcome.providerVersion ||
            outcome.providerVersion.length === 0 ||
            (outcome.probeEvidenceRef !== null &&
              (outcome.probeEvidenceRef.trim() !== outcome.probeEvidenceRef ||
                outcome.probeEvidenceRef.length === 0)) ||
            !validFailureCode(outcome.failureCode) ||
            !canonicalUtc(firstDetectedAt)
          ) {
            return yield* Effect.fail(
              invariant("sandbox outcome input is malformed"),
            );
          }
          yield* assertFence({ ...fence, now: firstDetectedAt });
          const episodeJson = encodeExecutionEpisodeBinding(
            outcome.episodeBinding,
          );
          const sourceRows = yield* run(
            sql.unsafe<{
              readonly project_id: string;
              readonly workspace_id: string;
              readonly episode_binding_json: string;
              readonly policy_digest: string;
              readonly profile_id: string;
              readonly provider_id: string;
              readonly policy_revision: number;
            }>(
              `SELECT e.project_id, e.workspace_id, s.episode_json AS episode_binding_json,
                      d.policy_digest, d.profile_id, d.provider_id, d.policy_revision
                 FROM executions e
                 JOIN agent_execution_state s ON s.execution_id = e.execution_id
                 JOIN sandbox_policy_decisions d ON d.execution_id = e.execution_id
                  AND d.project_id = e.project_id AND d.workspace_id = e.workspace_id
                  AND d.episode_binding_json = s.episode_json
                WHERE e.execution_id = ? AND e.settled_at IS NULL
                  AND e.stop_requested_at IS NULL AND d.policy_revision = ?`,
              [outcome.executionId, outcome.policyRevision],
            ),
          );
          if (
            sourceRows.length !== 1 ||
            sourceRows[0]?.project_id !== outcome.projectId ||
            sourceRows[0]?.workspace_id !== outcome.workspaceId ||
            sourceRows[0]?.episode_binding_json !== episodeJson ||
            sourceRows[0]?.policy_digest !== outcome.policyDigest ||
            sourceRows[0]?.profile_id !== outcome.profileId ||
            sourceRows[0]?.provider_id !== outcome.providerId
          ) {
            return yield* Effect.fail(
              invariant(
                "provider outcome does not match the exact active policy decision",
              ),
            );
          }
          const appendWithIds = journal.appendWithIds;
          if (appendWithIds === undefined) {
            return yield* Effect.fail(
              persistenceCorruption(
                "SandboxProviderUnavailableStore",
                "provider-unavailable-fact",
                "domain journal cannot persist the reserved wake-event identity",
              ),
            );
          }
          const existingRows = yield* readByTuple(
            outcome.executionId,
            outcome.policyRevision,
          );
          const existingRow = existingRows[0];
          if (existingRow !== undefined) {
            const [fact] = yield* decodeRows([existingRow], "record-read");
            if (fact === undefined || !rowMatchesInput(fact, input)) {
              return yield* Effect.fail(
                invariant(
                  "non-identical provider unavailable retry conflicts with the immutable fact",
                ),
              );
            }
            return fact;
          }

          const attentionFactId = sandboxProviderUnavailableFactIdV1(
            outcome.executionId,
            outcome.policyRevision,
          );
          const eventId = yield* ids.generate<EventId>("Event");
          yield* run(
            sql.unsafe(
              `INSERT INTO sandbox_provider_unavailable_facts (
                 attention_fact_id, event_id, project_id, execution_id,
                 workspace_id, episode_binding_json, policy_revision,
                 policy_digest, profile_id, provider_id, provider_version,
                 probe_evidence_ref, failure_code, first_detected_at
               ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              [
                attentionFactId,
                eventId,
                outcome.projectId,
                outcome.executionId,
                outcome.workspaceId,
                episodeJson,
                outcome.policyRevision,
                outcome.policyDigest,
                outcome.profileId,
                outcome.providerId,
                outcome.providerVersion,
                outcome.probeEvidenceRef,
                outcome.failureCode,
                firstDetectedAt,
              ],
            ),
          );
          yield* run(
            sql.unsafe(
              `INSERT INTO sandbox_provider_unavailable_attention_queue (
                 project_id, attention_fact_id, workspace_id, state,
                 claim_id, claim_expires_at, attempt_count, enqueued_at,
                 consumed_at
               ) VALUES (?,?,?,'Pending',NULL,NULL,0,?,NULL)`,
              [
                outcome.projectId,
                attentionFactId,
                outcome.workspaceId,
                firstDetectedAt,
              ],
            ),
          );
          yield* appendWithIds([
            {
              eventId,
              draft: {
                projectId: outcome.projectId,
                eventType: "SandboxProviderUnavailable",
                eventVersion: 1,
                occurredAt: firstDetectedAt,
                aggregateRef: outcome.executionId,
                actor: "system:recovery" as never,
                correlationRef: attentionFactId,
                payload: {
                  attentionFactId,
                  executionId: outcome.executionId,
                  workspaceId: outcome.workspaceId,
                  policyRevision: outcome.policyRevision,
                },
              },
            },
          ]);
          return {
            attentionFactId,
            eventId,
            projectId: outcome.projectId,
            executionId: outcome.executionId,
            workspaceId: outcome.workspaceId,
            episodeBinding: outcome.episodeBinding,
            policyRevision: outcome.policyRevision,
            policyDigest: outcome.policyDigest,
            profileId: outcome.profileId,
            providerId: outcome.providerId,
            providerVersion: outcome.providerVersion,
            probeEvidenceRef: outcome.probeEvidenceRef,
            failureCode: outcome.failureCode,
            firstDetectedAt,
          } satisfies SandboxProviderUnavailableFactV1;
        });

      const findByExecutionAndRevision: SandboxProviderUnavailableStoreService["findByExecutionAndRevision"] =
        (executionId, policyRevision) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* readByTuple(executionId, policyRevision);
            const decoded = yield* decodeRows(
              rows,
              "find-by-execution-revision",
            );
            return decoded[0];
          });
      const findByEventId: SandboxProviderUnavailableStoreService["findByEventId"] =
        (eventId) =>
          Effect.gen(function* () {
            yield* TransactionScope;
            const rows = yield* readByEvent(eventId);
            const decoded = yield* decodeRows(rows, "find-by-event-id");
            return decoded[0];
          });
      const list: SandboxProviderUnavailableStoreService["list"] = (
        projectId,
      ) =>
        Effect.gen(function* () {
          yield* TransactionScope;
          const rows = yield* run(
            sql.unsafe<FactDbRow>(
              `SELECT ${FACT_COLUMNS} FROM sandbox_provider_unavailable_facts
                WHERE project_id = ? ORDER BY first_detected_at, attention_fact_id`,
              [projectId],
            ),
          );
          return yield* decodeRows(rows, "list");
        });

      return SandboxProviderUnavailableStore.of({
        record,
        findByExecutionAndRevision,
        findByEventId,
        list,
      });
    }),
  );

export const SandboxProviderUnavailableStoreLive = makeFactLayer();
export const SandboxProviderUnavailableAttentionQueueLive = makeQueueLayer();
