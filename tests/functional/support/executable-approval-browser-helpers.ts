import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import {
  archiveProductionFixtureFailure,
  writeProductionFixtureArchiveSkipped,
} from "./fixture-failure-evidence.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "./production-fixture.js";
import {
  createFunctionalProject,
  functionalId,
  makePublicClient,
  submitHumanMessage,
  waitForApproval,
  waitForPublic,
} from "./public-client.js";
import { removeFunctionalFixtureDirectory } from "./schema44-bootstrap.js";
import { createTrustedLocalV11FixtureEnvironment } from "./trusted-local-fixture.js";

export const EXECUTABLE_APPROVAL_ENTRY_KEY = /^eap:.+:\d+$/u;

export interface BrowserFixtureLifecycleState {
  fixture: ProductionFixture | undefined;
  fixtureFailureEvidence: (() => unknown) | undefined;
  preserveFixtureForFailure: boolean;
  clear: () => void;
}

export const cleanupBrowserApprovalFixture = async (
  state: BrowserFixtureLifecycleState,
  testInfo: {
    readonly title: string;
    readonly status?: string;
    readonly expectedStatus: string;
  },
): Promise<void> => {
  const currentFixture = state.fixture;
  const captureFailureEvidence = state.fixtureFailureEvidence;
  const preserveForFailure = state.preserveFixtureForFailure;
  state.clear();
  if (currentFixture === undefined) return;

  const failed = testInfo.status !== testInfo.expectedStatus;
  const beforeStop = failed ? captureFailureEvidence?.() : undefined;
  let stopError: unknown;
  try {
    await currentFixture.stop();
  } catch (error) {
    stopError = error;
  }
  const afterStop = failed ? captureFailureEvidence?.() : undefined;
  state.fixture = undefined;

  if (preserveForFailure) {
    if (failed) {
      const resultDirectory = process.env.ARBOR_TEST_RESULT_DIRECTORY;
      const evidence = {
        testName: testInfo.title,
        status: testInfo.status,
        expectedStatus: testInfo.expectedStatus,
        beforeStop,
        afterStop,
        stopError: stopError instanceof Error ? stopError.message : null,
        daemonErrors: currentFixture.daemonErrors,
        daemon: currentFixture.daemonProcessSnapshot(),
      };
      if (currentFixture.daemonsExited() && resultDirectory !== undefined) {
        try {
          const archivedDirectory = archiveProductionFixtureFailure({
            fixture: currentFixture,
            resultDirectory,
            artifactPrefix: "p38-browser-approval",
            evidence,
          });
          process.stderr.write(
            `[P38_BROWSER_FAILURE_ARTIFACT] ${JSON.stringify({ archivedDirectory })}\n`,
          );
        } catch (archiveError) {
          try {
            writeProductionFixtureArchiveSkipped({
              fixture: currentFixture,
              resultDirectory,
              evidence: {
                ...evidence,
                archiveError:
                  archiveError instanceof Error
                    ? archiveError.message
                    : String(archiveError),
              },
            });
          } catch (fallbackError) {
            process.stderr.write(
              `[P38_BROWSER_FAILURE_ARCHIVE_ERROR] ${JSON.stringify({ archiveError: String(archiveError), fallbackError: String(fallbackError), fixtureDirectory: currentFixture.directory })}\n`,
            );
          }
        }
      } else {
        process.stderr.write(
          `[P38_BROWSER_FAILURE_FIXTURE_RETAINED] ${JSON.stringify({ fixtureDirectory: currentFixture.directory, databaseFile: currentFixture.databaseFile, daemonsExited: currentFixture.daemonsExited(), resultDirectory: resultDirectory ?? null })}\n`,
        );
      }
    } else {
      removeFunctionalFixtureDirectory(currentFixture.directory);
    }
  }

  if (stopError !== undefined) {
    throw new Error("P38 browser approval fixture cleanup failed", {
      cause: stopError,
    });
  }
};

export interface BrowserDiagnosticContext {
  readonly marker: string;
  readonly secretCanary: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly executionId: string;
  readonly approvalId: string;
  readonly approvalRevision: number;
  readonly effectLog: string;
  readonly providerRoutes: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly daemonStdout: ReadonlyArray<string>;
  readonly phase?: string;
  readonly approveCommand?: Readonly<Record<string, unknown>>;
}

export const resolveBrowserStepActionKey = (approval: {
  readonly action_index: number;
  readonly logical_action_id: string;
  readonly call_ref: string;
}): {
  readonly actionIndex: number;
  readonly logicalActionId: string;
  readonly callRef: string;
} => {
  const exLogicalIdx = approval.logical_action_id.indexOf(":ex:");
  const exCallIdx = approval.call_ref.indexOf(":ex:");
  if (approval.action_index >= 1000 && exLogicalIdx > 0 && exCallIdx > 0) {
    return {
      actionIndex: Math.floor(approval.action_index / 1000) - 1,
      logicalActionId: approval.logical_action_id.slice(0, exLogicalIdx),
      callRef: approval.call_ref.slice(0, exCallIdx),
    };
  }
  return {
    actionIndex: approval.action_index,
    logicalActionId: approval.logical_action_id,
    callRef: approval.call_ref,
  };
};

export const readBrowserFailureSnapshot = (
  databaseFile: string,
  workspaceDirectory: string,
  context: BrowserDiagnosticContext,
): Record<string, unknown> => {
  let db: DatabaseSync | undefined;
  const redactCanary = (value: unknown): unknown => {
    if (typeof value === "string")
      return value.split(context.secretCanary).join("[redacted-canary]");
    if (value instanceof Uint8Array)
      return redactCanary(new TextDecoder().decode(value));
    if (Array.isArray(value)) return value.map(redactCanary);
    if (typeof value === "object" && value !== null)
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, redactCanary(entry)]),
      );
    return value;
  };
  try {
    db = new DatabaseSync(databaseFile, { readOnly: true });
    db.exec("BEGIN");
    const execution = db
      .prepare(
        `SELECT execution_id, project_id, workspace_id, session_id,
                episode_kind, episode_ref, episode_revision,
                stop_requested_at, settled_at,
                settlement_kind, settlement_json
           FROM executions WHERE execution_id = ? AND project_id = ?`,
      )
      .get(context.executionId, context.projectId) as
      | { readonly session_id: string }
      | undefined;
    const lease = db
      .prepare(
        `SELECT execution_id, worker_id, worker_incarnation_id,
                generation, expires_at, updated_at
           FROM execution_leases WHERE execution_id = ?`,
      )
      .get(context.executionId);
    const approval = db
      .prepare(
        `SELECT approval_id, route_kind, binding_proven, execution_id,
                project_id, workspace_id, state, revision, consumed_at,
                consumed_by, logical_step_no, repair_attempt, action_index,
                logical_action_id, call_ref, tool_invocation_id,
                stable_action_id AS tool_name,
                action_version AS tool_version, action_digest, expires_at
           FROM action_approvals
          WHERE approval_id = ? AND route_kind = 'Executable'`,
      )
      .get(context.approvalId);
    const actionIdentity = approval as
      | {
          readonly execution_id: string;
          readonly logical_step_no: number;
          readonly repair_attempt: number;
          readonly action_index: number;
          readonly logical_action_id: string;
          readonly tool_invocation_id: string;
          readonly call_ref: string;
        }
      | undefined;
    const steps = db
      .prepare(
        `SELECT logical_step_no, repair_attempt, provider_turn_id, state,
                revision, next_action_index, settlement_json
           FROM agent_loop_steps WHERE execution_id = ?
          ORDER BY logical_step_no, repair_attempt`,
      )
      .all(context.executionId);
    const stepActionKey =
      actionIdentity === undefined
        ? undefined
        : resolveBrowserStepActionKey(actionIdentity);
    const action =
      actionIdentity === undefined || stepActionKey === undefined
        ? undefined
        : db
            .prepare(
              `SELECT logical_step_no, repair_attempt, action_index,
                      logical_action_id, call_ref, route_kind, action_kind,
                      state, result_ref, settlement_ref, disposition_json,
                      observation_source_ref, revision
                 FROM agent_loop_step_actions
                WHERE execution_id = ? AND logical_step_no = ?
                  AND repair_attempt = ? AND action_index = ?
                  AND logical_action_id = ? AND call_ref = ?`,
            )
            .get(
              actionIdentity.execution_id,
              actionIdentity.logical_step_no,
              actionIdentity.repair_attempt,
              stepActionKey.actionIndex,
              stepActionKey.logicalActionId,
              stepActionKey.callRef,
            );
    const invocations = db
      .prepare(
        `SELECT invocation_id, tool_name, tool_version, approval_id,
                effect_admission_state, recovery_binding_state,
                recovery_binding_sha256, settled_at, settlement_kind,
                settlement_json, result_ref, observation_json
           FROM tool_invocations WHERE execution_id = ? AND approval_id = ?
          ORDER BY intent_at`,
      )
      .all(context.executionId, context.approvalId) as Array<{
      readonly invocation_id: string;
    }>;
    const recoveryBindings = db
      .prepare(
        `SELECT i.invocation_id, i.recovery_binding_state,
                i.recovery_binding_sha256, b.binding_version,
                b.canonical_binding_json, b.binding_sha256
           FROM tool_invocations i
           LEFT JOIN tool_invocation_recovery_bindings b
             ON b.invocation_id = i.invocation_id
          WHERE i.execution_id = ? AND i.approval_id = ?
          ORDER BY i.intent_at`,
      )
      .all(context.executionId, context.approvalId);
    const attempts = db
      .prepare(
        `SELECT a.invocation_id, a.attempt_no, a.admission_state,
                a.admission_source, a.admission_time_precision,
                a.binding_sha256, a.admitted_at
           FROM tool_invocation_effect_attempts a
           JOIN tool_invocations i ON i.invocation_id = a.invocation_id
          WHERE i.execution_id = ? AND i.approval_id = ?
          ORDER BY a.invocation_id, a.attempt_no`,
      )
      .all(context.executionId, context.approvalId);
    const toolResults =
      execution === undefined
        ? []
        : db
            .prepare(
              `SELECT sequence, source_kind, source_ref, payload_json
                 FROM session_entries
                WHERE session_id = ? AND item_type IN ('ToolResult', 'ControlResult')
                ORDER BY sequence`,
            )
            .all(execution.session_id)
            .flatMap((row) => {
              const entry = row as {
                readonly sequence: number;
                readonly source_kind: string;
                readonly source_ref: string;
                readonly payload_json: string;
              };
              try {
                const payload = JSON.parse(entry.payload_json) as Record<
                  string,
                  unknown
                >;
                if (
                  payload.callRef !== actionIdentity?.call_ref &&
                  payload.callRef !== stepActionKey?.callRef
                ) {
                  return [];
                }
                return [
                  {
                    sequence: entry.sequence,
                    sourceKind: entry.source_kind,
                    sourceRef: entry.source_ref,
                    callRef: payload.callRef,
                    payloadTag: payload._tag ?? null,
                  },
                ];
              } catch {
                return [];
              }
            });
    const unavailableFacts = db
      .prepare(
        `SELECT provider_id, provider_version, failure_code,
                probe_evidence_ref, attention_fact_id
           FROM sandbox_provider_unavailable_facts
          WHERE execution_id = ? ORDER BY policy_revision`,
      )
      .all(context.executionId);
    const unavailableQueue = db
      .prepare(
        `SELECT q.attention_fact_id, q.state
           FROM sandbox_provider_unavailable_attention_queue q
           JOIN sandbox_provider_unavailable_facts f
             ON f.attention_fact_id = q.attention_fact_id
            AND f.project_id = q.project_id
          WHERE f.execution_id = ? ORDER BY q.attention_fact_id`,
      )
      .all(context.executionId);
    const inbox = db
      .prepare(
        `SELECT entry_key, consumed_at
           FROM inbox_entries WHERE workspace_id = ? AND entry_key IN (?, ?)
          ORDER BY entry_key`,
      )
      .all(
        context.workspaceId,
        `eap:${context.approvalId}:${context.approvalRevision}`,
        `eap:${context.approvalId}:${context.approvalRevision + 1}`,
      );
    db.exec("COMMIT");

    const effectPath = join(workspaceDirectory, context.effectLog);
    const proofPath = join(workspaceDirectory, "proof.txt");
    const effectText = existsSync(effectPath)
      ? readFileSync(effectPath, "utf8")
      : "";
    const result = {
      publicIdentity: {
        projectId: context.projectId,
        workspaceId: context.workspaceId,
        executionId: context.executionId,
        approvalId: context.approvalId,
        approvalRevision: context.approvalRevision,
        approveCommand: context.approveCommand,
      },
      execution,
      lease,
      approval,
      steps,
      action,
      invocations,
      recoveryBindings,
      attempts,
      toolResults,
      sandboxProviderUnavailableFacts: unavailableFacts,
      sandboxProviderUnavailableQueue: unavailableQueue,
      sandboxPolicyDecisions: db
        .prepare(
          `SELECT policy_revision, policy_digest, profile_id, provider_id,
                  episode_binding_json, decision_command_id, expires_at
             FROM sandbox_policy_decisions WHERE execution_id = ?
            ORDER BY policy_revision`,
        )
        .all(context.executionId),
      inbox,
      providerRoutes: context.providerRoutes,
      providerCallCount: context.providerRoutes.length,
      phase: context.phase ?? "post-browser-approval-effect-wait",
      daemonStdoutTail: context.daemonStdout.slice(-100),
      effectFiles: {
        effectLogExists: existsSync(effectPath),
        effectLogBytes: Buffer.byteLength(effectText, "utf8"),
        effectLogLineCount: effectText
          .split(/\r?\n/u)
          .filter((line) => line.length > 0).length,
        effectLogContainsExpectedCanary: effectText.includes(
          context.secretCanary,
        ),
        proofExists: existsSync(proofPath),
      },
    };
    return redactCanary(result) as Record<string, unknown>;
  } catch (error) {
    try {
      if (db?.isTransaction) db.exec("ROLLBACK");
    } catch {
      // Preserve the snapshot failure as the reported diagnostic.
    }
    return {
      snapshotError: error instanceof Error ? error.message : String(error),
      projectId: context.projectId,
      executionId: context.executionId,
      approvalId: context.approvalId,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Keep the original diagnostic result/error primary.
    }
  }
};

export const startQueueApproval = async (
  marker: string,
  setFixture: (fixture: ProductionFixture) => void,
) => {
  const effectLog = `p38-browser-${marker}.log`;
  const command =
    process.platform === "win32"
      ? `if (Test-Path -LiteralPath 'proof.txt') { Add-Content -LiteralPath '${effectLog}' -Value '${marker}'; mv -LiteralPath 'proof.txt' -Destination 'p38-browser-${marker}.txt' }`
      : `if [ -f proof.txt ]; then printf '%s\\n' '${marker}' >> '${effectLog}' && mv proof.txt 'p38-browser-${marker}.txt'; fi`;
  const trustedLocalRuntime = createTrustedLocalV11FixtureEnvironment();
  trustedLocalRuntime.daemonEnvironment.ARBOR_TICK_INTERVAL_MS = "25";
  let shellRequested = false;
  const startedFixture = await startProductionFixture({
    admitWorkspaceDirectory: true,
    daemonEnvironment: trustedLocalRuntime.daemonEnvironment,
    setupProbe: trustedLocalRuntime.setupProbe,
    firstDaemonEntry: resolve(
      "tests/functional/support/sandbox-policy-v2-daemon-child.mjs",
    ),
    reply: (call) => {
      const tools = new Set(
        call.tools
          .map((tool) => tool.function?.name)
          .filter((name): name is string => name !== undefined),
      );
      const context = JSON.stringify(call.messages);
      if (
        tools.has("assign_work") &&
        !tools.has("claim_completion") &&
        context.includes(marker)
      ) {
        return context.includes("WorkAssigned(")
          ? { _tag: "Text", text: `Work admitted for ${marker}` }
          : {
              _tag: "ToolCall",
              name: "assign_work",
              arguments: {
                objective: `Move proof.txt for ${marker}.`,
                why: "qualify browser rejection/expiry of an Executable action",
                constraints: [],
                completionExpectation: "the exact shell action is resolved",
                verificationMission: {
                  goal: `Verify browser action ${marker}`,
                  criteria: [
                    {
                      criterionId: "no-effect",
                      requirement: `the shell effect log remains absent for ${marker}`,
                      required: true,
                    },
                  ],
                  riskRequirements: [],
                },
                reason: "P38 browser rejection/expiry qualification",
              },
            };
      }
      if (
        tools.has("dispatch_executor") &&
        tools.has("claim_completion") &&
        context.includes(marker)
      ) {
        if (shellRequested) {
          return {
            _tag: "Text",
            text: `Executable action resolved for ${marker}`,
          };
        }
        return {
          _tag: "ToolCall",
          name: "dispatch_executor",
          arguments: {
            mode: "WarmMain",
            goal: `Move proof.txt for ${marker}.`,
          },
        };
      }
      if (
        tools.has("shell") &&
        !tools.has("dispatch_executor") &&
        context.includes(marker)
      ) {
        if (shellRequested) {
          return {
            _tag: "Text",
            text: `Executable action resolved for ${marker}`,
          };
        }
        shellRequested = true;
        return {
          _tag: "ToolCall",
          name: "shell",
          arguments: {
            command,
            cwd: { mount: "workspace", path: "." },
            timeoutMs: 5_000,
          },
        };
      }
      return { _tag: "Text", text: `Waiting for ${marker}` };
    },
  });

  setFixture(startedFixture);
  const client = makePublicClient(startedFixture.baseUrl);
  const project = await createFunctionalProject(
    client,
    startedFixture.workspaceDirectory,
    `P38 browser rejection ${marker}`,
    { resourceSelection: "Profile" },
  );
  await client.command(project.projectId, "GrantPermission", {
    permissionGrantId: functionalId("pgr"),
    issuer: "user:local",
    subject: { _tag: "WorkspaceAgent", workspaceId: project.rootWorkspaceId },
    capability: "shell:exec",
    target: project.rootWorkspaceId,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  await submitHumanMessage(client, project, `完成 ${marker}。`);
  const workApproval = await waitForApproval(client, project, marker);
  await client.command(project.projectId, "ResolveControlApproval", {
    approvalId: workApproval.approvalId,
    expectedRevision: workApproval.revision,
    decision: "Approve",
    reason: "start the Work before the Executable decision",
  });
  const inbox = await waitForPublic(
    () =>
      client.view<{
        unconsumed: Array<{
          entryKey: string;
          kind: string;
          target?: {
            kind: string;
            approvalId: string;
            revision: number;
            toolName: string;
            toolVersion: string;
            executionId: string;
            targetResourceSpaceIds: ReadonlyArray<string>;
            capabilities: ReadonlyArray<string>;
            sideEffectSemantics: string;
            actionDigest: string;
            validatedArgumentsPreview: string;
            expiresAt: string;
          };
        }>;
      }>("inbox-view", { workspaceId: project.rootWorkspaceId }),
    (value) =>
      value.unconsumed.some(
        (entry) =>
          entry.kind === "Governance" &&
          EXECUTABLE_APPROVAL_ENTRY_KEY.test(entry.entryKey) &&
          entry.target?.kind === "ExecutableApproval",
      ),
    60_000,
  );
  const entry = inbox.unconsumed.find(
    (candidate) =>
      candidate.kind === "Governance" &&
      EXECUTABLE_APPROVAL_ENTRY_KEY.test(candidate.entryKey) &&
      candidate.target?.kind === "ExecutableApproval",
  );
  if (entry?.target === undefined) {
    throw new Error("P38 executable approval was absent from Queue Inbox");
  }
  return { client, project, target: entry.target, effectLog };
};

export const assertApprovedBrowserExecutionResumed = async (input: {
  readonly databaseFile: string;
  readonly workspaceDirectory: string;
  readonly diagnosticContext: BrowserDiagnosticContext;
  readonly executableTarget: {
    readonly approvalId: string;
    readonly executionId: string;
  };
  readonly daemonErrors: () => ReadonlyArray<string>;
}): Promise<void> => {
  const {
    databaseFile,
    workspaceDirectory,
    diagnosticContext: completedDiagnosticContext,
    executableTarget,
  } = input;
  const completedSnapshot = readBrowserFailureSnapshot(
    databaseFile,
    workspaceDirectory,
    completedDiagnosticContext,
  );
  const completedApproval = completedSnapshot.approval as {
    readonly approval_id: string;
    readonly execution_id: string;
    readonly logical_step_no: number;
    readonly repair_attempt: number;
    readonly action_index: number;
    readonly logical_action_id: string;
    readonly call_ref: string;
    readonly tool_invocation_id: string;
  };
  const completedSteps = completedSnapshot.steps as Array<{
    readonly logical_step_no: number;
    readonly repair_attempt: number;
    readonly provider_turn_id: string;
  }>;
  const completedStep = completedSteps.find(
    (step) =>
      step.logical_step_no === completedApproval.logical_step_no &&
      step.repair_attempt === completedApproval.repair_attempt,
  );
  expect(completedSnapshot.approval).toMatchObject({
    approval_id: executableTarget.approvalId,
    execution_id: executableTarget.executionId,
    state: "Consumed",
    consumed_by: expect.any(String),
  });
  const expectedStepAction = resolveBrowserStepActionKey(completedApproval);
  expect(completedSnapshot.action).toMatchObject({
    state: "Applied",
    logical_step_no: completedApproval.logical_step_no,
    repair_attempt: completedApproval.repair_attempt,
    action_index: expectedStepAction.actionIndex,
    logical_action_id: expectedStepAction.logicalActionId,
    call_ref: expectedStepAction.callRef,
  });
  expect(completedStep?.provider_turn_id).toMatch(/^ptn_/u);
  expect(completedSnapshot.invocations).toHaveLength(1);
  expect(completedSnapshot.invocations).toMatchObject([
    {
      invocation_id: completedApproval.tool_invocation_id,
      approval_id: executableTarget.approvalId,
      settlement_kind: "Success",
    },
  ]);
  expect(completedSnapshot.recoveryBindings).toHaveLength(1);
  const completedBindingRows = completedSnapshot.recoveryBindings as Array<{
    readonly canonical_binding_json: string | null;
    readonly binding_sha256: string | null;
    readonly recovery_binding_sha256: string | null;
  }>;
  const completedBinding = completedBindingRows[0];
  if (
    completedBinding?.canonical_binding_json === null ||
    completedBinding?.canonical_binding_json === undefined
  )
    throw new Error("P38 browser approval RecoveryBinding was absent");
  expect(JSON.parse(completedBinding.canonical_binding_json)).toMatchObject({
    executionId: executableTarget.executionId,
    invocationId: completedApproval.tool_invocation_id,
    providerTurnId: completedStep?.provider_turn_id,
    logicalStepNo: completedApproval.logical_step_no,
    repairAttempt: completedApproval.repair_attempt,
    logicalActionId: completedApproval.logical_action_id,
    actionIndex: completedApproval.action_index,
    callRef: completedApproval.call_ref,
    approvalId: executableTarget.approvalId,
  });
  expect(completedBinding.binding_sha256).toBe(
    completedBinding.recovery_binding_sha256,
  );
  expect(completedSnapshot.effectFiles).toMatchObject({
    effectLogExists: true,
    effectLogLineCount: 1,
    proofExists: false,
  });
};

export const requireEffectCount = (dir: string, log: string) =>
  readFileSync(join(dir, log), "utf8").split(/\r?\n/u).filter(Boolean).length;
