import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalizeRecoveryBindingV1,
  type RecoveryBindingV1,
  recoveryBindingV1Digest,
} from "../../../packages/ports/src/recovery-binding.js";
import {
  actionDigestOfInvocation,
  assertShellProfileSnapshot,
  EXECUTABLE_APPROVAL_ENTRY_KEY,
  fenceChild,
  fixtures,
  type Probe,
  parentStepKeyOf,
  readExecutableApprovalBinding,
  readRows,
  recordProbe,
  shellProfileEnvironment,
} from "../support/effect-admission-takeover-helpers.js";
import { verifyEffectAdmissionTakeoverRecovery } from "../support/effect-admission-takeover-verify.js";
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

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop();
});

describe("effect-admission generation takeover", () => {
  for (const scenario of [
    {
      boundary: "AH7BeforeEffectAdmission",
      admission: "NotAdmitted",
      sideEffectSemantics: "Reconcilable",
    },
    {
      boundary: "AH7AfterEffectAdmissionCommit",
      admission: "MayHaveStarted",
      sideEffectSemantics: "Reconcilable",
    },
    {
      boundary: "AH7AfterEffectAdmissionCommit",
      admission: "MayHaveStarted",
      sideEffectSemantics: "NonIdempotent",
    },
  ] as const) {
    it(`fences ${scenario.sideEffectSemantics} recovery at ${scenario.boundary}`, async () => {
      const marker = `AH7-ADMIT-${crypto.randomUUID().slice(0, 8)}`;
      const steerMarker = `AH7-ADMIT-STEER-${marker}`;
      const effectFile = `ah7-admission-${marker}.txt`;
      const effectMarker = `AH7_EFFECT_${marker}`;
      const command =
        process.platform === "win32"
          ? `Add-Content -LiteralPath '${effectFile}' -Value '${effectMarker}'`
          : `printf '%s\\n' '${effectMarker}' >> '${effectFile}'`;
      const events: Probe[] = [];
      let targetProviderCalls = 0;
      let targetShellToolCalls = 0;
      let manualWaitCalls = 0;
      let shellResponseGated = false;
      let releaseShellResponse!: () => void;
      let observeShellRequest!: () => void;
      const shellResponseGate = new Promise<void>((resolveGate) => {
        releaseShellResponse = resolveGate;
      });
      const shellRequestObserved = new Promise<void>((resolveObserved) => {
        observeShellRequest = resolveObserved;
      });
      const p11Fixture = createTrustedLocalV11FixtureEnvironment();
      const daemonEnvironment = p11Fixture.daemonEnvironment;
      Object.assign(daemonEnvironment, {
        ARBOR_P4_FENCE_ROLE: "old",
        ARBOR_P4_FENCE_ADMISSION_BOUNDARY: scenario.boundary,
        ...shellProfileEnvironment(scenario.sideEffectSemantics),
      });
      const fixture = await startProductionFixture({
        admitWorkspaceDirectory: true,
        firstDaemonEntry: fenceChild,
        daemonEnvironment,
        setupProbe: p11Fixture.setupProbe,
        onDaemonStdout: (line) => recordProbe(events, line),
        beforeResponse: async (call) => {
          const context = JSON.stringify(call.messages);
          if (
            !shellResponseGated &&
            call.tools.some((tool) => tool.function?.name === "shell") &&
            !call.tools.some(
              (tool) => tool.function?.name === "dispatch_executor",
            ) &&
            context.includes(steerMarker)
          ) {
            shellResponseGated = true;
            observeShellRequest();
            await shellResponseGate;
          }
          return "respond";
        },
        reply: (call) => {
          const names = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          const context = JSON.stringify(call.messages);
          if (
            names.has("assign_work") &&
            !names.has("claim_completion") &&
            context.includes(marker)
          ) {
            return context.includes("WorkAssigned(")
              ? { _tag: "Text", text: `Work admitted for ${marker}` }
              : {
                  _tag: "ToolCall",
                  name: "assign_work",
                  arguments: {
                    objective: `Wait, then run one allowed shell write for ${marker}.`,
                    why: "qualify P4 fenced effect-admission recovery",
                    constraints: [],
                    completionExpectation: "the shell effect is present once",
                    verificationMission: {
                      goal: `Verify effect-admission recovery for ${marker}`,
                      criteria: [
                        {
                          criterionId: "single-effect",
                          requirement: "the marker is appended exactly once",
                          required: true,
                        },
                      ],
                      riskRequirements: [],
                    },
                    reason: "AH7 effect-admission process qualification",
                  },
                };
          }
          if (
            names.has("claim_completion") &&
            names.has("dispatch_executor") &&
            context.includes(marker)
          ) {
            if (!context.includes(steerMarker)) {
              manualWaitCalls += 1;
              return {
                _tag: "ToolCall",
                name: "wait",
                arguments: {
                  reason: `wait for ${steerMarker}`,
                  waitSpec: {
                    mode: "Any",
                    conditions: [{ _tag: "Manual" }],
                  },
                },
              };
            }
            targetProviderCalls += 1;
            if (targetProviderCalls > 3) {
              return { _tag: "HttpError", status: 429 };
            }
            return targetProviderCalls === 1
              ? {
                  _tag: "ToolCall",
                  name: "dispatch_executor",
                  arguments: {
                    mode: "WarmMain",
                    goal: `Proceed with ${steerMarker}: run one allowed shell write for ${marker}.`,
                  },
                }
              : { _tag: "Text", text: `Observed ${marker}` };
          }
          if (
            names.has("shell") &&
            !names.has("dispatch_executor") &&
            context.includes(steerMarker)
          ) {
            const lastUserIdx = call.messages.findLastIndex(
              (message) => message.role === "user",
            );
            const hasToolResult = call.messages
              .slice(lastUserIdx + 1)
              .some((message) => message.role === "tool");
            if (hasToolResult || targetShellToolCalls >= 1) {
              return { _tag: "Text", text: `Observed ${marker}` };
            }
            targetShellToolCalls += 1;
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
      await assertShellProfileSnapshot(
        events,
        "old",
        scenario.sideEffectSemantics,
      );

      const client = makePublicClient(fixture.baseUrl);
      const project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `AH7 effect admission ${marker}`,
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
        subject: {
          _tag: "WorkspaceAgent",
          workspaceId: project.rootWorkspaceId,
        },
        capability: "shell:exec",
        target: project.rootWorkspaceId,
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      });
      await submitHumanMessage(
        client,
        project,
        `Create a Work to wait for a steer and then make one safe shell write: ${marker}`,
      );
      const approval = await waitForApproval(client, project, marker);
      await client.command(project.projectId, "ResolveControlApproval", {
        approvalId: approval.approvalId,
        expectedRevision: approval.revision,
        decision: "Approve",
        reason: "AH7 approved Work admission, not executable approval",
      });
      const work = await waitForPublic(
        () =>
          client.view<{
            workId?: string;
            objective?: string;
            revision: number;
          } | null>("current-work", {
            workspaceId: project.rootWorkspaceId,
          }),
        (value) =>
          value !== null &&
          value.workId !== undefined &&
          value.objective?.includes(marker) === true,
      );
      if (work?.workId === undefined) throw new Error("Work was not admitted");
      await waitForPublic(
        async () => manualWaitCalls,
        (value) => value > 0,
      );
      const idleWork = await waitForPublic(
        () =>
          client.view<{
            workId?: string;
            revision: number;
            activeExecution?: { executionId: string };
          } | null>("current-work", {
            workspaceId: project.rootWorkspaceId,
          }),
        (value) =>
          value !== null &&
          value.workId === work.workId &&
          value.activeExecution === undefined,
      );
      if (idleWork?.workId === undefined) throw new Error("Work did not idle");
      await client.command(project.projectId, "SteerWork", {
        workId: idleWork.workId,
        workspaceId: project.rootWorkspaceId,
        expectedWorkRevision: idleWork.revision,
        steer: { severity: "Normal", guidance: steerMarker },
        provenance: { source: "HumanInput" },
      });
      await shellRequestObserved;
      const currentWorkForPolicy = await waitForPublic(
        () =>
          client.view<{
            readonly workId?: string;
            readonly activeExecution?: { readonly executionId: string };
          } | null>("current-work", {
            workspaceId: project.rootWorkspaceId,
          }),
        (value) =>
          value !== null &&
          value.workId === idleWork.workId &&
          value.activeExecution?.executionId !== undefined,
      );
      const policyExecutionId =
        currentWorkForPolicy?.activeExecution?.executionId;
      if (policyExecutionId === undefined) {
        throw new Error("P4 effect-admission Current Work omitted Execution");
      }
      const p11ExpiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
      await grantTrustedLocalV11Permission({
        client,
        projectId: project.projectId,
        executionId: policyExecutionId,
        expiresAt: p11ExpiresAt,
      });
      releaseShellResponse();

      const approvalInbox = await waitForPublic(
        () =>
          client.view<{
            unconsumed: Array<{
              entryKey: string;
              kind: string;
              summary: string;
            }>;
          }>("inbox-view", { workspaceId: project.rootWorkspaceId }),
        (value) =>
          value.unconsumed.filter(
            (entry) =>
              entry.kind === "Governance" &&
              EXECUTABLE_APPROVAL_ENTRY_KEY.test(entry.entryKey),
          ).length === 1,
        60_000,
      );
      const executableApprovalEntries = approvalInbox.unconsumed.filter(
        (entry) =>
          entry.kind === "Governance" &&
          EXECUTABLE_APPROVAL_ENTRY_KEY.test(entry.entryKey),
      );
      expect(executableApprovalEntries).toHaveLength(1);
      const approvalMatch = EXECUTABLE_APPROVAL_ENTRY_KEY.exec(
        executableApprovalEntries[0]?.entryKey ?? "",
      );
      if (
        approvalMatch === null ||
        approvalMatch[1] === undefined ||
        approvalMatch[2] === undefined
      ) {
        throw new Error(
          "P4 shell action produced no exact root-Workspace Executable approval",
        );
      }
      const executableApprovalId = approvalMatch[1];
      const executableApprovalRevision = Number(approvalMatch[2]);
      const executableApproval = readExecutableApprovalBinding(
        fixture.databaseFile,
        executableApprovalId,
      );
      const shellDefinition = events.find(
        (event) => event.boundary === "P4ShellDefinitionSnapshot",
      )?.definition;
      if (
        executableApproval === undefined ||
        shellDefinition?.version === undefined ||
        shellDefinition.hash === undefined
      ) {
        throw new Error(
          "P4 exact Executable approval binding or shell definition snapshot was absent",
        );
      }
      const approvalActionCallRef = parentStepKeyOf(
        executableApproval.call_ref,
      );
      const isDelegatedApproval =
        approvalActionCallRef !== executableApproval.call_ref;
      expect(executableApproval).toMatchObject({
        approval_id: executableApprovalId,
        route_kind: "Executable",
        project_id: project.projectId,
        workspace_id: project.rootWorkspaceId,
        execution_workspace_id: project.rootWorkspaceId,
        episode_kind: "WorkEpisode",
        episode_ref: work.workId,
        stable_action_id: "shell",
        action_version: shellDefinition.version,
        side_effect_semantics: scenario.sideEffectSemantics,
        state: "Pending",
        revision: executableApprovalRevision,
        binding_proven: 1,
        action_kind: isDelegatedApproval ? "dispatch_executor" : "shell",
        action_route_kind: isDelegatedApproval ? "Control" : "Executable",
        action_state: "Pending",
      });
      expect(
        JSON.parse(executableApproval.target_resource_space_ids_json),
      ).toEqual(["filesystem"]);
      expect(executableApproval.target_ref).toBe(
        executableApproval.target_resource_space_ids_json,
      );
      expect(executableApproval.action_digest).toBe(
        actionDigestOfInvocation({
          toolName: executableApproval.stable_action_id,
          toolVersion: executableApproval.action_version,
          argumentsJson: executableApproval.arguments_json,
        }),
      );
      const oldAcquireEventStart = events.length;
      const approvalResolution = await client.command(
        project.projectId,
        "ResolveExecutableApproval",
        {
          approvalId: executableApprovalId,
          expectedRevision: executableApprovalRevision,
          decision: "Approve",
          reason:
            "Approve the exact shell invocation before testing P4 effect admission",
        },
      );
      expect(approvalResolution).toMatchObject({
        body: { resolution: "Committed" },
      });

      await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "old" &&
              event.boundary === "P4ExecutableToolRuntimeOutcome" &&
              event.executionId === policyExecutionId &&
              event.outcomeTag === "SandboxPolicyRequiredInterruption",
          ),
        (event) => event !== undefined,
        45_000,
      );
      const { snapshot: sandboxPolicySnapshot } =
        await commitTrustedLocalV11Policy({
          client,
          baseUrl: fixture.baseUrl,
          databaseFile: fixture.databaseFile,
          projectId: project.projectId,
          workspaceId: project.rootWorkspaceId,
          executionId: policyExecutionId,
          expiresAt: p11ExpiresAt,
        });
      expect(sandboxPolicySnapshot).toMatchObject({
        kind: "TrustedLocalUnconfinedV1",
        executionId: policyExecutionId,
        profile: "FullAccess",
      });

      const oldAdmission = await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "old" && event.boundary === scenario.boundary,
          ),
        (event) => event !== undefined,
        45_000,
      );
      if (
        oldAdmission?.executionId === undefined ||
        oldAdmission.invocationId === undefined ||
        oldAdmission.callRef === undefined
      ) {
        throw new Error("P4 effect-admission boundary omitted identity");
      }
      const { executionId, invocationId, callRef } = oldAdmission;
      const oldLeaseAcquired = events
        .slice(oldAcquireEventStart)
        .filter(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH10AfterLeaseAcquired" &&
            event.executionId === executionId,
        )
        .at(-1);
      if (
        oldLeaseAcquired?.fencingGeneration === undefined ||
        !Number.isSafeInteger(oldLeaseAcquired.fencingGeneration) ||
        oldLeaseAcquired.fencingGeneration < 0
      ) {
        throw new Error(
          "P4 executable-approval continuation had no exact old-owner lease probe",
        );
      }
      const oldGeneration = oldLeaseAcquired.fencingGeneration;
      const beforeTakeover = readRows(
        fixture.databaseFile,
        executionId,
        invocationId,
        callRef,
        approval.approvalId,
        executableApprovalId,
      );
      expect(beforeTakeover.invocation).toMatchObject({
        invocation_id: invocationId,
        execution_id: executionId,
        workspace_id: project.rootWorkspaceId,
        tool_name: "shell",
        tool_version: shellDefinition.version,
        side_effect_semantics: scenario.sideEffectSemantics,
        approval_id: executableApprovalId,
        arguments_json: executableApproval.arguments_json,
        effect_admission_state: scenario.admission,
        settled_at: null,
      });
      expect(
        JSON.parse(
          beforeTakeover.invocation?.resolved_regions_json ?? "[]",
        ).map(
          (region: { readonly resourceSpaceId: string }) =>
            region.resourceSpaceId,
        ),
      ).toEqual(JSON.parse(executableApproval.target_resource_space_ids_json));
      expect(beforeTakeover.lease).toMatchObject({
        execution_id: executionId,
        generation: oldGeneration,
      });
      const stepCallRef = parentStepKeyOf(callRef);
      const isDelegatedStep = stepCallRef !== callRef;
      expect(beforeTakeover.action).toMatchObject({
        call_ref: stepCallRef,
        action_kind: isDelegatedStep ? "dispatch_executor" : "shell",
        state: "Pending",
        observation_source_ref: null,
      });
      expect(beforeTakeover.step?.provider_turn_id).toMatch(/^ptn_/u);
      expect(beforeTakeover.workApproval).toMatchObject({
        route_kind: "Control",
        state: "Consumed",
      });
      expect(beforeTakeover.executableApprovalCount).toBe(1);
      expect(beforeTakeover.shellInvocationCount).toBe(1);
      expect(beforeTakeover.executableApproval).toMatchObject({
        approval_id: executableApprovalId,
        route_kind: "Executable",
        project_id: project.projectId,
        workspace_id: project.rootWorkspaceId,
        execution_id: executionId,
        execution_workspace_id: project.rootWorkspaceId,
        episode_kind: "WorkEpisode",
        episode_ref: work.workId,
        stable_action_id: beforeTakeover.invocation?.tool_name,
        action_version: beforeTakeover.invocation?.tool_version,
        side_effect_semantics: beforeTakeover.invocation?.side_effect_semantics,
        action_digest: actionDigestOfInvocation({
          toolName: beforeTakeover.invocation?.tool_name ?? "",
          toolVersion: beforeTakeover.invocation?.tool_version ?? "",
          argumentsJson: beforeTakeover.invocation?.arguments_json ?? "",
        }),
        arguments_json: beforeTakeover.invocation?.arguments_json,
        target_ref: executableApproval.target_ref,
        state: "Consumed",
        decided_at: expect.any(String),
        consumed_at: expect.any(String),
        consumed_by: invocationId,
        binding_proven: 1,
        tool_invocation_id: invocationId,
        logical_action_id: isDelegatedStep
          ? executableApproval.logical_action_id
          : beforeTakeover.action?.logical_action_id,
        call_ref: callRef,
        action_kind: isDelegatedStep ? "dispatch_executor" : "shell",
        action_route_kind: isDelegatedStep ? "Control" : "Executable",
        action_state: "Pending",
        action_call_ref: stepCallRef,
      });
      if (isDelegatedStep) {
        expect(
          parentStepKeyOf(
            beforeTakeover.executableApproval?.logical_action_id ?? "",
          ),
        ).toBe(beforeTakeover.action?.logical_action_id);
      }
      expect(beforeTakeover.executableApproval?.state).toBe("Consumed");
      expect(beforeTakeover.executableApproval?.revision).toBeGreaterThan(
        executableApprovalRevision,
      );
      const recoveryBindingRow = beforeTakeover.recoveryBinding;
      if (recoveryBindingRow === undefined) {
        throw new Error(
          "P4 exact shell invocation had no canonical P39 recovery binding",
        );
      }
      const recoveryBinding = JSON.parse(
        recoveryBindingRow.canonical_binding_json,
      ) as RecoveryBindingV1;
      expect(recoveryBindingRow.binding_version).toBe(1);
      expect(canonicalizeRecoveryBindingV1(recoveryBinding)).toBe(
        recoveryBindingRow.canonical_binding_json,
      );
      expect(recoveryBindingV1Digest(recoveryBinding)).toBe(
        recoveryBindingRow.binding_sha256,
      );
      expect(recoveryBinding.controlBasisDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(recoveryBinding).toMatchObject({
        executionId,
        invocationId,
        callRef,
        logicalActionId: beforeTakeover.executableApproval?.logical_action_id,
        toolName: "shell",
        toolVersion: shellDefinition.version,
        sideEffectSemantics: scenario.sideEffectSemantics,
        approvalId: executableApprovalId,
        controlBasisDigest:
          beforeTakeover.executableApproval?.control_basis_digest,
        approvalSubject: beforeTakeover.executableApproval?.subject_ref,
        principalId: beforeTakeover.executableApproval?.subject_ref,
      });
      expect(beforeTakeover.executableApproval?.subject_ref).toBe(
        recoveryBinding.approvalSubject,
      );
      expect(recoveryBinding.approvalSubject).toBeTruthy();
      expect(beforeTakeover.toolResults).toHaveLength(0);
      expect(
        beforeTakeover.observations.filter(
          (observation) =>
            observation.source_ref ===
            beforeTakeover.action?.observation_source_ref,
        ),
      ).toHaveLength(0);
      expect(existsSync(join(fixture.workspaceDirectory, effectFile))).toBe(
        false,
      );

      const gateDirectory = join(fixture.directory, "p4-fence-gates");
      mkdirSync(gateDirectory, { recursive: true });
      writeFileSync(
        join(gateDirectory, "old-freeze-renewal.request"),
        "pause old lease renewal",
      );
      await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "old" &&
              event.boundary === "AH10BeforeLeaseRenewal" &&
              event.executionId === executionId,
          ),
        (event) => event !== undefined,
        20_000,
      );
      const leaseDb = new DatabaseSync(fixture.databaseFile, {
        timeout: 15_000,
      });
      try {
        leaseDb
          .prepare(
            "UPDATE execution_leases SET expires_at = ? WHERE execution_id = ? AND generation = ?",
          )
          .run("2000-01-01T00:00:00.000Z", executionId, oldGeneration);
      } finally {
        leaseDb.close();
      }

      const newDaemon = await fixture.startAdditionalDaemon({
        entry: fenceChild,
        daemonEnvironment: {
          ARBOR_P4_FENCE_ROLE: "new",
          ARBOR_P4_FENCE_PAUSE_NEW: "1",
          ...shellProfileEnvironment(scenario.sideEffectSemantics),
        },
        onStdout: (line) => recordProbe(events, line),
      });
      await assertShellProfileSnapshot(
        events,
        "new",
        scenario.sideEffectSemantics,
      );
      const newLease = await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "new" &&
              event.boundary === "AH10AfterLeaseAcquired" &&
              event.executionId === executionId,
          ),
        (event) => event !== undefined,
        45_000,
      );
      expect(newLease?.fencingGeneration).toBe(oldGeneration + 1);
      await fixture.crash();
      const afterOldCrash = readRows(
        fixture.databaseFile,
        executionId,
        invocationId,
        callRef,
        approval.approvalId,
        executableApprovalId,
      );
      expect(afterOldCrash.invocation?.effect_admission_state).toBe(
        scenario.admission,
      );
      expect(afterOldCrash.invocation).toMatchObject({
        approval_id: executableApprovalId,
        tool_name: "shell",
        tool_version: shellDefinition.version,
        side_effect_semantics: scenario.sideEffectSemantics,
      });
      expect(afterOldCrash.executableApprovalCount).toBe(1);
      expect(afterOldCrash.shellInvocationCount).toBe(1);
      expect(afterOldCrash.executableApproval).toMatchObject({
        approval_id: executableApprovalId,
        state: "Consumed",
        consumed_by: invocationId,
        tool_invocation_id: invocationId,
        action_state: "Pending",
      });
      expect(afterOldCrash.lease?.generation).toBe(oldGeneration + 1);
      expect(existsSync(join(fixture.workspaceDirectory, effectFile))).toBe(
        false,
      );
      writeFileSync(
        join(gateDirectory, "new-new-driver.release"),
        "drive generation one recovery",
      );

      await verifyEffectAdmissionTakeoverRecovery({
        scenario,
        fixture,
        newDaemon,
        executionId,
        invocationId,
        callRef,
        approvalId: approval.approvalId,
        executableApprovalId,
        beforeTakeover,
        getTargetProviderCalls: () => targetProviderCalls,
        effectFile,
        effectMarker,
        events,
      });
    }, 180_000);
  }
});
