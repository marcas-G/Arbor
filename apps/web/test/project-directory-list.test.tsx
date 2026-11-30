import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectDirectoryList } from "../src/components/ProjectDirectoryList.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { ProjectPanel } from "../src/shell/ProjectPanel.js";

const projects = [
  {
    projectId: "prj_first",
    name: "已有工程",
    lifecycle: "Open",
    rootWorkspaceId: "ws_first",
    revision: 2,
    updatedAt: "2026-11-11T12:00:00.000Z",
    resourceSource: {
      _tag: "Profile",
      resourceProfileRef: "project-root",
      version: "v1",
    },
  },
  {
    projectId: "prj_archived",
    name: "历史工程",
    lifecycle: "Closed",
    rootWorkspaceId: "ws_archived",
    revision: 3,
    updatedAt: "2026-11-10T12:00:00.000Z",
    resourceSource: { _tag: "ConversationOnly" },
  },
];

const setProjectId = vi.fn();
const session: SessionContextValue = {
  token: "local",
  actor: "user:local",
  projectId: null,
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId,
  reportUnauthenticated: () => undefined,
};

const response = (body: unknown) =>
  new Response(JSON.stringify({ ok: true, body }), { status: 200 });

const renderDirectory = (inPanel = false) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
        })
      }
    >
      <SessionContext.Provider value={session}>
        {inPanel ? (
          <ProjectPanel
            open
            route={null}
            onClose={() => {}}
            onChooseProject={() => {}}
            onProjectCreated={() => {}}
          />
        ) : (
          <ProjectDirectoryList />
        )}
      </SessionContext.Provider>
    </QueryClientProvider>,
  );

const installFetch = () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
    String(input) === "/projects"
      ? response({ projects })
      : response({ profiles: [] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => {
  history.replaceState(null, "", "/");
  setProjectId.mockClear();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.unstubAllGlobals();
});

describe("existing project directory", () => {
  it("searches by the persisted directory path and copies that path", async () => {
    const path = "/projects/已有 工程";
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        response({
          projects: projects.map((project) => ({
            ...project,
            directoryPath: project.lifecycle === "Open" ? path : null,
          })),
        }),
      ),
    );
    renderDirectory();
    await screen.findByText(path, {}, { timeout: 5000 });
    fireEvent.change(screen.getByLabelText("筛选项目"), {
      target: { value: "/projects/" },
    });
    const project = within(screen.getByRole("article", { name: "已有工程" }));
    fireEvent.keyDown(
      project.getByRole("button", { name: "已有工程的项目操作" }),
      { key: "ArrowDown" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "复制路径" }));
    expect(await screen.findByText("已复制项目路径。")).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(path);
  });

  it("distinguishes duplicate names by folder and restores focus after clearing a search", async () => {
    const paths = ["/work/stable/editor", "/work/实验/editor"] as const;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        response({
          projects: paths.map((directoryPath, index) => ({
            ...projects[0],
            directoryPath,
            projectId: `prj_${index}`,
          })),
        }),
      ),
    );
    renderDirectory();
    const input = await screen.findByRole("searchbox");
    fireEvent.change(input, { target: { value: "实验" } });
    const match = screen.getByRole("button", {
      name: "已有工程",
      description: paths[1],
    });
    expect(screen.queryByText(paths[0])).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByRole("button", { name: "已有工程" })).toHaveLength(2);
    fireEvent.click(match);
    expect(location.pathname).toBe("/p/prj_1");
  });

  it("shows existing projects in the switcher and resumes their own conversation", async () => {
    installFetch();
    renderDirectory(true);

    expect(screen.getByRole("heading", { name: "项目中心" })).toBeTruthy();
    const project = within(
      await screen.findByRole(
        "article",
        { name: "已有工程" },
        { timeout: 5000 },
      ),
    );
    expect(project.getByRole("button", { name: "已有工程" })).toBeTruthy();
    fireEvent.keyDown(
      project.getByRole("button", { name: "已有工程的项目操作" }),
      { key: "ArrowDown" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "继续对话" }));

    expect(location.pathname).toBe(
      "/p/prj_first/workspace/ws_first/conversation",
    );
    expect(setProjectId).toHaveBeenCalledWith("prj_first");
  });

  it("opens management for the selected project without submitting a mutation", async () => {
    const fetchMock = installFetch();
    renderDirectory();

    const project = within(
      await screen.findByRole(
        "article",
        { name: "已有工程" },
        { timeout: 5000 },
      ),
    );
    fireEvent.keyDown(
      project.getByRole("button", { name: "已有工程的项目操作" }),
      { key: "ArrowDown" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "项目管理" }));

    expect(location.pathname).toBe("/p/prj_first/settings");
    expect(setProjectId).toHaveBeenCalledWith("prj_first");
    expect(fetchMock.mock.calls.every(([url]) => url !== "/commands")).toBe(
      true,
    );
  });

  it("offers archived projects as history while keeping new-work actions unavailable", async () => {
    installFetch();
    renderDirectory();
    await screen.findByRole("article", { name: "已有工程" }, { timeout: 5000 });
    expect(screen.queryByRole("article", { name: "历史工程" })).toBeNull();

    fireEvent.click(screen.getByLabelText("显示历史项目"));
    fireEvent.change(screen.getByLabelText("筛选项目"), {
      target: { value: "历史" },
    });
    const archived = within(screen.getByRole("article", { name: "历史工程" }));
    expect(screen.queryByRole("article", { name: "已有工程" })).toBeNull();
    expect(
      archived.queryByRole("button", { name: "历史工程的项目操作" }),
    ).toBeNull();
    expect(archived.queryByRole("button", { name: "项目管理" })).toBeNull();
    fireEvent.click(archived.getByRole("button", { name: "历史工程" }));
    expect(location.pathname).toBe("/p/prj_archived");
  });

  it("keeps historical unbound projects out of the active project list", async () => {
    const historicalOpen = {
      ...projects[1],
      projectId: "prj_historical_open",
      name: "旧对话工程",
      lifecycle: "Open" as const,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        response({
          projects: [...projects, historicalOpen],
        }),
      ),
    );
    renderDirectory();

    await screen.findByRole("article", { name: "已有工程" });
    expect(screen.queryByRole("article", { name: "旧对话工程" })).toBeNull();

    fireEvent.click(screen.getByLabelText("显示历史项目"));
    expect(
      await screen.findByRole("article", { name: "旧对话工程" }),
    ).toBeTruthy();
  });

  it("distinguishes a failed project read from an empty directory and allows retry", async () => {
    const fetchMock = installFetch();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    renderDirectory();

    expect(
      await screen.findByRole("alert", {}, { timeout: 5000 }),
    ).toBeTruthy();
    expect(screen.queryByText("还没有项目，可以先创建一个项目。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新加载项目" }));
    expect(
      await screen.findByRole(
        "article",
        { name: "已有工程" },
        { timeout: 5000 },
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the focused folder draft when the first project listing finishes", async () => {
    let resolveDirectory: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      resolveDirectory = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) =>
        String(url) === "/projects"
          ? pending
          : response({
              profiles: [],
              directorySelectionSupported: true,
            }),
      ),
    );
    renderDirectory(true);
    fireEvent.click(await screen.findByRole("button", { name: "新建项目" }));
    const path = await screen.findByLabelText<HTMLInputElement>("项目目录");
    path.focus();
    fireEvent.change(path, { target: { value: "/home/me/草稿" } });
    resolveDirectory(response({ projects: [] }));
    await pending;
    expect(screen.getByLabelText("项目目录")).toBe(path);
    expect(path.value).toBe("/home/me/草稿");
    expect(document.activeElement).toBe(path);
  });

  it("keeps an empty switcher uncluttered and offers project creation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response({ projects: [] })),
    );
    renderDirectory(true);
    expect(
      await screen.findByText("还没有项目，可以先创建一个项目。"),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "新建项目" })).toBeTruthy();
    expect(screen.queryByLabelText("筛选项目")).toBeNull();
  });
});
