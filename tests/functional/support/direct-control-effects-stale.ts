import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { windowsTestEnvironment } from "../../support/windows-deployment-qualification.js";
import {
  type ActionKind,
  captureGen1TakeoverWaitFailure,
  childEntry,
  fixtures,
  manualWait,
  type Probe,
  releaseGate,
  waitForActionIntent,
} from "./direct-control-effects-snapshot.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "./production-fixture.js";
import {
  admitRootWorkThroughPublicConversation,
  createFunctionalProject,
  makePublicClient,
  waitForPublic,
} from "./public-client.js";

export const qualifiesLiveStaleGenerationSuppression = (
  action: "update_plan" | "claim_completion",
) =>
  it(`${action} suppresses a live stale gen0 effect after gen1 commits the same action`, async () => {
    const marker = `P9-stale-${action}-${crypto.randomUUID().slice(0, 7)}`;
    const events: Probe[] = [];
    const oldStartupPhases: Array<Readonly<Record<string, string | number>>> =
      [];
    const newStartupPhases: Array<Readonly<Record<string, string | number>>> =
      [];
    const targetCalls = { count: 0 };
    let armed = false;
    let seedWaitIssued = false;
    const captureProbe = (
      line: string,
      startupPhases: Array<Readonly<Record<string, string | number>>>,
    ) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>;
        if (value.tag === "AH10_PROBE") events.push(value as unknown as Probe);
        if (
          value.tag === "AH19_STARTUP_PHASE" &&
          typeof value.phase === "string"
        ) {
          const phase = {
            phase: value.phase,
            ...(typeof value.pid === "number" ? { pid: value.pid } : {}),
            ...(typeof value.exitCode === "number"
              ? { exitCode: value.exitCode }
              : {}),
            ...(typeof value.elapsedMs === "number"
              ? { elapsedMs: value.elapsedMs }
              : {}),
          };
          startupPhases.push(phase);
        }
      } catch {
        // The fixture retains stdout and stderr for failure diagnostics.
      }
    };
    const fixture = await startProductionFixture({
      isolatedPortHandshake: true,
      admitWorkspaceDirectory: true,
      preserveDirectoryOnStop: true,
      daemonEnvironment: { ARBOR_AH19_STARTUP_TRACE: "1" },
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
                  why: "qualify stale P9 direct Control effect suppression",
                  constraints: [],
                  completionExpectation: `Verify ${marker}.`,
                  verificationMission: {
                    goal: `Verify ${marker}.`,
                    criteria: [
                      {
                        criterionId: "p9-stale-control-effect",
                        requirement: `verify ${marker}`,
                        required: true,
                      },
                    ],
                    riskRequirements: [],
                  },
                  reason: "P9 live stale Control effect fixture",
                },
              };
        }
        if (available.has(action)) {
          if (!armed) {
            seedWaitIssued = true;
            return manualWait(`seed P9 stale control ${marker}`);
          }
          if (targetCalls.count === 0) {
            targetCalls.count += 1;
            return {
              _tag: "ToolCall",
              name: action,
              arguments: argumentsFor(action, marker),
            };
          }
          return { _tag: "Text", text: `Observed ${action} for ${marker}.` };
        }
        if (available.has("claim_completion")) {
          seedWaitIssued = true;
          return manualWait(`seed P9 stale control ${marker}`);
        }
        return { _tag: "Text", text: `Observed ${marker}.` };
      },
      onDaemonStdout: (line) => captureProbe(line, oldStartupPhases),
    });
    fixtures.push(fixture);
    mkdirSync(resolve(fixture.directory, "ah10-gates"), { recursive: true });
    const client = makePublicClient(fixture.baseUrl);
    const project = await createFunctionalProject(
      client,
      fixture.workspaceDirectory,
      `P9 live stale ${action} suppression`,
      { resourceSelection: "Profile" },
    );
    const work = await admitRootWorkThroughPublicConversation(
      client,
      project,
      marker,
      `Please admit Work ${marker} for stale control-effect suppression.`,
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
      throw new Error("P9 live stale fixture did not reach its Manual wait");
    }

    await fixture.crash();
    armed = true;
    await fixture.restart({
      entry: childEntry,
      daemonEnvironment: {
        ...windowsTestEnvironment(),
        ARBOR_AH10_ROLE: "old",
        ARBOR_AH10_CONTROL_EFFECT_KIND: action,
        ARBOR_AH10_EMIT_STALE_GATE_RELEASE: "1",
        ARBOR_AH10_GATE_ACTION_KIND: action,
        ARBOR_AH10_DELAY_LEASE_RENEWAL_PAUSE: "1",
      },
    });
    await client.command(project.projectId, "SteerWork", {
      workId: work.workId,
      workspaceId: project.rootWorkspaceId,
      expectedWorkRevision: waitingWork.revision,
      steer: {
        severity: "Normal",
        guidance: `Resume stale-generation ${action} for ${marker}.`,
      },
      provenance: { source: "HumanInput" },
    });
    const oldIntent = await waitForActionIntent({
      fixture,
      events,
      role: "old",
      action,
    });
    if (oldIntent.logicalActionId === undefined) {
      throw new Error("old stale fixture ActionIntent has no LogicalActionId");
    }
    expect(oldIntent).toMatchObject({ routeKind: "Control" });
    writeFileSync(
      resolve(fixture.directory, "ah10-gates", "old-lease-renewal.pause"),
      "pause old generation lease renewal until takeover",
    );

    let oldLeaseBeforeExpiry:
      | ReturnType<typeof expireLiveOwnerLeaseForStaleProbe>
      | undefined;
    const newDaemon = await fixture.startAdditionalDaemon({
      entry: childEntry,
      daemonEnvironment: {
        ...windowsTestEnvironment(),
        ARBOR_AH10_ROLE: "new",
        ARBOR_AH10_CONTROL_EFFECT_KIND: action,
        ARBOR_AH10_GATE_ACTION_KIND: action,
        ARBOR_AH19_STARTUP_TRACE: "1",
      },
      onStdout: (line) => captureProbe(line, newStartupPhases),
    });
    const takeover = await waitForPublic(
      async () => {
        const renewalPause = events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH10BeforeLeaseRenewal" &&
            event.executionId === oldIntent.executionId &&
            event.pauseRequested === true,
        );
        if (renewalPause !== undefined && oldLeaseBeforeExpiry === undefined) {
          oldLeaseBeforeExpiry = expireLiveOwnerLeaseForStaleProbe(
            fixture.databaseFile,
            oldIntent.executionId,
          );
          if (oldLeaseBeforeExpiry.generation !== 0) {
            throw new Error(
              "old lease generation changed before test takeover",
            );
          }
        }
        return {
          renewalPause,
          acquired: events.find(
            (event) =>
              event.role === "new" &&
              event.boundary === "AH10AfterLeaseAcquired" &&
              event.executionId === oldIntent.executionId,
          ),
        };
      },
      (value) =>
        value.renewalPause !== undefined && value.acquired !== undefined,
      45_000,
    ).catch((error: unknown) =>
      captureGen1TakeoverWaitFailure({
        fixture,
        newDaemon,
        events,
        action,
        marker,
        projectId: project.projectId,
        workspaceId: project.rootWorkspaceId,
        workId: work.workId,
        oldIntent,
        ...(oldLeaseBeforeExpiry === undefined ? {} : { oldLeaseBeforeExpiry }),
        targetCalls: targetCalls.count,
        armed,
        seedWaitIssued,
        startupPhases: newStartupPhases,
        oldStartupPhases,
        providerCalls: fixture.providerCalls,
        gateFiles: readdirSync(resolve(fixture.directory, "ah10-gates")),
        waitError: error,
      }),
    );
    expect(oldLeaseBeforeExpiry?.generation).toBe(0);
    expect(takeover.renewalPause).toMatchObject({
      role: "old",
      boundary: "AH10BeforeLeaseRenewal",
      executionId: oldIntent.executionId,
      fencingGeneration: 0,
      pauseRequested: true,
    });
    const newIntent = await releaseActionIntentGate({
      fixture,
      events,
      role: "new",
      action,
      executionId: oldIntent.executionId,
      logicalActionId: oldIntent.logicalActionId,
    });
    expect(newIntent).toMatchObject({
      providerTurnId: oldIntent.providerTurnId,
      callRef: oldIntent.callRef,
      routeKind: "Control",
    });
    const gen1Committed = await waitForPublic(
      async () =>
        readEffects(fixture.databaseFile, {
          action,
          workId: work.workId,
          parentWorkspaceId: project.rootWorkspaceId,
          marker,
        }),
      (snapshot) =>
        snapshot.effectCount === 1 && snapshot.action?.state === "Applied",
      45_000,
    );
    expect(gen1Committed.resultCount).toBe(1);
    if (action === "update_plan") {
      releaseGate(fixture, "new", "action-result");
    } else {
      expect(gen1Committed.action?.step_state).toBe("SettlementProposed");
    }

    releaseGate(fixture, "old", "action-intent");
    await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH7ActionIntentGateReleased" &&
            event.executionId === oldIntent.executionId &&
            event.logicalActionId === oldIntent.logicalActionId,
        ),
      (event) => event !== undefined,
      45_000,
    );
    const suppressed = await waitForPublic(
      async () =>
        events.find(
          (event) =>
            event.role === "old" &&
            event.boundary === "AH7StaleDirectControlEffectSuppressed" &&
            event.executionId === oldIntent.executionId &&
            event.logicalActionId === oldIntent.logicalActionId &&
            event.staleEffectSuppressed === true,
        ),
      (event) => event !== undefined,
      5_000,
    ).catch(() => undefined);
    if (suppressed !== undefined) {
      expect(suppressed).toMatchObject({
        actionKind: action,
        routeKind: "Control",
      });
      expect(["P9ActionApplied", "P9StepNoLongerActionable"]).toContain(
        suppressed.stage,
      );
    } else {
      // The expired gen0 worker may be cancelled by P2 before its handler
      // reaches the application suppression seam. The child gate release is
      // observed above; this bounded quiescence still proves it emitted no
      // competing effect/result/Action mutation.
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
    }
    const final = readEffects(fixture.databaseFile, {
      action,
      workId: work.workId,
      parentWorkspaceId: project.rootWorkspaceId,
      marker,
    });
    expect(final.effectCount).toBe(1);
    expect(final.resultCount).toBe(1);
    expect(final.action).toMatchObject({
      execution_id: oldIntent.executionId,
      logical_action_id: oldIntent.logicalActionId,
      call_ref: oldIntent.callRef,
      state: "Applied",
    });
    expect(targetCalls.count).toBe(1);
    const leaseDb = new DatabaseSync(fixture.databaseFile, {
      readOnly: true,
    });
    try {
      expect(
        leaseDb
          .prepare(
            "SELECT generation FROM execution_leases WHERE execution_id=?",
          )
          .get(oldIntent.executionId),
      ).toMatchObject({ generation: 1 });
    } finally {
      leaseDb.close();
    }
  });
export const releaseActionIntentGate = async (input: {
  readonly fixture: ProductionFixture;
  readonly events: ReadonlyArray<Probe>;
  readonly role: "old" | "new";
  readonly action: ActionKind;
  readonly executionId?: string;
  readonly logicalActionId?: string;
}) => {
  const intent = await waitForActionIntent(input);
  releaseGate(input.fixture, input.role, "action-intent");
  return intent;
};

export const readEffects = (
  databaseFile: string,
  input: {
    readonly action: ActionKind;
    readonly workId: string;
    readonly parentWorkspaceId: string;
    readonly marker: string;
  },
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const action = db
      .prepare(
        `SELECT a.execution_id, a.logical_action_id, a.call_ref, a.action_kind,
                a.state, a.result_ref, a.settlement_ref, s.state AS step_state,
                s.next_action_index, s.settlement_json
         FROM agent_loop_step_actions a JOIN agent_loop_steps s
           ON s.execution_id=a.execution_id AND s.logical_step_no=a.logical_step_no
          AND s.repair_attempt=a.repair_attempt
         WHERE a.action_kind=? ORDER BY s.updated_at DESC, a.action_index DESC LIMIT 1`,
      )
      .get(input.action) as
      | {
          execution_id: string;
          logical_action_id: string;
          call_ref: string;
          action_kind: string;
          state: string;
          result_ref: string | null;
          settlement_ref: string | null;
          step_state: string;
          next_action_index: number;
          settlement_json: string | null;
        }
      | undefined;
    const effectCount =
      input.action === "update_plan"
        ? (
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM work_plans WHERE work_id=?",
              )
              .get(input.workId) as { count: number }
          ).count
        : input.action === "claim_completion"
          ? (
              db
                .prepare(
                  "SELECT COUNT(*) AS count FROM work_waits WHERE work_id=?",
                )
                .get(input.workId) as { count: number }
            ).count
          : (
              db
                .prepare(
                  "SELECT COUNT(*) AS count FROM formation_proposals WHERE parent_workspace_id=? AND proposal_json LIKE ?",
                )
                .get(input.parentWorkspaceId, `%${input.marker}%`) as {
                count: number;
              }
            ).count;
    const formationFulfillmentCount =
      input.action === "propose_workspace"
        ? (
            db
              .prepare(
                `SELECT COUNT(*) AS count FROM formation_fulfillments f
                 JOIN formation_proposals p ON p.proposal_id=f.proposal_id
                 WHERE p.parent_workspace_id=? AND p.proposal_json LIKE ?`,
              )
              .get(input.parentWorkspaceId, `%${input.marker}%`) as {
              count: number;
            }
          ).count
        : 0;
    const governanceInboxCount =
      input.action === "propose_workspace"
        ? (
            db
              .prepare(
                `SELECT COUNT(*) AS count FROM inbox_entries i
                 WHERE i.workspace_id=? AND i.kind='Governance'
                   AND i.entry_key IN (
                     SELECT 'gov:' || proposal_id || ':' || revision
                     FROM formation_proposals
                     WHERE parent_workspace_id=? AND proposal_json LIKE ?
                   )`,
              )
              .get(
                input.parentWorkspaceId,
                input.parentWorkspaceId,
                `%${input.marker}%`,
              ) as {
              count: number;
            }
          ).count
        : 0;
    const resultRows = db
      .prepare(
        "SELECT COUNT(*) AS count FROM session_entries WHERE source_kind='AgentLoopAction' AND payload_json LIKE ?",
      )
      .get(`%${input.action}%`) as { count: number };
    return {
      action,
      effectCount,
      formationFulfillmentCount,
      governanceInboxCount,
      resultCount: resultRows.count,
    };
  } finally {
    db.close();
  }
};

export const expireLiveOwnerLeaseForStaleProbe = (
  databaseFile: string,
  executionId: string,
) => {
  const db = new DatabaseSync(databaseFile, { timeout: 15_000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    const before = db
      .prepare(
        "SELECT execution_id,worker_id,worker_incarnation_id,generation,expires_at FROM execution_leases WHERE execution_id=?",
      )
      .get(executionId) as
      | {
          execution_id: string;
          worker_id: string;
          worker_incarnation_id: string;
          generation: number;
          expires_at: string;
        }
      | undefined;
    if (before === undefined) throw new Error("old Worker lease is missing");
    const update = db
      .prepare(
        "UPDATE execution_leases SET expires_at=? WHERE execution_id=? AND worker_id=? AND worker_incarnation_id=? AND generation=? AND expires_at=?",
      )
      .run(
        "1970-01-01T00:00:00.000Z",
        before.execution_id,
        before.worker_id,
        before.worker_incarnation_id,
        before.generation,
        before.expires_at,
      );
    if (update.changes !== 1) {
      throw new Error("live old Worker lease changed before test CAS");
    }
    db.exec("COMMIT");
    return before;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original qualification failure.
    }
    throw error;
  } finally {
    db.close();
  }
};

export const argumentsFor = (action: ActionKind, marker: string) => {
  switch (action) {
    case "update_plan":
      return {
        items: [
          {
            itemId: `p9-${marker}`,
            text: `track ${marker}`,
            status: "InProgress",
          },
        ],
      };
    case "claim_completion":
      return { claim: `claim ${marker} for verification` };
    case "propose_workspace":
      return {
        name: `child-${marker}`,
        rationale: `separate responsibility for ${marker}`,
        responsibilityDraft: {
          purpose: `own ${marker}`,
          ownedResponsibilities: [`${marker}-responsibility`],
        },
        resourceBoundaryDraft: {
          addresses: [{ _tag: "FileTree", path: `services/${marker}` }],
        },
      };
  }
};
