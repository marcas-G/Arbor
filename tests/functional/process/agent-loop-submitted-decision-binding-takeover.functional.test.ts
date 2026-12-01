import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveProductionFixtureFailure,
  writeProductionFixtureArchiveSkipped,
} from "../support/fixture-failure-evidence.js";
import { expireExecutionLeaseAfterOwnerExitForQualification } from "../support/lease-qualification.js";
import { startProductionFixture } from "../support/production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
  proposeAndApproveChildWithoutWork,
  waitForPublic,
} from "../support/public-client.js";

import {
  ah10Child,
  availableTools,
  extractCandidateWorkIds,
  fixtures,
  type Probe,
  pushProbe,
  readBindingFacts,
  readProjectFailureSnapshot,
  readRows,
  releaseGate,
  retainedFixtures,
  schedulerSelectionWork,
  selectReceipt,
  submitSchedulerWork,
  workAssignment,
} from "../support/submitted-decision-takeover-helpers.js";
import { verifyGen2AndStopBindingRecovery } from "../support/submitted-decision-takeover-verify.js";

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    if (retainedFixtures.has(fixture)) continue;
    await fixture.stop();
  }
});

describe("Submitted DecisionEpisode binding process recovery", () => {
  it.each([
    { corruption: "workspace", factCommitSide: "before" },
    { corruption: "manifest", factCommitSide: "before" },
    { corruption: "workspace", factCommitSide: "after" },
    { corruption: "manifest", factCommitSide: "after" },
  ] as const)(
    "blocks a $corruption mismatch through gen0→gen1 $factCommitSide-commit kill and gen2 recovery",
    async ({ corruption, factCommitSide }) => {
      const marker = `AH10-P41-${corruption}-${factCommitSide}-${crypto.randomUUID().slice(0, 8)}`;
      const events: Probe[] = [];
      let assignmentsSent = false;
      let waitSent = false;
      let seedWaitSent = false;
      let workspaceReady = false;
      let proposalSent = false;
      let selectionProviderCalls = 0;
      let selectedWorkId: string | undefined;
      let lastProviderToolNames: string[] = [];
      let lastProviderCandidateIds: string[] = [];
      let lastSelectionProviderTools: string[] = [];
      let lastSelectionCandidateIds: string[] = [];
      const childName = `binding-${marker}`;
      const fixture = await startProductionFixture({
        isolatedPortHandshake: true,
        admitWorkspaceDirectory: true,
        preserveDirectoryOnStop: true,
        reply: (call) => {
          const tools = availableTools(call);
          const messageText = JSON.stringify(call.messages);
          lastProviderToolNames = [...tools].sort();
          lastProviderCandidateIds = extractCandidateWorkIds(call.messages);
          if (
            tools.has("propose_workspace") &&
            messageText.includes(`Propose ${childName}`)
          ) {
            if (proposalSent) {
              return { _tag: "Text", text: `Proposed ${childName}` };
            }
            proposalSent = true;
            return {
              _tag: "ToolCall",
              name: "propose_workspace",
              arguments: {
                name: childName,
                rationale:
                  "form a real alternate Workspace for P41 qualification",
                responsibilityDraft: {
                  purpose: `provide an alternate Workspace for ${marker}`,
                  ownedResponsibilities: [marker],
                  obligations: [],
                  includes: [],
                  excludes: [],
                  interfaces: [],
                },
                resourceBoundaryDraft: {
                  addresses: [
                    { _tag: "FileTree", path: fixture.workspaceDirectory },
                  ],
                },
              },
            };
          }
          if (tools.has("select_current_work")) {
            selectionProviderCalls += 1;
            const candidates = extractCandidateWorkIds(call.messages);
            lastSelectionProviderTools = [...tools].sort();
            lastSelectionCandidateIds = candidates;
            if (candidates.length < 2) {
              return { _tag: "HttpError", status: 422 };
            }
            selectedWorkId = candidates[0];
            return {
              _tag: "ToolCall",
              name: "select_current_work",
              arguments: { workId: selectedWorkId },
            };
          }
          if (
            messageText.includes(marker) &&
            tools.has("assign_work") &&
            !tools.has("claim_completion")
          ) {
            return messageText.includes("WorkAssigned(")
              ? { _tag: "Text", text: `Work admitted for ${marker}.` }
              : {
                  _tag: "ToolCall",
                  name: "assign_work",
                  arguments: schedulerSelectionWork(marker),
                };
          }
          if (
            messageText.includes(marker) &&
            tools.has("claim_completion") &&
            !workspaceReady &&
            !seedWaitSent
          ) {
            seedWaitSent = true;
            return {
              _tag: "ToolCall",
              name: "wait",
              arguments: {
                reason: `hold Scheduler seed until public fixture setup completes for ${marker}`,
                waitSpec: {
                  mode: "Any",
                  conditions: [{ _tag: "Manual" }],
                },
              },
            };
          }
          if (
            messageText.includes(marker) &&
            workspaceReady &&
            tools.has("claim_completion") &&
            tools.has("assign_work") &&
            !assignmentsSent
          ) {
            assignmentsSent = true;
            return {
              _tag: "ToolCalls",
              calls: [
                { name: "assign_work", arguments: workAssignment("B", marker) },
                { name: "assign_work", arguments: workAssignment("C", marker) },
              ],
            };
          }
          if (
            messageText.includes(marker) &&
            tools.has("wait") &&
            assignmentsSent &&
            !waitSent
          ) {
            waitSent = true;
            return {
              _tag: "ToolCall",
              name: "wait",
              arguments: {
                reason: `wait while Scheduler chooses one runnable candidate for ${marker}`,
                waitSpec: {
                  mode: "Any",
                  conditions: [{ _tag: "Manual" }],
                },
              },
            };
          }
          return { _tag: "Text", text: `Observed ${marker}.` };
        },
        firstDaemonEntry: ah10Child,
        daemonEnvironment: {
          ARBOR_AH10_ROLE: "old",
          ARBOR_AH10_GATE_ACTION_KIND: "select_current_work",
          ARBOR_AH10_PAUSE_BEFORE_FENCED_RECEIPT: "0",
          ARBOR_AH10_PAUSE_BEFORE_TERMINAL_ACTION: "1",
        },
        onDaemonStdout: (line) => pushProbe(events, line),
      });
      fixtures.push(fixture);
      mkdirSync(resolve(fixture.directory, "ah10-gates"), { recursive: true });

      const client = makePublicClient(fixture.baseUrl);
      const project = await createFunctionalProject(
        client,
        fixture.workspaceDirectory,
        `AH10 P41 ${corruption} mismatch`,
        { resourceSelection: "Profile" },
      );
      const currentWorkId = await submitSchedulerWork(client, project, marker);
      await waitForPublic(
        () =>
          client.view<{
            workId?: string;
            status: string;
            activeExecution?: { executionId: string };
          } | null>("current-work", {
            workspaceId: project.rootWorkspaceId,
          }),
        (work) =>
          seedWaitSent &&
          work?.workId === currentWorkId &&
          work.status === "Open" &&
          work.activeExecution === undefined,
      );
      let foreignWorkspaceId: string | undefined;
      if (corruption === "workspace") {
        const foreignWorkspace = await proposeAndApproveChildWithoutWork(
          client,
          project,
          marker,
          `Propose ${childName} for ${marker}`,
          {
            name: childName,
            rationale: "form a real alternate Workspace for P41 qualification",
            responsibilityDraft: {
              purpose: `provide an alternate Workspace for ${marker}`,
              ownedResponsibilities: [marker],
              obligations: [],
              includes: [],
              excludes: [],
              interfaces: [],
            },
            resourceBoundaryDraft: {
              addresses: [
                { _tag: "FileTree", path: fixture.workspaceDirectory },
              ],
            },
          },
        );
        foreignWorkspaceId = foreignWorkspace.workspaceId;
      }
      workspaceReady = true;
      await client.command(project.projectId, "SteerWork", {
        workId: currentWorkId,
        workspaceId: project.rootWorkspaceId,
        expectedWorkRevision: 0,
        steer: {
          severity: "Normal",
          guidance: `Continue Scheduler selection setup ${marker}.`,
        },
        provenance: { source: "HumanInput" },
      });

      let oldAction: Probe | undefined;
      try {
        oldAction = await waitForPublic(
          async () =>
            events.find(
              (event) =>
                event.role === "old" &&
                event.boundary === "AH7AfterActionIntentCommit" &&
                event.actionKind === "select_current_work" &&
                event.actionIndex === 0,
            ),
          (event) => event !== undefined,
          90_000,
        );
      } catch (waitError) {
        let projectSnapshot: ReturnType<
          typeof readProjectFailureSnapshot
        > | null = null;
        let projectSnapshotError: string | undefined;
        try {
          projectSnapshot = readProjectFailureSnapshot(
            fixture.databaseFile,
            project.projectId,
          );
        } catch (error) {
          projectSnapshotError =
            error instanceof Error ? error.message : String(error);
        }
        let stopError: string | undefined;
        try {
          await fixture.crash();
          await fixture.stop();
        } catch (error) {
          stopError = error instanceof Error ? error.message : String(error);
        }
        const evidence = {
          testCase:
            "AH10 P41 Submitted DecisionEpisode binding process recovery",
          marker,
          corruption,
          factCommitSide,
          failure:
            waitError instanceof Error ? waitError.message : String(waitError),
          failureStage:
            "waiting for the old select_current_work action-intent probe",
          provider: {
            lastToolNames: lastProviderToolNames,
            lastCandidateIds: lastProviderCandidateIds,
            lastCandidateCount: lastProviderCandidateIds.length,
            toolNames: lastSelectionProviderTools,
            candidateIds: lastSelectionCandidateIds,
            candidateCount: lastSelectionCandidateIds.length,
            selectionProviderCalls,
            assignmentsSent,
            waitSent,
            seedWaitSent,
            selectedWorkId: selectedWorkId ?? null,
          },
          oldDaemon: {
            process: fixture.daemonProcessSnapshot(),
            stderrTail: fixture.daemonErrors.slice(-24),
            stopError: stopError ?? null,
          },
          probeTail: events.filter((event) => event.role === "old").slice(-40),
          projectSnapshot,
          projectSnapshotError: projectSnapshotError ?? null,
        };
        retainedFixtures.add(fixture);
        const resultDirectory = process.env.ARBOR_TEST_RESULT_DIRECTORY;
        let evidenceArchiveError: string | undefined;
        if (resultDirectory === undefined || resultDirectory.length === 0) {
          try {
            writeFileSync(
              resolve(fixture.directory, "failure-evidence.json"),
              `${JSON.stringify(
                {
                  ...evidence,
                  archiveSkipped: true,
                  reason: "ARBOR_TEST_RESULT_DIRECTORY is unset",
                  fixtureDirectory: fixture.directory,
                  databaseFile: fixture.databaseFile,
                },
                null,
                2,
              )}\n`,
              { flag: "wx" },
            );
          } catch (error) {
            evidenceArchiveError =
              error instanceof Error ? error.message : String(error);
          }
        } else {
          try {
            archiveProductionFixtureFailure({
              fixture,
              resultDirectory,
              artifactPrefix: "p41-manifest-after-commit-old-action-timeout",
              evidence,
            });
          } catch (archiveError) {
            try {
              writeProductionFixtureArchiveSkipped({
                fixture,
                resultDirectory,
                evidence: {
                  ...evidence,
                  archiveFailure:
                    archiveError instanceof Error
                      ? archiveError.message
                      : String(archiveError),
                },
              });
            } catch (skipError) {
              evidenceArchiveError = [archiveError, skipError]
                .map((error) =>
                  error instanceof Error ? error.message : String(error),
                )
                .join("; ");
            }
          }
        }
        if (evidenceArchiveError !== undefined) {
          console.error(
            `[P41 fixture failure evidence archive error] ${evidenceArchiveError}`,
          );
          if (waitError instanceof Error) {
            Object.assign(waitError, { evidenceArchiveError });
          }
        }
        throw waitError;
      }
      if (oldAction === undefined || selectedWorkId === undefined) {
        throw new Error(
          "Scheduler did not produce the pinned selection action",
        );
      }
      expect(assignmentsSent).toBe(true);
      expect(waitSent).toBe(true);
      expect(selectionProviderCalls).toBe(1);

      const staged = await waitForPublic(
        async () => readRows(fixture.databaseFile),
        (rows) =>
          rows.decisions.length === 1 &&
          rows.decisions[0]?.state === "Pending" &&
          JSON.parse(rows.decisions[0].candidate_work_ids_json).length === 2 &&
          rows.executions.some(
            (execution) =>
              execution.execution_id === oldAction.executionId &&
              execution.episode_kind === "DecisionEpisode",
          ),
        10_000,
      );
      const request = staged.decisions[0];
      if (request === undefined)
        throw new Error("DecisionRequest row is absent");
      const oldWorkspace = staged.workspaces.find(
        (workspace) => workspace.workspace_id === project.rootWorkspaceId,
      );
      expect(oldWorkspace?.current_work_id).toBe(currentWorkId);

      const oldLeasePause = await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "old" &&
              event.boundary === "AH10BeforeLeaseRenewal" &&
              event.executionId === oldAction.executionId,
          ),
        (event) => event !== undefined,
        20_000,
      );
      expect(oldLeasePause?.fencingGeneration).toBe(0);
      const oldLease = staged.leases.find(
        (lease) => lease.execution_id === oldAction.executionId,
      );
      if (oldLease === undefined) throw new Error("gen0 lease row is absent");
      releaseGate(fixture, "old", "lease-renewal");
      await waitForPublic(
        async () =>
          readRows(fixture.databaseFile).leases.find(
            (lease) => lease.execution_id === oldAction.executionId,
          ),
        (lease) =>
          lease !== undefined &&
          Date.parse(lease.expires_at) > Date.parse(oldLease.expires_at) &&
          Date.parse(lease.expires_at) > Date.now(),
        15_000,
      );
      releaseGate(fixture, "old", "action-intent");

      const actionResultPause = await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "old" &&
              event.boundary === "AH9BeforeTerminalActionCommit" &&
              event.executionId === oldAction.executionId &&
              event.actionKind === "select_current_work" &&
              event.actionIndex === 0,
          ),
        (event) => event !== undefined,
        15_000,
      );
      if (actionResultPause === undefined) {
        throw new Error(
          "gen0 did not reach the ActionResult pre-commit boundary",
        );
      }
      const beforeCorruption = readRows(fixture.databaseFile);
      const baseRequest = beforeCorruption.decisions.find(
        (decision) => decision.decision_id === request.decision_id,
      );
      const baseStep = beforeCorruption.steps.find(
        (step) =>
          step.execution_id === oldAction.executionId &&
          step.logical_step_no === 0 &&
          step.repair_attempt === 0 &&
          step.provider_turn_id === oldAction.providerTurnId,
      );
      if (
        baseRequest === undefined ||
        baseStep?.manifest_id === null ||
        baseStep === undefined
      ) {
        throw new Error(
          "Submitted Decision or settled ProviderResult is absent",
        );
      }
      expect(baseRequest).toMatchObject({
        workspace_id: project.rootWorkspaceId,
        state: "Submitted",
        selected_work_id: selectedWorkId,
        revision: 1,
      });
      expect(baseStep).toMatchObject({
        state: "ActionsInProgress",
        next_action_index: 0,
        settlement_json: null,
      });
      const originalReceipt = selectReceipt(
        beforeCorruption,
        project.rootWorkspaceId,
        selectedWorkId,
        (oldWorkspace?.revision ?? 0) + 1,
      );
      expect(originalReceipt).toHaveLength(1);
      const pinnedProviderAttempts = beforeCorruption.attempts.filter(
        (attempt) => attempt.provider_turn_id === oldAction.providerTurnId,
      );
      expect(pinnedProviderAttempts).toHaveLength(1);
      expect(
        beforeCorruption.actions.find(
          (action) => action.logical_action_id === oldAction.logicalActionId,
        ),
      ).toMatchObject({ state: "Pending", observation_source_ref: null });
      expect(
        beforeCorruption.observations.filter((observation) =>
          observation.source_ref.startsWith(
            `observation_${oldAction.executionId}_`,
          ),
        ),
      ).toHaveLength(0);

      const db = new DatabaseSync(fixture.databaseFile);
      try {
        db.exec("PRAGMA busy_timeout = 60000");
        if (corruption === "workspace") {
          if (foreignWorkspaceId === undefined) {
            throw new Error(
              "public Formation did not create an alternate Workspace",
            );
          }
          db.prepare(
            "UPDATE work_selection_decision_requests SET workspace_id = ? WHERE decision_id = ?",
          ).run(foreignWorkspaceId, request.decision_id);
        } else {
          const alternativeManifest = db
            .prepare(
              `SELECT manifest_id FROM model_context_manifests
                WHERE provider_turn_id <> ? ORDER BY created_at, manifest_id LIMIT 1`,
            )
            .get(baseStep.provider_turn_id) as
            | { manifest_id: string }
            | undefined;
          if (
            alternativeManifest === undefined ||
            alternativeManifest.manifest_id === baseStep.manifest_id
          ) {
            throw new Error(
              "No second real AgentLoopStep Manifest is available",
            );
          }
          db.prepare(
            `UPDATE agent_loop_steps SET manifest_id = ?
              WHERE execution_id = ? AND logical_step_no = 0 AND repair_attempt = 0`,
          ).run(alternativeManifest.manifest_id, oldAction.executionId);
        }
      } finally {
        db.close();
      }
      const corrupted = readRows(fixture.databaseFile);
      expect(
        selectReceipt(
          corrupted,
          project.rootWorkspaceId,
          selectedWorkId,
          (oldWorkspace?.revision ?? 0) + 1,
        ),
      ).toEqual(originalReceipt);
      expect(corrupted.commands).toEqual(beforeCorruption.commands);
      expect(corrupted.works).toEqual(beforeCorruption.works);
      expect(corrupted.workspaces).toEqual(beforeCorruption.workspaces);
      expect(corrupted.events).toEqual(beforeCorruption.events);
      expect(corrupted.actions).toEqual(beforeCorruption.actions);
      expect(corrupted.observations).toEqual(beforeCorruption.observations);

      // Gen0 has a submitted decision, settled ProviderResult and pending
      // SelectCurrentWork Action. Its SIGKILL precedes ActionResult commit.
      await fixture.crash();
      const afterGen0Kill = readRows(fixture.databaseFile);
      expect(afterGen0Kill.commands).toEqual(corrupted.commands);
      expect(afterGen0Kill.events).toEqual(corrupted.events);
      expect(afterGen0Kill.actions).toEqual(corrupted.actions);
      expect(afterGen0Kill.observations).toEqual(corrupted.observations);
      const gen0Lease = afterGen0Kill.leases.find(
        (lease) => lease.execution_id === oldAction.executionId,
      );
      if (gen0Lease === undefined) throw new Error("gen0 lease row is absent");
      await expireExecutionLeaseAfterOwnerExitForQualification({
        databaseFile: fixture.databaseFile,
        executionId: oldAction.executionId,
        expected: {
          generation: Number(gen0Lease.generation),
          expiresAt: gen0Lease.expires_at,
        },
        daemon: {
          crash: fixture.crash,
          snapshot: fixture.daemonProcessSnapshot,
        },
      });

      // Gen1 detects the pinned submitted-decision mismatch and is killed
      // either inside the P9 fact/event transaction or immediately after it.
      const gen1 = await fixture.startAdditionalDaemon({
        entry: ah10Child,
        daemonEnvironment: {
          ARBOR_AH10_ROLE: "new",
          ARBOR_AH10_GATE_ACTION_KIND: "select_current_work",
          ARBOR_AH10_PAUSE_AFTER_CONTROL_RETURN: "0",
          ARBOR_WORKSPACE_ID: project.rootWorkspaceId,
          ARBOR_AH10_PAUSE_SUBMITTED_BINDING_FACT: factCommitSide,
        },
        onStdout: (line) => pushProbe(events, line),
      });
      const factBoundary =
        factCommitSide === "before"
          ? "AH10BeforeSubmittedDecisionBindingFactCommit"
          : "AH10AfterSubmittedDecisionBindingFactCommit";
      const factPause = await waitForPublic(
        async () =>
          events.find(
            (event) =>
              event.role === "new" &&
              event.boundary === factBoundary &&
              event.executionId === oldAction.executionId &&
              event.fencingGeneration === 1,
          ),
        (event) => event !== undefined,
        45_000,
      );
      expect(factPause?.logicalActionId).toBe(oldAction.logicalActionId);
      const gen1BoundaryRows = readRows(fixture.databaseFile);
      const gen1BoundaryFacts = readBindingFacts(
        fixture.databaseFile,
        oldAction.executionId,
      );
      const gen1BoundaryEvents = gen1BoundaryRows.events.filter(
        (event) =>
          event.event_type === "SubmittedDecisionBindingEscalated" &&
          event.aggregate_ref === project.rootWorkspaceId,
      );
      expect(gen1BoundaryFacts).toHaveLength(
        factCommitSide === "before" ? 0 : 1,
      );
      expect(gen1BoundaryEvents).toHaveLength(
        factCommitSide === "before" ? 0 : 1,
      );
      expect(gen1BoundaryRows.commands).toEqual(corrupted.commands);
      expect(gen1BoundaryRows.decisions).toEqual(corrupted.decisions);
      expect(gen1BoundaryRows.actions).toEqual(corrupted.actions);
      expect(gen1BoundaryRows.observations).toEqual(corrupted.observations);

      await gen1.crash();
      const afterGen1Kill = readRows(fixture.databaseFile);
      expect(
        readBindingFacts(fixture.databaseFile, oldAction.executionId),
      ).toHaveLength(factCommitSide === "before" ? 0 : 1);
      expect(
        afterGen1Kill.events.filter(
          (event) =>
            event.event_type === "SubmittedDecisionBindingEscalated" &&
            event.aggregate_ref === project.rootWorkspaceId,
        ),
      ).toHaveLength(factCommitSide === "before" ? 0 : 1);
      expect(afterGen1Kill.commands).toEqual(corrupted.commands);
      expect(afterGen1Kill.decisions).toEqual(corrupted.decisions);
      expect(afterGen1Kill.actions).toEqual(corrupted.actions);
      expect(afterGen1Kill.observations).toEqual(corrupted.observations);
      const gen1Lease = afterGen1Kill.leases.find(
        (lease) => lease.execution_id === oldAction.executionId,
      );
      if (gen1Lease === undefined) throw new Error("gen1 lease row is absent");
      await expireExecutionLeaseAfterOwnerExitForQualification({
        databaseFile: fixture.databaseFile,
        executionId: oldAction.executionId,
        expected: {
          generation: Number(gen1Lease.generation),
          expiresAt: gen1Lease.expires_at,
        },
        daemon: {
          crash: gen1.crash,
          snapshot: gen1.daemonProcessSnapshot,
        },
      });

      // Gen2 must either create the rolled-back fact once or read the exact
      // committed fact without duplicating its event, then remain blocked.
      await verifyGen2AndStopBindingRecovery({
        fixture,
        project,
        events,
        oldAction,
        corruption,
        corrupted,
        pinnedProviderAttempts,
        oldWorkspace,
        selectedWorkId,
        originalReceipt,
        selectionProviderCalls,
        gen1DaemonErrors: gen1.daemonErrors,
      });
    },
    240_000,
  );
});
