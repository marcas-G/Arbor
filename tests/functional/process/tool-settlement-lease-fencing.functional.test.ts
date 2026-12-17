import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SHELL_DEFINITION } from "../../../packages/tool-runtime/src/catalog.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  functionalId,
  makePublicClient,
  submitHumanMessage,
  waitForApproval,
  waitForExecutableApproval,
  waitForPublic,
} from "../support/public-client.js";
import {
  type FenceProbe,
  fenceChild,
  type LeaseRow,
  parentStepKeyOf,
  readApprovalSubjectRoute,
  readBindingForInvocation,
  readExecutableApprovalBinding,
  recordProbe,
  rowsFor,
  toolResultsForCall,
} from "../support/tool-settlement-lease-fencing-helpers.js";
import {
  commitTrustedLocalV11Policy,
  createTrustedLocalV11FixtureEnvironment,
  grantTrustedLocalV11Permission,
  initializeTrustedLocalV11Worktree,
} from "../support/trusted-local-fixture.js";

const fixtures: ProductionFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop();
});

describe("ToolInvocation settlement under P2 lease takeover", () => {
  it("fences an old generation after its non-idempotent effect and before settlement", async () => {
    const marker = `P4-LEASE-${crypto.randomUUID().slice(0, 8)}`;
    const steerMarker = `P4-LEASE-STEER-${crypto.randomUUID().slice(0, 8)}`;
    const effectMarker = `P4_EFFECT_${marker}`;
    const effectFile = `p4-lease-${marker}.txt`;
    const command =
      process.platform === "win32"
        ? `Add-Content -LiteralPath '${effectFile}' -Value '${effectMarker}'`
        : `printf '%s\\n' '${effectMarker}' >> '${effectFile}'`;
    const events: FenceProbe[] = [];
    let manualWaitCalls = 0;
    let targetToolCalls = 0;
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
      ARBOR_P4_FENCE_ADMISSION_BOUNDARY: "AH7AfterToolIntentCommit",
    });
    const fixture = await startProductionFixture({
      admitWorkspaceDirectory: true,
      firstDaemonEntry: fenceChild,
      daemonEnvironment,
      setupProbe: p11Fixture.setupProbe,
      onDaemonStdout: (line) => recordProbe(events, line),
      beforeResponse: async (call) => {
        if (
          !shellResponseGated &&
          call.tools.some((tool) => tool.function?.name === "shell") &&
          !call.tools.some(
            (tool) => tool.function?.name === "dispatch_executor",
          ) &&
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
                  why: "qualify stale P4 settlement fencing",
                  constraints: [],
                  completionExpectation: "the shell effect occurs at most once",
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
                  reason: "P4/P2 lease fencing qualification",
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
          if (hasToolResult) {
            return { _tag: "Text", text: `Observed ${marker}` };
          }
          targetToolCalls += 1;
          if (targetToolCalls > 4) {
            return { _tag: "HttpError", status: 429 };
          }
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
    fixtures.push(fixture);

    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      "P4 stale tool settlement fence",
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
    const approval = await waitForApproval(client, project, marker);
    await client.command(project.projectId, "ResolveControlApproval", {
      approvalId: approval.approvalId,
      expectedRevision: approval.revision,
      decision: "Approve",
      reason: "P4/P2 stale settlement qualification",
    });

    const currentWork = await waitForPublic(
      () =>
        client.view<{
          workId?: string;
          revision: number;
          status: string;
          objective?: string;
        } | null>("current-work", {
          workspaceId: project.rootWorkspaceId,
        }),
      (value) =>
        value?.workId !== undefined &&
        value.objective?.includes(marker) === true,
    );
    if (currentWork === null || currentWork.workId === undefined) {
      throw new Error("P4 lease-fencing Work was not publicly admitted");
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
          status: string;
          activeExecution?: { executionId: string };
        } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
      (value) =>
        value !== null &&
        value.workId === currentWork.workId &&
        value.activeExecution === undefined,
    );
    if (idleWork === null || idleWork.workId === undefined) {
      throw new Error("P4 lease-fencing Work did not reach its Manual wait");
    }
    const workId = idleWork.workId;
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
        value.workId === idleWork.workId &&
        value.activeExecution?.executionId !== undefined,
    );
    const policyExecutionId =
      currentWorkForPolicy?.activeExecution?.executionId;
    if (policyExecutionId === undefined)
      throw new Error("P4 settlement Current Work omitted active Execution");
    const p11ExpiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
    await grantTrustedLocalV11Permission({
      client,
      projectId: project.projectId,
      executionId: policyExecutionId,
      expiresAt: p11ExpiresAt,
    });
    releaseShellResponse();

    const executableApproval = await waitForExecutableApproval(
      client,
      project.rootWorkspaceId,
      marker,
      60_000,
    );
    const approvalBinding = readExecutableApprovalBinding(
      fixture.databaseFile,
      executableApproval.approvalId,
    );
    const approvalActionCallRef = parentStepKeyOf(approvalBinding.row.call_ref);
    const isDelegatedApproval =
      approvalActionCallRef !== approvalBinding.row.call_ref;
    expect(approvalBinding.row).toMatchObject({
      approval_id: executableApproval.approvalId,
      route_kind: "Executable",
      project_id: project.projectId,
      workspace_id: project.rootWorkspaceId,
      subject_ref: "runtime:system",
      stable_action_id: "shell",
      action_version: SHELL_DEFINITION.version,
      side_effect_semantics: "NonIdempotent",
      state: "Pending",
      revision: executableApproval.revision,
      binding_proven: 1,
      episode_kind: "WorkEpisode",
      episode_ref: workId,
      episode_revision: idleWork.revision + 1,
      action_state: "Pending",
      action_kind: isDelegatedApproval ? "dispatch_executor" : "shell",
      action_call_ref: approvalActionCallRef,
    });
    expect(JSON.parse(approvalBinding.row.arguments_json)).toEqual({
      command,
      cwd: { mount: "workspace", path: "." },
      timeoutMs: 5_000,
    });
    expect(approvalBinding.row.control_basis_digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      JSON.parse(approvalBinding.row.target_resource_space_ids_json),
    ).toEqual(["filesystem"]);
    expect(approvalBinding.row.logical_action_id).toMatch(/^lac_/u);
    expect(approvalBinding.row.call_ref).toMatch(/^call_/u);
    expect(approvalBinding.row.tool_invocation_id).toMatch(/^tin_/u);
    expect(approvalBinding.executableApprovalCount).toBe(1);
    const workApprovalRoute = readApprovalSubjectRoute(
      fixture.databaseFile,
      approval.approvalId,
    );
    expect(workApprovalRoute?.route_kind).toBe("Control");
    expect(workApprovalRoute?.control_basis_digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(approval.approvalId).not.toBe(executableApproval.approvalId);
    expect(
      await client.command(project.projectId, "ResolveExecutableApproval", {
        approvalId: executableApproval.approvalId,
        expectedRevision: executableApproval.revision,
        decision: "Approve",
        reason: `P4/P2 exact shell approval ${marker}`,
      }),
    ).toMatchObject({ body: { resolution: "Committed" } });

    expect(approvalBinding.row.execution_id).toBe(policyExecutionId);
    const notAdmitted = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH7AfterToolIntentCommit" &&
            event.executionId === policyExecutionId,
        ),
      (event) => event !== undefined,
      45_000,
    );
    if (notAdmitted?.invocationId === undefined)
      throw new Error("P4 settlement did not expose exact NotAdmitted intent");
    const { snapshot } = await commitTrustedLocalV11Policy({
      client,
      baseUrl: fixture.baseUrl,
      databaseFile: fixture.databaseFile,
      projectId: project.projectId,
      workspaceId: project.rootWorkspaceId,
      executionId: policyExecutionId,
      expiresAt: p11ExpiresAt,
    });
    expect(snapshot).toMatchObject({
      kind: "TrustedLocalUnconfinedV1",
      executionId: policyExecutionId,
      profile: "FullAccess",
    });
    mkdirSync(join(fixture.directory, "p4-fence-gates"), { recursive: true });
    writeFileSync(
      join(fixture.directory, "p4-fence-gates", "old-tool-admission.release"),
      "release the exact P4 NotAdmitted invocation after public P11 decision",
    );

    const oldEffect = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH7AfterToolEffectBeforeSettlement",
        ),
      (event) => event !== undefined,
      45_000,
    );
    if (
      oldEffect === undefined ||
      oldEffect.executionId === undefined ||
      oldEffect.invocationId === undefined ||
      oldEffect.callRef === undefined
    ) {
      throw new Error("Old generation did not expose its post-effect boundary");
    }
    const oldExecutionId = oldEffect.executionId;
    const oldInvocationId = oldEffect.invocationId;
    expect(oldEffect.fencingGeneration).toBeUndefined();
    const oldOwnerRows = rowsFor(
      fixture.databaseFile,
      oldExecutionId,
      oldInvocationId,
    );
    const oldLeaseAtEffect = oldOwnerRows.lease;
    if (oldLeaseAtEffect === undefined) {
      throw new Error(
        "Old P4 owner has no durable lease at its effect boundary",
      );
    }
    const oldGeneration = oldLeaseAtEffect.generation;
    expect(Number.isSafeInteger(oldGeneration)).toBe(true);
    expect(oldGeneration).toBeGreaterThanOrEqual(1);
    expect(oldOwnerRows.invocation).toMatchObject({
      invocation_id: oldInvocationId,
      execution_id: oldExecutionId,
      approval_id: executableApproval.approvalId,
      tool_name: "shell",
      tool_version: SHELL_DEFINITION.version,
      side_effect_semantics: "NonIdempotent",
      arguments_json: approvalBinding.row.arguments_json,
      result_ref: null,
      settled_at: null,
      settlement_kind: null,
      observation_format_version: null,
      observation_json: null,
      observation_sha256: null,
    });
    const approvedResourceIds = JSON.parse(
      approvalBinding.row.target_resource_space_ids_json,
    ) as ReadonlyArray<string>;
    const resolvedResourceIds = (
      JSON.parse(
        oldOwnerRows.invocation?.resolved_regions_json ?? "[]",
      ) as ReadonlyArray<{ readonly resourceSpaceId: string }>
    )
      .map((region) => region.resourceSpaceId)
      .sort();
    expect(resolvedResourceIds).toEqual([...approvedResourceIds].sort());
    const p39Binding = readBindingForInvocation(
      fixture.databaseFile,
      oldInvocationId,
    );
    if (p39Binding === undefined) {
      throw new Error("P4 fence P39 recovery binding is absent after intent");
    }
    const canonicalBinding = JSON.parse(p39Binding.canonical_binding_json) as {
      readonly approvalId: string | null;
      readonly approvalSubject: string | null;
      readonly controlBasisDigest: string;
    };
    expect(canonicalBinding).toMatchObject({
      approvalId: executableApproval.approvalId,
      approvalSubject: approvalBinding.row.subject_ref,
      controlBasisDigest: approvalBinding.row.control_basis_digest,
    });
    expect(canonicalBinding.controlBasisDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(p39Binding.binding_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      createHash("sha256")
        .update(p39Binding.canonical_binding_json)
        .digest("hex"),
    ).toBe(p39Binding.binding_sha256);
    const consumedExecutableApproval = readApprovalSubjectRoute(
      fixture.databaseFile,
      executableApproval.approvalId,
    );
    expect(consumedExecutableApproval).toMatchObject({
      route_kind: "Executable",
      state: "Consumed",
      consumed_by: oldInvocationId,
      control_basis_digest: approvalBinding.row.control_basis_digest,
    });
    expect(
      readExecutableApprovalBinding(
        fixture.databaseFile,
        executableApproval.approvalId,
      ).executableApprovalCount,
    ).toBe(1);
    expect(
      readFileSync(join(fixture.workspaceDirectory, effectFile), "utf8")
        .split(/\r?\n/u)
        .filter((line) => line === effectMarker),
    ).toHaveLength(1);

    mkdirSync(join(fixture.directory, "p4-fence-gates"), { recursive: true });
    writeFileSync(
      join(fixture.directory, "p4-fence-gates", "old-freeze-renewal.request"),
      "pause renewal before takeover",
    );
    const oldRenewal = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH10BeforeLeaseRenewal" &&
            event.executionId === oldExecutionId,
        ),
      (event) => event !== undefined,
      20_000,
    );
    expect(oldRenewal?.fencingGeneration).toBe(oldGeneration);

    const leaseDb = new DatabaseSync(fixture.databaseFile);
    try {
      // The daemon has independent writers. This fixture connection must wait
      // for a short writer transaction instead of failing immediately with
      // SQLITE_BUSY before it can arrange the explicit lease takeover.
      leaseDb.exec("PRAGMA busy_timeout = 5000");
      const lease = leaseDb
        .prepare(
          "SELECT execution_id, generation, expires_at FROM execution_leases WHERE execution_id = ?",
        )
        .get(oldExecutionId) as LeaseRow | undefined;
      expect(lease).toMatchObject({
        execution_id: oldExecutionId,
        generation: oldGeneration,
      });
      const expired = leaseDb
        .prepare(
          "UPDATE execution_leases SET expires_at = ? WHERE execution_id = ? AND generation = ?",
        )
        .run("2000-01-01T00:00:00.000Z", oldExecutionId, oldGeneration);
      expect(Number(expired.changes)).toBe(1);
    } finally {
      leaseDb.close();
    }

    const newDaemon = await fixture.startAdditionalDaemon({
      entry: fenceChild,
      daemonEnvironment: {
        ...p11Fixture.daemonEnvironment,
        ARBOR_P4_FENCE_ROLE: "new",
        ARBOR_P4_FENCE_NON_IDEMPOTENT: "1",
        ARBOR_P4_FENCE_PAUSE_NEW: "1",
      },
      onStdout: (line) => recordProbe(events, line),
    });
    const newLease = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "new" &&
            event.boundary === "AH10AfterLeaseAcquired" &&
            event.executionId === oldExecutionId,
        ),
      (event) => event !== undefined,
      45_000,
    );
    expect(newLease?.fencingGeneration).toBe(oldGeneration + 1);

    writeFileSync(
      join(fixture.directory, "p4-fence-gates", "old-tool-effect.release"),
      "release old P4 owner",
    );
    const oldSettlement = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.executionId === oldExecutionId &&
            event.invocationId === oldInvocationId &&
            event.callRef === approvalBinding.row.call_ref &&
            (event.boundary === "AH7ToolSettlementFenceRejected" ||
              (event.boundary === "P4ExecutableToolRuntimeOutcome" &&
                event.errorTag === "LeaseFencingRejected" &&
                event.logicalActionId ===
                  approvalBinding.row.logical_action_id &&
                event.actionIndex === approvalBinding.row.action_index &&
                event.providerTurnId === approvalBinding.row.provider_turn_id)),
        ),
      (event) => event !== undefined,
      20_000,
    ).catch((error: unknown) => {
      throw new Error(
        `Old generation settlement-fence probe absent: ${error instanceof Error ? error.message : String(error)}; oldGeneration=${oldGeneration}; events=${JSON.stringify(events.slice(-12))}; oldDaemon=${fixture.daemonErrors.join(" | ")}; newDaemon=${newDaemon.daemonErrors.join(" | ")}; rows=${JSON.stringify(rowsFor(fixture.databaseFile, oldExecutionId, oldInvocationId))}`,
      );
    });

    const beforeNewDrive = rowsFor(
      fixture.databaseFile,
      oldExecutionId,
      oldInvocationId,
    );
    // The stale old generation may be rejected either at the P4 store
    // settlement write or at the fenced P4 invocation lookup immediately
    // before that write. The latter is the expected point after P38 approval
    // resume has already advanced the old owner to G_old.
    const oldFenceRejectedAtV4Settlement =
      oldSettlement?.boundary === "AH7ToolSettlementFenceRejected" ||
      (oldSettlement?.boundary === "P4ExecutableToolRuntimeOutcome" &&
        oldSettlement.errorTag === "LeaseFencingRejected" &&
        oldSettlement.logicalActionId ===
          approvalBinding.row.logical_action_id &&
        oldSettlement.actionIndex === approvalBinding.row.action_index &&
        oldSettlement.providerTurnId === approvalBinding.row.provider_turn_id);
    expect.soft(oldFenceRejectedAtV4Settlement).toBe(true);
    expect.soft(beforeNewDrive.invocation).toMatchObject({
      invocation_id: oldEffect.invocationId,
      approval_id: executableApproval.approvalId,
      settled_at: null,
      settlement_kind: null,
      observation_format_version: null,
      observation_json: null,
      observation_sha256: null,
    });
    expect.soft(beforeNewDrive.successfulObservations).toEqual([]);
    expect(
      readFileSync(join(fixture.workspaceDirectory, effectFile), "utf8")
        .split(/\r?\n/u)
        .filter((line) => line === effectMarker),
    ).toHaveLength(1);
    expect(
      rowsFor(fixture.databaseFile, oldExecutionId, oldInvocationId)
        .successfulObservations,
    ).toEqual([]);
    expect(
      rowsFor(fixture.databaseFile, oldExecutionId, oldInvocationId).lease,
    ).toMatchObject({ generation: oldGeneration + 1 });

    writeFileSync(
      join(fixture.directory, "p4-fence-gates", "new-new-driver.release"),
      "release current generation",
    );
    // P4 06 / DID v1.41 requires the current owner to persist the exact
    // terminal OutcomeUnknown observation. The older pre-P40 assertion that
    // the invocation stays unsettled is no longer the owning contract.
    const afterCurrentDrive = await waitForPublic(
      async () =>
        rowsFor(fixture.databaseFile, oldExecutionId, oldInvocationId),
      (value) =>
        value.invocation?.effect_admission_state === "MayHaveStarted" &&
        value.invocation.settled_at !== null &&
        value.invocation.settlement_kind === "OutcomeUnknown" &&
        value.invocation.result_ref === null &&
        value.execution?.settlement_kind === "OutcomeUnknown" &&
        value.execution.settled_at !== null &&
        value.action?.state === "ReconciliationPending" &&
        toolResultsForCall(value.toolResults, oldEffect.callRef ?? "")
          .length === 1,
      45_000,
    );
    expect(afterCurrentDrive.invocation).toMatchObject({
      invocation_id: oldInvocationId,
      execution_id: oldExecutionId,
      approval_id: executableApproval.approvalId,
      tool_name: "shell",
      side_effect_semantics: "NonIdempotent",
      effect_admission_state: "MayHaveStarted",
      result_ref: null,
      settlement_kind: "OutcomeUnknown",
      observation_format_version: "p4-canonical-tool-observation-v1",
    });
    const unknownObservation = {
      _tag: "OutcomeUnknown",
      reconciliationRefs: [oldInvocationId],
    };
    expect(
      JSON.parse(afterCurrentDrive.invocation?.settlement_json ?? "null"),
    ).toEqual(unknownObservation);
    const observationBytes = afterCurrentDrive.invocation?.observation_json;
    if (observationBytes === null || observationBytes === undefined)
      throw new Error(
        "Current P4 owner omitted its durable unknown observation",
      );
    expect(JSON.parse(new TextDecoder().decode(observationBytes))).toEqual(
      unknownObservation,
    );
    expect(
      createHash("sha256")
        .update("p4-canonical-tool-observation-v1\n", "utf8")
        .update(observationBytes)
        .digest("hex"),
    ).toBe(afterCurrentDrive.invocation?.observation_sha256);
    expect(afterCurrentDrive.execution?.settlement_kind).toBe("OutcomeUnknown");
    expect(
      JSON.parse(String(afterCurrentDrive.execution?.settlement_json)),
    ).toEqual({
      _tag: "OutcomeUnknown",
      reconciliation: {
        _tag: "ReconciliationRequired",
        invocationRefs: [oldInvocationId],
      },
    });
    const expectedStepCallRef = parentStepKeyOf(oldEffect.callRef ?? "");
    const isDelegatedStep = expectedStepCallRef !== (oldEffect.callRef ?? "");
    expect(afterCurrentDrive.action).toMatchObject({
      call_ref: expectedStepCallRef,
      state: "ReconciliationPending",
    });
    const unresolvedResults = toolResultsForCall(
      afterCurrentDrive.toolResults,
      oldEffect.callRef ?? "",
    );
    expect(unresolvedResults).toHaveLength(1);
    expect(unresolvedResults[0]?.row.source_kind).toBe("AgentLoopAction");
    if (isDelegatedStep) {
      expect(unresolvedResults[0]?.payload).toMatchObject({
        _tag: "ControlResult",
        callRef: expectedStepCallRef,
        actionKind: "dispatch_executor",
        status: "OutcomeUnknown",
        disposition: "ExecutionSettlement:OutcomeUnknown",
        truncated: false,
      });
    } else {
      expect(unresolvedResults[0]?.payload).toMatchObject({
        _tag: "ToolResult",
        callRef: oldEffect.callRef,
        toolName: "shell",
        status: "OutcomeUnknown",
        artifactRefs: [],
        truncated: false,
      });
      expect(unresolvedResults[0]?.payload).not.toHaveProperty("canonicalRefs");
    }
    expect(unresolvedResults[0]?.payload).not.toHaveProperty("resultRef");
    expect(unresolvedResults[0]?.payload).not.toHaveProperty("invocationId");
    expect(unresolvedResults[0]?.row.source_ref).toBe(
      afterCurrentDrive.action?.observation_source_ref,
    );
    expect(afterCurrentDrive.successfulObservations).toEqual([]);
    expect(
      readFileSync(join(fixture.workspaceDirectory, effectFile), "utf8")
        .split(/\r?\n/u)
        .filter((line) => line === effectMarker),
    ).toHaveLength(1);
    expect(targetToolCalls).toBe(1);
    const finalApprovalState = readApprovalSubjectRoute(
      fixture.databaseFile,
      executableApproval.approvalId,
    );
    expect(finalApprovalState).toMatchObject({
      route_kind: "Executable",
      state: "Consumed",
      consumed_by: oldInvocationId,
      control_basis_digest: approvalBinding.row.control_basis_digest,
    });
    expect(fixture.daemonErrors).toEqual([]);
    expect(newDaemon.daemonErrors).toEqual([]);
  }, 180_000);
});
