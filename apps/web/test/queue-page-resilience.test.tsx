/** W-08 — Governance Queue resilience, acceptance bindings, mobile sheet & receipt isolation. */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { QueuePage } from "../src/pages/queue/QueuePage.js";
import { SessionContext } from "../src/session/SessionContext.js";
import {
  inboxDto,
  installQueueViews as install,
  installProjectQueue,
  queueSessionValue as sessionValue,
  treeDto,
} from "./fixtures/queue.js";

afterEach(() => {
  localStorage.clear();
  document.documentElement.lang = "zh";
  vi.unstubAllGlobals();
});

const makeExecutableEntry = (opts: {
  readonly approvalId: string;
  readonly executionId: string;
  readonly actionDigest: string;
  readonly validatedArgumentsPreview: string;
  readonly targetResourceSpaceIds?: ReadonlyArray<string>;
  readonly capabilities?: ReadonlyArray<string>;
  readonly revision?: number;
  readonly summary?: string;
  readonly watermark?: number;
  readonly expiresAt?: string;
}) => ({
  entryKey: `eap:${opts.approvalId}:${String(opts.revision ?? 0)}`,
  kind: "Governance",
  summary: opts.summary ?? "shell action awaits human approval",
  watermark: opts.watermark ?? 11,
  target: {
    kind: "ExecutableApproval",
    approvalId: opts.approvalId,
    revision: opts.revision ?? 0,
    executionId: opts.executionId,
    toolName: "shell",
    toolVersion: "1.0.0",
    validatedArgumentsPreview: opts.validatedArgumentsPreview,
    targetResourceSpaceIds: opts.targetResourceSpaceIds ?? ["filesystem"],
    capabilities: opts.capabilities ?? ["shell:exec"],
    sideEffectSemantics: "NonIdempotent",
    expiresAt: opts.expiresAt ?? "2099-01-02T03:04:05.000Z",
    actionDigest: opts.actionDigest,
  },
});

const renderQueue = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue as never}>
          <QueuePage route={{ name: "queue", projectId: "prj_1" } as never} />
        </SessionContext.Provider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return {
    client,
    rerenderProject: (projectId: string) =>
      view.rerender(
        <I18nProvider>
          <QueryClientProvider client={client}>
            <SessionContext.Provider value={sessionValue as never}>
              <QueuePage route={{ name: "queue", projectId } as never} />
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>,
      ),
  };
};

describe("W-08 Governance Queue resilience & isolation", () => {
  it("empty project → empty state, no fake cards", async () => {
    install({
      "responsibility-tree": () => ({ nodes: [] }),
      "inbox-view": () => inboxDto([]),
    });
    renderQueue();
    await waitFor(() =>
      expect(screen.getByText("没有等你处理的事项")).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: "提交决策" })).toBeNull();
  });

  it("keeps successful actionable inbox items when another workspace inbox fails, and does not truncate the tree", async () => {
    const nodes = Array.from({ length: 12 }, (_, index) => ({
      workspaceId: `ws_${index + 1}`,
      parentWorkspaceId: index === 0 ? null : "ws_1",
      name: `workspace ${index + 1}`,
      status: "idle",
      subtreeAttention: { attention: 0, actionRequired: 0 },
    }));
    installProjectQueue(
      nodes,
      (workspaceId) =>
        workspaceId === "ws_2"
          ? { problem: "workspace 2 inbox unavailable" }
          : [
              {
                entryKey: `gov:fpr_${workspaceId}:1`,
                kind: "Governance",
                summary: `proposal ${workspaceId}`,
                watermark: 1,
              },
              {
                entryKey: `unknown:${workspaceId}`,
                kind: "Message",
                summary: `read only ${workspaceId}`,
                watermark: 2,
              },
            ],
      () => ({
        criteriaResults: [],
        evidenceRefs: [],
      }),
    );
    renderQueue();

    expect(await screen.findByText("proposal ws_12")).toBeTruthy();
    expect(
      within(screen.getByLabelText("可处理事项列表")).getByText(
        "proposal ws_1",
      ),
    ).toBeTruthy();
    expect(screen.getByLabelText("相关消息加载问题")).toBeTruthy();
    expect(screen.queryByText("proposal ws_2")).toBeNull();
    expect(screen.queryByText("read only ws_1")).toBeNull();
  });

  it("adds AcceptWorkOutcome only from a passing exact current-work verification binding", async () => {
    const nodes = [
      {
        workspaceId: "ws_valid",
        parentWorkspaceId: null,
        name: "valid workspace",
        status: "idle",
        currentWork: {
          workId: "wrk_valid",
          objective: "eligible work",
          status: "Open",
          revision: 4,
        },
        subtreeAttention: { attention: 0, actionRequired: 0 },
      },
      {
        workspaceId: "ws_mismatch",
        parentWorkspaceId: "ws_valid",
        name: "revision mismatch",
        status: "idle",
        currentWork: {
          workId: "wrk_mismatch",
          objective: "mismatched work",
          status: "Open",
          revision: 4,
        },
        subtreeAttention: { attention: 0, actionRequired: 0 },
      },
      {
        workspaceId: "ws_accepted",
        parentWorkspaceId: "ws_valid",
        name: "already accepted",
        status: "idle",
        currentWork: {
          workId: "wrk_accepted",
          objective: "accepted work",
          status: "Open",
          revision: 4,
        },
        subtreeAttention: { attention: 0, actionRequired: 0 },
      },
    ];
    const recorded = installProjectQueue(
      nodes,
      () => [],
      (workId) =>
        workId === "wrk_valid"
          ? {
              verificationId: "ver_valid",
              targetWorkRevision: 4,
              verdict: "Pass",
              criteriaResults: [],
              evidenceRefs: [],
            }
          : workId === "wrk_mismatch"
            ? {
                verificationId: "ver_mismatch",
                targetWorkRevision: 3,
                verdict: "Pass",
                criteriaResults: [],
                evidenceRefs: [],
              }
            : {
                verificationId: "ver_accepted",
                targetWorkRevision: 4,
                verdict: "Pass",
                criteriaResults: [],
                evidenceRefs: [],
                acceptance: {
                  acceptanceId: "acc_existing",
                  actor: "user:test",
                  acceptedAt: "2026-09-23T00:00:00.000Z",
                },
              },
      (body) => {
        expect(body.commandType).toBe("AcceptWorkOutcome");
        expect(body.payload).toMatchObject({
          workId: "wrk_valid",
          targetWorkRevision: 4,
          verificationId: "ver_valid",
        });
      },
    );
    renderQueue();

    expect(
      await screen.findByRole(
        "button",
        { name: /eligible work/ },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /mismatched work/ }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /accepted work/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /验收成果/ }));
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "记录验收" },
        { timeout: 5000 },
      ),
    );
    await waitFor(() =>
      expect(recorded.urls.some((url) => url === "/commands")).toBe(true),
    );
  });

  it("does not claim the queue is empty when verification cannot be loaded", async () => {
    installProjectQueue(
      [
        {
          ...treeDto.nodes[0],
          currentWork: {
            workId: "wrk_1",
            objective: "准备报告",
            status: "Open",
            revision: 1,
          },
        },
      ],
      () => [],
      () => ({
        problem: {
          code: "view/unavailable",
          category: "unavailable",
          message: "unavailable",
          correlationId: null,
          retryDisposition: "retryable",
          safeDetails: {},
        },
      }),
    );
    renderQueue();
    expect(
      await screen.findByText(
        "一些工作区无法加载，暂时不能确认是否还有待处理事项",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("没有等你处理的事项")).toBeNull();
  });

  it("opens selected queue detail in a mobile dialog sheet", async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    installProjectQueue(
      treeDto.nodes,
      () => [
        {
          entryKey: "gov:fpr_mobile:1",
          kind: "Governance",
          summary: "mobile decision",
          watermark: 1,
        },
      ],
      () => ({ criteriaResults: [], evidenceRefs: [] }),
    );
    renderQueue();

    const item = await screen.findByRole(
      "button",
      { name: /mobile decision/ },
      { timeout: 5000 },
    );
    expect(screen.queryByRole("dialog", { name: "待处理详情" })).toBeNull();
    fireEvent.click(item);
    const detailSheet = screen.getByRole("dialog", { name: "待处理详情" });
    expect(detailSheet.getAttribute("data-mobile-fullscreen")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog", { name: "待处理详情" })).toBeNull();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
  });

  it("uses English comma separators for ExecutableApproval target resources and capabilities in en locale", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const approvalId = "eap:prj_1:exe_en:0:0:0:la_en:call_en:tinv_en";
    installProjectQueue(
      [treeDto.nodes[0] as Record<string, unknown>],
      () => [
        makeExecutableEntry({
          approvalId,
          executionId: "exe_en",
          validatedArgumentsPreview: '{"command":"ls"}',
          targetResourceSpaceIds: ["res_1", "res_2"],
          capabilities: ["process.exec", "fs.write"],
          actionDigest: "sha256:en-action",
        }),
      ],
      () => ({}),
    );
    renderQueue();
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: /shell · Revision 0/ },
        { timeout: 5000 },
      ),
    );
    expect(screen.getByText("res_1, res_2")).toBeTruthy();
    expect(screen.getByText("process.exec, fs.write")).toBeTruthy();
    expect(screen.queryByText(/、/)).toBeNull();
  });

  it("isolates lastReceipt per item and project without leaking into other items, and narrows query invalidations", async () => {
    installProjectQueue(
      treeDto.nodes,
      () => [
        {
          entryKey: "gov:fpr_item_a:1",
          kind: "Governance",
          summary: "事项 A",
          watermark: 20,
        },
        {
          entryKey: "gov:fpr_item_b:2",
          kind: "Governance",
          summary: "事项 B",
          watermark: 10,
        },
      ],
      () => ({}),
      () => ({
        commandId: "cmd_item_a",
        resolution: "Committed",
      }),
    );
    const { client, rerenderProject } = renderQueue();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    await screen.findByRole("button", { name: /事项 A/ }, { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "提交决策" }));

    const detail = screen.getByLabelText("待处理详情");
    expect(
      await within(detail).findByText("已完成处理", {}, { timeout: 5000 }),
    ).toBeTruthy();

    // Narrowed invalidations only (no blanket ["view"])
    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (call) => (call[0] as { readonly queryKey?: unknown })?.queryKey,
    );
    expect(invalidatedKeys).toEqual([
      ["view", "inbox-view", { workspaceId: "ws_root" }],
      ["view", "responsibility-tree", { projectId: "prj_1" }],
    ]);

    // Switching to item B does NOT leak item A's receipt
    fireEvent.click(screen.getByRole("button", { name: /事项 B/ }));
    expect(within(detail).queryByText("已完成处理")).toBeNull();
    expect(within(detail).queryByText("未完成处理")).toBeNull();

    // Switching back to item A still preserves item A's receipt
    fireEvent.click(screen.getByRole("button", { name: /事项 A/ }));
    expect(within(detail).getByText("已完成处理")).toBeTruthy();

    // Switching to another project with same item ID does NOT leak prj_1's receipt
    rerenderProject("prj_2");
    await screen.findByRole("button", { name: /事项 A/ }, { timeout: 5000 });
    expect(
      within(screen.getByLabelText("待处理详情")).queryByText("已完成处理"),
    ).toBeNull();
  });
});
