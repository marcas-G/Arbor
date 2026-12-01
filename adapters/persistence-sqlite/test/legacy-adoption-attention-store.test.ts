import {
  canonicalizeRecoveryBindingV1,
  RecoveryAttentionFactStore,
  recoveryBindingV1Digest,
  sha256Hex,
  TransactionPort,
} from "@arbor/ports";
import { Effect, Exit, Option } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabase,
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { layer } from "../src/index.js";
import { encodeToolObservationEvidence } from "../src/tool-observation-evidence-codec.js";
import {
  evidence,
  executionId,
  fence,
  input,
  makeApp,
  runStore,
  seed,
  workspaceId,
} from "./legacy-adoption-attention-store-support.js";

let currentSchemaFactory: CurrentSchemaTestDatabaseFactory | undefined;

beforeAll(async () => {
  currentSchemaFactory = await createCurrentSchemaTestDatabaseFactory({
    prefix: ".p47-ah14-store-current-schema-template-",
  });
}, 120_000);

afterAll(() => {
  currentSchemaFactory?.cleanup();
  currentSchemaFactory = undefined;
}, 120_000);

const createCurrentSchemaCase = (): CurrentSchemaTestDatabase => {
  if (currentSchemaFactory === undefined)
    throw new Error("The current-schema AH14 store template is not ready.");
  return currentSchemaFactory.create();
};

describe("/ legacy-adoption immutable failure facts", () => {
  it("writes one exact fact/event pair and exact retry preserves the first timestamp", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const first = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* RecoveryAttentionFactStore;
          if (store.recordLegacyAdoptionFailure === undefined)
            throw new Error("AH14 fact writer unavailable");
          return yield* tx.transact(store.recordLegacyAdoptionFailure(input()));
        }),
      );
      const retry = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* RecoveryAttentionFactStore;
          if (store.recordLegacyAdoptionFailure === undefined)
            throw new Error("AH14 fact writer unavailable");
          return yield* tx.transact(
            store.recordLegacyAdoptionFailure({
              ...input(),
              firstDetectedAt: "2026-10-18T00:00:00.000Z",
            }),
          );
        }),
      );
      expect(retry).toEqual(first);
      expect(first.attentionFactId).toMatch(/^att_[0-9a-f]{64}$/u);
      const db = new (await import("node:sqlite")).DatabaseSync(
        fixture.databaseFilename,
        { readOnly: true },
      );
      try {
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM legacy_adoption_attention_facts",
            )
            .get(),
        ).toEqual({ count: 1 });
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = 'LegacyAdoptionEvidenceEscalated'",
            )
            .get(),
        ).toEqual({ count: 1 });
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it.each([
    { label: "stale generations", generation: 0, expireLease: false },
    {
      label: "an expired current generation",
      generation: 1,
      expireLease: true,
    },
  ] as const)(
    "rejects %s before writing any fact or event",
    async ({ generation, expireLease }) => {
      const fixture = createCurrentSchemaCase();
      try {
        await seed(fixture.databaseFilename);
        if (expireLease) {
          await Effect.runPromise(
            Effect.scoped(
              Effect.provide(
                Effect.gen(function* () {
                  const sql = yield* SqlClient;
                  yield* sql.unsafe(
                    "UPDATE execution_leases SET expires_at = '2026-10-16T00:00:00.000Z' WHERE execution_id = ?",
                    [executionId],
                  );
                }),
                layer({ filename: fixture.databaseFilename }),
              ),
            ),
          );
        }
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.provide(
              Effect.gen(function* () {
                const tx = yield* TransactionPort;
                const store = yield* RecoveryAttentionFactStore;
                if (store.recordLegacyAdoptionFailure === undefined)
                  throw new Error("AH14 fact writer unavailable");
                return yield* tx.transact(
                  store.recordLegacyAdoptionFailure(input(generation)),
                );
              }),
              makeApp(fixture.databaseFilename),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const db = new (await import("node:sqlite")).DatabaseSync(
          fixture.databaseFilename,
          { readOnly: true },
        );
        try {
          expect(
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM legacy_adoption_attention_facts",
              )
              .get(),
          ).toEqual({ count: 0 });
          expect(
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = 'LegacyAdoptionEvidenceEscalated'",
              )
              .get(),
          ).toEqual({ count: 0 });
        } finally {
          db.close();
        }
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("keeps Attention active and writes no resolution when any exact action proof is absent", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const result = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* RecoveryAttentionFactStore;
          if (
            store.recordLegacyAdoptionFailure === undefined ||
            store.resolveLegacyAdoptionFailure === undefined ||
            store.findLegacyAdoptionResolution === undefined
          )
            throw new Error("AH14 resolution ports unavailable");
          const failure = yield* tx.transact(
            store.recordLegacyAdoptionFailure(input()),
          );
          const resolution = yield* tx.transact(
            store.resolveLegacyAdoptionFailure({
              evidence: evidence as never,
              fence: fence(),
              resolvedAt: "2026-10-18T00:00:00.000Z",
            }),
          );
          const stored = yield* tx.transact(
            store.findLegacyAdoptionResolution(failure.attentionFactId),
          );
          return { resolution, stored };
        }),
      );
      expect(Option.isNone(result.resolution)).toBe(true);
      expect(Option.isNone(result.stored)).toBe(true);
      const db = new (await import("node:sqlite")).DatabaseSync(
        fixture.databaseFilename,
        { readOnly: true },
      );
      try {
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM legacy_adoption_attention_resolution_facts",
            )
            .get(),
        ).toEqual({ count: 0 });
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = 'LegacyAdoptionEvidenceResolved'",
            )
            .get(),
        ).toEqual({ count: 0 });
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("resolves only a complete exact denial binding and writes the immutable resolution event/fact", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const args = "{}";
      const argsHash = sha256Hex(args);
      const resolutionEvidence = {
        ...evidence,
        actions: evidence.actions.map((action) => ({
          ...action,
          inputHash: argsHash,
          argumentsSha256: argsHash,
        })),
      };
      const invocationId = "tin_ah14_exact_p4";
      const binding = {
        bindingVersion: 1 as const,
        digestAlgorithm: "SHA-256" as const,
        executionId,
        invocationId,
        providerTurnId: evidence.step.providerTurnId,
        logicalStepNo: 0,
        repairAttempt: 0,
        logicalActionId: evidence.actions[0]?.logicalActionId,
        actionIndex: 0,
        callRef: evidence.actions[0]?.callRef,
        toolName: "shell",
        toolVersion: "shell-v1",
        toolDefinitionHash: "a".repeat(64),
        sideEffectSemantics: "ReadOnly" as const,
        canonicalArgumentsDigest: sha256Hex(args),
        targetResourceIdentityDigest: "c".repeat(64),
        resourceBoundaryRevision: 0,
        environmentRevision: "0",
        authoritySourceRevision: null,
        principalId: "runtime:test",
        capability: null,
        permissionGrantRevisions: [],
        workspacePolicyRevision: 0,
        projectPolicyRevision: 0,
        controlBasisDigest: "d".repeat(64),
        approvalId: null,
        approvalSubject: null,
        approvalPreConsumeRevision: null,
        approvalConsumedRevision: null,
        approvalExpiresAt: null,
        approvalTargetDigest: null,
        approvalActionDigest: null,
        approvalConsumedBy: null,
        profileId: null,
        profileVersion: null,
        profileHash: null,
        profileProtocol: null,
        effectKey: null,
      };
      const bindingJson = canonicalizeRecoveryBindingV1(binding as never);
      const bindingHash = recoveryBindingV1Digest(binding as never);
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql.unsafe(
                    `INSERT INTO tool_invocations (
                       invocation_id, execution_id, workspace_id, tool_name,
                       tool_version, side_effect_semantics, arguments_json,
                       resolved_regions_json, approval_id, effect_admission_state,
                       recovery_binding_state, recovery_binding_sha256,
                       settlement_provenance, selected_attempt_no, selected_fact_id,
                       intent_at, settled_at, settlement_kind, settlement_json,
                       result_ref
                     ) VALUES (?, ?, ?, 'shell', 'shell-v1', 'ReadOnly', ?, '[]',
                       NULL, 'NotAdmitted', 'Bound', ?, 'Ordinary', NULL, NULL,
                       't0', 't1', 'Denied',
                       '{"_tag":"Denied","projectionVersion":1,"reasonCode":"ApprovalRejected"}', NULL)`,
                    [invocationId, executionId, workspaceId, args, bindingHash],
                  );
                  yield* sql.unsafe(
                    `INSERT INTO tool_invocation_recovery_bindings (
                       invocation_id, binding_version, canonical_binding_json,
                       binding_sha256, created_at
                     ) VALUES (?, 1, ?, ?, 't0')`,
                    [invocationId, bindingJson, bindingHash],
                  );
                }),
              );
            }),
            layer({ filename: fixture.databaseFilename }),
          ),
        ),
      );
      const result = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* RecoveryAttentionFactStore;
          if (
            store.recordLegacyAdoptionFailure === undefined ||
            store.resolveLegacyAdoptionFailure === undefined
          )
            throw new Error("AH14 resolution ports unavailable");
          const failure = yield* tx.transact(
            store.recordLegacyAdoptionFailure({
              ...input(),
              evidence: resolutionEvidence as never,
            }),
          );
          const resolution = yield* tx.transact(
            store.resolveLegacyAdoptionFailure({
              evidence: resolutionEvidence as never,
              fence: fence(),
              resolvedAt: "2026-10-18T00:00:00.000Z",
            }),
          );
          const retry = yield* tx.transact(
            store.resolveLegacyAdoptionFailure({
              evidence: resolutionEvidence as never,
              fence: fence(),
              resolvedAt: "2026-10-19T00:00:00.000Z",
            }),
          );
          return { failure, resolution, retry };
        }),
      );
      expect(result.resolution._tag).toBe("Some");
      if (result.resolution._tag !== "Some")
        throw new Error("expected resolution");
      expect(result.resolution.value).toMatchObject({
        attentionFactId: result.failure.attentionFactId,
        originalEvidenceSha256: result.failure.evidenceSha256,
        resolutionCode: "DispositionProvenNotAdmitted",
      });
      expect(result.retry).toEqual(result.resolution);
      const db = new (await import("node:sqlite")).DatabaseSync(
        fixture.databaseFilename,
        { readOnly: true },
      );
      try {
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM legacy_adoption_attention_resolution_facts",
            )
            .get(),
        ).toEqual({ count: 1 });
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS count FROM domain_events WHERE event_type = 'LegacyAdoptionEvidenceResolved'",
            )
            .get(),
        ).toEqual({ count: 1 });
      } finally {
        db.close();
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("resolves an exact Applied settlement only with its same-invocation Observation", async () => {
    const fixture = createCurrentSchemaCase();
    try {
      await seed(fixture.databaseFilename);
      const args = "{}";
      const argsHash = sha256Hex(args);
      const resolutionEvidence = {
        ...evidence,
        actions: evidence.actions.map((action) => ({
          ...action,
          inputHash: argsHash,
          argumentsSha256: argsHash,
        })),
      };
      const invocationId = "tin_ah14_applied_p4";
      const binding = {
        bindingVersion: 1 as const,
        digestAlgorithm: "SHA-256" as const,
        executionId,
        invocationId,
        providerTurnId: evidence.step.providerTurnId,
        logicalStepNo: 0,
        repairAttempt: 0,
        logicalActionId: evidence.actions[0]?.logicalActionId,
        actionIndex: 0,
        callRef: evidence.actions[0]?.callRef,
        toolName: "shell",
        toolVersion: "shell-v1",
        toolDefinitionHash: "a".repeat(64),
        sideEffectSemantics: "ReadOnly" as const,
        canonicalArgumentsDigest: sha256Hex(args),
        targetResourceIdentityDigest: "c".repeat(64),
        resourceBoundaryRevision: 0,
        environmentRevision: "0",
        authoritySourceRevision: null,
        principalId: "runtime:test",
        capability: null,
        permissionGrantRevisions: [],
        workspacePolicyRevision: 0,
        projectPolicyRevision: 0,
        controlBasisDigest: "d".repeat(64),
        approvalId: null,
        approvalSubject: null,
        approvalPreConsumeRevision: null,
        approvalConsumedRevision: null,
        approvalExpiresAt: null,
        approvalTargetDigest: null,
        approvalActionDigest: null,
        approvalConsumedBy: null,
        profileId: null,
        profileVersion: null,
        profileHash: null,
        profileProtocol: null,
        effectKey: null,
      };
      const bindingJson = canonicalizeRecoveryBindingV1(binding as never);
      const bindingHash = recoveryBindingV1Digest(binding as never);
      const settlement = { _tag: "Success" as const };
      const observation = {
        _tag: "Success" as const,
        observation: { text: "legacy action result", truncated: false },
        resultRef: null,
      };
      const encoded = encodeToolObservationEvidence({
        settlement,
        observation,
        resultRef: null,
      });
      if (encoded._tag !== "Encoded")
        throw new Error("invalid Applied observation fixture");
      await Effect.runPromise(
        Effect.scoped(
          Effect.provide(
            Effect.gen(function* () {
              const sql = yield* SqlClient;
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql.unsafe(
                    `INSERT INTO tool_invocations (
                       invocation_id, execution_id, workspace_id, tool_name,
                       tool_version, side_effect_semantics, arguments_json,
                       resolved_regions_json, approval_id, effect_admission_state,
                       recovery_binding_state, recovery_binding_sha256,
                       settlement_provenance, selected_attempt_no, selected_fact_id,
                       intent_at, settled_at, settlement_kind, settlement_json,
                       result_ref
                     ) VALUES (?, ?, ?, 'shell', 'shell-v1', 'ReadOnly', ?, '[]',
                       NULL, 'NotAdmitted', 'LegacyBindingUnproven', NULL,
                       NULL, NULL, NULL, 't0', NULL, NULL, NULL, NULL)`,
                    [invocationId, executionId, workspaceId, args],
                  );
                  yield* sql.unsafe(
                    `INSERT INTO tool_invocation_recovery_bindings (
                       invocation_id, binding_version, canonical_binding_json,
                       binding_sha256, created_at
                     ) VALUES (?, 1, ?, ?, 't0')`,
                    [invocationId, bindingJson, bindingHash],
                  );
                  yield* sql.unsafe(
                    `UPDATE tool_invocations
                        SET recovery_binding_state = 'Bound', recovery_binding_sha256 = ?
                      WHERE invocation_id = ?`,
                    [bindingHash, invocationId],
                  );
                  yield* sql.unsafe(
                    `UPDATE tool_invocations SET effect_admission_state = 'MayHaveStarted'
                      WHERE invocation_id = ?`,
                    [invocationId],
                  );
                  yield* sql.unsafe(
                    `INSERT INTO tool_invocation_effect_attempts (
                       invocation_id, attempt_no, admission_state,
                       tool_definition_hash, side_effect_semantics, profile_id,
                       profile_version, profile_hash, profile_protocol, effect_key,
                       binding_sha256, admitted_at, admission_source,
                       admission_time_precision
                     ) VALUES (?, 0, 'MayHaveStarted', ?, 'ReadOnly', NULL, NULL,
                       NULL, NULL, NULL, ?, 't0', 'P39Admission',
                       'TransactionTimestamp')`,
                    [invocationId, binding.toolDefinitionHash, bindingHash],
                  );
                  yield* sql.unsafe(
                    `UPDATE tool_invocations SET
                       settled_at = 't1', settlement_kind = 'Success',
                       settlement_json = ?, result_ref = NULL,
                       settlement_provenance = 'Ordinary',
                       observation_format_version = ?, observation_json = ?,
                       observation_sha256 = ?
                     WHERE invocation_id = ?`,
                    [
                      JSON.stringify(settlement),
                      encoded.evidence.formatVersion,
                      encoded.evidence.bytes,
                      encoded.evidence.sha256,
                      invocationId,
                    ],
                  );
                }),
              );
            }),
            layer({ filename: fixture.databaseFilename }),
          ),
        ),
      );
      const result = await runStore(
        fixture.databaseFilename,
        Effect.gen(function* () {
          const tx = yield* TransactionPort;
          const store = yield* RecoveryAttentionFactStore;
          if (
            store.recordLegacyAdoptionFailure === undefined ||
            store.resolveLegacyAdoptionFailure === undefined
          )
            throw new Error("AH14 resolution ports unavailable");
          const failure = yield* tx.transact(
            store.recordLegacyAdoptionFailure({
              ...input(),
              evidence: resolutionEvidence as never,
            }),
          );
          const resolution = yield* tx.transact(
            store.resolveLegacyAdoptionFailure({
              evidence: resolutionEvidence as never,
              fence: fence(),
              resolvedAt: "2026-10-18T00:00:00.000Z",
            }),
          );
          return { failure, resolution };
        }),
      );
      expect(result.resolution._tag).toBe("Some");
      if (result.resolution._tag !== "Some")
        throw new Error("expected resolution");
      expect(result.resolution.value).toMatchObject({
        attentionFactId: result.failure.attentionFactId,
        originalEvidenceSha256: result.failure.evidenceSha256,
        resolutionCode: "DispositionProvenSettled",
      });
      expect(
        JSON.parse(result.resolution.value.actionDispositionSummaryJson),
      ).toMatchObject([
        {
          disposition: "Applied",
          logicalActionId: evidence.actions[0]?.logicalActionId,
        },
      ]);
    } finally {
      fixture.cleanup();
    }
  });
});
