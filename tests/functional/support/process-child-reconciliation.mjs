import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import {
  BUILTIN_EXECUTORS,
  SHELL_DEFINITION,
} from "../../../packages/tool-runtime/dist/index.js";

export const buildTestReconciliationConfig = ({
  role,
  databaseFile,
  gateDirectory,
  appendReconciliationSourceRecord,
  waitForGate,
}) => {
  const reconciliationMode = process.env.ARBOR_AH7_TEST_RECONCILIATION_MODE;
  if (reconciliationMode === undefined) return undefined;

  const reconciliationProfileDrift = process.env.ARBOR_AH7_TEST_PROFILE_DRIFT;
  const reconciliationProofMismatch = process.env.ARBOR_AH7_TEST_PROOF_MISMATCH;
  const reconciliationProfileHash = createHash("sha256")
    .update(
      reconciliationProfileDrift === "hash"
        ? "arbor-ah7-test-reconciliation-profile-v2"
        : "arbor-ah7-test-reconciliation-profile-v1",
    )
    .digest("hex");

  if (
    reconciliationMode !== "NotOccurred" &&
    reconciliationMode !== "Occurred" &&
    reconciliationMode !== "StillUnknown"
  ) {
    throw new Error(
      `unsupported AH7 test reconciliation mode: ${reconciliationMode}`,
    );
  }
  if (
    reconciliationProofMismatch !== undefined &&
    reconciliationProofMismatch !== "attemptNo" &&
    reconciliationProofMismatch !== "visibilityScopeSha256"
  ) {
    throw new Error(
      `unsupported AH7 test reconciliation proof mismatch: ${reconciliationProofMismatch}`,
    );
  }
  // The isolated test child replaces the production shell definition with a
  // synthetic, version/hash-bound Reconcilable descriptor. Ordinary daemon
  // composition continues to expose shell@3 as NonIdempotent.
  SHELL_DEFINITION.hash = "shell-v3-ah7-test-reconciliation";
  SHELL_DEFINITION.sideEffectSemantics = "Reconcilable";
  const db = new DatabaseSync(databaseFile, { timeout: 15_000 });
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS ah7_test_external_effects (
      effect_key TEXT PRIMARY KEY,
      result_ref TEXT,
      recorded_at TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS ah7_test_reconciliation_controls (
      invocation_id TEXT PRIMARY KEY,
      resource_boundary_changed_at TEXT NOT NULL
    )`);
  } finally {
    db.close();
  }

  const profile = {
    toolName: "shell",
    toolVersion: SHELL_DEFINITION.version,
    toolDefinitionHash: SHELL_DEFINITION.hash,
    profileId: "ah7-test-external-ledger",
    profileVersion: reconciliationProfileDrift === "version" ? "2" : "1",
    profileHash: reconciliationProfileHash,
    profileProtocol: "ah7-test-ledger-v1",
    effectKey: ({ invocationId }) =>
      reconciliationProfileDrift === "effect-key"
        ? `ah7-test-v2:${invocationId}`
        : `ah7-test:${invocationId}`,
    reconstructOccurred: ({ bytes, settlement }) => ({
      settlement,
      observation: {
        text: new TextDecoder().decode(bytes),
        truncated: false,
      },
    }),
  };
  const effectKey = (invocationId) => `ah7-test:${invocationId}`;
  const proofForRequest = (request, evidenceArtifact) => {
    const proof = {
      invocationId: request.invocationId,
      attemptNo: request.attemptNo,
      bindingSha256: request.bindingSha256,
      profileHash: request.profileHash,
      effectKey: request.effectKey,
      sourceRevision: "test-ledger-v1",
      sourceWatermark: "test-ledger-final-watermark",
      observedAt: new Date().toISOString(),
      visibilityScopeSha256: request.visibilityScopeSha256,
      evidenceRef: evidenceArtifact.artifact_id,
      evidenceSha256: evidenceArtifact.content_hash,
      finality: {
        _tag: "ExternallyFenced",
        confirmationRef: "test-ledger-no-effect-fence",
        confirmedAt: new Date().toISOString(),
      },
    };
    if (reconciliationProofMismatch === "attemptNo") {
      return { ...proof, attemptNo: request.attemptNo === 0 ? 1 : 0 };
    }
    if (reconciliationProofMismatch === "visibilityScopeSha256") {
      return {
        ...proof,
        visibilityScopeSha256: `${request.visibilityScopeSha256.slice(0, -1)}${request.visibilityScopeSha256.endsWith("0") ? "1" : "0"}`,
      };
    }
    return proof;
  };
  const testReconciliationPort = {
    reconcile: (request) => {
      let stage = "open-source-database";
      return Effect.tryPromise({
        try: async () => {
          const source = new DatabaseSync(databaseFile, { timeout: 15_000 });
          try {
            stage = "read-source-state-and-prepare-result";
            source.exec(`CREATE TABLE IF NOT EXISTS ah7_test_reconciliation_calls (
            call_no INTEGER PRIMARY KEY AUTOINCREMENT,
            invocation_id TEXT NOT NULL,
            attempt_no INTEGER NOT NULL,
            role TEXT NOT NULL,
            observed_effect INTEGER NOT NULL,
            returned_at TEXT
          )`);
            const effect = source
              .prepare(
                "SELECT result_ref FROM ah7_test_external_effects WHERE effect_key = ?",
              )
              .get(effectKey(request.invocationId));
            const evidence = source
              .prepare(
                "SELECT artifact_id, content_hash FROM artifacts WHERE kind = 'tool-result:read' ORDER BY created_at, artifact_id",
              )
              .all();
            const evidenceArtifact = evidence[0];
            const observedEffect = effect === undefined ? 0 : 1;
            const call = source
              .prepare(
                `INSERT INTO ah7_test_reconciliation_calls
                 (invocation_id, attempt_no, role, observed_effect)
               VALUES (?, ?, ?, ?)`,
              )
              .run(
                request.invocationId,
                request.attemptNo,
                role,
                observedEffect,
              );
            stage = "wait-for-source-gate";
            const callNo = Number(call.lastInsertRowid);
            const event = {
              boundary: "AH7ReconciliationSourceIO",
              invocationId: request.invocationId,
              attemptNo: request.attemptNo,
              role,
              callNo,
              observedEffect,
            };
            const notOccurredResult =
              reconciliationMode === "NotOccurred" &&
              effect === undefined &&
              evidenceArtifact !== undefined
                ? {
                    _tag: "NotOccurred",
                    proof: proofForRequest(request, evidenceArtifact),
                  }
                : undefined;
            const recordSourceReturn = () => {
              stage = "append-source-return-side-channel";
              const returnedAt = new Date().toISOString();
              const gatePath = join(
                gateDirectory,
                `${role}-reconciliation-io.release`,
              );
              const sourceReturnRecord = {
                kind: "returned",
                pid: process.pid,
                role,
                callNo,
                invocationId: request.invocationId,
                attemptNo: request.attemptNo,
                observedEffect,
                timestamp: returnedAt,
                gatePath,
              };
              try {
                appendReconciliationSourceRecord(sourceReturnRecord);
              } catch (cause) {
                try {
                  process.stderr.write(
                    `AH7 source-return side-channel append failed: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`,
                  );
                } catch {
                  // Preserve the source-return append failure.
                }
                try {
                  appendReconciliationSourceRecord({
                    kind: "error",
                    pid: process.pid,
                    role,
                    callNo,
                    invocationId: request.invocationId,
                    attemptNo: request.attemptNo,
                    observedEffect,
                    stage: "append-source-return-side-channel",
                    error:
                      cause instanceof Error ? cause.message : String(cause),
                    gatePath,
                    timestamp: new Date().toISOString(),
                  });
                } catch {
                  // Preserve the original side-channel write failure.
                }
                throw cause;
              }
              setImmediate(() => {
                let returnedAtDb;
                try {
                  returnedAtDb = new DatabaseSync(databaseFile, {
                    timeout: 15_000,
                  });
                  returnedAtDb
                    .prepare(
                      "UPDATE ah7_test_reconciliation_calls SET returned_at = ? WHERE call_no = ?",
                    )
                    .run(returnedAt, callNo);
                } catch (cause) {
                  try {
                    appendReconciliationSourceRecord({
                      kind: "error",
                      pid: process.pid,
                      role,
                      callNo,
                      invocationId: request.invocationId,
                      attemptNo: request.attemptNo,
                      observedEffect,
                      stage: "best-effort-returned-at-update",
                      error:
                        cause instanceof Error ? cause.message : String(cause),
                      gatePath,
                      timestamp: new Date().toISOString(),
                    });
                  } catch {
                    // The test adapter must not delay its already-recorded result.
                  }
                } finally {
                  returnedAtDb?.close();
                }
              });
            };
            if (
              process.env.ARBOR_AH7_TEST_TRACE_RECONCILIATION_IO === "1" ||
              process.env.ARBOR_AH7_TEST_PAUSE_RECONCILIATION_IO === "1"
            ) {
              process.stdout.write(
                `${JSON.stringify({ tag: "AH_PROBE", ...event })}\n`,
              );
            }
            if (process.env.ARBOR_AH7_TEST_PAUSE_RECONCILIATION_IO === "1") {
              writeFileSync(
                join(gateDirectory, `${role}-reconciliation-io.started`),
                JSON.stringify(event),
              );
              await waitForGate("reconciliation-io", event);
            }
            const reconciliationDrift =
              process.env.ARBOR_AH7_TEST_DRIFT_ON_RECONCILE;
            const hasPostGateMutation =
              process.env.ARBOR_AH7_TEST_RESOURCE_CHANGE_ON_RECONCILE === "1" ||
              ["authority", "approval", "stop"].includes(reconciliationDrift);
            if (notOccurredResult !== undefined && !hasPostGateMutation) {
              stage = "append-source-return-side-channel";
              recordSourceReturn();
              return notOccurredResult;
            }
            stage = "apply-post-gate-reconciliation-mutation";
            if (
              process.env.ARBOR_AH7_TEST_RESOURCE_CHANGE_ON_RECONCILE === "1"
            ) {
              const changed = source
                .prepare(
                  "SELECT 1 FROM ah7_test_reconciliation_controls WHERE invocation_id = ?",
                )
                .get(request.invocationId);
              if (changed === undefined) {
                const invocation = source
                  .prepare(
                    "SELECT workspace_id FROM tool_invocations WHERE invocation_id = ?",
                  )
                  .get(request.invocationId);
                if (invocation === undefined) {
                  throw new Error(
                    "AH7 test profile could not read invocation Workspace",
                  );
                }
                const workspace = source
                  .prepare(
                    "SELECT resource_boundary FROM workspaces WHERE workspace_id = ?",
                  )
                  .get(invocation?.workspace_id);
                if (workspace === undefined) {
                  throw new Error(
                    "AH7 test profile could not read Workspace boundary",
                  );
                }
                const boundary = JSON.parse(workspace.resource_boundary);
                const addresses = Array.isArray(boundary.addresses)
                  ? boundary.addresses
                  : [];
                const firstAddress = addresses[0];
                if (
                  typeof firstAddress !== "object" ||
                  firstAddress === null ||
                  typeof firstAddress.path !== "string"
                ) {
                  throw new Error(
                    "AH7 test profile Workspace boundary is malformed",
                  );
                }
                firstAddress.path = `${firstAddress.path}.changed-during-reconcile`;
                source
                  .prepare(
                    "UPDATE workspaces SET resource_boundary = ? WHERE workspace_id = ?",
                  )
                  .run(JSON.stringify(boundary), invocation.workspace_id);
                source
                  .prepare(
                    "INSERT INTO ah7_test_reconciliation_controls (invocation_id, resource_boundary_changed_at) VALUES (?,?)",
                  )
                  .run(request.invocationId, new Date().toISOString());
              }
            }
            if (
              reconciliationMode === "NotOccurred" &&
              ["authority", "approval", "stop"].includes(reconciliationDrift)
            ) {
              const changed = source
                .prepare(
                  "SELECT 1 FROM ah7_test_reconciliation_controls WHERE invocation_id = ?",
                )
                .get(request.invocationId);
              if (changed === undefined) {
                const invocation = source
                  .prepare(
                    `SELECT i.execution_id, w.project_id
                     FROM tool_invocations i
                     JOIN workspaces w ON w.workspace_id = i.workspace_id
                    WHERE i.invocation_id = ?`,
                  )
                  .get(request.invocationId);
                if (invocation === undefined) {
                  throw new Error(
                    "AH7 test profile could not resolve drift target",
                  );
                }
                if (reconciliationDrift === "authority") {
                  source
                    .prepare(
                      "UPDATE permission_grants SET state = 'Revoked' WHERE project_id = ? AND state = 'Active'",
                    )
                    .run(invocation.project_id);
                } else if (reconciliationDrift === "approval") {
                  source
                    .prepare(
                      "UPDATE action_approvals SET expires_at = '2000-01-01T00:00:00.000Z' WHERE tool_invocation_id = ? AND route_kind = 'Executable' AND state = 'Consumed'",
                    )
                    .run(request.invocationId);
                } else {
                  source
                    .prepare(
                      "UPDATE executions SET stop_requested_at = ? WHERE execution_id = ? AND stop_requested_at IS NULL AND settled_at IS NULL",
                    )
                    .run(new Date().toISOString(), invocation.execution_id);
                }
                source
                  .prepare(
                    "INSERT INTO ah7_test_reconciliation_controls (invocation_id, resource_boundary_changed_at) VALUES (?,?)",
                  )
                  .run(request.invocationId, new Date().toISOString());
              }
            }
            if (hasPostGateMutation) {
              stage = "prepare-reconciliation-result";
            }
            if (reconciliationMode === "StillUnknown") {
              recordSourceReturn();
              return {
                _tag: "StillUnknown",
                reasonCode: "AttemptNotFinal",
                evidenceRef: null,
              };
            }
            if (reconciliationMode === "Occurred" && effect?.result_ref) {
              if (evidenceArtifact === undefined) {
                recordSourceReturn();
                return {
                  _tag: "StillUnknown",
                  reasonCode: "ResultEvidenceUnavailable",
                  evidenceRef: null,
                };
              }
              recordSourceReturn();
              return {
                _tag: "Occurred",
                proof: {
                  invocationId: request.invocationId,
                  attemptNo: request.attemptNo,
                  bindingSha256: request.bindingSha256,
                  profileHash: request.profileHash,
                  effectKey: request.effectKey,
                  sourceRevision: "test-ledger-v1",
                  sourceWatermark: "test-ledger-final-watermark",
                  observedAt: new Date().toISOString(),
                  visibilityScopeSha256: request.visibilityScopeSha256,
                  evidenceRef: evidenceArtifact.artifact_id,
                  evidenceSha256: evidenceArtifact.content_hash,
                  finality: {
                    _tag: "FinalityHorizonElapsed",
                    horizon: "test-ledger-terminal-watermark",
                    elapsedAt: new Date().toISOString(),
                  },
                },
                settlement: "Success",
                resultRef: effect.result_ref,
              };
            }
            if (
              reconciliationMode === "NotOccurred" &&
              effect === undefined &&
              evidenceArtifact !== undefined
            ) {
              const result = notOccurredResult;
              if (result === undefined) {
                throw new Error(
                  "AH7 NotOccurred result was not prepared before source return",
                );
              }
              recordSourceReturn();
              return result;
            }
            recordSourceReturn();
            return {
              _tag: "StillUnknown",
              reasonCode: "AttemptNotFinal",
              evidenceRef: null,
            };
          } finally {
            source.close();
          }
        },
        catch: (cause) => {
          try {
            process.stderr.write(
              `AH7 reconciliation adapter failed at ${stage}: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`,
            );
          } catch {
            // Preserve the original adapter failure.
          }
          try {
            appendReconciliationSourceRecord({
              kind: "error",
              pid: process.pid,
              role,
              invocationId: request.invocationId,
              attemptNo: request.attemptNo,
              stage,
              error: cause instanceof Error ? cause.message : String(cause),
              gatePath: join(
                gateDirectory,
                `${role}-reconciliation-io.release`,
              ),
              timestamp: new Date().toISOString(),
            });
          } catch {
            // Preserve the original adapter failure if diagnostics also fail.
          }
          return { _tag: "ToolReconciliationError", cause };
        },
      });
    },
  };
  const shell = BUILTIN_EXECUTORS.find((executor) => executor.name === "shell");
  if (shell === undefined)
    throw new Error("AH7 test shell executor unavailable");
  const testShell = {
    ...shell,
    execute: (input) =>
      shell.execute(input).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (outcome.settlement._tag !== "Success") return;
            const source = new DatabaseSync(databaseFile, { timeout: 15_000 });
            try {
              const artifacts = source
                .prepare(
                  "SELECT artifact_id FROM artifacts WHERE kind = 'tool-result:read' ORDER BY created_at, artifact_id",
                )
                .all();
              const resultRef =
                artifacts[1]?.artifact_id ?? artifacts[0]?.artifact_id ?? null;
              source
                .prepare(
                  `INSERT INTO ah7_test_external_effects (effect_key, result_ref, recorded_at)
                   VALUES (?, ?, ?) ON CONFLICT(effect_key) DO NOTHING`,
                )
                .run(
                  effectKey(input.intent.invocationId),
                  resultRef,
                  new Date().toISOString(),
                );
            } finally {
              source.close();
            }
          }),
        ),
      ),
  };
  return {
    profiles: [profile],
    port: testReconciliationPort,
    executors: BUILTIN_EXECUTORS.map((executor) =>
      executor.name === "shell" ? testShell : executor,
    ),
  };
};
