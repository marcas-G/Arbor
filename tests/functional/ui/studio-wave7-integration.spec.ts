import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";
import {
  createFunctionalProject,
  makePublicClient,
} from "../support/public-client.js";
import { makeWorkProvider } from "../support/work-provider.js";

test.use({ locale: "zh-CN" });

let fixture: ProductionFixture;
let projectId: string;
let rootWorkspaceId: string;
const marker = `WAVE7-UI-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

const VALID_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test.beforeAll(async () => {
  fixture = await startProductionFixture({
    admitWorkspaceDirectory: true,
    reply: makeWorkProvider({ marker, verdict: "Pass" }),
  });

  // Prepare real git baseline + uncommitted edit on proof.txt so /api/v1/works/:id/diff returns real hunks
  execFileSync("git", ["init"], {
    cwd: fixture.workspaceDirectory,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.email", "arbor-ui@example.com"], {
    cwd: fixture.workspaceDirectory,
  });
  execFileSync("git", ["config", "user.name", "Arbor UI"], {
    cwd: fixture.workspaceDirectory,
  });
  writeFileSync(
    join(fixture.workspaceDirectory, "proof.txt"),
    "FUNCTIONAL_VERIFIED\n",
    "utf8",
  );
  execFileSync("git", ["add", "proof.txt"], {
    cwd: fixture.workspaceDirectory,
  });
  execFileSync("git", ["commit", "-m", "baseline"], {
    cwd: fixture.workspaceDirectory,
    stdio: "ignore",
  });
  writeFileSync(
    join(fixture.workspaceDirectory, "proof.txt"),
    "FUNCTIONAL_VERIFIED\nline-two-for-diff-steer\n",
    "utf8",
  );

  const project = await createFunctionalProject(
    makePublicClient(fixture.baseUrl),
    fixture.workspaceDirectory,
    "Wave 7 Studio 联调",
    { resourceSelection: "Profile" },
  );
  projectId = project.projectId;
  rootWorkspaceId = project.rootWorkspaceId;
});

test.afterAll(async () => {
  await fixture.stop();
});

test("Wave 7A/7B Studio UI integrates end-to-end with real daemon and browser", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const serverErrors: string[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 500) {
      serverErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${fixture.baseUrl}/p/${projectId}`);
  await expect(page.getByLabel("消息")).toBeEditable();

  // 1. Topbar 4-mode navigation + Ctrl+4 Split mode + Topology canvas
  const modeGroup = page.getByRole("group", { name: "工作台视图模式" });
  await expect(modeGroup).toBeVisible();
  await expect(
    modeGroup.getByRole("button", { name: "分屏", exact: true }),
  ).toBeVisible();
  await expect(
    modeGroup.getByRole("button", { name: "拓扑", exact: true }),
  ).toBeVisible();
  await expect(modeGroup.getByRole("button", { name: /^待办/u })).toBeVisible();

  await page.locator("body").click({ position: { x: 20, y: 20 } });
  await page.keyboard.press("Control+4");
  await expect(page.getByLabel("消息")).toBeVisible();
  expect(
    await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
  ).toBe(true);

  await modeGroup.getByRole("button", { name: "拓扑", exact: true }).click();
  await expect(page.getByTestId("studio-topology-canvas")).toBeVisible();

  // 2. Settings Modal: MCP & 扩展 + 记忆与自动化 (real memory persistence) + 通用 (FinOpsBudgetCard)
  await modeGroup.getByRole("button", { name: "对话", exact: true }).click();
  await page.getByRole("button", { name: "设置" }).click();
  const settingsDialog = page.getByRole("dialog", { name: "设置" });
  await expect(settingsDialog).toBeVisible();

  await settingsDialog.getByRole("button", { name: "MCP 与扩展" }).click();
  await expect(
    settingsDialog.getByRole("heading", { name: "MCP 与扩展" }),
  ).toBeVisible();

  await settingsDialog.getByRole("button", { name: "记忆与自动化" }).click();
  await expect(
    settingsDialog.getByRole("heading", { name: "记忆与自动化" }),
  ).toBeVisible();
  // Use a dedicated marker for Settings Memory so injecting `.arbor/MEMORY.md`
  // into model context does not trigger Step 5's scripted `assign_work` rule
  // during Step 3's clarification-answer turn.
  const memoryMarker = `WAVE7-MEM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const memoryContent = `Preserve fail-closed sandbox ${memoryMarker}`;
  await settingsDialog.getByLabel("Memory title").fill("Wave7 Rule");
  await settingsDialog.getByLabel("Memory content").fill(memoryContent);
  await settingsDialog.getByRole("button", { name: "保存记忆" }).click();
  await expect(settingsDialog.getByText(memoryContent)).toBeVisible();

  await settingsDialog.getByRole("button", { name: "通用" }).click();
  await expect(
    settingsDialog.getByRole("heading", { name: "通用" }),
  ).toBeVisible();
  await expect(settingsDialog.getByText("费用与用量预算")).toBeVisible();
  await settingsDialog.getByRole("button", { name: "配置" }).click();
  await settingsDialog.getByLabel("单次任务限额 (USD)").fill("5");
  await settingsDialog.getByRole("button", { name: "保存预算" }).click();
  await expect(settingsDialog.getByText("预算上限已保存。")).toBeVisible();

  // Close Settings and reopen to confirm memory persisted on real daemon disk
  await page.keyboard.press("Escape");
  await expect(settingsDialog).toHaveCount(0);
  await page.getByRole("button", { name: "设置" }).click();
  const reopenedDialog = page.getByRole("dialog", { name: "设置" });
  await reopenedDialog.getByRole("button", { name: "记忆与自动化" }).click();
  await expect(reopenedDialog.getByText(memoryContent)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(reopenedDialog).toHaveCount(0);

  // 3. Clarification creation + StudioTriageInbox rendering & answer round-trip
  const clarificationQuestion =
    "Confirm rollout target for studio triage smoke?";
  const clarRes = await page.request.post(
    `${fixture.baseUrl}/host-workspace/clarifications`,
    {
      headers: {
        authorization: "Bearer local",
        "content-type": "application/json",
      },
      data: {
        workspaceId: rootWorkspaceId,
        questions: [
          {
            id: "q_runtime",
            header: "Runtime",
            question: clarificationQuestion,
            multiSelect: false,
            options: [
              {
                label: "Linux bwrap",
                description: "Run inside isolated namespace",
                recommended: true,
              },
              {
                label: "Skip optional",
                description: "Defer optional run",
              },
            ],
          },
        ],
      },
    },
  );
  expect(clarRes.ok()).toBe(true);

  await modeGroup.getByRole("button", { name: /^待办/u }).click();
  await expect(page.getByTestId("studio-triage-inbox")).toBeVisible();
  await expect(page.getByText(clarificationQuestion)).toBeVisible();
  await page.getByRole("button", { name: "Linux bwrap" }).click();
  await page.getByRole("button", { name: "提交回复" }).click();
  await expect(page.getByText(clarificationQuestion)).toHaveCount(0);

  // 4. Composer image attachment + Radix Dialog preview open/close
  await modeGroup.getByRole("button", { name: "对话", exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "wave7-preview.png",
    mimeType: "image/png",
    buffer: VALID_PNG_1X1,
  });
  const previewThumbBtn = page.getByRole("button", {
    name: "预览 wave7-preview.png",
  });
  await expect(previewThumbBtn).toBeVisible();
  await previewThumbBtn.click();
  const previewDialog = page.getByRole("dialog", { name: "wave7-preview.png" });
  await expect(previewDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(previewDialog).toHaveCount(0);

  // 5. Unified Conversation (no active-work/steer bar), DualAxisAuthoritySummary, clickable Diff -> Send to Chat, and On-Demand Workspace Verify
  await page
    .getByLabel("消息")
    .fill(`请执行目标 ${marker} 并保留可审查的 diff。`);
  // Wait for Step 3's clarification-answer turn to settle so we click exact "发送"
  // rather than substring-matching "排队发送" (which would queue instead of posting).
  const sendBtn = page.getByRole("button", { name: "发送", exact: true });
  await expect(sendBtn).toBeVisible({ timeout: 20_000 });
  await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().endsWith("/commands") &&
        res.request().method() === "POST" &&
        res.ok(),
    ),
    sendBtn.click(),
  ]);
  await modeGroup.getByRole("button", { name: /^待办/u }).click();
  await expect(page.getByRole("button", { name: "批准并继续" })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: "批准并继续" }).click();
  await expect(page.getByText("等待验收").first()).toBeVisible({
    timeout: 45_000,
  });

  await modeGroup.getByRole("button", { name: "对话", exact: true }).click();
  await expect(page.getByTestId("studio-active-work-bar")).toHaveCount(0);
  await expect(page.getByTestId("composer-active-work-bar")).toHaveCount(0);

  const toggleInspectorBtn = page.getByRole("button", {
    name: "显示或隐藏右侧面板",
  });
  if ((await toggleInspectorBtn.getAttribute("aria-pressed")) !== "true") {
    await toggleInspectorBtn.click();
  }
  const inspector = page.getByTestId("studio-inspector");
  await expect(inspector).toBeVisible();

  await inspector
    .getByRole("group", { name: "右侧面板分类" })
    .getByRole("button", { name: "概览" })
    .click();
  await expect(
    inspector.getByTestId("inspector-dual-axis-authority"),
  ).toBeVisible();

  await inspector
    .getByRole("group", { name: "右侧面板分类" })
    .getByRole("button", { name: "改动" })
    .click();
  const lineCommentBtn = inspector
    .getByRole("button", { name: /在第 \d+ 行添加批注/u })
    .first();
  await expect(lineCommentBtn).toBeVisible({ timeout: 20_000 });
  await lineCommentBtn.click();

  const commentInput = inspector.getByPlaceholder("输入行级修改意见...");
  await expect(commentInput).toBeFocused();
  await commentInput.fill("Add boundary check here");
  await inspector
    .getByRole("button", { name: "添加批注", exact: true })
    .click();
  await inspector
    .getByRole("button", { name: "发送到对话", exact: true })
    .click();
  await expect(
    inspector.getByText("行级评审意见已发送到当前工作区对话。"),
  ).toBeVisible({ timeout: 20_000 });

  await inspector
    .getByRole("group", { name: "右侧面板分类" })
    .getByRole("button", { name: "验证" })
    .click();
  await expect(inspector.getByTestId("workspace-verify-panel")).toBeVisible();
  await inspector
    .getByRole("button", { name: "运行独立验证", exact: true })
    .click();
  await expect(inspector.getByTestId("workspace-verify-result")).toBeVisible({
    timeout: 20_000,
  });

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(serverErrors).toEqual([]);
  expect(fixture.daemonErrors).toEqual([]);
});
