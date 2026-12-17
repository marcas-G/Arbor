import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  activeExecutionId,
  boundaries,
  expireLeaseAfterCrash,
  resolutionBoundaries,
  seedExactActionDenial,
  snapshot,
} from "../support/agent-loop-legacy-attention-crash-helpers.js";
import {
  type AhProbeHit,
  recordAhProbeLine,
} from "../support/ah-probe-line.js";
import {
  type CapturedProviderCall,
  type ProductionFixture,
  type ProviderResponseGate,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
  proposeAndApproveChildWithInitialWork,
  submitHumanMessage,
  waitForApproval,
  waitForPublic,
} from "../support/public-client.js";

const fixtures: ProductionFixture[] = [];
const crashChild = resolve("tests/functional/support/ah-crash-child.mjs");

const holdFirstMatchingTurn = (
  matches: (call: CapturedProviderCall, tools: Set<string>) => boolean,
): {
  readonly beforeResponse: ProviderResponseGate;
  readonly waitUntilEntered: () => Promise<CapturedProviderCall>;
  readonly abort: () => void;
} => {
  let enteredResolve!: (call: CapturedProviderCall) => void;
  const entered = new Promise<CapturedProviderCall>((resolveEntered) => {
    enteredResolve = resolveEntered;
  });
  let abortResolve!: () => void;
  const aborted = new Promise<void>((resolveAbort) => {
    abortResolve = resolveAbort;
  });
  let held = false;
  return {
    beforeResponse: async (call) => {
      const tools = new Set(
        call.tools
          .map((tool) => tool.function?.name)
          .filter((name): name is string => name !== undefined),
      );
      if (!held && matches(call, tools)) {
        held = true;
        enteredResolve(call);
        await aborted;
        return "abort";
      }
      return "respond";
    },
    waitUntilEntered: () => entered,
    abort: () => abortResolve(),
  };
};

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop();
});

describe("legacy-action disposition Attention process recovery", () => {
  it.each(boundaries)(
    "%s preserves the failure tuple and converges to one public ActionRequired row",
    async (boundary) => {
      const marker = `AH14-ATTN-${crypto.randomUUID().slice(0, 8)}`;
      const hits: AhProbeHit[] = [];
      const daemonOutput: string[] = [];
      let targetProviderCalls = 0;
      let assignWorkSent = false;
      const objective = `Read proof.txt for ${marker}.`;
      const workSeed = {
        objective,
        why: "qualify ambiguous legacy action evidence",
        constraints: [],
        completionExpectation: "legacy side effects are not guessed",
        verificationMission: {
          goal: `Verify AH14 ambiguous ${marker}`,
          criteria: [
            {
              criterionId: "legacy-action-proof",
              requirement:
                "the action is not replayed without disposition proof",
              required: true,
            },
          ],
          riskRequirements: [],
        },
      };
      const heldWorkRead = holdFirstMatchingTurn(
        (call, tools) =>
          tools.has("claim_completion") &&
          tools.has("dispatch_executor") &&
          JSON.stringify(call.messages).includes(marker),
      );
      const fixture = await startProductionFixture({
        admitWorkspaceDirectory: true,
        reply: (call) => {
          const hasMarker = JSON.stringify(call.messages).includes(marker);
          const tools = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          if (hasMarker && tools.has("assign_work") && !assignWorkSent) {
            assignWorkSent = true;
            return {
              _tag: "ToolCall",
              name: "assign_work",
              arguments: {
                ...workSeed,
                reason: "AH14 root functional seed",
              },
            };
          }
          if (
            hasMarker &&
            tools.has("claim_completion") &&
            tools.has("dispatch_executor")
          ) {
            if (targetProviderCalls > 1)
              return { _tag: "HttpError", status: 429 };
            return {
              _tag: "ToolCall",
              name: "dispatch_executor",
              arguments: {
                mode: "WarmMain",
                goal: `Read proof.txt for ${marker}.`,
              },
            };
          }
          return { _tag: "Text", text: "AH14 seed" };
        },
        beforeResponse: heldWorkRead.beforeResponse,
        onResponseSent: (call) => {
          const toolNames = call.tools.map((tool) => tool.function?.name);
          if (
            JSON.stringify(call.messages).includes(marker) &&
            toolNames.includes("claim_completion") &&
            toolNames.includes("dispatch_executor")
          ) {
            targetProviderCalls += 1;
          }
        },
        onDaemonStdout: (line) => {
          daemonOutput.push(line);
          recordAhProbeLine(hits, line);
        },
      });
      fixtures.push(fixture);
      const client = makePublicClient(fixture.baseUrl);
      const project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `AH14 ambiguous ${marker}`,
        { resourceSelection: "Profile" },
      );
      await submitHumanMessage(
        client,
        project,
        `Please create and start ${marker}.`,
      );
      const approval = await waitForApproval(client, project, marker);
      await client.command(project.projectId, "ResolveControlApproval", {
        approvalId: approval.approvalId,
        expectedRevision: approval.revision,
        decision: "Approve",
        reason: "AH14 recovery test approved exact root Work",
      });
      await waitForPublic(
        () =>
          client.view<{
            entries: Array<{ body?: string }>;
          }>("transcript", {
            workspaceId: project.rootWorkspaceId,
            conversationOnly: true,
            limit: 20,
          }),
        (value) => value.entries.some((entry) => entry.body === "AH14 seed"),
        45_000,
      );
      const currentWork = await waitForPublic(
        () =>
          client.view<{
            workId?: string;
            objective: string;
            revision: number;
            status: string;
          } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
        (value) => value?.objective === objective && value.workId !== undefined,
      );
      expect(currentWork).toMatchObject({ revision: 0, status: "Open" });
      await heldWorkRead.waitUntilEntered();
      await fixture.crash();
      heldWorkRead.abort();
      const executionId = activeExecutionId(
        fixture.databaseFile,
        project.rootWorkspaceId,
      );
      await expireLeaseAfterCrash(fixture, executionId);
      await fixture.restart({
        entry: crashChild,
        daemonEnvironment: { ARBOR_AH_BOUNDARY: "AH3BeforeStepAvailable" },
      });
      const initial = await waitForPublic(
        async () => hits,
        (value) =>
          value.some((hit) => hit.boundary === "AH3BeforeStepAvailable"),
        // The qualification seam establishes lease expiry only after the old
        // process has exited; this bound covers real restart/recovery work.
        30_000,
      );
      const providerTurnId = initial.find(
        (hit) => hit.boundary === "AH3BeforeStepAvailable",
      )?.providerTurnId;
      if (providerTurnId === undefined) {
        throw new Error(
          `AH14 fixture lacks exact ProviderTurn identity; output=${daemonOutput.slice(-8).join(" | ")}`,
        );
      }
      await fixture.crash();
      const db = new DatabaseSync(fixture.databaseFile);
      try {
        const provider = db
          .prepare(
            "SELECT execution_id FROM provider_turns WHERE provider_turn_id = ?",
          )
          .get(providerTurnId) as { execution_id?: string } | undefined;
        if (provider?.execution_id === undefined) {
          throw new Error("AH14 ProviderTurn lacks its Execution binding");
        }
        expect(provider.execution_id).toBe(executionId);
        const changed = db
          .prepare(
            "UPDATE provider_attempts SET success_evidence_version = NULL WHERE provider_turn_id = ? AND outcome = 'Success' AND success_evidence_version = 'provider-success-v1'",
          )
          .run(providerTurnId);
        expect(changed.changes).toBe(1);
      } finally {
        db.close();
      }
      const beforeRecovery = snapshot(
        fixture.databaseFile,
        providerTurnId,
        executionId,
      );
      expect(beforeRecovery.facts).toEqual([]);
      expect(beforeRecovery.failureEvents).toEqual([]);

      await expireLeaseAfterCrash(fixture, executionId);

      await fixture.restart({
        entry: crashChild,
        daemonEnvironment: { ARBOR_AH_BOUNDARY: boundary },
      });
      await waitForPublic(
        async () => hits,
        (value) => value.some((hit) => hit.boundary === boundary),
        45_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH14 failure-commit probe absent; providerCalls=${targetProviderCalls}; daemon=${fixture.daemonErrors.join(" | ")}; output=${daemonOutput.slice(-12).join(" | ")}; cause=${error instanceof Error ? error.message : String(error)}`,
        );
      });
      await fixture.crash();
      await expireLeaseAfterCrash(fixture, executionId);
      const afterBoundary = snapshot(
        fixture.databaseFile,
        providerTurnId,
        executionId,
      );
      expect(afterBoundary.step).toEqual(beforeRecovery.step);
      expect(afterBoundary.actions).toEqual([]);
      expect(afterBoundary.p4Invocations).toEqual([]);
      expect(afterBoundary.outputs).toEqual([]);
      expect(afterBoundary.settlements).toEqual(beforeRecovery.settlements);
      expect(afterBoundary.attempts).toHaveLength(
        beforeRecovery.attempts.length,
      );
      expect(afterBoundary.attempts.at(-1)).toMatchObject({
        provider_turn_id: providerTurnId,
        outcome: "Success",
        success_evidence_version: null,
      });
      if (boundary === "AH14BeforeLegacyAdoptionAttentionCommit") {
        expect(afterBoundary.facts).toEqual([]);
        expect(afterBoundary.failureEvents).toEqual([]);
      } else {
        expect(afterBoundary.facts).toHaveLength(1);
        expect(afterBoundary.failureEvents).toHaveLength(1);
        expect(afterBoundary.facts[0]).toMatchObject({
          attention_fact_id: expect.stringMatching(/^att_[0-9a-f]{64}$/u),
          event_id: afterBoundary.failureEvents[0]?.event_id,
          project_id: project.projectId,
          execution_id: executionId,
          workspace_id: project.rootWorkspaceId,
          provider_turn_id: providerTurnId,
          failure_code: "LegacyActionDispositionUnproven",
        });
      }

      await fixture.restart();
      const view = await waitForPublic(
        () =>
          client.view<{
            rows: Array<{
              source: string;
              severity: string;
              targetWorkspaceId: string;
              dedupKey: string;
              summaryRef: string;
              failureCode?: string;
            }>;
          }>("attention", { projectId: project.projectId }),
        (value) =>
          value.rows.some(
            (row) => row.source === "LegacyAdoptionEvidenceInsufficient",
          ),
        45_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH14 P10 row absent after restart; snapshot=${JSON.stringify(snapshot(fixture.databaseFile, providerTurnId, executionId))}; daemon=${fixture.daemonErrors.join(" | ")}; providerCalls=${targetProviderCalls}; cause=${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const attentionRows = view.rows.filter(
        (row) => row.source === "LegacyAdoptionEvidenceInsufficient",
      );
      const finalSnapshot = snapshot(
        fixture.databaseFile,
        providerTurnId,
        executionId,
      );
      expect(attentionRows).toHaveLength(1);
      expect(finalSnapshot.facts).toHaveLength(1);
      expect(finalSnapshot.failureEvents).toHaveLength(1);
      expect(finalSnapshot.markers).toHaveLength(1);
      expect(attentionRows[0]).toMatchObject({
        severity: "ActionRequired",
        targetWorkspaceId: project.rootWorkspaceId,
        dedupKey: finalSnapshot.facts[0]?.attention_fact_id,
        summaryRef:
          "Legacy action outcome cannot be proven; operator review is required.",
        failureCode: "LegacyActionDispositionUnproven",
      });
      expect(JSON.stringify(attentionRows[0])).not.toContain(marker);
      expect(targetProviderCalls).toBe(1);
      expect(fixture.daemonErrors).toEqual([]);
      await fixture.restart();
      const stable = await waitForPublic(
        () =>
          client.view<{ rows: Array<{ source: string; dedupKey: string }> }>(
            "attention",
            { projectId: project.projectId },
          ),
        (value) =>
          value.rows.some(
            (row) => row.source === "LegacyAdoptionEvidenceInsufficient",
          ),
        45_000,
      );
      expect(
        stable.rows.filter(
          (row) => row.source === "LegacyAdoptionEvidenceInsufficient",
        ),
      ).toHaveLength(1);
      expect(targetProviderCalls).toBe(1);
    },
    240_000,
  );

  it.each(resolutionBoundaries)(
    "%s atomically adopts the original Step with exact evidence-only resolution",
    async (boundary) => {
      const marker = `AH14-RESOLVE-${crypto.randomUUID().slice(0, 8)}`;
      const childMarker = `AH14-CHILD-${crypto.randomUUID().slice(0, 8)}`;
      const hits: AhProbeHit[] = [];
      const daemonOutput: string[] = [];
      let targetProviderCalls = 0;
      let childEscalated = false;
      let releaseChildEscalate: () => void = () => {};
      const childEscalateReleased = new Promise<void>((resolveRelease) => {
        releaseChildEscalate = resolveRelease;
      });
      let childEscalateHeld = false;
      const heldInboxRead = holdFirstMatchingTurn(
        (call, tools) =>
          !tools.has("claim_completion") &&
          !tools.has("dispatch_executor") &&
          tools.has("read") &&
          JSON.stringify(call.messages).includes(marker),
      );
      const fixture = await startProductionFixture({
        admitWorkspaceDirectory: true,
        reply: (call) => {
          const context = JSON.stringify(call.messages);
          const hasMarker = context.includes(marker);
          const tools = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          const latestUser = [...call.messages]
            .reverse()
            .find((message) => message.role === "user")?.content;
          if (
            tools.has("propose_workspace") &&
            latestUser?.includes(childMarker) === true
          ) {
            if (context.includes("ProposalRecorded(")) {
              return { _tag: "Text", text: `Proposed ${childMarker}` };
            }
            return {
              _tag: "ToolCall",
              name: "propose_workspace",
              arguments: {
                name: `child-${childMarker}`,
                rationale: "AH14 resolution InboxEpisode read fixture",
                responsibilityDraft: {
                  purpose: `escalate ${marker} to parent InboxEpisode`,
                  ownedResponsibilities: [marker],
                  obligations: [`escalate ${marker}`],
                  includes: [],
                  excludes: [],
                  interfaces: [],
                },
                resourceBoundaryDraft: {
                  addresses: [
                    { _tag: "FileTree", path: fixture.workspaceDirectory },
                  ],
                },
                initialWork: {
                  objective: `Escalate ${marker} to parent for ${childMarker}.`,
                  why: "qualify AH14 evidence-only resolution on executable read",
                  constraints: [],
                  completionExpectation:
                    "parent InboxEpisode receives escalation",
                  verificationMission: {
                    goal: `Verify AH14 resolution ${marker}`,
                    criteria: [
                      {
                        criterionId: "legacy-action-proof",
                        requirement:
                          "resume only from exact P4 disposition evidence",
                        required: true,
                      },
                    ],
                    riskRequirements: [],
                  },
                },
              },
            };
          }
          if (
            context.includes(childMarker) &&
            tools.has("claim_completion") &&
            tools.has("escalate") &&
            !childEscalated
          ) {
            childEscalated = true;
            return {
              _tag: "ToolCall",
              name: "escalate",
              arguments: {
                category: "NeedClarification",
                summary: `Please inspect proof.txt for ${marker}.`,
                triedSummary: `Prepared AH14 escalation for ${marker}.`,
              },
            };
          }
          if (
            hasMarker &&
            !tools.has("claim_completion") &&
            !tools.has("dispatch_executor") &&
            tools.has("read")
          ) {
            if (call.messages.some((message) => message.role === "tool")) {
              return {
                _tag: "Text",
                text: `Handled denied read for ${marker}`,
              };
            }
            if (targetProviderCalls > 1)
              return { _tag: "HttpError", status: 429 };
            return {
              _tag: "ToolCall",
              name: "read",
              arguments: {
                target: { mount: "workspace", path: "proof.txt" },
                limit: 200,
              },
            };
          }
          return { _tag: "Text", text: "AH14 resolution seed" };
        },
        beforeResponse: async (call, index) => {
          const context = JSON.stringify(call.messages);
          const tools = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          if (
            !childEscalateHeld &&
            context.includes(childMarker) &&
            tools.has("claim_completion") &&
            tools.has("escalate") &&
            !call.messages.some((message) => message.role === "tool")
          ) {
            childEscalateHeld = true;
            await childEscalateReleased;
            return "respond";
          }
          return heldInboxRead.beforeResponse(call, index);
        },
        onResponseSent: (call) => {
          if (
            JSON.stringify(call.messages).includes(marker) &&
            !call.tools.some(
              (tool) => tool.function?.name === "claim_completion",
            ) &&
            !call.tools.some(
              (tool) => tool.function?.name === "dispatch_executor",
            ) &&
            call.tools.some((tool) => tool.function?.name === "read") &&
            !call.messages.some((message) => message.role === "tool")
          )
            targetProviderCalls += 1;
        },
        onDaemonStdout: (line) => {
          daemonOutput.push(line);
          recordAhProbeLine(hits, line);
        },
      });
      fixtures.push(fixture);
      const client = makePublicClient(fixture.baseUrl);
      const project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `AH14 resolution ${marker}`,
        { resourceSelection: "Profile" },
      );
      await proposeAndApproveChildWithInitialWork(
        client,
        project,
        childMarker,
        `Please propose child workspace ${childMarker} to escalate ${marker}.`,
        {
          name: `child-${childMarker}`,
          initialWork: {
            objective: `Escalate ${marker} to parent for ${childMarker}.`,
          },
        },
      );
      releaseChildEscalate();
      await heldInboxRead.waitUntilEntered();
      await fixture.crash();
      heldInboxRead.abort();
      const executionId = activeExecutionId(
        fixture.databaseFile,
        project.rootWorkspaceId,
      );
      await expireLeaseAfterCrash(fixture, executionId);
      await fixture.restart({
        entry: crashChild,
        daemonEnvironment: { ARBOR_AH_BOUNDARY: "AH3BeforeStepAvailable" },
      });
      const initial = await waitForPublic(
        async () => hits,
        (value) =>
          value.some(
            (hit) =>
              hit.boundary === "AH3BeforeStepAvailable" &&
              hit.providerTurnId?.startsWith(`ptn_${executionId}_`) === true,
          ),
        // The qualification seam establishes lease expiry only after the old
        // process has exited; this bound covers real restart/recovery work.
        30_000,
      );
      const providerTurnId = initial.find(
        (hit) =>
          hit.boundary === "AH3BeforeStepAvailable" &&
          hit.providerTurnId?.startsWith(`ptn_${executionId}_`) === true,
      )?.providerTurnId;
      if (providerTurnId === undefined) {
        throw new Error(
          `AH14 resolution fixture lacks ProviderTurn; ${daemonOutput.slice(-8).join(" | ")}`,
        );
      }
      await fixture.crash();
      const db = new DatabaseSync(fixture.databaseFile);
      try {
        const provider = db
          .prepare(
            "SELECT execution_id FROM provider_turns WHERE provider_turn_id = ?",
          )
          .get(providerTurnId) as { execution_id?: string } | undefined;
        if (provider?.execution_id === undefined)
          throw new Error("AH14 resolution ProviderTurn lacks Execution");
        expect(provider.execution_id).toBe(executionId);
        const changed = db
          .prepare(
            "UPDATE provider_attempts SET success_evidence_version = NULL WHERE provider_turn_id = ? AND outcome = 'Success' AND success_evidence_version = 'provider-success-v1'",
          )
          .run(providerTurnId);
        expect(changed.changes).toBe(1);
      } finally {
        db.close();
      }

      await expireLeaseAfterCrash(fixture, executionId);

      // First persist the original P9 Attention fact, then add a P4 terminal
      // Denied invocation whose P39 binding names this exact decoded action.
      await fixture.restart({
        entry: crashChild,
        daemonEnvironment: {
          ARBOR_AH_BOUNDARY: "AH14AfterLegacyAdoptionAttentionCommit",
        },
      });
      await waitForPublic(
        async () => hits,
        (value) =>
          value.some(
            (hit) => hit.boundary === "AH14AfterLegacyAdoptionAttentionCommit",
          ),
        45_000,
      );
      await fixture.crash();
      await expireLeaseAfterCrash(fixture, executionId);
      const beforeResolution = snapshot(
        fixture.databaseFile,
        providerTurnId,
        executionId,
      );
      expect(beforeResolution.facts).toHaveLength(1);
      expect(beforeResolution.resolutionFacts).toEqual([]);
      expect(beforeResolution.step[0]).toMatchObject({
        state: "Prepared",
        revision: 0,
      });
      const seededAction = seedExactActionDenial(
        fixture.databaseFile,
        providerTurnId,
        executionId,
      );
      expect(seededAction.logicalActionId).toMatch(/^lac_[0-9a-f]{64}$/u);

      await fixture.restart({
        entry: crashChild,
        daemonEnvironment: { ARBOR_AH_BOUNDARY: boundary },
      });
      await waitForPublic(
        async () => hits,
        (value) => value.some((hit) => hit.boundary === boundary),
        45_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH14 resolution probe absent; boundary=${boundary}; daemon=${fixture.daemonErrors.join(" | ")}; output=${daemonOutput.slice(-12).join(" | ")}; cause=${error instanceof Error ? error.message : String(error)}`,
        );
      });
      await fixture.crash();
      await expireLeaseAfterCrash(fixture, executionId);
      const afterResolutionBoundary = snapshot(
        fixture.databaseFile,
        providerTurnId,
        executionId,
      );
      expect(afterResolutionBoundary.facts).toHaveLength(1);
      expect(afterResolutionBoundary.failureEvents).toHaveLength(1);
      expect(afterResolutionBoundary.actions).toEqual([]);
      expect(afterResolutionBoundary.outputs).toEqual(beforeResolution.outputs);
      expect(afterResolutionBoundary.p4Invocations).toHaveLength(1);
      expect(afterResolutionBoundary.attempts).toHaveLength(
        beforeResolution.attempts.length,
      );
      if (boundary === "AH14BeforeLegacyAdoptionResolutionCommit") {
        expect(afterResolutionBoundary.resolutionFacts).toEqual([]);
        expect(afterResolutionBoundary.resolutionEvents).toEqual([]);
        expect(afterResolutionBoundary.step[0]).toMatchObject({
          state: "Prepared",
          revision: 0,
        });
      } else {
        expect(afterResolutionBoundary.resolutionFacts).toHaveLength(1);
        expect(afterResolutionBoundary.resolutionEvents).toHaveLength(1);
        expect(afterResolutionBoundary.step[0]).toMatchObject({
          state: "ProviderResultAvailable",
          revision: 1,
          migration_provenance_json: expect.stringContaining(
            "LegacySettledProviderSuccess",
          ),
        });
      }

      await fixture.restart();
      const afterRestart = await waitForPublic(
        async () => snapshot(fixture.databaseFile, providerTurnId, executionId),
        (value) => value.actions[0]?.state === "TerminalRejected",
        60_000,
      );
      expect(afterRestart.resolutionFacts).toHaveLength(1);
      expect(afterRestart.resolutionEvents).toHaveLength(1);
      expect(afterRestart.actions).toHaveLength(1);
      expect(afterRestart.actions[0]).toMatchObject({
        logical_action_id: seededAction.logicalActionId,
        call_ref: seededAction.callRef,
        state: "TerminalRejected",
      });
      expect(afterRestart.p4Invocations).toHaveLength(1);
      expect(afterRestart.attempts).toHaveLength(
        beforeResolution.attempts.length,
      );
      expect(fixture.daemonErrors).toEqual([]);
    },
    300_000,
  );
});
