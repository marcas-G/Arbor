import { DatabaseSync } from "node:sqlite";
import {
  captureLeaseOwnerProcessAnchor,
  expireLeaseForQualification,
  type LeaseOwnerProcessAnchor,
  publicDeliverReplayRows,
  restartDeliverNormally,
  startRecoveryDaemon,
} from "./deliver-process-lease-anchor.js";
import {
  appendSafeDaemonStdout,
  awaitProcessProbe,
  deliverChild,
  expectedDeliverCommandId,
  expectedDeliverMessageId,
  fixtures,
  manualWait,
  type ProcessProbe,
  readPublicAttention,
  recordProcessProbe,
  releaseDeliverGate,
} from "./deliver-process-probes.js";
import {
  findDeliverReplayFact,
  persistRaiFailureEvidence,
  readDeliverSnapshot,
  readRaiBoundaryDiagnostic,
} from "./deliver-process-snapshot.js";
import {
  type CapturedProviderCall,
  type ScriptedProviderResponse,
  startProductionFixture,
} from "./production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
  proposeAndApproveChildWithInitialWork,
  waitForPublic,
} from "./public-client.js";

export {
  appendSafeDaemonStdout,
  awaitProcessProbe,
  captureLeaseOwnerProcessAnchor,
  deliverChild,
  expectedDeliverCommandId,
  expectedDeliverMessageId,
  expireLeaseForQualification,
  findDeliverReplayFact,
  fixtures,
  type LeaseOwnerProcessAnchor,
  manualWait,
  type ProcessProbe,
  persistRaiFailureEvidence,
  publicDeliverReplayRows,
  readDeliverSnapshot,
  readPublicAttention,
  readRaiBoundaryDiagnostic,
  recordProcessProbe,
  releaseDeliverGate,
  restartDeliverNormally,
  startRecoveryDaemon,
};

const startDeliverFixture = (input: {
  readonly reply: (
    call: CapturedProviderCall,
    index: number,
  ) => ScriptedProviderResponse;
  readonly onProbe: (probe: ProcessProbe) => void;
  readonly stdoutLines?: string[];
  /** These knobs exist only in the isolated child and keep the original Work
   * revision under test; production daemon configuration is untouched. */
  readonly startDeliverImmediately?: boolean;
  readonly maxNoProgressTurns?: number;
}) =>
  startProductionFixture({
    isolatedPortHandshake: true,
    admitWorkspaceDirectory: true,
    firstDaemonEntry: deliverChild,
    preserveDirectoryOnStop: true,
    daemonEnvironment: {
      ARBOR_P37_ROLE: "old",
      ...(input.maxNoProgressTurns === undefined
        ? {}
        : {
            ARBOR_P37_MAX_NO_PROGRESS_TURNS: String(input.maxNoProgressTurns),
          }),
      ...(input.startDeliverImmediately === true
        ? {
            ARBOR_P37_PAUSE_ROLE: "old",
            ARBOR_P37_PAUSE_BOUNDARY:
              "AH10AfterControlHandlerReturnBeforeObservationCommit",
            ARBOR_P37_GATE_ACTION_KIND: "deliver",
          }
        : {}),
    },
    reply: input.reply,
    onDaemonStdout: (line) => {
      if (input.stdoutLines !== undefined) {
        appendSafeDaemonStdout(input.stdoutLines, line);
      }
      try {
        const probe = JSON.parse(line) as ProcessProbe;
        if (probe.tag === "P37_DELIVER_PROBE") input.onProbe(probe);
      } catch {
        // The fixture retains stderr; unrelated stdout is not a P37 signal.
      }
    },
  });

export const seedDeliverableWaitingForDelivery = async (
  marker: string,
  options: {
    readonly startDeliverImmediately?: boolean;
    readonly maxNoProgressTurns?: number;
  } = {},
) => {
  const probes: ProcessProbe[] = [];
  const daemonStdoutLines: string[] = [];
  let seedWaitIssued = false;
  let deliverArmed = false;
  let deliverDecisionCalls = 0;
  let workspacePath = "";
  const reply = (call: CapturedProviderCall): ScriptedProviderResponse => {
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
      !available.has("claim_completion") &&
      latestUser?.includes(marker) === true
    ) {
      if (context.includes("ProposalRecorded(")) {
        return {
          _tag: "Text",
          text: `Producer proposal recorded for ${marker}.`,
        };
      }
      return {
        _tag: "ToolCall",
        name: "propose_workspace",
        arguments: {
          name: `p37-producer-${marker}`,
          rationale: "P37 L6 process crash fixture",
          responsibilityDraft: {
            purpose: `produce ${marker}`,
            ownedResponsibilities: [marker],
            obligations: ["produce and deliver a formal result"],
            includes: [],
            excludes: [],
            interfaces: [],
          },
          resourceBoundaryDraft: {
            addresses: [{ _tag: "FileTree", path: workspacePath }],
          },
          initialWork: {
            objective: `Produce and deliver ${marker}.`,
            why: "qualify DeliverMessage process recovery",
            constraints: ["use the admitted functional proof file"],
            completionExpectation: "one Deliver handover",
            verificationMission: {
              goal: `Verify ${marker} handover`,
              criteria: [
                {
                  criterionId: "p37-one-handover",
                  requirement: "one exact Deliver Message is committed",
                  required: true,
                },
              ],
              riskRequirements: [],
            },
          },
        },
      };
    }
    if (context.includes(`objective: Produce and deliver ${marker}`)) {
      const artifactId = /art_[0-9a-f-]{36}/u.exec(context)?.[0];
      const deliverableId = /del_[0-9a-f-]{36}/u.exec(context)?.[0];
      if (artifactId === undefined) {
        return {
          _tag: "ToolCall",
          name: "read",
          arguments: {
            target: { mount: "workspace", path: "proof.txt" },
            limit: 200,
          },
        };
      }
      if (deliverableId === undefined) {
        return {
          _tag: "ToolCall",
          name: "produce_deliverable",
          arguments: {
            kind: "p37-process-report",
            artifacts: [{ role: "result", artifactId }],
          },
        };
      }
      if (!deliverArmed && options.startDeliverImmediately !== true) {
        seedWaitIssued = true;
        return manualWait(`seed waits before Deliver ${marker}`);
      }
      if (!context.includes("DeliverableDelivered(")) {
        deliverDecisionCalls += 1;
        return {
          _tag: "ToolCall",
          name: "deliver",
          arguments: {
            deliverableId,
            summary: `Delivered ${marker}`,
          },
        };
      }
      return manualWait(`delivery settled ${marker}`);
    }
    return { _tag: "HttpError", status: 422 };
  };
  const fixture = await startDeliverFixture({
    reply,
    onProbe: (probe) => recordProcessProbe(probes, probe),
    stdoutLines: daemonStdoutLines,
    ...(options.startDeliverImmediately === true
      ? { startDeliverImmediately: true }
      : {}),
    ...(options.maxNoProgressTurns === undefined
      ? {}
      : { maxNoProgressTurns: options.maxNoProgressTurns }),
  });
  fixtures.push(fixture);
  workspacePath = fixture.workspaceDirectory;
  const client = makePublicClient(fixture.baseUrl);
  const project = await createFunctionalProject(
    client,
    fixture.workspaceDirectory,
    `P37 Deliver ${marker}`,
    { resourceSelection: "Profile" },
  );
  const producer = await proposeAndApproveChildWithInitialWork(
    client,
    project,
    marker,
    `Please propose a producer workspace for ${marker}.`,
    {
      name: `p37-producer-${marker}`,
      rationale: "P37 L6 process crash fixture",
      responsibilityDraft: {
        purpose: `produce ${marker}`,
        ownedResponsibilities: [marker],
        obligations: ["produce and deliver a formal result"],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      resourceBoundaryDraft: {
        addresses: [{ _tag: "FileTree", path: fixture.workspaceDirectory }],
      },
      initialWork: { objective: `Produce and deliver ${marker}.` },
    },
  );
  const seededWork = await waitForPublic(
    () =>
      client.view<{
        workId?: string;
        revision: number;
        status: string;
        activeExecution?: { executionId: string };
      } | null>("current-work", { workspaceId: producer.workspaceId }),
    (work) =>
      work?.workId === producer.currentWork.workId &&
      work.status === "Open" &&
      (options.startDeliverImmediately === true
        ? probes.some(
            (probe) =>
              probe.boundary ===
                "AH10AfterControlHandlerReturnBeforeObservationCommit" &&
              probe.actionKind === "deliver",
          )
        : seedWaitIssued && work.activeExecution === undefined),
  );
  if (seededWork === null || seededWork.workId === undefined) {
    throw new Error(`P37 seed Work did not reach Manual wait for ${marker}`);
  }
  const before = readDeliverSnapshot(fixture.databaseFile);
  const deliverable = before.deliverables.find(
    (row) => row.source_work_id === seededWork.workId,
  );
  if (deliverable === undefined) {
    throw new Error(`P37 seed Deliverable is absent for ${marker}`);
  }
  return {
    fixture,
    client,
    project,
    producer,
    seededWork,
    deliverable,
    probes,
    daemonStdoutLines,
    armDeliver: () => {
      deliverArmed = true;
    },
    get deliverDecisionCalls() {
      return deliverDecisionCalls;
    },
  };
};

export const deliverAndHoldCommittedReceipt = async (marker: string) => {
  const seed = await seedDeliverableWaitingForDelivery(marker);
  seed.armDeliver();
  await seed.fixture.crash();
  await seed.fixture.restart({
    entry: deliverChild,
    daemonEnvironment: {
      ARBOR_P37_ROLE: "old",
      ARBOR_P37_PAUSE_ROLE: "old",
      ARBOR_P37_PAUSE_BOUNDARY:
        "AH10AfterControlHandlerReturnBeforeObservationCommit",
      ARBOR_P37_GATE_ACTION_KIND: "deliver",
    },
  });
  await seed.client.command(seed.project.projectId, "SteerWork", {
    workId: seed.seededWork.workId,
    workspaceId: seed.producer.workspaceId,
    expectedWorkRevision: seed.seededWork.revision,
    steer: {
      severity: "Normal",
      guidance: `Resume the measured Deliver action ${marker}.`,
    },
    provenance: { source: "HumanInput" },
  });
  const intent = await awaitProcessProbe(
    seed.probes,
    (probe) =>
      probe.role === "old" &&
      probe.boundary === "AH7AfterActionIntentCommit" &&
      probe.actionKind === "deliver" &&
      probe.executionId !== undefined &&
      readDeliverSnapshot(seed.fixture.databaseFile).executions.some(
        (execution) =>
          execution.execution_id === probe.executionId &&
          execution.workspace_id === seed.producer.workspaceId &&
          execution.episode_kind === "WorkEpisode" &&
          execution.episode_ref === seed.seededWork.workId,
      ),
  );
  if (
    intent?.executionId === undefined ||
    intent.logicalActionId === undefined ||
    intent.providerTurnId === undefined
  ) {
    throw new Error(
      `P37 Deliver intent was not bound to its seeded Work for ${marker}`,
    );
  }
  const held = await awaitProcessProbe(
    seed.probes,
    (probe) =>
      probe.role === "old" &&
      probe.boundary ===
        "AH10AfterControlHandlerReturnBeforeObservationCommit" &&
      probe.executionId === intent.executionId &&
      probe.logicalActionId === intent.logicalActionId,
  );
  if (held?.executionId !== intent.executionId) {
    throw new Error(`P37 committed Deliver action did not pause for ${marker}`);
  }
  const snapshot = readDeliverSnapshot(seed.fixture.databaseFile);
  const expectedCommandId = expectedDeliverCommandId(intent.providerTurnId, 0);
  const expectedMessageId = expectedDeliverMessageId(intent.providerTurnId);
  const matchingReceipts = snapshot.deliverMessageReceipts.filter(
    (row) =>
      row.resolution === "Committed" &&
      row.command_id === expectedCommandId &&
      row.message_id === expectedMessageId,
  );
  const matchingActions = snapshot.actions.filter(
    (row) =>
      (row as { logical_action_id?: string }).logical_action_id ===
        intent.logicalActionId &&
      (row as { execution_id?: string }).execution_id === intent.executionId,
  );
  const matchingMessages = snapshot.messages.filter(
    (row) => (row as { message_id?: string }).message_id === expectedMessageId,
  );
  const matchingEvents = snapshot.messageEvents.filter(
    (row) => row.aggregate_ref === expectedMessageId,
  );
  const matchingInbox = snapshot.inbox.filter(
    (row) =>
      row.entry_key === `msg:${expectedMessageId}` &&
      row.workspace_id === seed.project.rootWorkspaceId,
  );
  if (
    matchingReceipts.length !== 1 ||
    snapshot.deliverMessageReceipts.length !== 1 ||
    matchingActions.length !== 1 ||
    snapshot.actions.length !== 1 ||
    matchingMessages.length !== 1 ||
    snapshot.messages.length !== 1 ||
    matchingEvents.length !== 1 ||
    matchingInbox.length !== 1 ||
    snapshot.inbox.length !== 1 ||
    seed.deliverDecisionCalls !== 1
  ) {
    throw new Error(
      `P37 exact Deliver receipt/effect seed mismatch for ${marker}: ${JSON.stringify(
        {
          executionId: intent.executionId,
          logicalActionId: intent.logicalActionId,
          providerTurnId: intent.providerTurnId,
          commandId: expectedCommandId,
          messageId: expectedMessageId,
          receipts: matchingReceipts.length,
          actions: matchingActions.length,
          messages: matchingMessages.length,
          messageEvents: matchingEvents.length,
          inboxEntries: matchingInbox.length,
          deliverDecisionCalls: seed.deliverDecisionCalls,
          totalDeliverReceipts: snapshot.deliverMessageReceipts.length,
          totalDeliverActions: snapshot.actions.length,
          totalDeliverMessages: snapshot.messages.length,
          totalDeliverInboxEntries: snapshot.inbox.length,
        },
      )}`,
    );
  }
  const receipt = matchingReceipts[0];
  const action = matchingActions[0];
  const message = matchingMessages[0];
  if (receipt === undefined || action === undefined || message === undefined) {
    throw new Error(`P37 exact Deliver seed disappeared for ${marker}`);
  }
  return {
    ...seed,
    held,
    receipt: receipt as { command_id: string; message_id: string },
    action: action as {
      execution_id: string;
      provider_turn_id: string;
      logical_action_id: string;
      state: string;
      observation_source_ref: string | null;
    },
    message: message as { message_id: string },
  };
};

export const corruptDeliverReceiptResult = (
  databaseFile: string,
  commandId: string,
) => {
  const db = new DatabaseSync(databaseFile);
  try {
    const result = db
      .prepare("UPDATE commands SET result_json = '{}' WHERE command_id = ?")
      .run(commandId);
    if (Number(result.changes) !== 1) {
      throw new Error(`P37 could not corrupt exact receipt ${commandId}`);
    }
  } finally {
    db.close();
  }
};

export const prepareContradictoryCommittedReceipt = async (marker: string) => {
  const prepared = await deliverAndHoldCommittedReceipt(marker);
  await prepared.fixture.crash();
  corruptDeliverReceiptResult(
    prepared.fixture.databaseFile,
    prepared.receipt.command_id,
  );
  return prepared;
};
