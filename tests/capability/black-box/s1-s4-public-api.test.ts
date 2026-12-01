import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  childExitDiagnostic,
  childHasExited,
  createSignalSafeCleanup,
  stopChildBounded,
  waitForDaemonListening,
} from "../../functional/support/daemon-process-lifecycle.js";
import { writeFunctionalProviderConfig } from "../../functional/support/provider-config-isolation.js";
import { createCurrentSchemaTestDatabaseFactory } from "../../support/schema44-database.js";
import {
  cleanupScenarioBody,
  createPublicProject,
  expectExternalOriginDenied,
  HUMAN,
  LOCAL_READ_TOKEN,
  s1s4State,
  TOKEN,
  waitForDaemonReady,
} from "./s1-s4-client-support.js";
import {
  childFormationMarker,
  childFormationName,
  id,
  macRootGoalMarker,
  s2SteerGoalMarker,
  s2SteerGuidanceMarker,
  startProvider,
  waitFor,
} from "./s1-s4-provider-support.js";

const DAEMON_ENTRY = resolve("apps/single-workspace/dist/main.js");
const DAEMON_HANDSHAKE_ENTRY = resolve(
  "tests/functional/support/nonce-daemon-child.mjs",
);
const WEB_DIST = resolve("apps/web/dist");
const memoryCode = `BB-MEMORY-${randomUUID().slice(0, 8).toUpperCase()}`;
let cleanupController: ReturnType<typeof createSignalSafeCleanup> | undefined;
let primaryTestErrors: ReadonlyArray<unknown> = [];

const processSnapshot = (child: ChildProcess | undefined) =>
  `${child === undefined ? "pid=undefined exitCode=undefined signal=undefined" : childExitDiagnostic(child)}; stderr=${s1s4State.daemonErrors.slice(-8).join(" | ") || "<empty>"}; markers=${s1s4State.daemonMarkers.slice(-8).join(" | ") || "<empty>"}; lifecycle=${s1s4State.daemonLifecycleDiagnostics.slice(-8).join(" | ") || "<empty>"}`;

const stopDaemon = async (child: ChildProcess | undefined) => {
  try {
    await stopChildBounded(child);
    if (child !== undefined) {
      s1s4State.daemonLifecycleDiagnostics.push(
        `s1s4State.daemon stop completed: ${childExitDiagnostic(child)}`,
      );
    }
  } catch (error) {
    s1s4State.daemonErrors.push(
      `s1s4State.daemon stop failed: ${error instanceof Error ? error.message : String(error)}; ${processSnapshot(child)}`,
    );
    throw error;
  }
};

const startDaemon = async (requestedPort: number) => {
  const child = spawn(process.execPath, [DAEMON_HANDSHAKE_ENTRY], {
    cwd: s1s4State.directory,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      ARBOR_DB: s1s4State.databaseFile,
      ARBOR_HTTP_PORT: String(requestedPort),
      ARBOR_HTTP_HOST: "127.0.0.1",
      ARBOR_WEB_DIST: WEB_DIST,
      ARBOR_AUTH_TOKENS: `${TOKEN}=${HUMAN},${LOCAL_READ_TOKEN}=user:local`,
      ARBOR_PROJECT_ROOT: join(s1s4State.directory, "workspace"),
      ARBOR_MODEL_BASE_URL: `http://127.0.0.1:${s1s4State.provider?.port}/v1`,
      ARBOR_MODEL_NAME: "scenario-black-box",
      ARBOR_MODEL_API_KEY_VAR: "ARBOR_SCENARIO_TEST_KEY",
      ARBOR_SCENARIO_TEST_KEY: "test-only",
      ARBOR_CONFIG: writeFunctionalProviderConfig(s1s4State.directory, {
        ARBOR_MODEL_BASE_URL: `http://127.0.0.1:${s1s4State.provider?.port}/v1`,
        ARBOR_MODEL_NAME: "scenario-black-box",
        ARBOR_MODEL_API_KEY_VAR: "ARBOR_SCENARIO_TEST_KEY",
      }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8").trim();
    if (text.length > 0 && !text.includes("ExperimentalWarning")) {
      s1s4State.daemonErrors.push(text);
    }
  });
  child.on("error", (error) => {
    s1s4State.daemonErrors.push(`spawn error=${error.message}`);
  });
  try {
    const listeningPort = await waitForDaemonListening(child, requestedPort, {
      onStdoutLine: (line) => {
        if (line.includes("FUNCTIONAL_DAEMON_"))
          s1s4State.daemonMarkers.push(line);
      },
    });
    if (childHasExited(child)) {
      throw new Error("s1s4State.daemon exited after listening report");
    }
    return { child, listeningPort };
  } catch (error) {
    await stopDaemon(child);
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; ${processSnapshot(child)}`,
      { cause: error },
    );
  }
};

const headers = () => ({
  "content-type": "application/json",
  authorization: `Bearer ${TOKEN}`,
});

const localViewHeaders = () => ({
  "content-type": "application/json",
  authorization: `Bearer ${LOCAL_READ_TOKEN}`,
});

const post = async (path: string, body: unknown) => {
  const response = await fetch(`${s1s4State.base}${path}`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (text.length === 0) {
    throw new Error(`${path} ${response.status}: empty response body`);
  }
  const payload = JSON.parse(text) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(`${path} ${response.status}: ${JSON.stringify(payload)}`);
  }
  return payload;
};

const commandEnvelope = (
  projectId: string,
  commandType: string,
  payload: unknown,
) => ({
  commandType,
  commandId: id("cmd"),
  projectId: projectId,
  actor: HUMAN,
  issuedAt: new Date().toISOString(),
  payload,
});

const command = async (
  projectId: string,
  commandType: string,
  payload: unknown,
) => {
  const envelope = commandEnvelope(projectId, commandType, payload);
  const response = await post("/commands", envelope);
  expect((response.body as { resolution?: string }).resolution).toBe(
    "Committed",
  );
  return response;
};

const view = async <A>(name: string, request: unknown): Promise<A> => {
  const response = await fetch(`${s1s4State.base}/views/${name}`, {
    method: "POST",
    headers: localViewHeaders(),
    body: JSON.stringify(request),
  });
  const text = await response.text();
  if (text.length === 0) {
    throw new Error(`/views/${name} ${response.status}: empty response body`);
  }
  const payload = JSON.parse(text) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(
      `/views/${name} ${response.status}: ${JSON.stringify(payload)}`,
    );
  }
  return (payload.body as { value: A }).value;
};

beforeAll(async () => {
  s1s4State.databaseFactory = await createCurrentSchemaTestDatabaseFactory();
}, 120_000);

const cleanupScenario = () => cleanupController?.stop() ?? Promise.resolve();

beforeEach(async (context) => {
  primaryTestErrors = [];
  context.onTestFailed(({ task }) => {
    primaryTestErrors = task.result?.errors ?? [];
  });
  cleanupController = createSignalSafeCleanup(
    () => cleanupScenarioBody({ stopDaemon, processSnapshot }),
    {
      onInterrupted: (signal) =>
        s1s4State.daemonLifecycleDiagnostics.push(
          `scenario interrupted by ${signal}; bounded cleanup requested`,
        ),
      onFailure: (signal, error) =>
        s1s4State.daemonErrors.push(
          `signal cleanup failed after ${signal}: ${error instanceof Error ? error.message : String(error)}; ${processSnapshot(s1s4State.daemon)}`,
        ),
    },
  );
  try {
    s1s4State.daemonErrors.length = 0;
    s1s4State.daemonLifecycleDiagnostics.length = 0;
    s1s4State.directory = mkdtempSync(
      join(tmpdir(), "arbor-scenario-black-box-"),
    );
    mkdirSync(join(s1s4State.directory, "workspace"), { recursive: true });
    writeFileSync(
      join(s1s4State.directory, "workspace", "verification-marker.txt"),
      "BB_VERIFIED",
      "utf8",
    );
    if (s1s4State.databaseFactory === undefined)
      throw new Error("missing s1s4State.databaseFactory");
    s1s4State.databaseFixture = s1s4State.databaseFactory.create();
    s1s4State.databaseFile = s1s4State.databaseFixture.databaseFilename;
    s1s4State.projectId = id("prj");
    s1s4State.rootWorkspaceId = id("ws");
    s1s4State.rootSessionId = id("ses");
    s1s4State.childWorkspaceId = id("ws");
    s1s4State.workId = id("wrk");
    s1s4State.daemonMarkers.length = 0;
    s1s4State.provider = await startProvider(() => s1s4State.directory);
    const started = await startDaemon(0);
    s1s4State.daemon = started.child;
    s1s4State.httpPort = started.listeningPort;
    s1s4State.base = `http://127.0.0.1:${s1s4State.httpPort}`;
    try {
      await waitForDaemonReady(60_000, () => processSnapshot(s1s4State.daemon));
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; pid=${String(s1s4State.daemon?.pid)}; exit=${String(s1s4State.daemon?.exitCode)}; s1s4State.daemon=${s1s4State.daemonErrors.join(" | ")}; entry=${DAEMON_ENTRY}; cwd=${s1s4State.directory}`,
      );
    }
  } catch (error) {
    try {
      await cleanupScenario();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "black-box scenario setup and cleanup both failed",
        { cause: error },
      );
    }
    throw error;
  }
}, 120_000);

afterEach(async (context) => {
  try {
    await cleanupScenario();
  } catch (cleanupError) {
    const testErrors = context.task.result?.errors ?? primaryTestErrors;
    if (testErrors.length > 0) {
      throw new AggregateError(
        [...testErrors, cleanupError],
        "black-box test and cleanup both failed",
        { cause: testErrors[0] },
      );
    }
    throw cleanupError;
  }
}, 120_000);

afterAll(() => s1s4State.databaseFactory?.cleanup(), 120_000);

const createAndAcceptRootGoal = async () => {
  await command(s1s4State.projectId, "SubmitHumanMessage", {
    messageId: id("msg"),
    targetWorkspaceId: s1s4State.rootWorkspaceId,
    bodyRef:
      `请创建并执行正式目标 ${macRootGoalMarker}。` +
      "约束：不要真实下单。完成标准：经过独立验证并被接受。信息充分，请直接调用 assign_work。",
  });
  const approvalEntry = await waitFor(
    () =>
      view<{
        unconsumed: Array<{
          entryKey: string;
          kind: string;
          summary: string;
        }>;
      }>("inbox-view", { workspaceId: s1s4State.rootWorkspaceId }),
    (value) =>
      value.unconsumed.some(
        (entry) =>
          entry.kind === "Governance" &&
          /^cap:cap_[^:]+:\d+$/u.test(entry.entryKey) &&
          entry.summary.includes(macRootGoalMarker),
      ),
  );
  const pendingApproval = approvalEntry.unconsumed.find(
    (entry) =>
      entry.kind === "Governance" &&
      /^cap:cap_[^:]+:\d+$/u.test(entry.entryKey) &&
      entry.summary.includes(macRootGoalMarker),
  );
  if (pendingApproval === undefined) {
    throw new Error("public Inbox exposed no exact pending approval");
  }
  const approvalMatch = /^cap:(cap_[^:]+):(\d+)$/u.exec(
    pendingApproval.entryKey,
  );
  if (approvalMatch === null) {
    throw new Error(`invalid public approval ref ${pendingApproval.entryKey}`);
  }
  const beforeApproval = await view<unknown>("current-work", {
    workspaceId: s1s4State.rootWorkspaceId,
  });
  expect(beforeApproval).toBeNull();
  await command(s1s4State.projectId, "ResolveControlApproval", {
    approvalId: approvalMatch[1],
    expectedRevision: Number(approvalMatch[2]),
    decision: "Approve",
    reason: "approve exact MAC-P1 black-box Work",
  });
  const createdWork = await waitFor(
    () =>
      view<{
        workId?: string;
        objective: string;
        status: string;
        revision: number;
      } | null>("current-work", { workspaceId: s1s4State.rootWorkspaceId }),
    (value) =>
      value?.workId !== undefined &&
      value.objective.includes(macRootGoalMarker) &&
      value.status === "Open",
    45_000,
  );
  if (createdWork?.workId === undefined) {
    throw new Error("approved root goal produced no Work");
  }
  s1s4State.workId = createdWork.workId;
  await waitFor(
    async () => s1s4State.provider?.calls ?? [],
    (calls) =>
      calls.some((call) => {
        const context = JSON.stringify(call.messages);
        return (
          context.includes(macRootGoalMarker) &&
          context.includes("do not place real orders")
        );
      }),
  );
  let verification: {
    verificationId?: string;
    targetWorkRevision?: number;
    verdict?: string;
    evidenceRefs: string[];
  };
  try {
    verification = await waitFor(
      () =>
        view<{
          verificationId?: string;
          targetWorkRevision?: number;
          verdict?: string;
          evidenceRefs: string[];
        }>("verification", { workId: s1s4State.workId }),
      (value) => value.verdict === "Pass" && value.evidenceRefs.length === 1,
      45_000,
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; s1s4State.daemon=${s1s4State.daemonErrors.join(" | ")}; providerTail=${JSON.stringify((s1s4State.provider?.calls ?? []).slice(-6))}`,
    );
  }
  expect(verification.targetWorkRevision).toBe(0);
  expect(
    await view<{ workId?: string; status: string } | null>("current-work", {
      workspaceId: s1s4State.rootWorkspaceId,
    }),
  ).toMatchObject({ workId: s1s4State.workId, status: "Open" });
  expect(
    await view<{ acceptance?: unknown }>("verification", {
      workId: s1s4State.workId,
    }),
  ).not.toHaveProperty("acceptance");
  await command(s1s4State.projectId, "AcceptWorkOutcome", {
    acceptanceId: id("acc"),
    workId: s1s4State.workId,
    targetWorkRevision: 0,
    verificationId: verification.verificationId,
  });
  await waitFor(
    () =>
      view<unknown>("current-work", { workspaceId: s1s4State.rootWorkspaceId }),
    (value) => value === null,
  );
  const accepted = await view<{ acceptance?: { acceptanceId: string } }>(
    "verification",
    { workId: s1s4State.workId },
  );
  expect(accepted.acceptance?.acceptanceId).toMatch(/^acc_/u);
};

describe("S1-S4 public-process black-box", () => {
  it("S1/S3 creates a project and a visible first-layer responsibility tree", async () => {
    await createPublicProject(command);

    await expectExternalOriginDenied(
      s1s4State.projectId,
      "CreateChildWorkspace",
      {
        parentWorkspaceId: s1s4State.rootWorkspaceId,
        workspaceId: s1s4State.childWorkspaceId,
        primarySession: { sessionId: id("ses"), contextEpoch: 0 },
        name: "child-observer",
        responsibilityDefinition: {
          purpose: "black-box child responsibility",
          ownedResponsibilities: [],
          obligations: [],
          includes: [],
          excludes: [],
          interfaces: [],
        },
        responsibilityRevision: 0,
        resourceBoundary: {
          basisResponsibilityRevision: 0,
          addresses: [],
        },
        resourceBoundaryRevision: 0,
        agentBinding: {
          _tag: "ResponsibilityBoundAgentBinding",
          workspaceId: s1s4State.childWorkspaceId,
        },
        workspacePolicy: {},
        workspacePolicyRevision: 0,
        revision: 0,
      },
      commandEnvelope,
      headers,
    );

    const beforeFormation = await view<{
      nodes: Array<{
        workspaceId: string;
        parentWorkspaceId: string | null;
      }>;
    }>("responsibility-tree", { projectId: s1s4State.projectId });
    expect(beforeFormation.nodes).toHaveLength(1);
    expect(beforeFormation.nodes[0]).toMatchObject({
      workspaceId: s1s4State.rootWorkspaceId,
      parentWorkspaceId: null,
    });

    await command(s1s4State.projectId, "SubmitHumanMessage", {
      messageId: id("msg"),
      targetWorkspaceId: s1s4State.rootWorkspaceId,
      bodyRef:
        `请为长期独立责任 ${childFormationMarker} 提议一个子工作区，` +
        "并为该责任给出具体的初始 Work。",
    });
    const formationInbox = await waitFor(
      () =>
        view<{
          unconsumed: Array<{
            entryKey: string;
            kind: string;
            summary: string;
          }>;
        }>("inbox-view", { workspaceId: s1s4State.rootWorkspaceId }),
      (value) =>
        value.unconsumed.some(
          (entry) =>
            entry.kind === "Governance" &&
            /^gov:fpr_[^:]+:\d+$/u.test(entry.entryKey) &&
            entry.summary.includes(childFormationName),
        ),
    );
    const pendingFormation = formationInbox.unconsumed.find(
      (entry) =>
        entry.kind === "Governance" &&
        /^gov:fpr_[^:]+:\d+$/u.test(entry.entryKey) &&
        entry.summary.includes(childFormationName),
    );
    if (pendingFormation === undefined) {
      throw new Error(
        "public Inbox exposed no pending child formation proposal",
      );
    }
    const formationMatch = /^gov:(fpr_[^:]+):(\d+)$/u.exec(
      pendingFormation.entryKey,
    );
    if (formationMatch === null) {
      throw new Error(
        `invalid public formation ref ${pendingFormation.entryKey}`,
      );
    }
    const treeBeforeDecision = await view<{
      nodes: Array<{
        workspaceId: string;
        parentWorkspaceId: string | null;
      }>;
    }>("responsibility-tree", { projectId: s1s4State.projectId });
    expect(treeBeforeDecision.nodes).toHaveLength(1);
    expect(treeBeforeDecision.nodes[0]).toMatchObject({
      workspaceId: s1s4State.rootWorkspaceId,
      parentWorkspaceId: null,
    });

    await command(s1s4State.projectId, "RecordDecision", {
      proposalId: formationMatch[1],
      expectedProposalRevision: Number(formationMatch[2]),
      outcome: { _tag: "Approve" },
    });

    const tree = await waitFor(
      () =>
        view<{
          nodes: Array<{
            workspaceId: string;
            parentWorkspaceId: string | null;
            name: string;
            currentWork?: { workId?: string; objective: string };
          }>;
        }>("responsibility-tree", { projectId: s1s4State.projectId }),
      (value) =>
        value.nodes.some(
          (node) =>
            node.parentWorkspaceId === s1s4State.rootWorkspaceId &&
            node.name === childFormationName &&
            node.currentWork?.workId !== undefined,
        ),
    );
    const formedChild = tree.nodes.find(
      (node) => node.parentWorkspaceId === s1s4State.rootWorkspaceId,
    );
    expect(formedChild).toMatchObject({
      name: childFormationName,
      currentWork: {
        objective: expect.stringContaining(childFormationMarker),
      },
    });
    expect(tree.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspaceId: s1s4State.rootWorkspaceId,
          parentWorkspaceId: null,
        }),
        expect.objectContaining({
          parentWorkspaceId: s1s4State.rootWorkspaceId,
        }),
      ]),
    );
  }, 120_000);

  it("S1 keeps high-level conversation, verifies independently and clears current Work after acceptance", async () => {
    await createPublicProject(command);
    await command(s1s4State.projectId, "SubmitHumanMessage", {
      messageId: id("msg"),
      targetWorkspaceId: s1s4State.rootWorkspaceId,
      bodyRef: `请记住 ${memoryCode} 并确认。`,
    });
    const transcript = await waitFor(
      () =>
        view<{ entries: Array<{ kind: string; body?: string }> }>(
          "transcript",
          { workspaceId: s1s4State.rootWorkspaceId, limit: 20 },
        ),
      (page) =>
        page.entries.some(
          (entry) =>
            entry.kind === "AssistantConversationTurn" &&
            entry.body?.includes(memoryCode) === true,
        ),
    );
    expect(transcript.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "HumanConversationTurn",
          body: `请记住 ${memoryCode} 并确认。`,
        }),
        expect.objectContaining({
          kind: "AssistantConversationTurn",
          body: expect.stringContaining(memoryCode),
        }),
      ]),
    );

    await createAndAcceptRootGoal();
  }, 120_000);

  it("S4 preserves accepted evidence after hard restart without s1s4State.provider replay", async () => {
    await createPublicProject(command);
    await createAndAcceptRootGoal();
    const callsBeforeRestart = (s1s4State.provider?.calls ?? []).length;
    await stopDaemon(s1s4State.daemon);
    const started = await startDaemon(s1s4State.httpPort);
    s1s4State.daemon = started.child;
    expect(started.listeningPort).toBe(s1s4State.httpPort);
    s1s4State.base = `http://127.0.0.1:${started.listeningPort}`;
    await waitForDaemonReady();

    const tree = await view<{ nodes: Array<{ workspaceId: string }> }>(
      "responsibility-tree",
      { projectId: s1s4State.projectId },
    );
    expect(tree.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workspaceId: s1s4State.rootWorkspaceId }),
      ]),
    );
    const verification = await view<{ verdict?: string; acceptance?: unknown }>(
      "verification",
      { workId: s1s4State.workId },
    );
    expect(verification.verdict).toBe("Pass");
    expect(verification.acceptance).toBeDefined();
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
    expect((s1s4State.provider?.calls ?? []).length).toBe(callsBeforeRestart);
    expect(s1s4State.daemonErrors).toEqual([]);
  }, 120_000);

  it("S2 applies a local steer through the public command face", async () => {
    await createPublicProject(command);
    const rejectedWorkId = id("wrk");
    await expectExternalOriginDenied(
      s1s4State.projectId,
      "AssignWork",
      {
        workId: rejectedWorkId,
        workspaceId: s1s4State.rootWorkspaceId,
        expectedWorkspaceRevision: 2,
        objective: "External callers cannot create Agent-originated Work.",
        why: "the Root Agent owns AssignWork control",
        constraints: [],
        completionExpectation: "an Agent-created Work",
        verificationMission: {
          goal: "verify Work assignment ownership",
          criteria: [
            {
              criterionId: "agent-assignment",
              requirement:
                "the Root Agent creates Work through its control path",
              required: true,
            },
          ],
          riskRequirements: [],
        },
        provenance: {
          predecessorWorkId: null,
          reason: "external callers cannot author control provenance",
        },
        revision: 0,
      },
      commandEnvelope,
      headers,
    );

    expect(
      await view<unknown>("current-work", {
        workspaceId: s1s4State.rootWorkspaceId,
      }),
    ).toBeNull();
    await command(s1s4State.projectId, "SubmitHumanMessage", {
      messageId: id("msg"),
      targetWorkspaceId: s1s4State.rootWorkspaceId,
      bodyRef:
        `请创建并执行目标 ${s2SteerGoalMarker}，然后暂停等待我的局部纠偏。` +
        "请直接调用 assign_work，并保留后续纠偏所需的目标。",
    });
    const approvalInbox = await waitFor(
      () =>
        view<{
          unconsumed: Array<{
            entryKey: string;
            kind: string;
            summary: string;
          }>;
        }>("inbox-view", { workspaceId: s1s4State.rootWorkspaceId }),
      (value) =>
        value.unconsumed.some(
          (entry) =>
            entry.kind === "Governance" &&
            /^cap:cap_[^:]+:\d+$/u.test(entry.entryKey) &&
            entry.summary.includes(s2SteerGoalMarker),
        ),
    );
    const pendingApproval = approvalInbox.unconsumed.find(
      (entry) =>
        entry.kind === "Governance" &&
        /^cap:cap_[^:]+:\d+$/u.test(entry.entryKey) &&
        entry.summary.includes(s2SteerGoalMarker),
    );
    if (pendingApproval === undefined) {
      throw new Error("public Inbox exposed no exact S2 Work approval");
    }
    const approvalMatch = /^cap:(cap_[^:]+):(\d+)$/u.exec(
      pendingApproval.entryKey,
    );
    if (approvalMatch === null) {
      throw new Error(
        `invalid public approval ref ${pendingApproval.entryKey}`,
      );
    }
    expect(
      await view<unknown>("current-work", {
        workspaceId: s1s4State.rootWorkspaceId,
      }),
    ).toBeNull();
    await command(s1s4State.projectId, "ResolveControlApproval", {
      approvalId: approvalMatch[1],
      expectedRevision: Number(approvalMatch[2]),
      decision: "Approve",
      reason: "approve exact S2 Root Agent Work before user steer",
    });
    const assignedWork = await waitFor(
      () =>
        view<{
          workId?: string;
          objective: string;
          revision: number;
          status: string;
        } | null>("current-work", { workspaceId: s1s4State.rootWorkspaceId }),
      (value) =>
        value?.workId !== undefined &&
        value.objective.includes(s2SteerGoalMarker) &&
        value.status === "Open",
    );
    if (assignedWork?.workId === undefined) {
      throw new Error("approved S2 goal produced no Open Work");
    }
    await waitFor(
      async () => s1s4State.provider?.calls ?? [],
      (calls) =>
        calls.some(
          (call) =>
            call.tools.some(
              (tool) => tool.function?.name === "claim_completion",
            ) && JSON.stringify(call.messages).includes(s2SteerGoalMarker),
        ),
    );
    expect(
      (s1s4State.provider?.calls ?? []).some((call) =>
        JSON.stringify(call.messages).includes(s2SteerGuidanceMarker),
      ),
    ).toBe(false);

    await command(s1s4State.projectId, "SteerWork", {
      workId: assignedWork.workId,
      workspaceId: s1s4State.rootWorkspaceId,
      expectedWorkRevision: assignedWork.revision,
      steer: {
        severity: "Normal",
        guidance: s2SteerGuidanceMarker,
      },
      provenance: { source: "HumanInput" },
    });
    const revisedWork = await waitFor(
      () =>
        view<{
          workId?: string;
          revision: number;
          status: string;
        } | null>("current-work", { workspaceId: s1s4State.rootWorkspaceId }),
      (value) =>
        value !== null &&
        value.workId === assignedWork.workId &&
        value.revision === assignedWork.revision + 1,
    );
    expect(revisedWork?.status).toBe("Open");
    await waitFor(
      async () => s1s4State.provider?.calls ?? [],
      (calls) =>
        calls.some(
          (call) =>
            call.tools.some(
              (tool) => tool.function?.name === "claim_completion",
            ) && JSON.stringify(call.messages).includes(s2SteerGuidanceMarker),
        ),
    );
    expect(s1s4State.daemonErrors).toEqual([]);
  }, 120_000);
});
