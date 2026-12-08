/**
 * W-06 — Work Detail 页测试（frozen §2.5）：头部 objective 匹配
 * （currentWork / pendingWorks 两分支）、未找到 Empty、验证与验收区
 * VerificationView 呈现、治理占位 disabled（W-08）且 0 个 /commands
 * fetch、查询 problem 就地 ProblemCard。jsdom + RTL，fetch 按 URL
 * 分流，body 形状 {ok:true,status:200,body:{value,watermark}}。
 */
import type { Problem } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Route } from "../src/api/router.js";
import { WorkPage } from "../src/pages/work/WorkPage.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { workDetailBlocked } from "./fixtures/views.js";
import {
  detailCurrentWork,
  detailPendingOnly,
  unavailableProblem,
  verificationEligible,
  verificationFull,
  WORK_CURRENT,
  WORK_PENDING,
  WS,
  workDetailCompleted,
  workDetailCurrent,
  workDetailPending,
} from "./fixtures/work.js";

type MockOutcome = { readonly dto: unknown } | { readonly problem: Problem };
type ViewHandler = () => MockOutcome;

const okBody = (dto: unknown): string =>
  JSON.stringify({ ok: true, status: 200, body: { value: dto, watermark: 1 } });

const problemBody = (problem: Problem): string =>
  JSON.stringify({ ok: false, status: 200, problem });

const defaultHandlers: Record<string, ViewHandler> = {
  "workspace-detail": () => ({ dto: detailCurrentWork }),
  "work-detail": () => ({ dto: workDetailCurrent }),
  verification: () => ({ dto: verificationFull }),
};

const installViews = (
  handlers: Record<string, ViewHandler> = defaultHandlers,
): string[] => {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown): Promise<Response> => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/api/v1/works/") && url.endsWith("/diff")) {
        return new Response(
          JSON.stringify({ ok: true, status: 200, body: { files: [] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const view = url.split("/views/")[1] ?? "unknown-view";
      const handler = handlers[view];
      const outcome: MockOutcome =
        handler === undefined ? { dto: null } : handler();
      return new Response(
        "problem" in outcome
          ? problemBody(outcome.problem)
          : okBody(outcome.dto),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  return urls;
};

const sessionValue: SessionContextValue = {
  token: "tok",
  actor: "user:test",
  projectId: "prj_1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

const renderWork = (workId: string) => {
  const route: Extract<Route, { name: "work" }> = {
    name: "work",
    projectId: "prj_1",
    workspaceId: WS,
    workId,
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={sessionValue}>
        <WorkPage route={route} />
      </SessionContext.Provider>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  window.history.replaceState(null, "", "/p/prj_1");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("W-06 Work Detail 页", () => {
  it("offers a scoped file permission action for an exact blocked current Work", async () => {
    const urls = installViews({
      ...defaultHandlers,
      "work-detail": () => ({
        dto: {
          ...workDetailCurrent,
          blockedEpisode: workDetailBlocked.blockedEpisode,
        },
      }),
    });
    renderWork(WORK_CURRENT);
    await screen.findByRole(
      "heading",
      { level: 1, name: "当前工作目标" },
      { timeout: 5000 },
    );
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "文件权限" },
        { timeout: 5000 },
      ),
    );
    expect(
      screen.getByRole("heading", { name: "允许当前工作区修改项目文件" }),
    ).toBeTruthy();
    expect(urls.some((url) => url.includes("/commands"))).toBe(false);
  });

  it("工作详情来自 exact Work Detail view + 返回工作区导航", async () => {
    installViews();
    renderWork(WORK_CURRENT);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { level: 1, name: "当前工作目标" }),
      ).toBeTruthy(),
    );
    expect(screen.getByText("测试当前工作详情")).toBeTruthy();
    expect(screen.getByText("工作详情")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回工作区" }));
    expect(window.location.pathname).toBe(`/p/prj_1/workspace/${WS}`);
  });

  it("历史 Work 的 objective 来自 Work Detail view", async () => {
    installViews({
      ...defaultHandlers,
      "workspace-detail": () => ({ dto: detailPendingOnly }),
      "work-detail": () => ({ dto: workDetailPending }),
    });
    renderWork(WORK_PENDING);
    await waitFor(() =>
      expect(screen.getAllByText("待办工作目标").length).toBeGreaterThan(0),
    );
    expect(screen.getByText("工作目标")).toBeTruthy();
  });

  it("目标不存在由 Work Detail 的 not-found Problem 呈现", async () => {
    const urls = installViews({
      ...defaultHandlers,
      "work-detail": () => ({
        problem: {
          code: "projection/work-not-found",
          category: "not-found",
          message: "projection/work-not-found",
          correlationId: null,
          retryDisposition: "non-retryable",
          safeDetails: {},
        },
      }),
    });
    renderWork("wrk_missing");
    await waitFor(() => expect(screen.getByText("对象不存在")).toBeTruthy());
    expect(urls.some((url) => url.includes("/views/work-detail"))).toBe(true);
    expect(urls.some((url) => url.includes("/views/workspace-detail"))).toBe(
      false,
    );
    expect(urls.some((url) => url.includes("/views/verification"))).toBe(false);
  });

  it("验证与验收区：verdict 徽章 / criteria 行 / evidence / acceptance", async () => {
    installViews();
    renderWork(WORK_CURRENT);
    await waitFor(
      () =>
        expect(screen.getByText("10 视图 ×3 fixture 全部可渲染")).toBeTruthy(),
      { timeout: 5000 },
    );
    expect(screen.getByText("10 视图 ×3 fixture 全部可渲染")).toBeTruthy();
    expect(screen.getByText("六类 Problem 呈现齐备")).toBeTruthy();
    expect(screen.getAllByText("通过").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("已记录 2 条依据")).toBeTruthy();
  });

  it("已验收 verification 不再重复暴露验收，但 exact current revision 仍可纠偏", async () => {
    const urls = installViews();
    renderWork(WORK_CURRENT);
    await waitFor(
      () =>
        expect(screen.getAllByText("当前工作目标").length).toBeGreaterThan(0),
      { timeout: 5000 },
    );
    await waitFor(() => expect(screen.getByText("工作操作")).toBeTruthy(), {
      timeout: 5000,
    });
    const accept = screen.getByRole("button", {
      name: "验收工作成果",
    }) as HTMLButtonElement;
    const steer = screen.getByRole("button", {
      name: "调整方向",
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    expect(steer.disabled).toBe(false);
    expect(
      urls.every(
        (url) =>
          url.startsWith("/views/") ||
          (url.startsWith("/api/v1/works/") && url.endsWith("/diff")),
      ),
    ).toBe(true);
  });

  it("仅 PASS、未验收且 exact target revision 一致时暴露冻结验收 identity", async () => {
    installViews({
      ...defaultHandlers,
      verification: () => ({ dto: verificationEligible }),
    });
    renderWork(WORK_CURRENT);
    await waitFor(
      () =>
        expect(screen.getByText("10 视图 ×3 fixture 全部可渲染")).toBeTruthy(),
      { timeout: 5000 },
    );
    const accept = screen.getByRole("button", {
      name: "验收工作成果",
    }) as HTMLButtonElement;
    expect(accept.disabled).toBe(false);
    fireEvent.click(accept);
    expect(
      screen.getByText("确认后，这项工作的当前成果将被标记为已验收。"),
    ).toBeTruthy();
  });

  it("target revision 与 canonical current revision 不一致时不暴露验收", async () => {
    installViews({
      ...defaultHandlers,
      verification: () => ({
        dto: { ...verificationEligible, targetWorkRevision: 8 as never },
      }),
    });
    renderWork(WORK_CURRENT);
    await waitFor(
      () =>
        expect(screen.getByText("10 视图 ×3 fixture 全部可渲染")).toBeTruthy(),
      { timeout: 5000 },
    );
    expect(
      (
        screen.getByRole("button", {
          name: "验收工作成果",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("查询 problem → 就地 ProblemCard", async () => {
    installViews({
      ...defaultHandlers,
      verification: () => ({ problem: unavailableProblem }),
    });
    renderWork(WORK_CURRENT);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy(), {
      timeout: 5000,
    });
    expect(screen.getByText("服务不可用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.queryByText(/技术详情/)).toBeNull();
  });

  it("Completed Work shows accepted result and has no governance commands", async () => {
    const urls = installViews({
      ...defaultHandlers,
      "work-detail": () => ({ dto: workDetailCompleted }),
    });
    renderWork(WORK_CURRENT);
    await waitFor(() => expect(screen.getByText("已完成")).toBeTruthy());
    expect(screen.getByText("验收结果")).toBeTruthy();
    expect(screen.getByText("用户确认")).toBeTruthy();
    expect(screen.queryByText("工作操作")).toBeNull();
    expect(urls.some((url) => url.includes("/views/work-detail"))).toBe(true);
  });

  it("Accepted but Open stays Open on the route", async () => {
    installViews({
      ...defaultHandlers,
      "work-detail": () => ({
        dto: { ...workDetailCompleted, lifecycle: "Open" },
      }),
    });
    renderWork(WORK_CURRENT);
    await waitFor(() =>
      expect(screen.getByText("已验收、待完成")).toBeTruthy(),
    );
    expect(screen.queryByText("已完成")).toBeNull();
    expect(screen.getByText("验收结果")).toBeTruthy();
    expect(screen.getByText("用户确认")).toBeTruthy();
  });

  it("Cancelled Work keeps its lifecycle and has no governance commands", async () => {
    installViews({
      ...defaultHandlers,
      "work-detail": () => ({
        dto: { ...workDetailCompleted, lifecycle: "Cancelled" },
      }),
    });
    renderWork(WORK_CURRENT);
    await waitFor(() => expect(screen.getByText("已取消")).toBeTruthy());
    expect(screen.getByText("历史验收")).toBeTruthy();
    expect(screen.queryByText("工作操作")).toBeNull();
  });

  it("opens governance forms inside mobileFullscreen right-side Sheets rather than inline in header", async () => {
    installViews({
      ...defaultHandlers,
      "work-detail": () => ({
        dto: {
          ...workDetailCurrent,
          blockedEpisode: workDetailBlocked.blockedEpisode,
        },
      }),
      verification: () => ({ dto: verificationEligible }),
    });
    const { container } = renderWork(WORK_CURRENT);
    await screen.findByRole(
      "heading",
      { level: 1, name: "当前工作目标" },
      { timeout: 5000 },
    );
    expect(container.querySelector("header form")).toBeNull();

    const cases = [
      { button: "验收工作成果", sheetTitle: "验收成果" },
      { button: "调整方向", sheetTitle: "纠偏" },
      { button: "文件权限", sheetTitle: "文件权限" },
      { button: "命令权限", sheetTitle: "命令权限" },
    ] as const;

    for (const item of cases) {
      fireEvent.click(
        await screen.findByRole(
          "button",
          { name: item.button },
          { timeout: 5000 },
        ),
      );
      const dialog = screen.getByRole("dialog", { name: item.sheetTitle });
      expect(dialog.getAttribute("data-mobile-fullscreen")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      expect(
        screen.queryByRole("dialog", { name: item.sheetTitle }),
      ).toBeNull();
    }
  });

  it("shows verification orphan state and one-click RetryVerification instead of misleading waiting status", async () => {
    const commandCalls: Array<Record<string, unknown>> = [];
    const orphanVerificationId = "ver_018f6a2e-0000-7000-8000-0000000000aa";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        if (url === "/commands") {
          const envelope = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          commandCalls.push(envelope);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { commandId: envelope.commandId, resolution: "Committed" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const view = url.split("/views/")[1] ?? "";
        if (view === "work-detail") {
          return new Response(okBody(workDetailCurrent), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (view === "workspace-detail") {
          return new Response(
            okBody({
              ...detailCurrentWork,
              currentWork: {
                ...detailCurrentWork.currentWork,
                activeExecution: undefined,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (view === "verification") {
          return new Response(
            okBody({
              verificationId: orphanVerificationId,
              targetWorkRevision: 9,
              criteriaResults: [],
              evidenceRefs: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (view === "attention") {
          return new Response(
            okBody({
              rows: [
                {
                  source: "VerifierOrphan",
                  severity: "ActionRequired",
                  targetWorkspaceId: WS,
                  dedupKey: `orphan:${orphanVerificationId}`,
                  summaryRef:
                    "verifier settled without concluding (settle-without-conclude)",
                  occurredAt: "2026-12-02T05:00:00.000Z",
                  workId: WORK_CURRENT,
                  verificationId: orphanVerificationId,
                  targetWorkRevision: 9,
                  availableActions: ["RetryVerification"],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(okBody(null), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    renderWork(WORK_CURRENT);

    expect(await screen.findByText("流程：验证中断（待重试）")).toBeTruthy();
    expect(screen.queryByText("流程：等待执行")).toBeNull();
    expect(
      screen.getByText(
        "verifier settled without concluding (settle-without-conclude)",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重新验证" }));

    await waitFor(() => expect(commandCalls).toHaveLength(1));
    expect(commandCalls[0]).toMatchObject({
      commandType: "RetryVerification",
      projectId: "prj_1",
      payload: {
        workId: WORK_CURRENT,
        verificationId: orphanVerificationId,
        expectedWorkRevision: 9,
        summaryContent: "从工作详情页重新触发独立验证",
      },
    });
    const payload = commandCalls[0]?.payload as Record<string, unknown>;
    expect(String(payload.successorVerificationId)).toMatch(/^ver_/);
    expect(String(payload.verifierExecutionId)).toMatch(/^exe_/);
  });

  it("shows superseded orphan note without unauthorized button when RetryVerification is not available", async () => {
    const orphanVerificationId = "ver_018f6a2e-0000-7000-8000-0000000000bb";
    installViews({
      ...defaultHandlers,
      "work-detail": () => ({
        dto: { ...workDetailCurrent, revision: 10 },
      }),
      "workspace-detail": () => ({
        dto: {
          ...detailCurrentWork,
          currentWork: {
            ...detailCurrentWork.currentWork,
            revision: 10,
            activeExecution: undefined,
          },
        },
      }),
      verification: () => ({
        dto: {
          verificationId: orphanVerificationId,
          targetWorkRevision: 9,
          criteriaResults: [],
          evidenceRefs: [],
        },
      }),
      attention: () => ({
        dto: {
          rows: [
            {
              source: "VerifierOrphan",
              severity: "ActionRequired",
              targetWorkspaceId: WS,
              dedupKey: `orphan:${orphanVerificationId}`,
              summaryRef: "settle-without-conclude on r9",
              occurredAt: "2026-12-02T05:00:00.000Z",
              workId: WORK_CURRENT,
              verificationId: orphanVerificationId,
              targetWorkRevision: 9,
            },
          ],
        },
      }),
    });

    renderWork(WORK_CURRENT);

    expect(await screen.findByText("流程：验证中断（待重试）")).toBeTruthy();
    expect(
      screen.getByText("旧修订版本 r9 的验证已中断，当前工作已推进到 r10。"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重新验证" })).toBeNull();
  });
});
