import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { I18nProvider } from "../../src/i18n/I18nProvider.js";
import { RootWorkbenchPage } from "../../src/pages/workbench/RootWorkbenchPage.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../../src/session/SessionContext.js";
import { SideRail } from "../../src/shell/SideRail.js";
import { Topbar } from "../../src/shell/Topbar.js";
import { StudioProvider, useStudio } from "../../src/studio/StudioContext.js";
import { ThemeProvider } from "../../src/theme/ThemeProvider.js";
import { treeTypical } from "./views.js";

export const PROJECT_ID = "prj_panel_consistency";
export const ROOT_WS = treeTypical.nodes[0]?.workspaceId ?? "ws_root";
export const ROOT_NAME = treeTypical.nodes[0]?.name ?? "平台根工作区";
export const CHILD_WS = treeTypical.nodes[1]?.workspaceId ?? "ws_child";
export const CHILD_NAME = treeTypical.nodes[1]?.name ?? "前端渲染";
export const RETIRED_WS = "ws_retired_readonly";

export const sessionValue: SessionContextValue = {
  token: "tok_panel",
  actor: "user:local",
  projectId: PROJECT_ID,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

export function installMockBackend(includeRetiredNode = false): void {
  const treePayload = includeRetiredNode
    ? {
        nodes: [
          ...treeTypical.nodes,
          {
            workspaceId: RETIRED_WS as never,
            parentWorkspaceId: ROOT_WS,
            name: "已归档子工作区",
            status: "retired" as const,
            subtreeAttention: { attention: 0, actionRequired: 0 },
          },
        ],
      }
    : treeTypical;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.endsWith("/projects")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              projects: [
                {
                  projectId: PROJECT_ID,
                  name: "Arbor",
                  lifecycle: "Open",
                  revision: 1,
                  rootWorkspaceId: ROOT_WS,
                  directoryPath: "/repo/arbor",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("responsibility-tree")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: { value: treePayload, watermark: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/settings/models")) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              ok: true,
              mode: "multi-model",
              activeDeploymentId: "dep_1",
              deployments: [
                {
                  deploymentId: "dep_1",
                  label: "Claude",
                  protocol: "anthropic-messages",
                  endpoint: "https://api.anthropic.com/v1/messages",
                  model: "claude-sonnet-4-5",
                  isDefault: true,
                  hasConfiguredKey: true,
                  qualification: "Verified",
                  lastCheckStatus: "ok",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/workspaces/")) {
        if (url.endsWith("/verify")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                verificationId: "ver_fail_1",
                state: "Concluded",
                status: "Fail",
                summary: "Typecheck failed in Topbar.tsx",
                output: "error TS2322",
                changedPaths: ["src/shell/Topbar.tsx"],
                criteriaResults: [],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/files/tree")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                entries: [
                  {
                    name: "Topbar.tsx",
                    relativePath: "src/shell/Topbar.tsx",
                    kind: "file",
                    byteSize: 128,
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/files/read")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                path: "src/shell/Topbar.tsx",
                encoding: "utf8",
                mediaType: "text/plain",
                content: "export const Topbar = () => null;",
                truncated: false,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/terminal")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { stdout: "FAIL topbar.test.ts", stderr: "", exitCode: 1 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            status: 200,
            body: {
              files: [],
              entries: [],
              requests: [],
              processes: [],
              permissionMode: "Ask",
              report: null,
              pending: null,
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
            value: {
              rows: [],
              entries: [],
              unconsumed: [],
              criteriaResults: [],
              evidenceRefs: [],
              responsibility: {
                purpose: "Test responsibility",
                ownedResponsibilities: [],
                includes: [],
                excludes: [],
              },
              boundary: { addresses: [] },
            },
            watermark: 1,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
}

export function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.dispatchEvent(new Event("resize"));
}

export function StudioStateProbe() {
  const studio = useStudio();
  return (
    <div hidden>
      <span data-testid="probe-mode">{studio.studioMode}</span>
      <span data-testid="probe-inspector-open">
        {String(studio.inspectorOpen)}
      </span>
    </div>
  );
}

export function renderWorkbenchShell() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const route = { name: "workbench", projectId: PROJECT_ID } as const;
  return render(
    <ThemeProvider>
      <I18nProvider>
        <QueryClientProvider client={client}>
          <SessionContext.Provider value={sessionValue}>
            <StudioProvider projectScopeKey={PROJECT_ID}>
              <StudioStateProbe />
              <SideRail route={route} onOpenProjects={vi.fn()} />
              <Topbar route={route} onOpenProjects={vi.fn()} />
              <RootWorkbenchPage route={route} />
            </StudioProvider>
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}
