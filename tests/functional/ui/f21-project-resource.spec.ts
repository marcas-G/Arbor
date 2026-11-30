import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import { functionalId, makePublicClient } from "../support/public-client.js";
import { makeWorkProvider } from "../support/work-provider.js";

test.use({ locale: "zh-CN" });

let fixture: ProductionFixture;
const marker = `F21-UI-RESOURCE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

test.beforeAll(async () => {
  fixture = await startProductionFixture({
    admitWorkspaceDirectory: true,
    reply: makeWorkProvider({ marker, verdict: "Pass" }),
  });
});

test.afterAll(async () => {
  await fixture.stop();
});

test("a user selects different project paths, reopens existing directories, and retains bindings after restart", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const localMarker = `FOLDER-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const local = await startProductionFixture({
    daemonEnvironment: { ARBOR_FUNCTIONAL_DIRECTORY_SELECTION: "1" },
    reply: makeWorkProvider({ marker: localMarker, verdict: "Pass" }),
  });
  try {
    const existingPath = join(local.directory, "已有 工程");
    const newPath = join(local.directory, "新建 工程");
    mkdirSync(existingPath);
    writeFileSync(join(existingPath, "proof.txt"), "FUNCTIONAL_VERIFIED");
    await page.goto(local.baseUrl);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目目录", { exact: true }).fill(existingPath);
    await page.getByRole("button", { name: "浏览文件夹", exact: true }).click();
    await expect(page.getByText(existingPath, { exact: true })).toBeVisible();
    await page
      .getByRole("button", { name: "使用此文件夹", exact: true })
      .click();
    await page.getByLabel("项目名称").fill("目录项目");
    await page.getByRole("button", { name: /^(开始使用|创建项目)$/u }).click();
    await expect(page).toHaveURL(/\/p\/prj_[A-Za-z0-9-]+$/u);
    const firstProjectId = new URL(page.url()).pathname.split("/")[2];
    expect(readFileSync(join(existingPath, "proof.txt"), "utf8")).toBe(
      "FUNCTIONAL_VERIFIED",
    );

    await page
      .getByLabel("消息")
      .fill(`请完成目标 ${localMarker}，读取 proof.txt 并独立验证。`);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByRole("link", { name: /^待处理/u }).click();
    await expect(
      page.getByRole("button", { name: "批准并继续", exact: true }),
    ).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "批准并继续", exact: true }).click();
    await expect(page.getByText("等待验收").first()).toBeVisible({
      timeout: 45_000,
    });
    expect(JSON.stringify(local.providerCalls)).toContain(
      "FUNCTIONAL_VERIFIED",
    );

    await page
      .getByRole("button", { name: "打开项目中心", exact: true })
      .click();
    await expect(
      page.getByRole("dialog").getByText(existingPath, { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目目录", { exact: true }).fill(newPath);
    await page.getByLabel("新建此文件夹", { exact: true }).check();
    await page.getByLabel("项目名称", { exact: true }).fill("目录项目");
    await page.getByRole("button", { name: "创建项目", exact: true }).click();
    await expect(page).toHaveURL(/\/p\/prj_[A-Za-z0-9-]+$/u);
    expect(new URL(page.url()).pathname.split("/")[2]).not.toBe(firstProjectId);
    expect(statSync(newPath).isDirectory()).toBe(true);

    await page
      .getByRole("button", { name: "打开项目中心", exact: true })
      .click();
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目目录", { exact: true }).fill(existingPath);
    await page.getByRole("button", { name: "创建项目", exact: true }).click();
    await expect(page).toHaveURL(`${local.baseUrl}/p/${firstProjectId}`);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await local.restart();
    await page.goto(local.baseUrl);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    const list = page.getByRole("region", { name: "项目列表", exact: true });
    await expect(list.getByRole("article")).toHaveCount(2);
    await expect(list.getByText(existingPath, { exact: true })).toBeVisible();
    await expect(list.getByText(newPath, { exact: true })).toBeVisible();
    const first = list.getByRole("article").filter({ hasText: existingPath });
    const trigger = first.getByRole("button", { name: "目录项目的项目操作" });
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("menuitem", { name: "继续对话" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    const row = first.getByRole("button", { name: "目录项目", exact: true });
    await expect(row).toHaveAccessibleDescription(existingPath);
    await row.press("Enter");
    await expect(page).toHaveURL(`${local.baseUrl}/p/${firstProjectId}`);
    expect(local.daemonErrors).toEqual([]);
  } finally {
    await local.stop();
  }
});

test("F21 browser Profile selection reaches file evidence, Verification PASS, and Acceptance", async ({
  page,
}) => {
  const client = makePublicClient(fixture.baseUrl);
  const catalog = await client.projectResources();
  const available = catalog.profiles.filter((profile) => profile.available);
  expect(available).toHaveLength(1);
  const selectedProfile = available[0];
  if (selectedProfile === undefined) {
    throw new Error("F21 host Profile was not available");
  }

  await page.goto(fixture.baseUrl);
  await page.getByRole("button", { name: "选择项目", exact: true }).click();
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  const profileChoice = page.getByRole("radio", {
    name: /Project files.*可用/u,
  });
  await expect(profileChoice).toBeVisible();
  await expect(profileChoice).toBeChecked();
  await expect(page.getByText(selectedProfile.resourceProfileRef)).toHaveCount(
    0,
  );
  await expect(page.getByText(selectedProfile.version)).toHaveCount(0);
  await expect(page.getByText(fixture.workspaceDirectory)).toHaveCount(0);
  await page.getByLabel("项目名称").fill("F21 浏览器资源项目");
  await page.getByRole("button", { name: /^(开始使用|创建项目)$/u }).click();
  await expect(page).toHaveURL(/\/p\/prj_[A-Za-z0-9-]+$/u);

  await page
    .getByLabel("消息")
    .fill(`请完成目标 ${marker}，读取 proof.txt 并独立验证。`);
  await page.getByRole("button", { name: "发送" }).click();
  await page.getByRole("link", { name: /^待处理/u }).click();
  await expect(page.getByRole("button", { name: "批准并继续" })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "批准并继续" }).click();

  await expect(page.getByText("等待验收").first()).toBeVisible({
    timeout: 45_000,
  });
  const toolOutputs = fixture.providerCalls.flatMap((call) =>
    call.messages
      .filter((message) => message.role === "tool")
      .map((message) => message.content ?? ""),
  );
  expect(JSON.stringify(toolOutputs)).toContain("FUNCTIONAL_VERIFIED");

  await page.getByRole("button", { name: "验收成果" }).click();
  await page.getByRole("button", { name: "记录验收" }).click();
  await expect(page.getByText("没有等你处理的事项")).toBeVisible({
    timeout: 30_000,
  });

  // The host Profile still resolves to the same directory, now exclusively
  // claimed by the first Project. A second Project remains a durable created
  // Project with Pending activation and Attention; the UI must not show a
  // retryable Network failure that could invite a duplicate submission.
  await page.getByRole("button", { name: /当前项目/u }).click();
  await page.getByRole("button", { name: "新建项目" }).click();
  await page.getByLabel("项目名称").fill("F21 同 Profile 资源冲突");
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page).toHaveURL(/\/p\/prj_[A-Za-z0-9-]+$/u);
  await expect(
    page.getByRole("status").filter({
      hasText: "项目已创建，但资源尚未激活，文件操作暂不可用",
    }),
  ).toBeVisible();
  await expect(
    page.getByText("Project resource activation is pending").first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "查看关注事项" }),
  ).toBeVisible();

  // A failed Attention read cannot make a committed project look like a
  // normal, resource-ready Workbench either.
  await page.route("**/views/attention", async (route) => {
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        problem: {
          code: "view/unavailable",
          category: "unavailable",
          message: "view unavailable",
          correlationId: null,
          retryDisposition: "retryable",
          safeDetails: {},
        },
      }),
    });
  });
  await page.getByRole("button", { name: /当前项目/u }).click();
  await page.getByRole("button", { name: "新建项目" }).click();
  await page.getByLabel("项目名称").fill("F21 关注事项读取失败");
  const attentionUnavailable = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/views/attention" && response.status() === 503;
  });
  await page.getByRole("button", { name: "创建项目" }).click();
  await expect(page).toHaveURL(/\/p\/prj_[A-Za-z0-9-]+$/u);
  await attentionUnavailable;
  const unknownActivationNotice = page.getByRole("status").filter({
    hasText:
      "无法确认此项目的资源激活状态。请勿重复创建；刷新关注事项后再确认。",
  });
  await expect(unknownActivationNotice).toHaveCount(1);
  await expect(unknownActivationNotice).toHaveText(
    "无法确认此项目的资源激活状态。请勿重复创建；刷新关注事项后再确认。",
  );
  const attentionProblem = page.getByRole("alert");
  await expect(
    attentionProblem.getByRole("heading", { name: "服务不可用" }),
  ).toBeVisible();
  await expect(
    attentionProblem.getByText("连接暂时中断，请重试。"),
  ).toBeVisible();
  await expect(
    attentionProblem.getByRole("button", { name: "重试" }),
  ).toBeVisible();
  await expect(
    page.getByText("项目已创建，但资源尚未激活，文件操作暂不可用。"),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "创建项目" })).toHaveCount(0);
  expect(fixture.daemonErrors).toEqual([]);
});

test("F21 public requests reject forged refs and free paths without creating Projects", async ({
  page,
}) => {
  await page.goto(fixture.baseUrl);
  const freeDirectory = join(fixture.directory, "unregistered-client-path");
  mkdirSync(freeDirectory);
  const providerCallsBefore = fixture.providerCalls.length;
  const projectCount = async (): Promise<number> =>
    page.evaluate(async () => {
      const response = await fetch("/projects", {
        headers: { authorization: "Bearer local" },
      });
      const body = (await response.json()) as {
        body?: { projects?: ReadonlyArray<{ projectId: string }> };
      };
      return body.body?.projects?.length ?? -1;
    });
  const before = await projectCount();
  const workspaceId = functionalId("ws");
  const basePayload = (
    name: string,
    resourceSelection: Record<string, string> = {
      _tag: "Profile",
      resourceProfileRef: "not-registered",
      version: "v1",
    },
  ) => ({
    name,
    revision: 0,
    projectPolicy: {},
    projectPolicyRevision: 0,
    defaultConfiguration: {},
    environmentRef: "local",
    rootWorkspaceId: workspaceId,
    primarySession: { sessionId: functionalId("ses"), contextEpoch: 0 },
    rootWorkspace: {
      name: "root",
      responsibilityDefinition: {
        purpose: name,
        ownedResponsibilities: [],
        obligations: [],
        includes: [],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: 0,
      resourceSelection,
      agentBinding: { _tag: "ResponsibilityBoundAgentBinding", workspaceId },
      workspacePolicy: {},
      workspacePolicyRevision: 0,
      revision: 0,
    },
  });
  const post = async (
    projectId: string,
    payload: unknown,
  ): Promise<{ status: number; body: unknown }> => {
    return page.evaluate(
      async ({ projectId: id, payload: requestPayload, commandId }) => {
        const result = await fetch("/commands", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer local",
          },
          body: JSON.stringify({
            commandType: "CreateProject",
            commandId,
            projectId: id,
            actor: "user:local",
            issuedAt: "2026-10-10T00:00:00.000Z",
            payload: requestPayload,
          }),
        });
        return { status: result.status, body: await result.json() };
      },
      { projectId, payload, commandId: functionalId("cmd") },
    );
  };

  const forged = await post(
    functionalId("prj"),
    basePayload("F21 forged Profile"),
  );
  const rawPayload = basePayload("F21 raw path");
  Object.assign(rawPayload.rootWorkspace, {
    resourceBoundary: {
      basisResponsibilityRevision: 0,
      addresses: [{ _tag: "FileTree", path: freeDirectory }],
    },
    resourceBoundaryRevision: 0,
  });
  const rawPath = await post(functionalId("prj"), rawPayload);
  const after = await projectCount();

  expect(forged.status).toBe(200);
  expect(forged.body).toMatchObject({
    ok: true,
    body: {
      resolution: "TerminalRejected",
      rejection: "ProjectResourceUnavailable",
    },
  });
  expect(rawPath.status).toBe(400);
  expect(JSON.stringify([forged.body, rawPath.body])).not.toContain(
    freeDirectory,
  );
  expect(after).toBe(before);
  expect(fixture.providerCalls).toHaveLength(providerCallsBefore);
  expect(fixture.daemonErrors).toEqual([]);
});
