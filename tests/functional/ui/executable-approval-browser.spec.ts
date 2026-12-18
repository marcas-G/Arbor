import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import {
  assertApprovedBrowserExecutionResumed,
  type BrowserDiagnosticContext,
  cleanupBrowserApprovalFixture,
  EXECUTABLE_APPROVAL_ENTRY_KEY,
  readBrowserFailureSnapshot,
  requireEffectCount,
  resolveBrowserStepActionKey,
  startQueueApproval,
} from "../support/executable-approval-browser-helpers.js";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  functionalId,
  makePublicClient,
  submitHumanMessage,
  waitForApproval,
  waitForPublic,
} from "../support/public-client.js";
import {
  commitTrustedLocalV11Policy,
  createTrustedLocalV11FixtureEnvironment,
  grantTrustedLocalV11Permission,
  initializeTrustedLocalV11Worktree,
} from "../support/trusted-local-fixture.js";

test.use({ locale: "zh-CN" });

let fixture: ProductionFixture | undefined;
let fixtureFailureEvidence: (() => unknown) | undefined;
let preserveFixtureForFailure = false;

test.afterEach(async ({ page: _page }, testInfo) => {
  await cleanupBrowserApprovalFixture(
    {
      get fixture() {
        return fixture;
      },
      set fixture(value) {
        fixture = value;
      },
      fixtureFailureEvidence,
      preserveFixtureForFailure,
      clear: () => {
        fixtureFailureEvidence = undefined;
        preserveFixtureForFailure = false;
      },
    },
    testInfo,
  );
});

test("browser approval resumes the same action under explicitly configured TrustedLocal P11 policy", async ({
  page,
}) => {
  const marker = `P38-BROWSER-${crypto.randomUUID().slice(0, 8)}`;
  const secretCanary = `P38-SHELL-CANARY-${crypto.randomUUID()}`;
  const destination = `p38-browser-${marker}.txt`;
  const effectLog = `p38-browser-${marker}.log`;
  const command =
    process.platform === "win32"
      ? `$env:ARBOR_CANARY_TOKEN='${secretCanary}'; if (Test-Path -LiteralPath 'proof.txt') { Add-Content -LiteralPath '${effectLog}' -Value $env:ARBOR_CANARY_TOKEN; mv -LiteralPath 'proof.txt' -Destination '${destination}'; Write-Output '${marker}' }`
      : `ARBOR_CANARY_TOKEN='${secretCanary}'; if [ -f proof.txt ]; then printf '%s\\n' "$ARBOR_CANARY_TOKEN" >> '${effectLog}' && mv proof.txt '${destination}' && printf '%s\\n' '${marker}'; fi`;
  const providerRoutes: Array<Readonly<Record<string, unknown>>> = [];
  const daemonStdout: string[] = [];
  const trustedLocalRuntime = createTrustedLocalV11FixtureEnvironment();
  trustedLocalRuntime.daemonEnvironment.ARBOR_TICK_INTERVAL_MS = "25";
  const trustedLocalPolicyExpiresAt = new Date(
    Date.now() + 60 * 60_000,
  ).toISOString();
  let releaseShellAction!: () => void;
  let markShellActionRequested!: () => void;
  const shellActionGate = new Promise<void>((resolveGate) => {
    releaseShellAction = resolveGate;
  });
  const shellActionRequested = new Promise<void>((resolveRequest) => {
    markShellActionRequested = resolveRequest;
  });
  let diagnosticPhase = "fixture-started";
  let diagnosticContext: BrowserDiagnosticContext | undefined;
  let approveCommandEvidence: Readonly<Record<string, unknown>> | undefined;
  fixture = await startProductionFixture({
    admitWorkspaceDirectory: true,
    preserveDirectoryOnStop: true,
    onDaemonStdout: (line) => daemonStdout.push(line),
    daemonEnvironment: trustedLocalRuntime.daemonEnvironment,
    setupProbe: trustedLocalRuntime.setupProbe,
    firstDaemonEntry: resolve(
      "tests/functional/support/sandbox-policy-v2-daemon-child.mjs",
    ),
    beforeResponse: async (call) => {
      const names = new Set(
        call.tools
          .map((tool) => tool.function?.name)
          .filter((name): name is string => name !== undefined),
      );
      if (names.has("shell") && !names.has("dispatch_executor")) {
        markShellActionRequested();
        await shellActionGate;
      }
    },
    reply: (call) => {
      const availableToolNames = call.tools
        .map((tool) => tool.function?.name)
        .filter((name): name is string => name !== undefined);
      const tools = new Set(availableToolNames);
      const context = JSON.stringify(call.messages);
      const rootAssignment =
        tools.has("assign_work") &&
        !tools.has("claim_completion") &&
        context.includes(marker);
      const plannerDispatch =
        tools.has("dispatch_executor") &&
        tools.has("claim_completion") &&
        context.includes(marker);
      const workspaceShell =
        tools.has("shell") &&
        !tools.has("dispatch_executor") &&
        context.includes(marker);
      const effectReturned = call.messages.some(
        (message) =>
          message.role === "tool" && message.content?.includes(marker),
      );
      const selectedBranch = rootAssignment
        ? context.includes("WorkAssigned(")
          ? "root-work-already-assigned"
          : "root-assign-work"
        : plannerDispatch
          ? effectReturned
            ? "planner-observed-effect"
            : "planner-dispatch-executor"
          : workspaceShell
            ? effectReturned
              ? "workspace-observed-effect"
              : "workspace-shell"
            : "fallback-text";
      providerRoutes.push({
        requestNo: providerRoutes.length + 1,
        availableToolNames,
        markerPresent: context.includes(marker),
        workAssignedLiteralPresent: context.includes("WorkAssigned("),
        effectReturned,
        selectedBranch,
      });
      if (rootAssignment) {
        return context.includes("WorkAssigned(")
          ? { _tag: "Text", text: `Work admitted for ${marker}` }
          : {
              _tag: "ToolCall",
              name: "assign_work",
              arguments: {
                objective: `Move proof.txt and record ${marker} once.`,
                why: "qualify browser Executable approval",
                constraints: [],
                completionExpectation:
                  "the exact approved shell action runs once",
                verificationMission: {
                  goal: `Verify browser approval ${marker}`,
                  criteria: [
                    {
                      criterionId: "single-effect",
                      requirement: `${effectLog} contains ${marker} once`,
                      required: true,
                    },
                  ],
                  riskRequirements: [],
                },
                reason: "P38 browser approval test",
              },
            };
      }
      if (plannerDispatch) {
        return effectReturned
          ? { _tag: "Text", text: `Observed ${marker}` }
          : {
              _tag: "ToolCall",
              name: "dispatch_executor",
              arguments: {
                mode: "WarmMain",
                goal: `Move proof.txt and record ${marker} once.`,
              },
            };
      }
      if (workspaceShell) {
        return effectReturned
          ? { _tag: "Text", text: `Observed ${marker}` }
          : {
              _tag: "ToolCall",
              name: "shell",
              arguments: {
                command,
                cwd: { mount: "workspace", path: "." },
                timeoutMs: 5_000,
              },
            };
      }
      return { _tag: "Text", text: `Waiting for ${marker}` };
    },
  });
  preserveFixtureForFailure = true;

  const client = makePublicClient(fixture.baseUrl);
  const project = await createFunctionalProject(
    client,
    fixture.workspaceDirectory,
    `P38 browser approval ${marker}`,
    { resourceSelection: "Profile" },
  );
  await initializeTrustedLocalV11Worktree({
    databaseFile: fixture.databaseFile,
    projectId: project.projectId,
    workspaceId: project.rootWorkspaceId,
    path: fixture.workspaceDirectory,
  });
  await client.command(project.projectId, "GrantPermission", {
    permissionGrantId: functionalId("pgr"),
    issuer: "user:local",
    subject: { _tag: "WorkspaceAgent", workspaceId: project.rootWorkspaceId },
    capability: "shell:exec",
    target: project.rootWorkspaceId,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  });
  await submitHumanMessage(
    client,
    project,
    `完成 ${marker}：移动 proof.txt，并在日志里记一次。`,
  );
  const workApproval = await waitForApproval(client, project, marker);
  await client.command(project.projectId, "ResolveControlApproval", {
    approvalId: workApproval.approvalId,
    expectedRevision: workApproval.revision,
    decision: "Approve",
    reason: "start the Work before its separately gated shell action",
  });
  diagnosticPhase = "waiting-for-trusted-local-shell-provider-request";
  await shellActionRequested;
  const activeWork = await waitForPublic(
    () =>
      client.view<{
        readonly activeExecution?: { readonly executionId: string };
      } | null>("current-work", { workspaceId: project.rootWorkspaceId }),
    (work) => work?.activeExecution?.executionId !== undefined,
  );
  const trustedLocalExecutionId = activeWork?.activeExecution?.executionId;
  if (trustedLocalExecutionId === undefined)
    throw new Error("P38 Work has no active Execution for P1 grant setup");
  diagnosticPhase = "granting-trusted-local-policy-authority";
  await grantTrustedLocalV11Permission({
    client,
    projectId: project.projectId,
    executionId: trustedLocalExecutionId,
    expiresAt: trustedLocalPolicyExpiresAt,
  });
  releaseShellAction();
  const approvalInbox = await waitForPublic(
    () =>
      client.view<{
        unconsumed: Array<{
          entryKey: string;
          kind: string;
          summary: string;
          target?: {
            readonly kind: string;
            readonly approvalId: string;
            readonly revision: number;
            readonly toolName: string;
            readonly toolVersion: string;
            readonly executionId: string;
            readonly capabilities: ReadonlyArray<string>;
            readonly sideEffectSemantics: string;
            readonly actionDigest: string;
            readonly validatedArgumentsPreview: string;
          };
        }>;
      }>("inbox-view", { workspaceId: project.rootWorkspaceId }),
    (value) =>
      value.unconsumed.some(
        (entry) =>
          entry.kind === "Governance" &&
          EXECUTABLE_APPROVAL_ENTRY_KEY.test(entry.entryKey) &&
          entry.target?.kind === "ExecutableApproval",
      ),
    60_000,
  );
  const approvalEntry = approvalInbox.unconsumed.find(
    (entry) =>
      entry.kind === "Governance" &&
      EXECUTABLE_APPROVAL_ENTRY_KEY.test(entry.entryKey) &&
      entry.target?.kind === "ExecutableApproval",
  );
  const entryIdentity =
    approvalEntry === undefined
      ? null
      : /^eap:(.+):(\d+)$/u.exec(approvalEntry.entryKey);
  if (
    approvalEntry === undefined ||
    approvalEntry.target === undefined ||
    entryIdentity === null ||
    entryIdentity[1] !== approvalEntry.target.approvalId ||
    Number(entryIdentity[2]) !== approvalEntry.target.revision
  ) {
    throw new Error(
      "Public Inbox returned no exact Executable approval target",
    );
  }
  const executableTarget = approvalEntry.target;
  expect(executableTarget.executionId).toBe(trustedLocalExecutionId);
  diagnosticPhase = "executable-approval-visible";
  diagnosticContext = {
    marker,
    secretCanary,
    projectId: project.projectId,
    workspaceId: project.rootWorkspaceId,
    executionId: executableTarget.executionId,
    approvalId: executableTarget.approvalId,
    approvalRevision: executableTarget.revision,
    effectLog,
    providerRoutes,
    daemonStdout,
  };
  fixtureFailureEvidence = () => {
    const activeFixture = fixture;
    const context = diagnosticContext;
    if (activeFixture === undefined || context === undefined)
      return { diagnosticContextAvailable: false };
    return readBrowserFailureSnapshot(
      activeFixture.databaseFile,
      activeFixture.workspaceDirectory,
      {
        ...context,
        phase: diagnosticPhase,
        ...(approveCommandEvidence === undefined
          ? {}
          : { approveCommand: approveCommandEvidence }),
      },
    );
  };

  // This journey explicitly tests the P38 browser approval surface under a
  // configured TrustedLocal P11 policy. It does not qualify an OS sandbox.
  diagnosticPhase = "committing-trusted-local-p1-policy";
  await commitTrustedLocalV11Policy({
    client,
    baseUrl: fixture.baseUrl,
    databaseFile: fixture.databaseFile,
    projectId: project.projectId,
    workspaceId: project.rootWorkspaceId,
    executionId: executableTarget.executionId,
    expiresAt: trustedLocalPolicyExpiresAt,
  });
  diagnosticPhase = "trusted-local-p1-policy-committed";
  const beforeBrowserApproval = readBrowserFailureSnapshot(
    fixture.databaseFile,
    fixture.workspaceDirectory,
    { ...diagnosticContext, phase: diagnosticPhase },
  );
  expect(beforeBrowserApproval.approval).toMatchObject({
    approval_id: executableTarget.approvalId,
    state: "Pending",
    revision: executableTarget.revision,
  });
  expect(beforeBrowserApproval.invocations).toEqual([]);
  expect(beforeBrowserApproval.sandboxPolicyDecisions).toMatchObject([
    { profile_id: "FullAccess", provider_id: "TrustedLocal" },
  ]);

  expect(JSON.stringify(executableTarget)).not.toContain(secretCanary);
  const argsPreview = executableTarget.validatedArgumentsPreview;
  expect(argsPreview).not.toContain(secretCanary);
  expect(argsPreview).toContain("mv proof.txt");
  expect(approvalEntry.summary).toBe("Executable approval requires review");

  await page.goto(`${fixture.baseUrl}/p/${project.projectId}`);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^待办/u })
    .click();
  await expect(
    page.getByRole("heading", { name: "待办", exact: true }),
  ).toBeVisible();
  const approvalDetails = page.getByLabel("待处理详情");
  // Inline secret canary is masked while real command stays visible.
  await expect(
    page.getByRole("heading", { name: executableTarget.toolName, exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(approvalDetails).toContainText(executableTarget.toolVersion);
  await expect(approvalDetails).toContainText(executableTarget.executionId);
  await expect(approvalDetails).toContainText(executableTarget.actionDigest);
  await expect(approvalDetails).toContainText(
    executableTarget.capabilities.join("、"),
  );
  await expect(approvalDetails).toContainText(
    executableTarget.sideEffectSemantics,
  );
  await expect(approvalDetails).toContainText("mv proof.txt");
  await expect(approvalDetails).not.toContainText(secretCanary);
  const approveResponsePromise = page.waitForResponse((response) => {
    const request = response.request();
    return (
      new URL(response.url()).pathname === "/commands" &&
      request.method() === "POST"
    );
  });
  await page.getByRole("button", { name: "批准并继续" }).click();
  const approveResponse = await approveResponsePromise;
  const approveRequest = approveResponse.request().postDataJSON() as {
    readonly commandType?: string;
    readonly payload?: Record<string, unknown>;
  };
  const approveReceipt = (await approveResponse.json()) as Record<
    string,
    unknown
  >;
  approveCommandEvidence = {
    status: approveResponse.status(),
    commandType: approveRequest.commandType,
    payload: approveRequest.payload,
    receipt: approveReceipt,
  };
  diagnosticPhase = "browser-approved-exact-eap-receipt";
  expect(approveResponse.status()).toBe(200);
  expect(approveRequest).toMatchObject({
    commandType: "ResolveExecutableApproval",
    payload: {
      approvalId: executableTarget.approvalId,
      expectedRevision: executableTarget.revision,
      decision: "Approve",
    },
  });
  expect(approveReceipt).toMatchObject({
    ok: true,
    status: 200,
    body: {
      resolution: "Committed",
      result: {
        approvalId: executableTarget.approvalId,
        executionId: executableTarget.executionId,
        state: "Approved",
        revision: executableTarget.revision + 1,
      },
    },
  });
  await expect(
    page.getByText(/不证明动作已执行、产生效果或工作已完成/u),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "查看对应工作区详情" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "查看对应工作区详情" }).click();
  await expect(page).toHaveURL(
    `${fixture.baseUrl}/p/${project.projectId}/workspace/${project.rootWorkspaceId}`,
  );

  await expect
    .poll(
      () =>
        existsSync(join(fixture?.workspaceDirectory ?? "", effectLog))
          ? requireEffectCount(fixture?.workspaceDirectory ?? "", effectLog)
          : 0,
      { timeout: 45_000 },
    )
    .toBe(1);
  if (diagnosticContext === undefined)
    throw new Error(
      "P38 browser approval diagnostic identity was not captured",
    );
  const completedDiagnosticContext = {
    ...diagnosticContext,
    approveCommand: approveCommandEvidence,
  };
  await expect
    .poll(
      () => {
        const snapshot = readBrowserFailureSnapshot(
          fixture?.databaseFile ?? "",
          fixture?.workspaceDirectory ?? "",
          completedDiagnosticContext,
        );
        const approval = snapshot.approval as
          | { readonly state?: string }
          | undefined;
        const action = snapshot.action as
          | { readonly state?: string }
          | undefined;
        const invocations = snapshot.invocations as Array<{
          readonly settlement_kind?: string | null;
        }>;
        const toolResults = snapshot.toolResults as ReadonlyArray<unknown>;
        return {
          approvalState: approval?.state ?? null,
          actionState: action?.state ?? null,
          invocationSettlements: invocations.map(
            (invocation) => invocation.settlement_kind ?? null,
          ),
          toolResultCount: toolResults.length,
        };
      },
      { timeout: 45_000 },
    )
    .toEqual({
      approvalState: "Consumed",
      actionState: "Applied",
      invocationSettlements: ["Success"],
      toolResultCount: 1,
    });
  await assertApprovedBrowserExecutionResumed({
    databaseFile: fixture.databaseFile,
    workspaceDirectory: fixture.workspaceDirectory,
    diagnosticContext: completedDiagnosticContext,
    executableTarget,
    daemonErrors: () => fixture?.daemonErrors ?? [],
  });
  await expect.poll(() => fixture?.daemonErrors ?? []).toEqual([]);
});

test("Queue Reject resumes the same action without an effect", async ({
  page,
}) => {
  const marker = `P38-BROWSER-REJECT-${crypto.randomUUID().slice(0, 8)}`;
  const run = await startQueueApproval(marker, (next) => {
    fixture = next;
  });
  await page.goto(`${fixture?.baseUrl}/p/${run.project.projectId}`);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^待办/u })
    .click();
  const approvalDetails = page.getByLabel("待处理详情");
  await expect(approvalDetails).toContainText(run.target.executionId);
  await page.getByRole("button", { name: "纠正并让 Agent 重做" }).click();
  await page
    .getByLabel("修改要求（退回给 Agent 重做）")
    .fill("不要移动该文件，请先核对目标路径");
  await page.getByRole("button", { name: "退回并让 Agent 重做" }).click();
  await expect
    .poll(
      () => {
        const db = new DatabaseSync(fixture?.databaseFile ?? "", {
          readOnly: true,
        });
        try {
          return db
            .prepare(
              "SELECT state, revision FROM action_approvals WHERE approval_id = ?",
            )
            .get(run.target.approvalId);
        } finally {
          db.close();
        }
      },
      { timeout: 45_000 },
    )
    .toEqual({ state: "Rejected", revision: run.target.revision + 1 });

  await expect
    .poll(
      () =>
        run.client.view<{
          unconsumed: Array<{ entryKey: string }>;
        }>("inbox-view", { workspaceId: run.project.rootWorkspaceId }),
      { timeout: 45_000 },
    )
    .toMatchObject({
      unconsumed: expect.not.arrayContaining([
        expect.objectContaining({
          entryKey: expect.stringContaining(run.target.approvalId),
        }),
      ]),
    });
  const db = new DatabaseSync(fixture?.databaseFile ?? "", { readOnly: true });
  try {
    const approval = db
      .prepare(
        "SELECT state, revision, execution_id, logical_step_no, repair_attempt, action_index, logical_action_id, call_ref FROM action_approvals WHERE approval_id = ?",
      )
      .get(run.target.approvalId) as
      | {
          readonly state: string;
          readonly revision: number;
          readonly execution_id: string;
          readonly logical_step_no: number;
          readonly repair_attempt: number;
          readonly action_index: number;
          readonly logical_action_id: string;
          readonly call_ref: string;
        }
      | undefined;
    if (approval === undefined) throw new Error("approval row disappeared");
    const stepActionKey = resolveBrowserStepActionKey(approval);
    await expect
      .poll(
        () => {
          const currentAction = db
            .prepare(
              `SELECT state FROM agent_loop_step_actions
                WHERE execution_id = ? AND logical_step_no = ? AND repair_attempt = ?
                  AND action_index = ? AND logical_action_id = ?`,
            )
            .get(
              approval.execution_id,
              approval.logical_step_no,
              approval.repair_attempt,
              stepActionKey.actionIndex,
              stepActionKey.logicalActionId,
            ) as { readonly state: string } | undefined;
          const currentInvocation = db
            .prepare(
              "SELECT effect_admission_state, settlement_kind FROM tool_invocations WHERE approval_id = ?",
            )
            .get(run.target.approvalId) as
            | {
                readonly effect_admission_state: string;
                readonly settlement_kind: string | null;
              }
            | undefined;
          return {
            action: currentAction?.state,
            invocation: currentInvocation,
          };
        },
        { timeout: 45_000 },
      )
      .toMatchObject({
        action: "TerminalRejected",
        invocation: {
          effect_admission_state: "NotAdmitted",
          settlement_kind: "Denied",
        },
      });
    const action = db
      .prepare(
        `SELECT state FROM agent_loop_step_actions
          WHERE execution_id = ? AND logical_step_no = ? AND repair_attempt = ?
            AND action_index = ? AND logical_action_id = ?`,
      )
      .get(
        approval.execution_id,
        approval.logical_step_no,
        approval.repair_attempt,
        stepActionKey.actionIndex,
        stepActionKey.logicalActionId,
      ) as { readonly state: string } | undefined;
    const invocation = db
      .prepare(
        "SELECT effect_admission_state, settlement_kind, settlement_json FROM tool_invocations WHERE approval_id = ?",
      )
      .get(run.target.approvalId) as
      | {
          readonly effect_admission_state: string;
          readonly settlement_kind: string | null;
          readonly settlement_json: string | null;
        }
      | undefined;
    const resolvedEvents = db
      .prepare(
        "SELECT COUNT(*) AS count FROM domain_events WHERE aggregate_ref = ? AND event_type = 'ExecutableApprovalResolved'",
      )
      .get(run.target.approvalId) as { readonly count: number };
    expect(approval).toMatchObject({
      state: "Rejected",
      revision: run.target.revision + 1,
    });
    expect(action?.state).toBe("TerminalRejected");
    expect(invocation).toMatchObject({
      effect_admission_state: "NotAdmitted",
      settlement_kind: "Denied",
    });
    expect(JSON.parse(invocation?.settlement_json ?? "{}")).toMatchObject({
      _tag: "Denied",
      reasonCode: "ApprovalRejected",
    });
    expect(resolvedEvents.count).toBe(1);
    expect(
      existsSync(join(fixture?.workspaceDirectory ?? "", run.effectLog)),
    ).toBe(false);
    expect(fixture?.daemonErrors).toEqual([]);
  } finally {
    db.close();
  }
});

test("Queue renders an expired approval and recovers without an effect", async ({
  page,
}) => {
  const marker = `P38-BROWSER-EXPIRE-${crypto.randomUUID().slice(0, 8)}`;
  const run = await startQueueApproval(marker, (next) => {
    fixture = next;
  });
  await page.clock.setFixedTime(
    new Date(Date.parse(run.target.expiresAt) + 1_000),
  );

  await page.goto(`${fixture?.baseUrl}/p/${run.project.projectId}`);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^待办/u })
    .click();
  const approvalDetails = page.getByLabel("待处理详情");
  await expect(approvalDetails).toContainText(run.target.executionId);
  await expect(approvalDetails).toContainText(
    "此工具动作审批已过期，无法继续批准，可直接清除。",
  );
  await expect(page.getByRole("button", { name: "批准并继续" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "纠正并让 Agent 重做" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "直接拒绝" })).toHaveCount(0);

  const db = new DatabaseSync(fixture?.databaseFile ?? "");
  try {
    // The daemon may hold a short write transaction while this fixture expires the approval.
    db.exec("PRAGMA busy_timeout = 5000");
    const expired = db
      .prepare(
        "UPDATE action_approvals SET expires_at = ? WHERE approval_id = ? AND route_kind = 'Executable' AND state = 'Pending' AND revision = ?",
      )
      .run(
        "2000-01-01T00:00:00.000Z",
        run.target.approvalId,
        run.target.revision,
      );
    expect(expired.changes).toBe(1);
  } finally {
    db.close();
  }

  await expect
    .poll(
      () => {
        const readDb = new DatabaseSync(fixture?.databaseFile ?? "", {
          readOnly: true,
        });
        try {
          const row = readDb
            .prepare(
              `SELECT a.state, t.effect_admission_state, t.settlement_kind,
                      t.settlement_json
                 FROM action_approvals AS a
                 LEFT JOIN tool_invocations AS t ON t.approval_id = a.approval_id
                WHERE a.approval_id = ?`,
            )
            .get(run.target.approvalId) as
            | {
                readonly state: string;
                readonly effect_admission_state: string | null;
                readonly settlement_kind: string | null;
                readonly settlement_json: string | null;
              }
            | undefined;
          return row;
        } finally {
          readDb.close();
        }
      },
      { timeout: 45_000 },
    )
    .toMatchObject({
      state: "Expired",
      effect_admission_state: "NotAdmitted",
      settlement_kind: "Denied",
    });
  const finalDb = new DatabaseSync(fixture?.databaseFile ?? "", {
    readOnly: true,
  });
  try {
    const state = finalDb
      .prepare(
        "SELECT settlement_json FROM tool_invocations WHERE approval_id = ?",
      )
      .get(run.target.approvalId) as { readonly settlement_json: string };
    expect(JSON.parse(state.settlement_json)).toMatchObject({
      _tag: "Denied",
      reasonCode: "ApprovalExpired",
    });
    expect(
      finalDb
        .prepare(
          "SELECT COUNT(*) AS count FROM domain_events WHERE aggregate_ref = ? AND event_type = 'ExecutableApprovalResolved'",
        )
        .get(run.target.approvalId),
    ).toEqual({ count: 1 });
  } finally {
    finalDb.close();
  }
  await expect
    .poll(() =>
      existsSync(join(fixture?.workspaceDirectory ?? "", run.effectLog)),
    )
    .toBe(false);
  await expect.poll(() => fixture?.daemonErrors ?? []).toEqual([]);
});
