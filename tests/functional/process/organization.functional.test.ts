import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  f18ProcessCrashMarker,
  hasExpectedFlow18ProcessCrash,
} from "../support/f18-process-crash-oracle.js";
import {
  awaitBeforeOrgDeadline,
  beginOrgStage,
  finishOrgStage,
  fixtures,
  ORG_CASE_TIMEOUT_MS,
  ORG_DIAGNOSTIC_LEAD_MS,
  ORG_PROCESS_CRASH_CASES,
  type OrgCaseDiagnostics,
  readOrgProgressFacts,
  runOrgAfterEachCleanup,
  runOrgStage,
  serialized,
  setActiveOrgCase,
  tools,
  waitForOrgPublic,
  waitForOrgPublicStage,
  writeOrgProgress,
} from "../support/organization-helpers.js";
import { verifyConcurrentOrgRecoveryAndAcceptance } from "../support/organization-verify.js";
import {
  type CapturedProviderCall,
  type ScriptedProviderResponse,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
  submitHumanMessage,
} from "../support/public-client.js";
import { makeWorkProvider } from "../support/work-provider.js";

afterEach(async ({ task }) => {
  await runOrgAfterEachCleanup(task);
});

describe("release-functional long-lived responsibility", () => {
  it.each(ORG_PROCESS_CRASH_CASES)(
    "F18 reconciles and recovers after $boundary",
    async ({
      boundary,
      expectedLeaseGeneration,
      phase: expectedPhase,
      inboxRows,
      completed: wasCompleted,
      attention = false,
    }) => {
      const marker = `F18-CHILD-${crypto.randomUUID().slice(0, 8)}`;
      const startedAtMs = Date.now();
      const run: OrgCaseDiagnostics = {
        boundary,
        marker,
        startedAt: new Date(startedAtMs).toISOString(),
        startedAtMs,
        timeoutMs: ORG_CASE_TIMEOUT_MS,
        requestDeadlineAt:
          startedAtMs + ORG_CASE_TIMEOUT_MS - ORG_DIAGNOSTIC_LEAD_MS,
        deadlineController: new AbortController(),
        stages: [],
        complete: false,
        closed: false,
      };
      setActiveOrgCase(run);
      run.timer = setTimeout(() => {
        run.terminationCheckpoint = {
          capturedAt: new Date().toISOString(),
          elapsedMs: Date.now() - run.startedAtMs,
          activeStage:
            [...run.stages]
              .reverse()
              .find((stage) => stage.outcome === "running")?.name ?? null,
          daemon: run.fixture?.daemonProcessSnapshot() ?? null,
        };
        try {
          writeOrgProgress(run, "case-timeout-checkpoint", {
            checkpoint: run.terminationCheckpoint,
          });
          process.stderr.write(
            `[F18_TIMEOUT_CHECKPOINT] ${JSON.stringify(run.terminationCheckpoint)}\n`,
          );
        } catch (error) {
          process.stderr.write(
            `[F18_TIMEOUT_CHECKPOINT_ERROR] ${error instanceof Error ? error.message : String(error)}\n`,
          );
        } finally {
          run.deadlineController.abort(
            new Error("F18 case absolute request deadline reached"),
          );
        }
      }, run.requestDeadlineAt - Date.now());
      let childDirectory = "";
      let allowParentAcceptance = false;
      const childWorkProvider = makeWorkProvider({ marker, verdict: "Pass" });
      const reply = (call: CapturedProviderCall): ScriptedProviderResponse => {
        const available = tools(call);
        const context = serialized(call);
        const readyResultRef = /rref_[a-f0-9]{64}/u.exec(context)?.[0];
        if (
          available.has("review_delivery") &&
          readyResultRef !== undefined &&
          allowParentAcceptance
        ) {
          return {
            _tag: "ToolCall",
            name: "review_delivery",
            arguments: { resultRef: readyResultRef, decision: "Accept" },
          };
        }
        if (available.has("review_delivery") && readyResultRef !== undefined) {
          return {
            _tag: "Text",
            text: "The result is waiting for durable recovery qualification.",
          };
        }
        if (
          available.has("review_delivery") &&
          available.has("list_workspaces") &&
          context.includes("Child result ready")
        ) {
          return {
            _tag: "ToolCall",
            name: "list_workspaces",
            arguments: { query: marker },
          };
        }
        if (
          available.has("propose_workspace") &&
          !available.has("claim_completion") &&
          context.includes(marker)
        ) {
          if (context.includes("ProposalRecorded(")) {
            return {
              _tag: "Text",
              text: `Proposal for ${marker} awaits governance`,
            };
          }
          return {
            _tag: "ToolCall",
            name: "propose_workspace",
            arguments: {
              name: `child-${marker}`,
              rationale: "independent long-lived responsibility",
              responsibilityDraft: {
                purpose: `own ${marker}`,
                ownedResponsibilities: [marker],
                obligations: ["deliver a verified result"],
                includes: [],
                excludes: [],
                interfaces: [],
              },
              resourceBoundaryDraft: {
                addresses: [{ _tag: "FileTree", path: childDirectory }],
              },
              initialWork: {
                objective: `Complete ${marker}.`,
                why: "exercise child responsibility delivery",
                constraints: ["do not perform external side effects"],
                completionExpectation: "verified child result",
                verificationMission: {
                  goal: `Verify ${marker}`,
                  criteria: [
                    {
                      criterionId: "functional-criterion",
                      requirement: `proof.txt contains FUNCTIONAL_VERIFIED for ${marker}`,
                      required: true,
                    },
                  ],
                  riskRequirements: ["read-only verification"],
                },
              },
            },
          };
        }
        return childWorkProvider(call);
      };

      const fixture = await runOrgStage(
        run,
        "fixture-startup",
        () =>
          startProductionFixture({
            isolatedPortHandshake: true,
            admitWorkspaceDirectory: true,
            preserveDirectoryOnStop: true,
            reply,
            daemonEnvironment: {
              NODE_ENV: "test",
              ARBOR_F18_TEST_LEASE_TTL_MS: "5000",
            },
          }),
        (started) => ({
          httpPort: Number(new URL(started.baseUrl).port),
          daemon: started.daemonProcessSnapshot(),
        }),
      );
      run.fixture = fixture;
      fixtures.push(fixture);
      childDirectory = fixture.workspaceDirectory;
      writeOrgProgress(run, "fixture-ready");
      const client = makePublicClient(fixture.baseUrl, {
        deadlineAt: run.requestDeadlineAt,
      });
      const project = await runOrgStage(
        run,
        "project-created",
        () =>
          createFunctionalProject(
            client,
            fixture.workspaceDirectory,
            "F18 organization",
            { resourceSelection: "Profile" },
          ),
        (created) => ({
          projectId: created.projectId,
          rootWorkspaceId: created.rootWorkspaceId,
        }),
      );
      run.projectId = project.projectId;
      writeOrgProgress(run, "project-created", {
        rootWorkspaceId: project.rootWorkspaceId,
      });

      await runOrgStage(
        run,
        "formation-request-submitted",
        () =>
          submitHumanMessage(
            client,
            project,
            `请为独立长期职责 ${marker} 提议一个子工作区，并附带首个工作。`,
          ),
        () => ({ acceptedByPublicCommand: true }),
      );
      const governance = await waitForOrgPublicStage(
        fixture,
        project.projectId,
        "governance-entry",
        () =>
          waitForOrgPublic(
            run,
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
                  entry.summary.includes(marker) &&
                  /^gov:fpr_[^:]+:\d+$/u.test(entry.entryKey),
              ),
          ),
      );
      const entry = governance.unconsumed.find(
        (candidate) =>
          candidate.summary.includes(marker) &&
          /^gov:fpr_[^:]+:\d+$/u.test(candidate.entryKey),
      );
      const target =
        entry === undefined
          ? null
          : /^gov:(fpr_[^:]+):(\d+)$/u.exec(entry.entryKey);
      if (target === null) throw new Error("no public formation target");

      const before = await client.view<{
        nodes: Array<{ workspaceId: string; name: string }>;
      }>("responsibility-tree", { projectId: project.projectId });
      expect(before.nodes).toHaveLength(1);
      await runOrgStage(
        run,
        "formation-approved",
        () =>
          client.command(project.projectId, "RecordDecision", {
            proposalId: target[1],
            expectedProposalRevision: Number(target[2]),
            outcome: { _tag: "Approve" },
          }),
        () => ({ proposalId: target[1], revision: Number(target[2]) }),
      );

      const childWithWork = await waitForOrgPublicStage(
        fixture,
        project.projectId,
        "child-work-created",
        () =>
          waitForOrgPublic(
            run,
            () =>
              client.view<{
                nodes: Array<{
                  workspaceId: string;
                  parentWorkspaceId: string | null;
                  name: string;
                  currentWork?: { workId?: string; objective: string };
                }>;
              }>("responsibility-tree", { projectId: project.projectId }),
            (tree) =>
              tree.nodes.some(
                (node) =>
                  node.parentWorkspaceId === project.rootWorkspaceId &&
                  node.name === `child-${marker}` &&
                  node.currentWork?.workId !== undefined,
              ),
            45_000,
          ),
      );
      const child = childWithWork.nodes.find(
        (node) => node.parentWorkspaceId === project.rootWorkspaceId,
      );
      const workId = child?.currentWork?.workId;
      if (child === undefined || workId === undefined) {
        throw new Error("child initial Work is not publicly visible");
      }

      const verification = await waitForOrgPublicStage(
        fixture,
        project.projectId,
        "initial-verification-snapshot",
        () =>
          waitForOrgPublic(
            run,
            () =>
              client.view<{
                verdict?: string;
                criteriaResults?: Array<{
                  criterionId: string;
                  requirement: string;
                  required: boolean;
                  verdict: string;
                }>;
              }>("verification", { workId }),
            (value) =>
              value.verdict === "Pass" &&
              value.criteriaResults?.some(
                (result) =>
                  result.criterionId === "functional-criterion" &&
                  result.verdict === "Pass",
              ) === true,
            30_000,
          ),
      );
      expect(verification.verdict).toBe("Pass");
      expect(verification.criteriaResults).toHaveLength(1);
      expect(verification.criteriaResults?.[0]).toMatchObject({
        criterionId: "functional-criterion",
        required: true,
        verdict: "Pass",
      });
      expect(verification.criteriaResults?.[0]?.requirement).toContain(marker);

      await runOrgStage(run, "stop-before-reconciliation-fixture", () =>
        fixture.crash(),
      );
      const database = new DatabaseSync(fixture.databaseFile);
      let eventSequence = 0;
      let inboxKey = "";
      const seedStage = beginOrgStage(run, "seed-dead-letter-and-offset");
      try {
        database.exec("BEGIN IMMEDIATE");
        const event = database
          .prepare(
            `SELECT event_id, sequence, payload_json FROM domain_events
            WHERE project_id = ? AND event_type = 'VerificationConcluded'
            ORDER BY sequence DESC LIMIT 1`,
          )
          .get(project.projectId) as
          | { event_id: string; sequence: number; payload_json: string }
          | undefined;
        if (event === undefined)
          throw new Error("F18 conclusion event missing");
        eventSequence = Number(event.sequence);
        const payload = JSON.parse(event.payload_json) as {
          verificationId: string;
          targetWorkRevision: number;
          [key: string]: unknown;
        };
        const expectedInboxKey = `child-result:${payload.verificationId}:${payload.targetWorkRevision}`;
        inboxKey = expectedInboxKey;
        database
          .prepare(
            `INSERT OR IGNORE INTO consumer_dead_letters
            (consumer_id, project_id, sequence, reason, created_at)
           VALUES ('workflow-signals', ?, ?, 'unsupported eventVersion 2', ?)`,
          )
          .run(project.projectId, eventSequence, new Date().toISOString());
        if (attention) {
          database
            .prepare(
              `UPDATE domain_events SET aggregate_ref = ?
              WHERE project_id = ? AND sequence = ?`,
            )
            .run("ver_f18_wrong_aggregate", project.projectId, eventSequence);
        }
        database
          .prepare(
            `INSERT INTO consumer_offsets
            (consumer_id, project_id, last_sequence, updated_at)
           VALUES ('workflow-signals', ?, ?, ?)
           ON CONFLICT(consumer_id, project_id) DO UPDATE SET
             last_sequence = MAX(consumer_offsets.last_sequence, excluded.last_sequence),
             updated_at = excluded.updated_at`,
          )
          .run(project.projectId, eventSequence, new Date().toISOString());
        database
          .prepare(
            "DELETE FROM inbox_entries WHERE workspace_id = ? AND entry_key = ?",
          )
          .run(project.rootWorkspaceId, expectedInboxKey);
        database.exec("COMMIT");
        run.eventSequence = eventSequence;
        const offset = database
          .prepare(
            `SELECT last_sequence FROM consumer_offsets
            WHERE consumer_id = 'workflow-signals' AND project_id = ?`,
          )
          .get(project.projectId) as { last_sequence: number } | undefined;
        expect(Number(offset?.last_sequence ?? 0)).toBeGreaterThanOrEqual(
          eventSequence,
        );
        finishOrgStage(run, seedStage, "passed", {
          eventSequence,
          inboxKey,
          deadLetterReason: "unsupported eventVersion 2",
          offset: Number(offset?.last_sequence ?? 0),
          attentionCorruption: attention,
        });
      } catch (error) {
        database.exec("ROLLBACK");
        finishOrgStage(run, seedStage, "failed", {
          eventSequence,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        database.close();
      }

      let crashRestartError: unknown;
      const crashStage = beginOrgStage(run, "restart-to-injected-boundary");
      try {
        await awaitBeforeOrgDeadline(run, () =>
          fixture.restart({
            daemonEnvironment: {
              NODE_ENV: "test",
              ARBOR_F18_TEST_LEASE_TTL_MS: "5000",
              ARBOR_F18_TEST_CRASH_BOUNDARY: boundary,
            },
          }),
        );
      } catch (error) {
        crashRestartError = error;
      }
      const expectedCrashMarker = f18ProcessCrashMarker({
        boundary,
        projectId: project.projectId,
        eventSequence,
        leaseGeneration: expectedLeaseGeneration,
      });
      const crashProcess = fixture.daemonProcessSnapshot();
      if (
        !(crashRestartError instanceof Error) ||
        !hasExpectedFlow18ProcessCrash({
          exitCode: crashProcess?.exitCode,
          daemonErrors: fixture.daemonErrors,
          marker: expectedCrashMarker,
        })
      ) {
        finishOrgStage(run, crashStage, "failed", {
          expectedCrashMarker,
          exitCode: crashProcess?.exitCode ?? null,
          error:
            crashRestartError instanceof Error
              ? crashRestartError.message
              : String(crashRestartError),
          facts: readOrgProgressFacts(
            fixture,
            project.projectId,
            eventSequence,
          ),
        });
        const diagnostic = new DatabaseSync(fixture.databaseFile, {
          readOnly: true,
        });
        let reconciliationRows: unknown[] = [];
        try {
          reconciliationRows = diagnostic
            .prepare(
              `SELECT project_id, event_sequence, event_id, verification_id,
                    owner_workspace_id, parent_workspace_id, phase, failure_code
               FROM verification_signal_reconciliations
              WHERE project_id = ? ORDER BY event_sequence`,
            )
            .all(project.projectId);
        } finally {
          diagnostic.close();
        }
        throw new Error(
          `expected exit 86 and exact F18 crash marker ${expectedCrashMarker}; actual=${String(crashRestartError)}; process=${JSON.stringify(crashProcess)}; reconciliation=${JSON.stringify(reconciliationRows)}; daemon=${fixture.daemonErrors.join(" | ")}`,
          { cause: crashRestartError },
        );
      }
      finishOrgStage(run, crashStage, "passed", {
        expectedCrashMarker,
        exitCode: crashProcess?.exitCode ?? null,
        reconciliationFacts: readOrgProgressFacts(
          fixture,
          project.projectId,
          eventSequence,
        ),
      });
      const postCrashFactsStage = beginOrgStage(
        run,
        "post-crash-durable-invariants",
      );
      const afterInboxCommit = new DatabaseSync(fixture.databaseFile, {
        readOnly: true,
      });
      try {
        const phase = afterInboxCommit
          .prepare(
            `SELECT phase, lease_generation FROM verification_signal_reconciliations
            WHERE consumer_id = 'workflow-signals' AND project_id = ?
              AND event_sequence = ?`,
          )
          .get(project.projectId, eventSequence) as
          | { phase: string; lease_generation: number }
          | undefined;
        if (expectedPhase === null) {
          expect(phase).toBeUndefined();
        } else {
          expect(phase?.phase).toBe(expectedPhase);
          expect(phase?.lease_generation).toBe(
            expectedPhase === "Attention" ? 0 : 1,
          );
        }
        const restoredInbox = afterInboxCommit
          .prepare(
            `SELECT consumed_at FROM inbox_entries
            WHERE workspace_id = ? AND entry_key = ?`,
          )
          .get(project.rootWorkspaceId, inboxKey) as
          | { consumed_at: string | null }
          | undefined;
        const deadLetterReason = afterInboxCommit
          .prepare(
            `SELECT reason FROM consumer_dead_letters
            WHERE consumer_id = 'workflow-signals' AND project_id = ?
              AND sequence = ?`,
          )
          .get(project.projectId, eventSequence) as
          | { reason: string }
          | undefined;
        const persistedOffset = afterInboxCommit
          .prepare(
            `SELECT last_sequence FROM consumer_offsets
            WHERE consumer_id = 'workflow-signals' AND project_id = ?`,
          )
          .get(project.projectId) as { last_sequence: number } | undefined;
        const concludedEvents = Number(
          (
            afterInboxCommit
              .prepare(
                `SELECT COUNT(*) AS n FROM domain_events
                WHERE project_id = ? AND event_type = 'VerificationConcluded'`,
              )
              .get(project.projectId) as { n: number }
          ).n,
        );
        expect(restoredInbox === undefined ? 0 : 1).toBe(inboxRows);
        expect(deadLetterReason?.reason).toBe("unsupported eventVersion 2");
        expect(Number(persistedOffset?.last_sequence ?? 0)).toBe(eventSequence);
        expect(concludedEvents).toBe(1);
        const attentionFacts = Number(
          (
            afterInboxCommit
              .prepare(
                `SELECT COUNT(*) AS n
                 FROM verification_signal_reconciliation_attention_facts
                WHERE project_id = ? AND event_sequence = ?`,
              )
              .get(project.projectId, eventSequence) as { n: number }
          ).n,
        );
        const attentionQueue = Number(
          (
            afterInboxCommit
              .prepare(
                `SELECT COUNT(*) AS n
                 FROM verification_signal_reconciliation_attention_queue
                WHERE project_id = ?`,
              )
              .get(project.projectId) as { n: number }
          ).n,
        );
        expect(attentionFacts).toBe(
          attention && boundary === "AfterAttentionCommit" ? 1 : 0,
        );
        expect(attentionQueue).toBe(
          attention && boundary === "AfterAttentionCommit" ? 1 : 0,
        );
        finishOrgStage(run, postCrashFactsStage, "passed", {
          phase: phase?.phase ?? null,
          leaseGeneration: phase?.lease_generation ?? null,
          inboxRows: restoredInbox === undefined ? 0 : 1,
          deadLetterReason: deadLetterReason?.reason ?? null,
          persistedOffset: Number(persistedOffset?.last_sequence ?? 0),
          conclusionEventCount: concludedEvents,
          attentionFacts,
          attentionQueue,
        });
      } finally {
        afterInboxCommit.close();
      }

      if (attention) {
        if (boundary === "BeforeAttentionCommit") {
          await runOrgStage(run, "attention-recovery-restart", () =>
            fixture.restart({
              daemonEnvironment: {
                NODE_ENV: "test",
                ARBOR_F18_TEST_LEASE_TTL_MS: "5000",
                ARBOR_F18_TEST_CRASH_BOUNDARY: "",
              },
            }),
          );
          await waitForOrgPublicStage(
            fixture,
            project.projectId,
            "attention-recovery-after-rollback",
            async () =>
              waitForOrgPublic(
                run,
                async () => {
                  const database = new DatabaseSync(fixture.databaseFile, {
                    readOnly: true,
                  });
                  try {
                    const row = database
                      .prepare(
                        `SELECT phase FROM verification_signal_reconciliations
                        WHERE project_id = ? AND event_sequence = ?`,
                      )
                      .get(project.projectId, eventSequence) as
                      | { phase: string }
                      | undefined;
                    return row?.phase;
                  } finally {
                    database.close();
                  }
                },
                (phase) => phase === "Attention",
                30_000,
              ),
          );
        }
        const attentionRecovery = new DatabaseSync(fixture.databaseFile, {
          readOnly: true,
        });
        try {
          const counts = attentionRecovery
            .prepare(
              `SELECT
               (SELECT COUNT(*) FROM verification_signal_reconciliation_attention_facts
                 WHERE project_id = ? AND event_sequence = ?) AS fact_count,
               (SELECT COUNT(*) FROM verification_signal_reconciliation_attention_queue
                 WHERE project_id = ?) AS queue_count`,
            )
            .get(project.projectId, eventSequence, project.projectId) as {
            fact_count: number;
            queue_count: number;
          };
          expect(counts.fact_count).toBe(1);
          expect(counts.queue_count).toBe(1);
        } finally {
          attentionRecovery.close();
        }
        const attentionTerminalStage = beginOrgStage(
          run,
          "attention-terminal-facts",
        );
        finishOrgStage(run, attentionTerminalStage, "passed", {
          factCount: 1,
          queueCount: 1,
        });
        run.complete = true;
        writeOrgProgress(run, "case-completed", {
          terminalFact: "Attention fact and durable queue row both present",
        });
        return;
      }

      await verifyConcurrentOrgRecoveryAndAcceptance({
        run,
        fixture,
        wasCompleted,
        expectedPhase,
        project,
        client,
        child,
        workId,
        eventSequence,
        inboxKey,
        expectedCrashMarker,
        allowParentAcceptanceNow: () => {
          allowParentAcceptance = true;
        },
      });
    },
    ORG_CASE_TIMEOUT_MS,
  );
});
