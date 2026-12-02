import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import {
  main,
  runDaemonForever,
} from "../../../apps/single-workspace/dist/main.js";
import {
  makeProjectResourceProfilePort,
  projectResourceProfilesFromEnvironment,
} from "../../../apps/single-workspace/dist/settings/project-resource-profiles.js";
import { Principal, parse } from "../../../packages/domain/dist/index.js";
import {
  createAh19StartupDiagnosticProbe,
  createFunctionalDaemonListenReporter,
} from "./functional-daemon-lifecycle.mjs";
import { functionalTestMain } from "./functional-test-composition.mjs";
import { buildTestReconciliationConfig } from "./process-child-reconciliation.mjs";

const role = process.env.ARBOR_AH10_ROLE;
const reconciliationMode = process.env.ARBOR_AH7_TEST_RECONCILIATION_MODE;
if (role !== "old" && role !== "new") {
  throw new Error("AH10 test child needs role=old|new");
}
const databaseFile = process.env.ARBOR_DB;
if (databaseFile === undefined)
  throw new Error("AH10 test child needs ARBOR_DB");
const onWebTransportListening = createFunctionalDaemonListenReporter();
const startupDiagnosticProbe = createAh19StartupDiagnosticProbe(
  process.env.ARBOR_AH19_STARTUP_TRACE === "1",
);
const sandboxAuthoritySourceFile =
  process.env.ARBOR_SANDBOX_AUTHORITY_SOURCE_FILE;
const trustedHostConfigurationSource =
  sandboxAuthoritySourceFile === undefined
    ? undefined
    : {
        readVerifiedSandboxAuthorityBundle: () =>
          Effect.sync(() => {
            const pair = JSON.parse(
              readFileSync(sandboxAuthoritySourceFile, "utf8"),
            );
            return {
              sourceIdentity: pair.sourceIdentity,
              canonicalJson: pair.bundleCanonicalJson,
            };
          }),
        readSandboxAuthorityHighWater: () =>
          Effect.sync(
            () =>
              JSON.parse(readFileSync(sandboxAuthoritySourceFile, "utf8"))
                .highWaterCanonicalJson,
          ),
        commitSandboxAuthorityHighWater: () => Effect.succeed(false),
        appendSandboxAuthorityAudit: (canonicalJson) =>
          Effect.sync(() => {
            appendFileSync(
              `${sandboxAuthoritySourceFile}.audit`,
              `${canonicalJson}\n`,
              { encoding: "utf8", mode: 0o600 },
            );
            return true;
          }),
      };
const governance = {
  authenticatedHumans: [
    parse(Principal)("user:local"),
    parse(Principal)("user:operator"),
  ],
  directParentOf: [],
};
const projectResourceProfiles = makeProjectResourceProfilePort(
  projectResourceProfilesFromEnvironment(),
);
const gateDirectory = join(dirname(databaseFile), "ah10-gates");
const reconciliationSourceReturnsFile = join(
  gateDirectory,
  "reconciliation-source-returns.jsonl",
);

const appendReconciliationSourceRecord = (record) => {
  mkdirSync(gateDirectory, { recursive: true });
  appendFileSync(
    reconciliationSourceReturnsFile,
    `${JSON.stringify(record)}\n`,
    { encoding: "utf8" },
  );
};
const recoveryProbeEvents = new Set();
const waitForGate = async (name, event) => {
  const gatePath = join(gateDirectory, `${role}-${name}.release`);
  const deadline = Date.now() + 120_000;
  while (!existsSync(gatePath)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `AH10 gate timed out: role=${role}, gate=${name}, event=${JSON.stringify(event)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const testReconciliationConfig = buildTestReconciliationConfig({
  role,
  databaseFile,
  gateDirectory,
  appendReconciliationSourceRecord,
  waitForGate,
});

const emit = (event) =>
  process.stdout.write(
    `${JSON.stringify({ tag: "AH10_PROBE", role, ...event })}\n`,
  );

const readActionKind = (logicalActionId) => {
  if (logicalActionId === undefined) return undefined;
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT action_kind FROM agent_loop_step_actions WHERE logical_action_id = ?",
      )
      .get(logicalActionId)?.action_kind;
  } finally {
    db.close();
  }
};

const qualificationProbe = async (event) => {
  if (
    role === "old" &&
    event.boundary === "AH7StaleDirectControlEffectSuppressed"
  ) {
    emit({ ...event, staleEffectSuppressed: true });
  }
  if (
    role === "old" &&
    event.actionIndex === 0 &&
    (event.boundary === "AH7AfterActionIntentCommit" ||
      event.boundary === "AH7BeforeActionResultCommit" ||
      event.boundary === "AH7AfterActionResultCommit" ||
      event.boundary === "AH9BeforeTerminalActionCommit" ||
      event.boundary === "AH9AfterTerminalActionCommit") &&
    process.env.ARBOR_AH10_CONTROL_EFFECT_BOUNDARY === event.boundary
  ) {
    const actionKind = event.actionKind;
    if (actionKind === process.env.ARBOR_AH10_CONTROL_EFFECT_KIND) {
      emit({ ...event, actionKind, controlEffectGate: true });
      await waitForGate("control-effect", event);
    }
  }
  if (
    event.boundary === "AH10AfterAssignWorkAuthorizedBeforeCommandSubmission"
  ) {
    const pauseRequested =
      process.env.ARBOR_AH10_PAUSE_AFTER_ASSIGN_WORK_AUTHORIZED === "1";
    emit({ ...event, pauseRequested });
    if (pauseRequested) await waitForGate("assign-work-authorized", event);
  }
  if (
    event.boundary === "AH10AfterControlHandlerReturnBeforeObservationCommit"
  ) {
    const actionKind = readActionKind(event.logicalActionId);
    const gateActionKind = process.env.ARBOR_AH10_PAUSE_AFTER_CONTROL_KIND;
    if (
      process.env.ARBOR_AH10_PAUSE_AFTER_CONTROL_RETURN === "1" &&
      (gateActionKind === undefined || actionKind === gateActionKind)
    ) {
      emit({ ...event, actionKind });
      await waitForGate("control-return", event);
    }
  }
  if (
    event.boundary === "AH7AfterActionIntentCommit" &&
    event.actionIndex === 0
  ) {
    const actionKind = readActionKind(event.logicalActionId);
    emit({ ...event, actionKind });
    const gateActionKind = process.env.ARBOR_AH10_GATE_ACTION_KIND;
    if (gateActionKind === undefined || actionKind === gateActionKind) {
      await waitForGate("action-intent", event);
      if (
        role === "old" &&
        process.env.ARBOR_AH10_EMIT_STALE_GATE_RELEASE === "1"
      ) {
        emit({
          ...event,
          boundary: "AH7ActionIntentGateReleased",
          actionKind,
          stage: "old-action-intent-gate-released",
        });
      }
    }
  }
  const reconciliationCrashBoundary = process.env.ARBOR_AH7_TEST_CRASH_BOUNDARY;
  if (
    reconciliationMode !== undefined &&
    event.boundary === reconciliationCrashBoundary &&
    (event.boundary === "AH7BeforeActionResultCommit" ||
      event.boundary === "AH7AfterActionResultCommit")
  ) {
    emit({ ...event, reconciliationProjectionProbe: true });
    process.stdout.write(`${JSON.stringify({ tag: "AH_PROBE", ...event })}\n`);
    await waitForGate("test-reconciliation-crash", event);
  }
  if (
    role === "old" &&
    event.boundary === "AH9BeforeTerminalActionCommit" &&
    event.actionIndex === 0 &&
    process.env.ARBOR_AH10_PAUSE_BEFORE_TERMINAL_ACTION === "1"
  ) {
    const actionKind = readActionKind(event.logicalActionId);
    if (actionKind === process.env.ARBOR_AH10_GATE_ACTION_KIND) {
      emit({ ...event, actionKind });
      await waitForGate("terminal-action", event);
    }
  }
  if (
    role === "new" &&
    event.boundary === "AH7AfterActionResultCommit" &&
    event.actionIndex === 0
  ) {
    emit(event);
    await waitForGate("action-result", event);
  }
};

const executionLeaseQualificationProbe = async (event) => {
  if (event.boundary === "AH10AfterLeaseAcquired") emit(event);
  if (event.boundary === "AH10BeforeLeaseRenewal") {
    const delayedPause =
      role === "old" &&
      process.env.ARBOR_AH10_DELAY_LEASE_RENEWAL_PAUSE === "1";
    const pauseRequested = delayedPause
      ? existsSync(join(gateDirectory, "old-lease-renewal.pause"))
      : process.env.ARBOR_AH10_PAUSE_LEASE_RENEWAL === "1";
    emit({ ...event, pauseRequested });
    if (!pauseRequested) {
      return;
    }
    await waitForGate("lease-renewal", event);
  }
};

const executionSettlementQualificationProbe = async (event) => {
  const side =
    event.boundary === "AH10BeforeSubmittedDecisionBindingFactCommit"
      ? "before"
      : event.boundary === "AH10AfterSubmittedDecisionBindingFactCommit"
        ? "after"
        : undefined;
  if (
    side === undefined ||
    process.env.ARBOR_AH10_PAUSE_SUBMITTED_BINDING_FACT !== side
  ) {
    return;
  }
  emit(event);
  await waitForGate("submitted-binding-fact", event);
};

const submittedDecisionRecoveryQualificationProbe = (event) => {
  const targetExecutionId = process.env.ARBOR_AH10_P41_RECOVERY_EXECUTION_ID;
  if (
    targetExecutionId !== undefined &&
    targetExecutionId !== event.executionId
  ) {
    return;
  }
  const eventKey = `${event.executionId}:${event.boundary}:${event.stage ?? ""}:${event.outcome ?? ""}`;
  if (recoveryProbeEvents.has(eventKey)) return;
  recoveryProbeEvents.add(eventKey);
  emit({ ...event, recoveryProbe: true });
};

const gatewayQualificationProbe = async (event) => {
  if (
    role === "old" &&
    event.boundary === "AH10BeforeAssignWorkBindingCommit" &&
    process.env.ARBOR_AH10_PAUSE_BEFORE_ASSIGN_WORK_BINDING_COMMIT === "1"
  ) {
    emit(event);
    await waitForGate("assign-work-binding-commit", event);
    return;
  }
  if (role !== "old" || event.boundary !== "AH10BeforeFencedReceiptCommit") {
    return;
  }
  emit(event);
  if (process.env.ARBOR_AH10_PAUSE_BEFORE_FENCED_RECEIPT === "1") {
    await waitForGate("fenced-receipt", event);
  }
};

const toolQualificationProbe = async (event) => {
  if (reconciliationMode === undefined) return;
  emit({ ...event, runtimeProbe: true });
  const testCrashBoundary = process.env.ARBOR_AH7_TEST_CRASH_BOUNDARY;
  if (event.boundary === testCrashBoundary) {
    emit(event);
    process.stdout.write(`${JSON.stringify({ tag: "AH_PROBE", ...event })}\n`);
    await waitForGate("test-reconciliation-crash", event);
    return;
  }
  if (event.boundary === "AH7AfterToolEffectBeforeSettlement") {
    emit(event);
    process.stdout.write(`${JSON.stringify({ tag: "AH_PROBE", ...event })}\n`);
  }
  if (event.boundary === "AH7ReconciliationResultFenceRejected") {
    emit(event);
    process.stdout.write(`${JSON.stringify({ tag: "AH_PROBE", ...event })}\n`);
    return;
  }
  if (
    event.boundary !== "AH7BeforeReconciliationFactCommit" &&
    event.boundary !== "AH7AfterReconciliationFactCommit"
  )
    return;
  const requested = process.env.ARBOR_AH7_TEST_RECONCILIATION_FACT_BOUNDARY;
  emit(event);
  process.stdout.write(`${JSON.stringify({ tag: "AH_PROBE", ...event })}\n`);
  if (event.boundary === requested) {
    await waitForGate("reconciliation-fact", event);
  }
};

const pauseAttentionBoundary = async (event) => {
  const requested = process.env.ARBOR_AH10_BINDING_ATTENTION_BOUNDARY;
  const side =
    event.boundary === "AH10BeforeAssignWorkBindingAttentionCommit"
      ? "before"
      : event.boundary === "AH10AfterAssignWorkBindingAttentionCommit"
        ? "after"
        : undefined;
  if (role !== "new" || side === undefined || requested !== side) return;
  emit(event);
  await waitForGate("binding-attention", event);
};

const port = Number(process.env.ARBOR_HTTP_PORT);
const config = {
  tickIntervalMs: 25,
  onWebTransportListening,
  startupDiagnosticProbe,
  ...(trustedHostConfigurationSource === undefined
    ? {}
    : { trustedHostConfigurationSource }),
  projectResourceProfiles,
  webTransport: {
    staticRoot: process.env.ARBOR_WEB_DIST,
    port,
    host: "127.0.0.1",
  },
  qualificationProbe,
  assignWorkAuthorizedBeforeCommandProbe: qualificationProbe,
  executionLeaseQualificationProbe,
  executionSettlementQualificationProbe,
  submittedDecisionRecoveryQualificationProbe,
  gatewayQualificationProbe,
  toolQualificationProbe,
  ...(testReconciliationConfig === undefined
    ? {}
    : { testOnlyToolReconciliation: testReconciliationConfig }),
  recoveryAttentionFactQualificationProbe: pauseAttentionBoundary,
  assignWorkBindingAttentionQualificationProbe: pauseAttentionBoundary,
};

const mainOverrides = {
  ...config,
  ...(trustedHostConfigurationSource === undefined
    ? {}
    : { trustedHostConfigurationSource }),
  ...(trustedHostConfigurationSource === undefined ? {} : { governance }),
};
const daemonLayer =
  process.env.ARBOR_TEST_ONLY_TRUSTED_LOCAL_PROCESS_EXECUTION === "1"
    ? functionalTestMain(mainOverrides, {
        allowTrustedLocalProcessExecution: true,
      })
    : main(mainOverrides);

await Effect.runPromise(
  Effect.provide(Effect.scoped(runDaemonForever(config)), daemonLayer),
);
