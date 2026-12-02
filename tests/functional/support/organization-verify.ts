import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";
import { unexpectedFlow18DaemonErrors } from "./f18-process-crash-oracle.js";
import {
  beginOrgStage,
  finishOrgStage,
  ORG_CASE_BUDGET,
  type OrgCaseDiagnostics,
  runOrgStage,
  waitForOrgPublic,
  waitForOrgPublicStage,
  writeOrgProgress,
} from "./organization-helpers.js";
import type { ProductionFixture } from "./production-fixture.js";

export const verifyConcurrentOrgRecoveryAndAcceptance = async (input: {
  readonly run: OrgCaseDiagnostics;
  readonly fixture: ProductionFixture;
  readonly wasCompleted: boolean;
  readonly expectedPhase: string | null;
  readonly project: {
    readonly projectId: string;
    readonly rootWorkspaceId: string;
  };
  readonly client: ReturnType<
    typeof import("./public-client.js").makePublicClient
  >;
  readonly child: { readonly workspaceId: string };
  readonly workId: string;
  readonly eventSequence: number;
  readonly inboxKey: string;
  readonly expectedCrashMarker: string;
  readonly allowParentAcceptanceNow: () => void;
}): Promise<void> => {
  const {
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
    allowParentAcceptanceNow,
  } = input;
  await runOrgStage(
    run,
    "lease-expiry-wait",
    () => new Promise<void>((resolveWait) => setTimeout(resolveWait, 5_500)),
    () => ({ elapsedMs: ORG_CASE_BUDGET.leaseExpiryWaitMs }),
  );
  allowParentAcceptanceNow();
  const barrierDirectory = join(
    fixture.directory,
    "f18-source-validation-barrier",
  );
  mkdirSync(barrierDirectory, { recursive: true });
  const competingEnvironment = {
    NODE_ENV: "test",
    ARBOR_F18_TEST_LEASE_TTL_MS: "5000",
    ARBOR_F18_TEST_CRASH_BOUNDARY: "",
    ARBOR_F18_TEST_BARRIER_DIR: barrierDirectory,
  };
  let additionalDaemon:
    | Awaited<ReturnType<typeof fixture.startAdditionalDaemon>>
    | undefined;
  await runOrgStage(
    run,
    "recovery-restart-and-source-validation-barrier",
    async () => {
      if (wasCompleted) {
        await fixture.restart({ daemonEnvironment: competingEnvironment });
      } else {
        [additionalDaemon] = await Promise.all([
          fixture.startAdditionalDaemon({
            entry: resolve("tests/functional/support/nonce-daemon-child.mjs"),
            daemonEnvironment: competingEnvironment,
          }),
          fixture.restart({ daemonEnvironment: competingEnvironment }),
        ]);
        expect(
          readdirSync(barrierDirectory).filter((name) =>
            name.startsWith("arrived-"),
          ),
        ).toHaveLength(2);
      }
      return {
        primaryDaemon: fixture.daemonProcessSnapshot(),
        barrierArrivals: readdirSync(barrierDirectory).filter((name) =>
          name.startsWith("arrived-"),
        ).length,
      };
    },
  );
  const recoveredFactsStage = beginOrgStage(
    run,
    "recovered-durable-invariants",
  );
  const competed = new DatabaseSync(fixture.databaseFile, {
    readOnly: true,
  });
  try {
    const phase = competed
      .prepare(
        `SELECT phase, lease_generation FROM verification_signal_reconciliations
            WHERE consumer_id = 'workflow-signals' AND project_id = ?
              AND event_sequence = ?`,
      )
      .get(project.projectId, eventSequence) as
      | { phase: string; lease_generation: number }
      | undefined;
    const inboxCount = Number(
      (
        competed
          .prepare(
            `SELECT COUNT(*) AS n FROM inbox_entries
                WHERE workspace_id = ? AND entry_key = ?`,
          )
          .get(project.rootWorkspaceId, inboxKey) as { n: number }
      ).n,
    );
    const recoveryOffset = competed
      .prepare(
        `SELECT last_sequence FROM consumer_offsets
            WHERE consumer_id = 'workflow-signals' AND project_id = ?`,
      )
      .get(project.projectId) as { last_sequence: number } | undefined;
    const retainedDeadLetter = competed
      .prepare(
        `SELECT reason FROM consumer_dead_letters
            WHERE consumer_id = 'workflow-signals' AND project_id = ?
              AND sequence = ?`,
      )
      .get(project.projectId, eventSequence) as { reason: string } | undefined;
    const recoveredConclusionEvents = Number(
      (
        competed
          .prepare(
            `SELECT COUNT(*) AS n FROM domain_events
                WHERE project_id = ? AND event_type = 'VerificationConcluded'`,
          )
          .get(project.projectId) as { n: number }
      ).n,
    );
    expect(phase?.phase).toBe("Completed");
    expect(phase?.lease_generation).toBe(
      wasCompleted ? 1 : expectedPhase === null ? 1 : 2,
    );
    expect(inboxCount).toBe(1);
    // The consumer advances one committed batch and may process events
    // after the injected dead letter before this snapshot is read. The
    // durable contract is that the offset covers the target event while
    // the target dead letter and reconciliation facts remain retained.
    expect(Number(recoveryOffset?.last_sequence ?? 0)).toBeGreaterThanOrEqual(
      eventSequence,
    );
    expect(retainedDeadLetter?.reason).toBe("unsupported eventVersion 2");
    expect(recoveredConclusionEvents).toBe(1);
    finishOrgStage(run, recoveredFactsStage, "passed", {
      phase: phase?.phase ?? null,
      leaseGeneration: phase?.lease_generation ?? null,
      inboxRows: inboxCount,
      workflowOffset: Number(recoveryOffset?.last_sequence ?? 0),
      deadLetterReason: retainedDeadLetter?.reason ?? null,
      conclusionEventCount: recoveredConclusionEvents,
    });
  } finally {
    competed.close();
  }
  const accepted = await waitForOrgPublicStage(
    fixture,
    project.projectId,
    "parent-acceptance",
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
            acceptance?: { acceptanceId: string };
          }>("verification", { workId }),
        (value) =>
          value.verdict === "Pass" &&
          value.acceptance !== undefined &&
          value.criteriaResults?.some(
            (result) =>
              result.criterionId === "functional-criterion" &&
              result.verdict === "Pass",
          ) === true,
        60_000,
      ),
  );
  expect(accepted.acceptance?.acceptanceId).toBeTruthy();
  const completed = await waitForOrgPublicStage(
    fixture,
    project.projectId,
    "child-work-completion",
    () =>
      waitForOrgPublic(
        run,
        () =>
          client.view<{
            nodes: Array<{
              workspaceId: string;
              currentWork?: { workId?: string };
            }>;
          }>("responsibility-tree", { projectId: project.projectId }),
        (tree) =>
          tree.nodes.find((node) => node.workspaceId === child.workspaceId)
            ?.currentWork === undefined,
      ),
  );
  expect(
    completed.nodes.find((node) => node.workspaceId === child.workspaceId)
      ?.currentWork,
  ).toBeUndefined();
  await runOrgStage(run, "stop-competing-daemon", async () => {
    // Both recovery daemons are valid candidates for the downstream parent
    // InboxEpisode. Stop the competitor only after that episode has reached
    // its public terminal facts; killing it earlier can inject an unrelated
    // provider-call crash into this F18 reconciliation qualification.
    await additionalDaemon?.crash();
    return { stopped: additionalDaemon !== undefined };
  });
  expect(
    unexpectedFlow18DaemonErrors(fixture.daemonErrors, expectedCrashMarker),
  ).toEqual([]);
  run.complete = true;
  writeOrgProgress(run, "case-completed", {
    terminalFact: "public parent Acceptance and child Work completion observed",
  });
};
