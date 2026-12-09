import type {
  CurrentWorkRes,
  WorkDetailRes,
  WorkPlanView,
} from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { CurrentWorkView } from "../src/views/CurrentWorkView.js";
import { WorkDetailView } from "../src/views/WorkDetailView.js";

const projectId = "prj_018f2b3c-4d5e-7abc-8def-0123456789c1" as never;
const workspaceId = "ws_018f2b3c-4d5e-7abc-8def-0123456789c1" as never;
const workId = "wrk_018f2b3c-4d5e-7abc-8def-0123456789c1" as never;

const samplePlan: WorkPlanView = {
  workId,
  targetWorkRevision: 1 as never,
  revision: 2,
  updatedAt: "2026-12-09T04:00:00Z",
  items: [
    {
      itemId: "step-1",
      text: "Audit existing middleware",
      status: "Completed",
    },
    {
      itemId: "step-2",
      text: "Implement Plan approval CTA",
      status: "InProgress",
    },
    { itemId: "step-3", text: "Run regression suite", status: "Pending" },
  ],
};

const sessionValue: SessionContextValue = {
  token: "tok_wave2b",
  actor: "user:tester",
  projectId,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function TestProviders({ children }: { readonly children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <I18nProvider>
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={sessionValue}>
          {children}
        </SessionContext.Provider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Wave 2B: WorkPlanCard and Plan Approval Handoff UI", () => {
  it("renders work_plans checklist items in CurrentWorkView and WorkDetailView", () => {
    const currentWork: CurrentWorkRes = {
      workId,
      objective: "Align Plan mode UI",
      status: "Open",
      revision: 1 as never,
      plan: samplePlan,
    };
    const { rerender } = render(
      <I18nProvider>
        <CurrentWorkView
          work={currentWork}
          projectId={projectId}
          workspaceId={workspaceId}
          permissionMode="Ask"
        />
      </I18nProvider>,
    );

    expect(screen.getByText(/^(Work Plan|工作计划)$/)).toBeTruthy();
    expect(screen.getByText(/^(Plan rev 2|计划修订 r2)$/)).toBeTruthy();
    expect(screen.getByText(/^(1 \/ 3 completed|已完成 1 \/ 3)$/)).toBeTruthy();
    expect(screen.getByText("Audit existing middleware")).toBeTruthy();
    expect(screen.getByText("Implement Plan approval CTA")).toBeTruthy();
    expect(screen.getByText("Run regression suite")).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: /Approve Plan & Switch to Ask|批准计划并切换至询问模式/,
      }),
    ).toBeNull();

    const detailView: WorkDetailRes = {
      workId,
      projectId,
      workspaceId,
      objective: "Align Plan mode UI",
      why: "Need visibility",
      completionExpectation: "Checklist rendered",
      lifecycle: "Open",
      revision: 1 as never,
      plan: samplePlan,
    };
    rerender(
      <I18nProvider>
        <WorkDetailView
          view={detailView}
          permissionMode="Ask"
          hasActiveExecution={false}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(/^(Work Plan|工作计划)$/)).toBeTruthy();
    expect(screen.getByText("Audit existing middleware")).toBeTruthy();
  });

  it("submits SetWorkspacePermissionMode(Ask) and SteerWork when approving a yielded Plan-mode Work", async () => {
    const commandsSent: Array<{ commandType: string; payload: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          readonly commandId: string;
          readonly commandType: string;
          readonly payload: unknown;
        };
        commandsSent.push({
          commandType: body.commandType,
          payload: body.payload,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              commandId: body.commandId,
              resolution: "Committed",
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }),
    );

    const currentWork: CurrentWorkRes = {
      workId,
      objective: "Execute approved plan",
      status: "Open",
      revision: 1 as never,
      plan: samplePlan,
    };
    render(
      <TestProviders>
        <CurrentWorkView
          work={currentWork}
          projectId={projectId}
          workspaceId={workspaceId}
          permissionMode="Plan"
        />
      </TestProviders>,
    );

    const approveBtn = screen.getByRole("button", {
      name: /Approve Plan & Switch to Ask|批准计划并切换至询问模式/,
    });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(commandsSent).toHaveLength(2);
    });
    expect(commandsSent[0]).toEqual({
      commandType: "SetWorkspacePermissionMode",
      payload: {
        workspaceId,
        permissionMode: "Ask",
        reason: "Plan approved by user",
      },
    });
    expect(commandsSent[1]).toEqual({
      commandType: "SteerWork",
      payload: {
        workId,
        workspaceId,
        steer: {
          severity: "Normal",
          guidance:
            "Plan approved. Workspace switched to Ask mode; proceed with execution.",
        },
        expectedWorkRevision: 1,
        provenance: { source: "HumanInput" },
      },
    });
    await waitFor(() => {
      expect(
        screen.getByText(
          /Plan approved\. Workspace switched to Ask mode\.|计划已批准，工作区已切换至询问模式。/,
        ),
      ).toBeTruthy();
    });
  });

  it("does not show approvedNotice and surfaces SteerWork TerminalRejected errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          commandId?: string;
          commandType?: string;
        };
        if (body.commandType === "SteerWork") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                commandId: body.commandId ?? "cmd_steer_rejected",
                resolution: "TerminalRejected",
                rejection: "RevisionConflict",
                rejectionReason: "work revision changed before steer",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              commandId: body.commandId ?? "cmd_mode_ok",
              resolution: "Committed",
              result: { ok: true },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const currentWork: CurrentWorkRes = {
      workId,
      objective: "Execute approved plan",
      status: "Open",
      revision: 1 as never,
      plan: samplePlan,
    };
    render(
      <TestProviders>
        <CurrentWorkView
          work={currentWork}
          projectId={projectId}
          workspaceId={workspaceId}
          permissionMode="Plan"
        />
      </TestProviders>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: /Approve Plan & Switch to Ask|批准计划并切换至询问模式/,
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByText("work revision changed before steer"),
      ).toBeTruthy();
    });
    expect(
      screen.queryByText(
        /Plan approved\. Workspace switched to Ask mode\.|计划已批准，工作区已切换至询问模式。/,
      ),
    ).toBeNull();
  });
});
