import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyLiveLeaseContentionAndSettlement } from "../support/live-lease-settlement-helpers.js";
import {
  captureEvidenceSafely,
  capturePrimaryFailure,
  cleanupLiveLeaseFixtures,
  consumedExecutableApprovalSnapshot,
  deriveCatalogSnapshot,
  exactExecutableApprovalBinding,
  executionRows,
  fenceChild,
  fixtures,
  type LeaseProbe,
  leaseDiagnosticErrors,
  leaseFailureSnapshot,
  leaseFailureState,
  leaseRuntimeState,
  maximumLeaseDiagnosticLines,
  pendingExecutableApproval,
  recordProbe,
  resetProbeLogFile,
  writeEvidenceSafely,
} from "../support/live-lease-snapshot-helpers.js";
import { startProductionFixture } from "../support/production-fixture.js";
import {
  createFunctionalProject,
  functionalId,
  makePublicClient,
  submitHumanMessage,
  waitForApproval,
  waitForPublic,
} from "../support/public-client.js";
import {
  commitTrustedLocalV11Policy,
  createTrustedLocalV11FixtureEnvironment,
  grantTrustedLocalV11Permission,
  initializeTrustedLocalV11Worktree,
} from "../support/trusted-local-fixture.js";

afterEach(cleanupLiveLeaseFixtures);

describe("lease acquisition while another daemon owns a live lease", () => {
  const runLiveLeaseAcquisition = async () => {
    const marker = `P4-LIVE-${crypto.randomUUID().slice(0, 8)}`;
    const steerMarker = `P4-LIVE-STEER-${crypto.randomUUID().slice(0, 8)}`;
    const effectMarker = `P4_LIVE_EFFECT_${marker}`;
    const effectFile = `p4-live-${marker}.txt`;
    const command =
      process.platform === "win32"
        ? `Add-Content -LiteralPath '${effectFile}' -Value '${effectMarker}'`
        : `printf '%s\\n' '${effectMarker}' >> '${effectFile}'`;
    const events: LeaseProbe[] = [];
    const providerTimeline: Array<{
      readonly event: string;
      readonly at: string;
      readonly callIndex?: number;
    }> = [];
    const startupDiagnostics: Array<{
      readonly stage: "after-clone" | "provider-started";
      readonly directory: string;
      readonly providerPort?: number;
    }> = [];
    const leaseExpiryHistory: Array<{
      readonly observedAt: string;
      readonly generation: number;
      readonly expiresAt: string;
    }> = [];
    let manualWaitCalls = 0;
    let targetToolCalls = 0;
    const daemonReadyEvents: Array<{
      readonly tag: "FUNCTIONAL_DAEMON_LISTENING";
      readonly nonce: string;
      readonly pid: number;
      readonly port: number;
    }> = [];
    const p11Fixture = createTrustedLocalV11FixtureEnvironment();
    let shellResponseGated = false;
    let releaseShellResponse!: () => void;
    let observeShellRequest!: () => void;
    const shellResponseGate = new Promise<void>((resolveGate) => {
      releaseShellResponse = resolveGate;
    });
    const shellRequestObserved = new Promise<void>((resolveObserved) => {
      observeShellRequest = resolveObserved;
    });
    const daemonEnvironment = p11Fixture.daemonEnvironment;
    Object.assign(daemonEnvironment, {
      ARBOR_P4_FENCE_ROLE: "old",
      ARBOR_P4_FENCE_NON_IDEMPOTENT: "1",
      ARBOR_P4_FENCE_PAUSE_OLD_ACQUIRE: "1",
      ARBOR_P4_FENCE_ADMISSION_BOUNDARY: "AH7AfterToolIntentCommit",
    });

    const fixture = await startProductionFixture({
      admitWorkspaceDirectory: true,
      preserveDirectoryOnStop: true,
      firstDaemonEntry: fenceChild,
      daemonEnvironment,
      setupProbe: (event) => {
        if (startupDiagnostics.length < 8) startupDiagnostics.push(event);
        return p11Fixture.setupProbe(event);
      },
      onDaemonStdout: (line) => {
        recordProbe(events, line);
        try {
          const report = JSON.parse(line) as Record<string, unknown>;
          if (
            report.tag === "FUNCTIONAL_DAEMON_LISTENING" &&
            typeof report.nonce === "string" &&
            typeof report.pid === "number" &&
            typeof report.port === "number"
          ) {
            daemonReadyEvents.push({
              tag: "FUNCTIONAL_DAEMON_LISTENING",
              nonce: report.nonce,
              pid: report.pid,
              port: report.port,
            });
          }
        } catch {
          // Keep non-JSON daemon output in ProductionFixture diagnostics.
        }
      },
      onResponseSent: (call, callIndex) => {
        const context = JSON.stringify(call.messages);
        if (context.includes(marker) && context.includes(steerMarker)) {
          providerTimeline.push({
            event: "server-response-sent",
            at: new Date().toISOString(),
            callIndex,
          });
        }
      },
      beforeResponse: async (call) => {
        if (
          !shellResponseGated &&
          call.tools.some((tool) => tool.function?.name === "shell") &&
          JSON.stringify(call.messages).includes(steerMarker)
        ) {
          shellResponseGated = true;
          observeShellRequest();
          await shellResponseGate;
        }
        return "respond";
      },
      reply: (call) => {
        const available = new Set(
          call.tools
            .map((tool) => tool.function?.name)
            .filter((name): name is string => name !== undefined),
        );
        const context = JSON.stringify(call.messages);
        if (
          available.has("assign_work") &&
          !available.has("claim_completion") &&
          context.includes(marker)
        ) {
          return context.includes("WorkAssigned(")
            ? { _tag: "Text", text: `Work admitted for ${marker}` }
            : {
                _tag: "ToolCall",
                name: "assign_work",
                arguments: {
                  objective: `Wait for a steer, then append ${effectMarker} once with shell.`,
                  why: "qualify live lease admission across daemon processes",
                  constraints: [],
                  completionExpectation: "one shell effect is recorded",
                  verificationMission: {
                    goal: `Verify the one-time effect ${marker}`,
                    criteria: [
                      {
                        criterionId: "one-effect",
                        requirement: `${effectFile} contains ${effectMarker} once`,
                        required: true,
                      },
                    ],
                    riskRequirements: [],
                  },
                  reason: "P4 live lease acquisition qualification",
                },
              };
        }
        if (
          available.has("claim_completion") &&
          available.has("dispatch_executor") &&
          context.includes(marker)
        ) {
          if (!context.includes(steerMarker)) {
            manualWaitCalls += 1;
            return {
              _tag: "ToolCall",
              name: "wait",
              arguments: {
                reason: `wait for ${steerMarker}`,
                waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
              },
            };
          }
          if (leaseRuntimeState.effectObserved) {
            return {
              _tag: "ToolCall",
              name: "claim_completion",
              arguments: {
                claim: `The one-time effect ${marker} is present.`,
              },
            };
          }
          return {
            _tag: "ToolCall",
            name: "dispatch_executor",
            arguments: {
              mode: "WarmMain",
              goal: `Proceed with ${steerMarker}: append ${effectMarker} once with shell for ${marker}.`,
            },
          };
        }
        if (
          available.has("shell") &&
          !available.has("dispatch_executor") &&
          context.includes(steerMarker)
        ) {
          const lastUserIdx = call.messages.findLastIndex(
            (message) => message.role === "user",
          );
          const hasToolResult = call.messages
            .slice(lastUserIdx + 1)
            .some((message) => message.role === "tool");
          if (hasToolResult || targetToolCalls >= 1) {
            return { _tag: "Text", text: `Finished ${marker}` };
          }
          targetToolCalls += 1;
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
    }).catch((error: unknown) => {
      const resultDirectory = resolve(".test-results");
      const failure = error instanceof Error ? error.message : String(error);
      const evidence: Record<string, unknown> = {
        failure,
        startupDiagnostics,
        daemonStdoutProbes: events.slice(0, maximumLeaseDiagnosticLines),
        ...(leaseDiagnosticErrors.length > 0
          ? { leaseDiagnosticErrors: [...leaseDiagnosticErrors] }
          : {}),
      };
      writeEvidenceSafely(
        join(resultDirectory, "p4-live-lease-startup-failure.json"),
        evidence,
      );
      throw error;
    });
    fixtures.push(fixture);
    expect(daemonReadyEvents).toHaveLength(1);
    expect(daemonReadyEvents[0]).toMatchObject({
      tag: "FUNCTIONAL_DAEMON_LISTENING",
      pid: fixture.daemonProcessSnapshot()?.pid,
      port: Number(new URL(fixture.baseUrl).port),
    });
    resetProbeLogFile(join(fixture.directory, "p4-live-lease-probes.ndjson"));
    const gateDirectory = join(fixture.directory, "p4-fence-gates");
    mkdirSync(gateDirectory, { recursive: true });

    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      "P4 live lease acquisition",
      { resourceSelection: "Profile" },
    );
    await initializeTrustedLocalV11Worktree({
      databaseFile: fixture.databaseFile,
      projectId: project.projectId,
      workspaceId: project.rootWorkspaceId,
      path: fixture.workspaceDirectory,
    });
    await client.command(project.projectId, "GrantPermission", {
      permissionGrantId: functionalId("pgr"),
      issuer: "user:local",
      subject: { _tag: "WorkspaceAgent", workspaceId: project.rootWorkspaceId },
      capability: "shell:exec",
      target: project.rootWorkspaceId,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    await submitHumanMessage(
      client,
      project,
      `请创建一个等待人工指示后执行一次shell写入的Work，目标标记 ${marker}。`,
    );
    const workApproval = await waitForApproval(client, project, marker);
    await client.command(project.projectId, "ResolveControlApproval", {
      approvalId: workApproval.approvalId,
      expectedRevision: workApproval.revision,
      decision: "Approve",
      reason: "P4 live lease acquisition qualification",
    });

    const currentWork = await waitForPublic(
      () =>
        client.view<{
          workId?: string;
          revision: number;
          status: string;
          objective?: string;
        } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
      (value) =>
        value?.workId !== undefined &&
        value.objective?.includes(marker) === true,
    );
    if (currentWork?.workId === undefined) {
      throw new Error("P4 live-lease Work was not publicly admitted");
    }
    await waitForPublic(
      async () => ({ manualWaitCalls }),
      (value) => value.manualWaitCalls > 0,
    );
    const idleWork = await waitForPublic(
      () =>
        client.view<{
          workId?: string;
          revision: number;
          activeExecution?: { executionId: string };
        } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
      (value) =>
        value !== null &&
        value.workId === currentWork.workId &&
        value.activeExecution === undefined,
    );
    if (idleWork?.workId === undefined) {
      throw new Error("P4 live-lease Work did not reach its Manual wait");
    }
    await client.command(project.projectId, "SteerWork", {
      workId: idleWork.workId,
      workspaceId: project.rootWorkspaceId,
      expectedWorkRevision: idleWork.revision,
      steer: { severity: "Normal", guidance: `Proceed with ${steerMarker}.` },
      provenance: { source: "HumanInput" },
    });
    await shellRequestObserved;
    const currentWorkForPolicy = await waitForPublic(
      () =>
        client.view<{
          readonly workId?: string;
          readonly activeExecution?: { readonly executionId: string };
        } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
      (value) =>
        value !== null &&
        value.workId === currentWork.workId &&
        value.activeExecution?.executionId !== undefined,
    );
    const policyExecutionId =
      currentWorkForPolicy?.activeExecution?.executionId;
    if (policyExecutionId === undefined)
      throw new Error("P4 live-lease Current Work omitted active Execution");
    const p11ExpiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await grantTrustedLocalV11Permission({
      client,
      projectId: project.projectId,
      executionId: policyExecutionId,
      expiresAt: p11ExpiresAt,
    });
    releaseShellResponse();

    const inbox = await waitForPublic(
      () =>
        client.view<{
          unconsumed: Array<{
            entryKey: string;
            kind: string;
            summary: string;
          }>;
        }>("inbox-view", { workspaceId: project.rootWorkspaceId }),
      (value) =>
        value.unconsumed.some(
          (entry) =>
            entry.kind === "Governance" &&
            /^eap:(.+):(\d+)$/u.test(entry.entryKey),
        ),
    );
    const approvalEntry = inbox.unconsumed.find(
      (entry) =>
        entry.kind === "Governance" && /^eap:(.+):(\d+)$/u.test(entry.entryKey),
    );
    const approvalMatch =
      approvalEntry === undefined
        ? null
        : /^eap:(.+):(\d+)$/u.exec(approvalEntry.entryKey);
    if (
      approvalMatch === null ||
      approvalMatch[1] === undefined ||
      approvalMatch[2] === undefined
    ) {
      throw new Error(
        `P4 public Inbox exposed no exact pending Executable approval for ${marker}`,
      );
    }
    const approvalId = approvalMatch[1];
    const approvalRevision = Number(approvalMatch[2]);
    const approval = pendingExecutableApproval(
      fixture.databaseFile,
      approvalId,
    );
    if (approval === undefined) {
      throw new Error(`P4 approval ${approvalId} has no proven exact binding`);
    }
    const executionId = approval.execution_id;
    const expectedApprovalBinding = {
      ...exactExecutableApprovalBinding(approval),
      project_id: project.projectId,
      workspace_id: project.rootWorkspaceId,
      execution_workspace_id: project.rootWorkspaceId,
      episode_kind: "WorkEpisode",
      episode_ref: currentWork.workId,
    };
    leaseRuntimeState.workExecutionId = executionId;
    leaseFailureState.pending = {
      fixture,
      path: join(
        resolve(".test-results"),
        `p4-live-lease-unexpected-failure-${executionId}.json`,
      ),
      executionId,
      report: {
        failure:
          "P4 live lease qualification did not reach successful completion",
        fixtureDirectory: fixture.directory,
        databaseFile: fixture.databaseFile,
        targetExecutionId: executionId,
      },
      daemonSnapshots: () => ({
        old: fixture.daemonProcessSnapshot(),
        errors: [...fixture.daemonErrors],
      }),
    };
    expect(approval).toMatchObject({
      ...expectedApprovalBinding,
      execution_id: executionId,
      state: "Pending",
      revision: approvalRevision,
      side_effect_semantics: "NonIdempotent",
      step_state: "ActionsInProgress",
      action_state: "Pending",
    });
    expect(
      executionRows(fixture.databaseFile, executionId).invocations,
    ).toEqual([]);
    expect(executionId).toBe(policyExecutionId);

    writeFileSync(
      join(gateDirectory, "old-acquire.request"),
      "pause the old daemon immediately before the real LeaseService.acquire call",
    );
    const oldAcquireEventStart = events.length;
    const resolution = await client.command(
      project.projectId,
      "ResolveExecutableApproval",
      {
        approvalId,
        expectedRevision: approvalRevision,
        decision: "Approve",
        reason: "P4 live lease acquisition qualification",
      },
    );
    expect(resolution).toMatchObject({ body: { resolution: "Committed" } });
    const committedApproval = consumedExecutableApprovalSnapshot(
      fixture.databaseFile,
      approvalId,
    );
    expect(committedApproval).toMatchObject({
      ...expectedApprovalBinding,
      side_effect_semantics: "NonIdempotent",
      state: "Approved",
      revision: approvalRevision + 1,
      consumed_at: null,
      consumed_by: null,
    });
    expect(committedApproval?.decided_at).not.toBeNull();
    const readyToAcquire = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH10BeforeLeaseAcquiredReady" &&
            event.executionId === executionId,
        ),
      (event) => event !== undefined,
      45_000,
    );
    expect(readyToAcquire).toMatchObject({
      role: "old",
      boundary: "AH10BeforeLeaseAcquiredReady",
      executionId,
    });
    writeFileSync(
      join(gateDirectory, "old-acquire.release"),
      "allow the exact approved Execution to call LeaseService.acquire",
    );
    const notAdmitted = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH7AfterToolIntentCommit" &&
            event.executionId === executionId,
        ),
      (event) => event !== undefined,
      45_000,
    );
    if (notAdmitted?.invocationId === undefined)
      throw new Error("P4 live lease did not expose exact NotAdmitted intent");
    const { snapshot } = await commitTrustedLocalV11Policy({
      client,
      baseUrl: fixture.baseUrl,
      databaseFile: fixture.databaseFile,
      projectId: project.projectId,
      workspaceId: project.rootWorkspaceId,
      executionId,
      expiresAt: p11ExpiresAt,
    });
    expect(snapshot).toMatchObject({
      kind: "TrustedLocalUnconfinedV1",
      executionId,
      profile: "FullAccess",
    });
    writeFileSync(
      join(gateDirectory, "old-tool-admission.release"),
      "release the exact P4 NotAdmitted invocation after public P11 decision",
    );
    const approvalResume = await waitForPublic(
      async () => {
        const persistedApproval = consumedExecutableApprovalSnapshot(
          fixture.databaseFile,
          approvalId,
        );
        return {
          approval: persistedApproval,
          oldAcquired: events
            .slice(oldAcquireEventStart)
            .find(
              (event) =>
                event.role === "old" &&
                event.boundary === "AH10AfterLeaseAcquired" &&
                event.executionId === executionId,
            ),
        };
      },
      (value) =>
        value.approval?.state === "Consumed" &&
        value.approval.decided_at !== null &&
        value.approval.consumed_at !== null &&
        value.oldAcquired !== undefined,
    ).catch((error: unknown) => {
      const failure = error instanceof Error ? error.message : String(error);
      const evidenceDirectory = resolve(".test-results");
      const evidencePath = join(
        evidenceDirectory,
        "p4-live-lease-approval-resume-failure.json",
      );
      const builtinCatalog = events.find(
        (event) => event.boundary === "P4BuiltinCatalogSnapshot",
      );
      const evidence: Record<string, unknown> = {
        failure,
        fixtureDirectory: fixture.directory,
        databaseFile: fixture.databaseFile,
        targetExecutionId: executionId,
        publicApproval: {
          approvalId,
          expectedRevision: approvalRevision,
          resolution,
          binding: approval,
        },
        shellDefinition: events.find(
          (event) => event.boundary === "P4ShellDefinitionSnapshot",
        ),
        builtinCatalog,
        catalogProbes: events.filter(
          (event) => event.boundary === "P4ExecutableCatalogRefs",
        ),
        probeEvents: events.slice(0, maximumLeaseDiagnosticLines),
        providerTimeline,
        daemonErrors: fixture.daemonErrors,
        ...(leaseDiagnosticErrors.length > 0
          ? { leaseDiagnosticErrors: [...leaseDiagnosticErrors] }
          : {}),
      };
      leaseFailureState.pending = {
        fixture,
        path: evidencePath,
        executionId,
        report: evidence,
        daemonSnapshots: () => ({
          old: fixture.daemonProcessSnapshot(),
          errors: [...fixture.daemonErrors],
        }),
      };
      evidence.persistedApprovalDecision = captureEvidenceSafely(
        evidence,
        "persisted approval snapshot",
        () =>
          consumedExecutableApprovalSnapshot(fixture.databaseFile, approvalId),
      );
      const executionSnapshot = captureEvidenceSafely(
        evidence,
        "execution database snapshot",
        () => leaseFailureSnapshot(fixture.databaseFile, executionId),
      );
      evidence.currentLease = captureEvidenceSafely(
        evidence,
        "current lease snapshot",
        () => executionRows(fixture.databaseFile, executionId).lease,
      );
      evidence.executionSnapshot = executionSnapshot;
      evidence.derivedCatalog =
        executionSnapshot === null
          ? null
          : captureEvidenceSafely(evidence, "derived catalog snapshot", () =>
              deriveCatalogSnapshot(executionSnapshot, builtinCatalog),
            );
      evidence.oldDaemon = captureEvidenceSafely(
        evidence,
        "old daemon snapshot",
        () => fixture.daemonProcessSnapshot(),
      );
      writeEvidenceSafely(evidencePath, evidence);
      throw error;
    });
    const consumedApproval = approvalResume.approval;
    const oldAcquired = approvalResume.oldAcquired;
    if (consumedApproval === undefined || oldAcquired === undefined) {
      throw new Error(
        "P4 approval resume wait returned no exact approval/probe",
      );
    }
    expect(consumedApproval).toMatchObject({
      ...expectedApprovalBinding,
      side_effect_semantics: "NonIdempotent",
      state: "Consumed",
      revision: approvalRevision + 2,
      consumed_by: approval.tool_invocation_id,
    });
    if (consumedApproval.decided_at === null) {
      throw new Error(
        `P4 approval ${approvalId} has no persisted decision timestamp`,
      );
    }
    const approvalDecidedAt = Date.parse(consumedApproval.decided_at);
    if (!Number.isFinite(approvalDecidedAt)) {
      throw new Error(
        `P4 approval ${approvalId} has invalid decided_at ${consumedApproval.decided_at}`,
      );
    }
    const resumedLease = executionRows(fixture.databaseFile, executionId).lease;
    expect(oldAcquired).toMatchObject({
      role: "old",
      executionId,
      workerId: resumedLease?.worker_id,
      workerIncarnationId: resumedLease?.worker_incarnation_id,
      fencingGeneration: resumedLease?.generation,
    });
    expect(resumedLease).toMatchObject({
      execution_id: executionId,
      worker_id: oldAcquired.workerId,
      worker_incarnation_id: oldAcquired.workerIncarnationId,
      generation: oldAcquired.fencingGeneration,
    });

    await verifyLiveLeaseContentionAndSettlement({
      fixture,
      executionId,
      marker,
      effectFile,
      effectMarker,
      events,
      approvalEntry,
      approvalId,
      approvalRevision,
      resolution,
      approval,
      consumedApproval,
      project,
      currentWork,
      steerMarker,
      gateDirectory,
      oldAcquired,
      providerTimeline,
      leaseExpiryHistory,
      daemonEnvironment,
    });
  };

  it(
    "records a real rejected acquisition for the same active Execution",
    () => capturePrimaryFailure(runLiveLeaseAcquisition),
    180_000,
  );
});
