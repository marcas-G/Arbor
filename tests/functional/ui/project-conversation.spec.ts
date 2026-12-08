import { expect, test } from "@playwright/test";
import {
  type ProductionFixture,
  startProductionFixture,
} from "../support/production-fixture.js";

test.use({ locale: "zh-CN" });

let fixture: ProductionFixture;

test.beforeAll(async () => {
  fixture = await startProductionFixture({
    admitWorkspaceDirectory: true,
    reply: (call) => {
      const messages = JSON.stringify(call.messages);
      const marker = /UI-FUNCTIONAL-[A-Z0-9-]+/u.exec(messages)?.[0];
      return marker === undefined ? "UI_FUNCTIONAL_ACK" : `已收到 ${marker}`;
    },
  });
});

test.afterAll(async () => {
  await fixture.stop();
});

test("a user creates a project, chats, and sees the answer after restart", async ({
  page,
}) => {
  const marker = `UI-FUNCTIONAL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  await page.goto(fixture.baseUrl);

  await expect(
    page.getByRole("heading", { name: "选择一个目录，开始推进你的工程" }),
  ).toBeVisible();
  await expect(page.getByRole("radio", { name: "仅对话" })).toHaveCount(0);
  await expect(page.getByLabel("暂不绑定文件夹")).toHaveCount(0);
  const profileChoice = page.getByRole("radio", {
    name: /Project files.*可用/u,
  });
  await expect(profileChoice).toBeVisible();
  await expect(profileChoice).toBeChecked();
  await page.getByLabel("项目名称").fill("功能测试项目");
  await page.getByRole("button", { name: /^(开始使用|创建项目)$/u }).click();

  await expect(page).toHaveURL(/\/p\/prj_[A-Za-z0-9-]+$/u);
  await expect(page.getByRole("heading", { name: "对话" })).toBeVisible();
  await expect(page.getByLabel("消息")).toBeEditable();

  const sendBox = await page
    .getByRole("button", { name: "发送", exact: true })
    .boundingBox();
  expect(sendBox).not.toBeNull();
  expect(sendBox?.width ?? 0).toBeGreaterThanOrEqual(28);

  // Verify Studio v3 responsive shell across desktop, tablet, and mobile viewports.
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect(page.getByLabel("消息")).toBeVisible();
    await expect(
      page.getByRole("navigation", { name: "主导航", exact: true }),
    ).toBeVisible({ visible: width >= 768 });
    await expect(
      page.getByRole("navigation", { name: "移动导航", exact: true }),
    ).toBeVisible({ visible: width < 768 });
    expect(
      await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
    ).toBe(true);

    const opener = page.getByRole("button", {
      name: "切换项目",
      exact: true,
    });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "项目", exact: true });
    await expect(dialog).toBeVisible();
    const dialogBox = await dialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(dialogBox?.x).toBeGreaterThanOrEqual(0);
    expect((dialogBox?.x ?? 0) + (dialogBox?.width ?? 0)).toBeLessThanOrEqual(
      width + 1,
    );
    for (let index = 0; index < 8; index += 1) {
      await page.keyboard.press("Tab");
      expect(
        await dialog.evaluate((element) =>
          element.contains(element.ownerDocument.activeElement),
        ),
      ).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  }

  await page.setViewportSize({ width: 1440, height: 1000 });
  // Verify Topbar symmetric 3-way Studio mode switch (对话 / 拓扑 / 待办)
  const modeGroup = page.getByRole("group", { name: "工作台视图模式" });
  await expect(modeGroup).toBeVisible();
  await modeGroup.getByRole("button", { name: /^待办/u }).click();
  await expect(
    page.getByRole("heading", { name: "待办", exact: true }),
  ).toBeVisible();
  await modeGroup.getByRole("button", { name: "对话", exact: true }).click();
  await expect(page.getByLabel("消息")).toBeVisible();

  await page.getByLabel("消息").fill(`你好 ${marker}`);
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.getByText(`你好 ${marker}`, { exact: true })).toBeVisible();
  await expect(
    page
      .locator('[data-phase="authoritative"]')
      .getByText(`已收到 ${marker}`, { exact: true }),
  ).toBeVisible({
    timeout: 30_000,
  });

  expect(
    fixture.providerCalls.some((call) =>
      JSON.stringify(call.messages).includes(marker),
    ),
  ).toBe(true);
  const viewport = page.locator('[data-virtuoso-scroller="true"]');
  expect((await viewport.boundingBox())?.height).toBeGreaterThan(200);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page
      .locator('[data-phase="authoritative"]')
      .getByText(`已收到 ${marker}`, { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath("workbench-mobile.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({
    path: test.info().outputPath("workbench-desktop.png"),
    fullPage: true,
  });
  const callsBeforeRestart = fixture.providerCalls.length;

  await fixture.restart();
  await page.reload();
  await expect(page.getByText(`你好 ${marker}`, { exact: true })).toBeVisible();
  await expect(
    page
      .locator('[data-phase="authoritative"]')
      .getByText(`已收到 ${marker}`, { exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(fixture.providerCalls).toHaveLength(callsBeforeRestart);
  const projectUrl = page.url();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const [path, heading] of [
      ["tree", "项目结构"],
      ["queue", "待处理"],
      ["attention", "关注事项"],
      ["usage", "用量"],
      ["settings", "设置"],
    ] as const) {
      await page.goto(`${projectUrl}/${path}`);
      await expect(
        page.getByRole("heading", { name: heading, exact: true }).first(),
      ).toBeVisible();
      expect(
        await page.evaluate(
          "document.documentElement.scrollWidth <= innerWidth",
        ),
      ).toBe(true);
    }
    await page.goto(`${projectUrl}/tree`);
    await page
      .getByRole("region", { name: "工作区列表", exact: true })
      .getByRole("button")
      .first()
      .click();
    await page.getByRole("button", { name: "查看工作", exact: true }).click();
    const overview = page.getByRole("tab", { name: "概要", exact: true });
    await expect(overview).toHaveAttribute("aria-selected", "true");
    await overview.focus();
    await page.keyboard.press("ArrowRight");
    const dependency = page.getByRole("tab", { name: "依赖", exact: true });
    await expect(dependency).toBeFocused();
    await expect(overview).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/dependencies$/u);
    await expect(dependency).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel")).toBeVisible();
    expect(
      await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
    ).toBe(true);
    if (width < 768) {
      const mobileNav = page.getByRole("navigation", {
        name: "移动导航",
        exact: true,
      });
      await expect(
        mobileNav.getByRole("button", { name: /^待办/u }),
      ).toBeVisible();
      await mobileNav.getByRole("button", { name: /^待办/u }).click();
      // R3.2 StudioContext URL sync persists the active studioMode (`?mode=inbox`) in the URL.
      await expect(page).toHaveURL(`${projectUrl}?mode=inbox`);
      await expect(
        page.getByRole("heading", { name: "待办", exact: true }),
      ).toBeVisible();
    }
  }

  // Verify Workspace header / VerificationTab / theme & locale switching across breakpoints
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${projectUrl}/tree`);
  await page
    .getByRole("region", { name: "工作区列表", exact: true })
    .getByRole("button")
    .first()
    .click();
  await page.getByRole("button", { name: "查看工作", exact: true }).click();
  await expect(page.locator("h1").first()).not.toHaveText(/^ws_/u);
  await expect(page.getByText("工作区标识").first()).toBeVisible();
  const verificationTab = page.getByRole("tab", { name: "验证", exact: true });
  await verificationTab.click();
  await expect(verificationTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "主导航", exact: true })
      .getByRole("button", { name: /^设置/u }),
  ).toBeVisible();

  await page.goto(`${projectUrl}/settings`);
  await page.getByRole("radio", { name: /深林暗调/u }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  for (const size of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    expect(
      await page.evaluate("document.documentElement.scrollWidth <= innerWidth"),
    ).toBe(true);
  }
  await page.getByRole("radio", { name: /English/u }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Mobile navigation", exact: true })
      .getByRole("button", { name: /^Tasks/u }),
  ).toBeVisible();
  await page.getByRole("radio", { name: /简体中文/u }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await page.getByRole("radio", { name: /纸感浅色/u }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  expect(fixture.daemonErrors).toEqual([]);
});
