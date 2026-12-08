import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AhProbeHit } from "../support/ah-probe-line.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
  proposeAndApproveChildWithInitialWork,
  waitForPublic,
} from "../support/public-client.js";

const fixtures: ProductionFixture[] = [];
const crashChild = resolve("tests/functional/support/ah-crash-child.mjs");

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.stop();
});

const readPromotionSnapshot = (
  databaseFile: string,
  workspaceId: string,
  entryKey: string,
) => {
  const db = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    db.exec("BEGIN DEFERRED");
    const blockers = db
      .prepare(
        "SELECT blocker_id, workspace_id, work_id, open_cycle_id, state FROM work_blockers WHERE open_cycle_id = ? ORDER BY blocker_id",
      )
      .all(entryKey) as Array<{
      blocker_id: string;
      workspace_id: string;
      work_id: string;
      open_cycle_id: string | null;
      state: string;
    }>;
    const inbox = db
      .prepare(
        "SELECT workspace_id, entry_key, kind, summary, consumed_at FROM inbox_entries WHERE workspace_id = ? AND kind = 'WorkBlocked' ORDER BY entry_key",
      )
      .all(workspaceId) as Array<{
      workspace_id: string;
      entry_key: string;
      kind: string;
      summary: string;
      consumed_at: string | null;
    }>;
    const episode = db
      .prepare(
        `SELECT e.execution_id, e.session_id, e.episode_ref
           FROM executions e
          WHERE e.episode_kind = 'InboxEpisode'
            AND e.workspace_id = ?
            AND e.episode_ref = ?`,
      )
      .all(workspaceId, entryKey) as Array<{
      execution_id: string;
      session_id: string;
      episode_ref: string;
    }>;
    const inboxExecutionId = episode[0]?.execution_id;
    const providerTurns =
      inboxExecutionId === undefined
        ? []
        : (db
            .prepare(
              `SELECT provider_turn_id, execution_id, context_epoch, settled_at,
                      finish_reason
                 FROM provider_turns WHERE execution_id = ?
                ORDER BY provider_turn_id`,
            )
            .all(inboxExecutionId) as Array<{
            provider_turn_id: string;
            execution_id: string;
            context_epoch: number;
            settled_at: string | null;
            finish_reason: string | null;
          }>);
    const providerAttempts =
      inboxExecutionId === undefined
        ? []
        : (db
            .prepare(
              `SELECT pa.provider_turn_id, pa.attempt_no, pa.outcome
                 FROM provider_attempts pa
                 JOIN provider_turns pt
                   ON pt.provider_turn_id = pa.provider_turn_id
                WHERE pt.execution_id = ?
                ORDER BY pa.provider_turn_id, pa.attempt_no`,
            )
            .all(inboxExecutionId) as Array<{
            provider_turn_id: string;
            attempt_no: number;
            outcome: string;
          }>);
    const sessionInputs = db
      .prepare(
        `SELECT session_id, sequence, item_type, source_kind, source_ref, payload_json
           FROM session_entries
          WHERE item_type = 'UserMessage' AND source_kind = 'InboxEntry'
          ORDER BY session_id, sequence`,
      )
      .all() as Array<{
      session_id: string;
      sequence: number;
      item_type: string;
      source_kind: string;
      source_ref: string;
      payload_json: string;
    }>;
    const settledEvents = db
      .prepare(
        "SELECT aggregate_ref, event_type FROM domain_events WHERE event_type = 'ExecutionSettled' AND aggregate_ref = ? ORDER BY sequence",
      )
      .all(entryKey) as Array<{ aggregate_ref: string; event_type: string }>;
    const targetInbox = inbox.filter((entry) => entry.entry_key === entryKey);
    const targetEntryKeys = new Set(
      targetInbox.map((entry) => entry.entry_key),
    );
    const result = {
      blockers,
      inbox: targetInbox,
      episode,
      providerTurns,
      providerAttempts,
      sessionInputs: sessionInputs.filter((item) =>
        targetEntryKeys.has(item.source_ref),
      ),
      settledEvents,
    };
    db.exec("ROLLBACK");
    return result;
  } finally {
    db.close();
  }
};

interface Ah15ProbeHit extends AhProbeHit {
  readonly entryKey?: string;
}

const recordProbe = (hits: Ah15ProbeHit[], line: string) => {
  try {
    const event = JSON.parse(line) as Ah15ProbeHit & {
      readonly tag?: string;
    };
    if (event.tag === "AH_PROBE") hits.push(event);
  } catch {
    // Keep daemon output available through the fixture for failure diagnostics.
  }
};

const manualWait = (reason: string) => ({
  _tag: "ToolCall" as const,
  name: "wait",
  arguments: {
    reason,
    waitSpec: { mode: "Any", conditions: [{ _tag: "Manual" }] },
  },
});

describe("Inbox input promotion process crash", () => {
  for (const boundary of [
    "AH15BeforeInboxPromotionCommit",
    "AH15AfterInboxPromotionCommit",
  ] as const) {
    it(`recovers one MessageId after killing the daemon at ${boundary}`, async () => {
      const childMarker = `AH15-CHILD-${crypto.randomUUID().slice(0, 8)}`;
      const messageMarker = `AH15-MESSAGE-${crypto.randomUUID().slice(0, 8)}`;
      const hits: Ah15ProbeHit[] = [];
      let childDecisionRequests = 0;
      let childInitialDecisionRequests = 0;
      let childActionIssued = false;
      let senderWorkspaceId = "";
      const daemonOutput: string[] = [];
      // The child's send_message decision is held here until the test has
      // finished every daemon-dependent setup step. Without this gate the
      // daemon autonomously drives child → SendMessage → parent Inbox
      // promotion right after RecordDecision, racing the public-view polling
      // in proposeAndApproveChildWithInitialWork. When the daemon wins, the
      // AH15Before probe parks inside tx.transact — the SQLite adapter
      // serializes every transaction behind one permit, so the paused probe
      // freezes all daemon DB work including public views — and the test's
      // next unbounded view fetch hangs past every waitFor deadline. The
      // AH15After probe fires outside the transaction, which is why only the
      // Before variant hangs. Holding the scripted provider response (rather
      // than replying with a Manual wait) keeps the child execution in flight
      // without settling it as Yielded and without holding any DB lock.
      let releaseChildSendDecision: () => void = () => {};
      const childSendDecisionReleased = new Promise<void>((resolve) => {
        releaseChildSendDecision = resolve;
      });
      let childSendDecisionHeld = false;
      const fixture = await startProductionFixture({
        isolatedPortHandshake: true,
        admitWorkspaceDirectory: true,
        beforeResponse: (call) => {
          const context = JSON.stringify(call.messages);
          const available = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          // Match only the Child WorkEpisode initial decision turn (`claim_completion`
          // is WorkEpisode-only and absent from Parent InboxEpisode, which also exposes `escalate`).
          const isChildSendDecision =
            !childSendDecisionHeld &&
            context.includes(childMarker) &&
            available.has("claim_completion") &&
            available.has("escalate") &&
            !context.includes("W2W Escalate:NeedClarification") &&
            !call.messages.some((message) => message.role === "tool");
          if (!isChildSendDecision) return Promise.resolve(undefined);
          childSendDecisionHeld = true;
          return childSendDecisionReleased.then(() => "respond" as const);
        },
        reply: (call) => {
          const context = JSON.stringify(call.messages);
          const available = new Set(
            call.tools
              .map((tool) => tool.function?.name)
              .filter((name): name is string => name !== undefined),
          );
          const latestUser = [...call.messages]
            .reverse()
            .find((message) => message.role === "user")?.content;
          if (
            available.has("propose_workspace") &&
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
                rationale: "AH15 Inbox promotion process fixture",
                responsibilityDraft: {
                  purpose: `send one Query containing ${messageMarker}`,
                  ownedResponsibilities: [messageMarker],
                  obligations: [`send one message ${messageMarker}`],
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
                  objective: `For ${childMarker}, send one Query to the parent containing ${messageMarker}.`,
                  why: "qualify Inbox append/consume recovery across daemon restart",
                  constraints: ["send exactly one Query"],
                  completionExpectation:
                    "the parent Inbox promotes the Query exactly once",
                  verificationMission: {
                    goal: `Verify exact Inbox promotion for ${messageMarker}`,
                    criteria: [
                      {
                        criterionId: "ah15-single-promotion",
                        requirement:
                          "the exact MessageId is promoted once and consumed",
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
            available.has("claim_completion") &&
            available.has("escalate") &&
            !context.includes("W2W Escalate:NeedClarification") &&
            !call.messages.some((message) => message.role === "tool")
          ) {
            childInitialDecisionRequests += 1;
          }
          if (
            context.includes(childMarker) &&
            available.has("claim_completion") &&
            available.has("escalate") &&
            !context.includes("W2W Escalate:NeedClarification") &&
            !childActionIssued
          ) {
            childDecisionRequests += 1;
            childActionIssued = true;
            return {
              _tag: "ToolCall",
              name: "escalate",
              arguments: {
                category: "NeedClarification",
                summary: `Please clarify ${messageMarker}.`,
                triedSummary: `Checked local workspace for ${messageMarker}.`,
              },
            };
          }
          if (
            senderWorkspaceId.length > 0 &&
            context.includes("W2W Escalate:NeedClarification")
          ) {
            return {
              _tag: "Text",
              text: `Received AH15 Inbox ${messageMarker}`,
            };
          }
          return manualWait(`wait after AH15 ${messageMarker}`);
        },
        firstDaemonEntry: crashChild,
        daemonEnvironment: { ARBOR_AH_BOUNDARY: boundary },
        onDaemonStdout: (line) => {
          daemonOutput.push(line);
          recordProbe(hits, line);
        },
      });
      fixtures.push(fixture);
      const baseUrlBeforeCrash = fixture.baseUrl;
      const client = makePublicClient(fixture.baseUrl);
      const project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `AH15 inbox promotion ${messageMarker}`,
        { resourceSelection: "Profile" },
      );
      const child = await proposeAndApproveChildWithInitialWork(
        client,
        project,
        childMarker,
        `请为职责 ${childMarker} 提议子工作区，并安排首个工作将 ${messageMarker} 作为单条 Query 发给父工作区。`,
        {
          name: `child-${childMarker}`,
          initialWork: {
            objective: `For ${childMarker}, send one Query to the parent containing ${messageMarker}.`,
          },
        },
      ).catch((error: unknown) => {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; formationProvider=${JSON.stringify(fixture.providerCalls.map((call) => ({ tools: call.tools.map((tool) => tool.function?.name), roles: call.messages.map((message) => message.role), hasProposalMarker: JSON.stringify(call.messages).includes(childMarker), hasMessageMarker: JSON.stringify(call.messages).includes(messageMarker) })))}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      });
      const childWorkspaceId = child.workspaceId;
      senderWorkspaceId = childWorkspaceId;
      expect(child.currentWork.objective).toBe(
        `For ${childMarker}, send one Query to the parent containing ${messageMarker}.`,
      );
      // Daemon-dependent setup is complete (the responsibility-tree view poll
      // inside proposeAndApproveChildWithInitialWork was the last public
      // request this scenario makes before the crash boundary); the child may
      // now issue its Query so the daemon walks into the AH15 pause.
      releaseChildSendDecision();

      const hit = await waitForPublic(
        async () => hits.find((candidate) => candidate.boundary === boundary),
        (candidate) => candidate !== undefined,
        30_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH15 probe absent at ${boundary}: ${error instanceof Error ? error.message : String(error)}; childActionOutputs=${childDecisionRequests}; providerCalls=${JSON.stringify(fixture.providerCalls.slice(-4).map((call) => ({ roles: call.messages.map((message) => message.role), messageMarker: JSON.stringify(call.messages).includes(messageMarker), childMarker: JSON.stringify(call.messages).includes(childMarker), tools: call.tools.map((tool) => tool.function?.name) })))}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      });
      if (hit === undefined) {
        throw new Error(
          `AH15 probe absent at ${boundary}; childDecisionRequests=${childDecisionRequests}; calls=${fixture.providerCalls.length}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      }
      expect(hit.executionId).toMatch(/^exe_/u);
      expect(hit.entryKey).toMatch(/^exe_/u);
      if (hit.entryKey === undefined) throw new Error("AH15 entry key absent");
      const entryKey = hit.entryKey;
      const beforeKill = readPromotionSnapshot(
        fixture.databaseFile,
        project.rootWorkspaceId,
        entryKey,
      );
      expect(beforeKill.blockers).toHaveLength(1);
      expect(beforeKill.settledEvents).toEqual([
        {
          aggregate_ref: entryKey,
          event_type: "ExecutionSettled",
        },
      ]);
      const blockerId = beforeKill.blockers[0]?.blocker_id;
      if (blockerId === undefined) throw new Error("AH15 BlockerId is absent");
      expect(beforeKill.blockers[0]).toMatchObject({
        workspace_id: childWorkspaceId,
        open_cycle_id: entryKey,
        state: "Open",
      });
      expect(beforeKill.inbox).toEqual([
        expect.objectContaining({
          workspace_id: project.rootWorkspaceId,
          entry_key: entryKey,
          kind: "WorkBlocked",
        }),
      ]);
      expect(beforeKill.episode).toEqual([
        expect.objectContaining({
          execution_id: hit.executionId,
          episode_ref: entryKey,
        }),
      ]);
      expect(beforeKill.providerTurns).toEqual([]);
      expect(beforeKill.providerAttempts).toEqual([]);
      if (boundary === "AH15BeforeInboxPromotionCommit") {
        expect(beforeKill.inbox[0]?.consumed_at).toBeNull();
        expect(
          beforeKill.sessionInputs.filter(
            (input) => input.session_id === beforeKill.episode[0]?.session_id,
          ),
        ).toEqual([]);
      } else {
        expect(beforeKill.inbox[0]?.consumed_at).not.toBeNull();
        expect(beforeKill.sessionInputs).toEqual([
          expect.objectContaining({
            session_id: beforeKill.episode[0]?.session_id,
            item_type: "UserMessage",
            source_kind: "InboxEntry",
            source_ref: entryKey,
          }),
        ]);
      }

      // crash() waits for the custom AH child to exit before the ordinary
      // nonce-reporting daemon rebinds this fixture's stable URL.
      await fixture.crash();
      const afterKill = readPromotionSnapshot(
        fixture.databaseFile,
        project.rootWorkspaceId,
        entryKey,
      );
      expect(afterKill.blockers).toHaveLength(1);
      expect(afterKill.providerTurns).toEqual([]);
      expect(afterKill.providerAttempts).toEqual([]);
      if (boundary === "AH15BeforeInboxPromotionCommit") {
        expect(afterKill.inbox[0]?.consumed_at).toBeNull();
        expect(
          afterKill.sessionInputs.filter(
            (input) => input.session_id === afterKill.episode[0]?.session_id,
          ),
        ).toEqual([]);
      } else {
        expect(afterKill.inbox[0]?.consumed_at).not.toBeNull();
        expect(afterKill.sessionInputs).toHaveLength(1);
      }

      await fixture.restart();
      expect(fixture.baseUrl).toBe(baseUrlBeforeCrash);
      const startupReports = daemonOutput
        .map((line) => {
          try {
            return JSON.parse(line) as {
              readonly tag?: string;
              readonly nonce?: string;
              readonly pid?: number;
              readonly port?: number;
            };
          } catch {
            return undefined;
          }
        })
        .filter(
          (report) =>
            report?.tag === "FUNCTIONAL_DAEMON_STARTED" ||
            report?.tag === "FUNCTIONAL_DAEMON_LISTENING",
        );
      const started = startupReports.filter(
        (report) => report?.tag === "FUNCTIONAL_DAEMON_STARTED",
      );
      const listening = startupReports.filter(
        (report) => report?.tag === "FUNCTIONAL_DAEMON_LISTENING",
      );
      expect(started).toHaveLength(2);
      expect(listening).toHaveLength(2);
      expect(started[1]?.nonce).not.toBe(started[0]?.nonce);
      expect(started[1]?.pid).not.toBe(started[0]?.pid);
      expect(listening.map((report) => report?.nonce)).toEqual(
        started.map((report) => report?.nonce),
      );
      expect(listening.map((report) => report?.pid)).toEqual(
        started.map((report) => report?.pid),
      );
      expect(listening.map((report) => report?.port)).toEqual([
        Number(new URL(baseUrlBeforeCrash).port),
        Number(new URL(baseUrlBeforeCrash).port),
      ]);
      await waitForPublic(
        async () =>
          readPromotionSnapshot(
            fixture.databaseFile,
            project.rootWorkspaceId,
            entryKey,
          ),
        (snapshot) =>
          snapshot.inbox[0]?.consumed_at !== null &&
          snapshot.sessionInputs.some(
            (input) =>
              input.session_id === snapshot.episode[0]?.session_id &&
              input.source_ref === entryKey,
          ) &&
          snapshot.providerTurns.length === 1 &&
          snapshot.providerTurns[0]?.settled_at !== null &&
          snapshot.providerAttempts.length === 1 &&
          snapshot.providerAttempts[0]?.outcome === "Success" &&
          fixture.providerCalls.some((call) =>
            JSON.stringify(call.messages).includes(
              "W2W Escalate:NeedClarification",
            ),
          ),
        45_000,
      ).catch((error: unknown) => {
        throw new Error(
          `AH15 parent Inbox Provider did not settle once after restart: ${error instanceof Error ? error.message : String(error)}; snapshot=${JSON.stringify(readPromotionSnapshot(fixture.databaseFile, project.rootWorkspaceId, entryKey))}; providerCalls=${fixture.providerCalls.length}; daemon=${fixture.daemonErrors.join(" | ")}`,
        );
      });
      const recovered = readPromotionSnapshot(
        fixture.databaseFile,
        project.rootWorkspaceId,
        entryKey,
      );
      expect(recovered.blockers).toHaveLength(1);
      expect(recovered.blockers[0]?.blocker_id).toBe(blockerId);
      expect(recovered.settledEvents).toEqual([
        { aggregate_ref: entryKey, event_type: "ExecutionSettled" },
      ]);
      expect(recovered.inbox).toEqual([
        expect.objectContaining({
          entry_key: entryKey,
          consumed_at: expect.any(String),
        }),
      ]);
      expect(recovered.sessionInputs).toEqual([
        expect.objectContaining({
          session_id: recovered.episode[0]?.session_id,
          item_type: "UserMessage",
          source_kind: "InboxEntry",
          source_ref: entryKey,
          payload_json: expect.stringContaining(entryKey),
        }),
      ]);
      expect(recovered.episode).toEqual([
        expect.objectContaining({
          execution_id: hit.executionId,
          session_id: beforeKill.episode[0]?.session_id,
          episode_ref: entryKey,
        }),
      ]);
      expect(recovered.providerTurns).toHaveLength(1);
      expect(recovered.providerTurns[0]).toMatchObject({
        execution_id: hit.executionId,
        context_epoch: 0,
        settled_at: expect.any(String),
      });
      expect(recovered.providerAttempts).toEqual([
        expect.objectContaining({
          provider_turn_id: recovered.providerTurns[0]?.provider_turn_id,
          attempt_no: 0,
          outcome: "Success",
        }),
      ]);
      expect(childDecisionRequests).toBe(1);
      expect(childInitialDecisionRequests).toBe(1);
      expect(
        fixture.providerCalls.filter((call) =>
          JSON.stringify(call.messages).includes(
            "W2W Escalate:NeedClarification",
          ),
        ),
      ).toHaveLength(1);
      expect(fixture.daemonErrors).toEqual([]);
    }, 180_000);
  }
});
