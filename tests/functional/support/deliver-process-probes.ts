import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { newUuid7 } from "../../../packages/application/src/index.js";
import type { ProductionFixture } from "./production-fixture.js";
import type { PublicClient } from "./public-client.js";
import { waitForPublic } from "./public-client.js";

export const fixtures: ProductionFixture[] = [];
export const deliverChild = resolve(
  "tests/functional/support/deliver-process-child.mjs",
);

export const manualWait = (reason: string) => ({
  _tag: "ToolCall" as const,
  name: "wait",
  arguments: {
    reason,
    waitSpec: { mode: "Any" as const, conditions: [{ _tag: "Manual" }] },
  },
});

const deliverOccurrence = (providerTurnId: string) => `${providerTurnId}:0`;

export const expectedDeliverCommandId = (
  providerTurnId: string,
  generation: number,
) => {
  const occurrence = deliverOccurrence(providerTurnId);
  const seed =
    generation === 0 ? occurrence : `${occurrence}:generation:${generation}`;
  return `cmd_${newUuid7("deliver-command", seed)}`;
};

export const expectedDeliverMessageId = (providerTurnId: string) =>
  `msg_${newUuid7("deliver-message", deliverOccurrence(providerTurnId))}`;

export interface ProcessProbe {
  readonly tag: "P37_DELIVER_PROBE";
  readonly role: "old" | "new";
  readonly boundary: string;
  readonly processId?: number;
  readonly workerId?: string;
  readonly workerIncarnationId?: string;
  readonly executionId?: string;
  readonly providerTurnId?: string;
  readonly d4NoProgressTurns?: number;
  readonly d4Threshold?: number;
  readonly d4StepState?: string;
  readonly d4StepRevision?: number;
  readonly logicalActionId?: string;
  readonly commandId?: string;
  readonly actionKind?: string;
  readonly callRef?: string;
  readonly legacyObservationText?: string;
  readonly messageId?: string;
  readonly attentionFactId?: string;
  readonly failureCode?: string;
  readonly tickSequence?: number;
  readonly consumerId?: string;
  readonly claimResult?: "NoClaim" | "Claimed";
  readonly observedAt?: string;
  readonly projectId?: string;
  readonly workspaceId?: string;
  readonly activeExecution?: boolean;
  readonly fencingGeneration?: number;
}

const loggedBoundaries = new Set([
  "AH10AfterLeaseAcquired",
  "AH10BeforeLeaseRenewal",
  "AH10BeforeFencedReceiptCommit",
  "AH10AfterControlHandlerReturnBeforeObservationCommit",
  "P37LegacyDirectObservationReturned",
  "BeforeDeliverReplayAttentionCommit",
  "AfterDeliverReplayAttentionCommit",
  "P10AfterAttentionRowWriteBeforeConsumerCommit",
  "P10AfterDeliverAttentionConsumerCommit",
]);

export const recordProcessProbe = (
  probes: ProcessProbe[],
  probe: ProcessProbe,
) => {
  probes.push(probe);
  if (
    !loggedBoundaries.has(probe.boundary) &&
    !(
      probe.boundary === "AH7AfterActionIntentCommit" &&
      probe.actionKind === "deliver"
    )
  ) {
    return;
  }
  process.stdout.write(
    `${JSON.stringify({ tag: "P37_L6_BOUNDARY", probe })}\n`,
  );
};

export const appendSafeDaemonStdout = (lines: string[], line: string) => {
  try {
    const event = JSON.parse(line) as Record<string, unknown>;
    let safe: Record<string, unknown> | undefined;
    if (
      event.tag === "FUNCTIONAL_DAEMON_STARTED" ||
      event.tag === "FUNCTIONAL_DAEMON_LISTENING"
    ) {
      safe = {
        tag: event.tag,
        nonce: event.nonce,
        pid: event.pid,
        port: event.port,
      };
    } else if (event.tag === "P37_DELIVER_PROBE") {
      const keys = [
        "tag",
        "role",
        "boundary",
        "observedAt",
        "tickSequence",
        "executionId",
        "workspaceId",
        "projectId",
        "logicalActionId",
        "providerTurnId",
        "attentionFactId",
        "failureCode",
        "actionKind",
        "consumerId",
        "claimResult",
        "settlementGateTarget",
      ];
      safe = Object.fromEntries(
        keys
          .filter((key) => event[key] !== undefined)
          .map((key) => [key, event[key]]),
      );
    }
    if (safe !== undefined) {
      lines.push(JSON.stringify(safe));
      if (lines.length > 128) lines.shift();
    }
  } catch {
    // Keep only allowlisted lifecycle/probe JSON; never retain arbitrary output.
  }
};

export const releaseDeliverGate = (
  fixture: ProductionFixture,
  role: "old" | "new",
  name: string,
) => {
  mkdirSync(resolve(fixture.directory, "p37-gates"), { recursive: true });
  writeFileSync(
    resolve(fixture.directory, "p37-gates", `${role}-${name}.release`),
    "release",
  );
};

export const awaitProcessProbe = (
  probes: ReadonlyArray<ProcessProbe>,
  predicate: (probe: ProcessProbe) => boolean,
) =>
  waitForPublic(
    async () => probes.find(predicate),
    (probe) => probe !== undefined,
  );

export const readPublicAttention = (client: PublicClient, projectId: string) =>
  client.view<{ readonly rows: ReadonlyArray<Record<string, unknown>> }>(
    "attention",
    { projectId },
  );
