import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { windowsTestEnvironment } from "../../support/windows-deployment-qualification.js";
import {
  type ActionKind,
  type Boundary,
  childEntry,
  fixtures,
  manualWait,
  type Probe,
  releaseGate,
} from "../support/direct-control-effects-snapshot.js";
import {
  argumentsFor,
  qualifiesLiveStaleGenerationSuppression,
  readEffects,
  releaseActionIntentGate,
} from "../support/direct-control-effects-stale.js";
import { expireExecutionLeaseAfterOwnerExitForQualification } from "../support/lease-qualification.js";
import { startProductionFixture } from "../support/production-fixture.js";
import {
  admitRootWorkThroughPublicConversation,
  createFunctionalProject,
  makePublicClient,
  waitForPublic,
} from "../support/public-client.js";

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop();
});

const qualifies = (action: ActionKind, boundary: Boundary) =>
  it(`${action} commits its direct effect with the P9 terminal/action handoff at ${boundary}`, async () => {
    const marker = `P9-${action}-${crypto.randomUUID().slice(0, 7)}`;
    const events: Probe[] = [];
    const targetCalls = { count: 0 };
    let armed = false;
    let seedWaitIssued = false;
    const fixture = await startProductionFixture({
      isolatedPortHandshake: true,
      admitWorkspaceDirectory: true,
      preserveDirectoryOnStop: true,
      reply: (call) => {
        const context = JSON.stringify(call.messages);
        const available = new Set(
          call.tools
            .map((tool) => tool.function?.name)
            .filter((name): name is string => name !== undefined),
        );
        if (
          context.includes(marker) &&
          available.has("assign_work") &&
          !available.has("claim_completion")
        ) {
          return context.includes("WorkAssigned(")
            ? { _tag: "Text", text: `Work admitted for ${marker}.` }
            : {
                _tag: "ToolCall",
                name: "assign_work",
                arguments: {
                  objective: `Complete ${marker}.`,
                  why: "qualify P9 direct Control action effect takeover",
                  constraints: [],
                  completionExpectation: `Verify ${marker}.`,
                  verificationMission: {
                    goal: `Verify ${marker}.`,
                    criteria: [
                      {
                        criterionId: "p9-direct-control-effect",
                        requirement: `verify ${marker}`,
                        required: true,
                      },
                    ],
                    riskRequirements: [],
                  },
                  reason: "P9 direct Control effect takeover fixture",
                },
              };
        }
        if (available.has(action)) {
          if (!armed) {
            seedWaitIssued = true;
            return manualWait(`seed P9 control takeover ${marker}`);
          }
          if (targetCalls.count === 0) {
            targetCalls.count += 1;
            return {
              _tag: "ToolCall",
              name: action,
              arguments: argumentsFor(action, marker),
            };
          }
          return {
            _tag: "Text",
            text: `Observed durable ${action} for ${marker}.`,
          };
        }
        if (available.has("claim_completion")) {
          seedWaitIssued = true;
          return manualWait(`seed P9 control takeover ${marker}`);
        }
        return { _tag: "Text", text: `Observed ${marker}.` };
      },
      onDaemonStdout: (line) => {
        try {
          const event = JSON.parse(line) as Probe;
          if (event.tag === "AH10_PROBE") events.push(event);
        } catch {
          // The fixture retains stdout and stderr for failure diagnostics.
        }
      },
    });
    fixtures.push(fixture);
    mkdirSync(resolve(fixture.directory, "ah10-gates"), { recursive: true });
    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      `P9 ${action} direct effect takeover`,
      { resourceSelection: "Profile" },
    );
    const work = await admitRootWorkThroughPublicConversation(
      client,
      project,
      marker,
      `Please admit Work ${marker} for direct Control recovery.`,
    );
    const waitingWork = await waitForPublic(
      () =>
        client.view<{
          workId?: string;
          revision: number;
          status: string;
          activeExecution?: unknown;
        } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
      (current) =>
        seedWaitIssued &&
        current?.workId === work.workId &&
        current.status === "Open" &&
        current.activeExecution === undefined,
    );
    if (waitingWork?.workId !== work.workId) {
      throw new Error(
        "P9 direct Control fixture did not reach its Manual wait",
      );
    }

    await fixture.crash();
    armed = true;
    await fixture.restart({
      entry: childEntry,
      daemonEnvironment: {
        ...windowsTestEnvironment(),
        ARBOR_AH10_ROLE: "old",
        ARBOR_AH10_CONTROL_EFFECT_BOUNDARY: boundary,
        ARBOR_AH10_CONTROL_EFFECT_KIND: action,
        ARBOR_AH10_GATE_ACTION_KIND: action,
      },
    });
    await client.command(project.projectId, "SteerWork", {
      workId: work.workId,
      workspaceId: project.rootWorkspaceId,
      expectedWorkRevision: waitingWork.revision,
      steer: {
        severity: "Normal",
        guidance: `Resume P9 action ${action} for ${marker}.`,
      },
      provenance: { source: "HumanInput" },
    });
    if (boundary !== "AH7AfterActionIntentCommit") {
      await releaseActionIntentGate({
        fixture,
        events,
        role: "old",
        action,
      });
    }
    const oldProbe = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === boundary &&
            event.actionKind === action &&
            (boundary === "AH7AfterActionIntentCommit" ||
              event.controlEffectGate === true),
        ),
      (event) => event !== undefined,
      60_000,
    ).catch((error: unknown) => {
      throw new Error(
        `old ${boundary} probe was absent: ${error instanceof Error ? error.message : String(error)}; events=${JSON.stringify(events)}; action=${JSON.stringify(readEffects(fixture.databaseFile, { action, workId: work.workId, parentWorkspaceId: project.rootWorkspaceId, marker }))}; daemonErrors=${fixture.daemonErrors.join(" | ")}; providerCalls=${fixture.providerCalls.length}`,
      );
    });
    if (oldProbe === undefined) throw new Error(`missing ${boundary} probe`);
    if (oldProbe.logicalActionId === undefined) {
      throw new Error("old action probe has no LogicalActionId");
    }
    const beforeRestart = readEffects(fixture.databaseFile, {
      action,
      workId: work.workId,
      parentWorkspaceId: project.rootWorkspaceId,
      marker,
    });
    expect(beforeRestart.effectCount).toBe(
      boundary === "AH7AfterActionResultCommit" ||
        boundary === "AH9AfterTerminalActionCommit"
        ? 1
        : 0,
    );
    if (action === "propose_workspace") {
      const expectedCommitted = boundary === "AH7AfterActionResultCommit";
      expect(beforeRestart.formationFulfillmentCount).toBe(
        expectedCommitted ? 1 : 0,
      );
      expect(beforeRestart.governanceInboxCount).toBe(
        expectedCommitted ? 1 : 0,
      );
    }
    if (beforeRestart.action === undefined) {
      throw new Error(`${action} P9 action record was not queryable`);
    }
    expect(beforeRestart.action.state).toBe(
      boundary === "AH7AfterActionResultCommit" ||
        boundary === "AH9AfterTerminalActionCommit"
        ? "Applied"
        : "Pending",
    );

    await fixture.crash();
    await expireExecutionLeaseAfterOwnerExitForQualification({
      databaseFile: fixture.databaseFile,
      executionId: oldProbe.executionId,
      daemon: {
        crash: fixture.crash,
        snapshot: fixture.daemonProcessSnapshot,
      },
    });
    const newDaemon = await fixture.startAdditionalDaemon({
      entry: childEntry,
      daemonEnvironment: {
        ...windowsTestEnvironment(),
        ARBOR_AH10_ROLE: "new",
        ARBOR_AH10_CONTROL_EFFECT_KIND: action,
        ARBOR_AH10_GATE_ACTION_KIND: action,
      },
      onStdout: (line) => {
        try {
          const event = JSON.parse(line) as Probe;
          if (event.tag === "AH10_PROBE") events.push(event);
        } catch {
          // The fixture retains stdout and stderr for failure diagnostics.
        }
      },
    });
    await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "new" &&
            event.boundary === "AH10AfterLeaseAcquired" &&
            event.executionId === oldProbe.executionId,
        ),
      (event) => event !== undefined,
      45_000,
    ).catch((error: unknown) => {
      throw new Error(
        `gen1 did not acquire the old Execution lease: ${error instanceof Error ? error.message : String(error)}; snapshot=${JSON.stringify(readEffects(fixture.databaseFile, { action, workId: work.workId, parentWorkspaceId: project.rootWorkspaceId, marker }))}; daemonErrors=${newDaemon.daemonErrors.join(" | ")}`,
      );
    });
    const effectCommittedBeforeCrash =
      boundary === "AH7AfterActionResultCommit" ||
      boundary === "AH9AfterTerminalActionCommit";
    if (!effectCommittedBeforeCrash) {
      await releaseActionIntentGate({
        fixture,
        events,
        role: "new",
        action,
        executionId: oldProbe.executionId,
        logicalActionId: oldProbe.logicalActionId,
      });
    }
    const recovered = await waitForPublic(
      async () =>
        readEffects(fixture.databaseFile, {
          action,
          workId: work.workId,
          parentWorkspaceId: project.rootWorkspaceId,
          marker,
        }),
      (snapshot) =>
        snapshot.effectCount === 1 && snapshot.action?.state === "Applied",
      60_000,
    ).catch((error: unknown) => {
      throw new Error(
        `gen1 did not atomically recover ${action}: ${error instanceof Error ? error.message : String(error)}; daemonErrors=${newDaemon.daemonErrors.join(" | ")}; providerCalls=${fixture.providerCalls.length}`,
      );
    });
    expect(recovered.action).toMatchObject({
      action_kind: action,
      state: "Applied",
    });
    expect(recovered.resultCount).toBe(1);
    if (action === "propose_workspace") {
      expect(recovered.effectCount).toBe(1);
      expect(recovered.formationFulfillmentCount).toBe(1);
      expect(recovered.governanceInboxCount).toBe(1);
    }
    if (boundary === "AH7AfterActionResultCommit") {
      releaseGate(fixture, "new", "action-result");
    }
    expect(targetCalls.count).toBe(1);
    if (action === "claim_completion") {
      expect(recovered.action?.step_state).toBe("SettlementProposed");
    } else {
      expect(recovered.action?.next_action_index).toBe(1);
    }
  });

describe("direct Control effect process takeover", () => {
  const cases: ReadonlyArray<readonly [ActionKind, Boundary]> = [
    ["propose_workspace", "AH7AfterActionIntentCommit"],
    ["propose_workspace", "AH7BeforeActionResultCommit"],
    ["propose_workspace", "AH7AfterActionResultCommit"],
    ["update_plan", "AH7AfterActionIntentCommit"],
    ["update_plan", "AH7BeforeActionResultCommit"],
    ["update_plan", "AH7AfterActionResultCommit"],
    ["claim_completion", "AH7AfterActionIntentCommit"],
    ["claim_completion", "AH7BeforeActionResultCommit"],
    ["claim_completion", "AH9AfterTerminalActionCommit"],
  ];
  for (const [action, boundary] of cases) qualifies(action, boundary);
  qualifiesLiveStaleGenerationSuppression("update_plan");
  qualifiesLiveStaleGenerationSuppression("claim_completion");
});
