import type { AttentionRow, TreeViewNode } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import {
  SessionContext,
  type SessionContextValue,
} from "../src/session/SessionContext.js";
import { SideRail } from "../src/shell/SideRail.js";
import { StudioProvider } from "../src/studio/StudioContext.js";
import {
  computeWorkspaceAncestorChain,
  StudioStreamPane,
} from "../src/studio/StudioStreamPane.js";
import {
  computeTopologyLayout,
  computeWorkspaceDepthMap,
  StudioTopologyCanvas,
} from "../src/studio/StudioTopologyCanvas.js";
import { ThemeProvider } from "../src/theme/ThemeProvider.js";

vi.mock("react-virtuoso", () => ({
  Virtuoso: (props: {
    readonly data: ReadonlyArray<unknown>;
    readonly computeItemKey: (index: number, item: unknown) => string;
    readonly itemContent: (index: number, item: unknown) => ReactNode;
  }) => (
    <div data-testid="mock-virtuoso-wave-c">
      {props.data.map((item, idx) => (
        <div key={props.computeItemKey(idx, item)}>
          {props.itemContent(idx, item)}
        </div>
      ))}
    </div>
  ),
}));

const SESSION: SessionContextValue = {
  token: "tok_wave_c",
  actor: "human:tester",
  projectId: "prj_wave_c",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: () => undefined,
};

function makeHarness() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  return {
    queryClient,
    Wrapper: ({ children }: { readonly children: ReactNode }) => (
      <ThemeProvider>
        <I18nProvider>
          <QueryClientProvider client={queryClient}>
            <SessionContext.Provider value={SESSION}>
              {children}
            </SessionContext.Provider>
          </QueryClientProvider>
        </I18nProvider>
      </ThemeProvider>
    ),
  };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeTreeNode = (
  id: string,
  name: string,
  parentId: string | null,
  actionRequired = 0,
): TreeViewNode => ({
  workspaceId: id as never,
  parentWorkspaceId: parentId as never,
  name,
  status: "idle",
  responsibilitySummary: `${name} domain`,
  subtreeAttention: { attention: 0, actionRequired },
});

const HIERARCHY_NODES: ReadonlyArray<TreeViewNode> = [
  makeTreeNode("ws_l0", "Arbor", null),
  makeTreeNode("ws_l1_infra", "infra-adapters", "ws_l0"),
  makeTreeNode("ws_l1_web", "web-studio", "ws_l0"),
  makeTreeNode("ws_l2_sqlite", "persistence-sqlite", "ws_l1_infra"),
  makeTreeNode("ws_l3_migrations", "schema-migrations", "ws_l2_sqlite"),
];

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Wave C — Deliverable 4: SideRail pending proposal badge & subtree collapse/expand", () => {
  it("counts deduplicated pending gov proposals in Inbox badge and collapses/expands L1->L2->L3 subtrees", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonRes({ ok: true, status: 200, body: { projects: [] } }),
      ),
    );

    const { queryClient, Wrapper } = makeHarness();
    queryClient.setQueryData(
      ["view", "responsibility-tree", { projectId: "prj_wave_c" }],
      { nodes: HIERARCHY_NODES },
    );
    queryClient.setQueryData(["view", "inbox-view", { workspaceId: "ws_l0" }], {
      unconsumed: [
        {
          entryKey: "gov:fpr_side_1:1",
          kind: "Governance",
          summary: 'formation proposal "a" revision 1 awaiting human decision',
          watermark: 1,
        },
        {
          entryKey: "gov:fpr_side_2:1",
          kind: "Governance",
          summary: 'formation proposal "b" revision 1 awaiting human decision',
          watermark: 2,
        },
        {
          entryKey: "gov:fpr_side_3:1",
          kind: "Governance",
          summary: 'formation proposal "c" revision 1 awaiting human decision',
          watermark: 3,
        },
      ],
    });
    const attentionRows: ReadonlyArray<AttentionRow> = [
      {
        source: "ConversationNeedsAttention",
        severity: "Attention",
        targetWorkspaceId: "ws_l0" as never,
        dedupKey: "gov:fpr_side_1:1",
        summaryRef: "duplicate ref",
        occurredAt: "2026-12-12T00:00:00.000Z",
      },
      {
        source: "ConversationNeedsAttention",
        severity: "Attention",
        targetWorkspaceId: "ws_l1_web" as never,
        dedupKey: "attn_other_1",
        summaryRef: "other attention",
        occurredAt: "2026-12-12T00:01:00.000Z",
      },
    ];
    queryClient.setQueryData(
      ["view", "attention", { projectId: "prj_wave_c" }],
      { rows: attentionRows },
    );

    render(
      <StudioProvider projectScopeKey="prj_wave_c">
        <SideRail
          route={{ name: "workbench", projectId: "prj_wave_c" }}
          onOpenProjects={vi.fn()}
        />
      </StudioProvider>,
      { wrapper: Wrapper },
    );

    const nav = within(screen.getByRole("navigation", { name: "主导航" }));
    const inboxBtn = nav.getByRole("button", { name: /待办/ });
    expect(inboxBtn.textContent).toContain("4");

    expect(screen.getByText("infra-adapters")).toBeTruthy();
    expect(screen.getByText("persistence-sqlite")).toBeTruthy();
    expect(screen.getByText("schema-migrations")).toBeTruthy();
    expect(screen.getByText("web-studio")).toBeTruthy();

    expect(screen.queryByTestId("rail-toggle-ws_l1_web")).toBeNull();
    expect(screen.queryByTestId("rail-toggle-ws_l3_migrations")).toBeNull();

    const infraToggle = screen.getByTestId("rail-toggle-ws_l1_infra");
    expect(infraToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(infraToggle);
    expect(infraToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("persistence-sqlite")).toBeNull();
    expect(screen.queryByText("schema-migrations")).toBeNull();
    expect(screen.getByText("web-studio")).toBeTruthy();

    fireEvent.click(infraToggle);
    expect(infraToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("persistence-sqlite")).toBeTruthy();
    expect(screen.getByText("schema-migrations")).toBeTruthy();
  });
});

describe("Wave C — Deliverable 5: StudioStreamPane full ancestor breadcrumb", () => {
  it("renders clickable L0 › L1 › L2 › L3 ancestor chain and routes clicks to ancestors and root", async () => {
    const chain = computeWorkspaceAncestorChain(
      HIERARCHY_NODES,
      HIERARCHY_NODES[4] as TreeViewNode,
    );
    expect(chain.map((n) => n.name)).toEqual([
      "Arbor",
      "infra-adapters",
      "persistence-sqlite",
      "schema-migrations",
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "/views/responsibility-tree") {
          return jsonRes({
            ok: true,
            status: 200,
            body: { value: { nodes: HIERARCHY_NODES }, watermark: 1 },
          });
        }
        if (url.includes("/clarifications")) {
          return jsonRes({ ok: true, status: 200, body: { requests: [] } });
        }
        if (url.includes("/permission-mode")) {
          return jsonRes({
            ok: true,
            status: 200,
            body: {
              workspaceId: "ws_l2_sqlite",
              mode: "Ask",
              humanLocked: false,
              revision: 0,
            },
          });
        }
        return jsonRes({
          ok: true,
          status: 200,
          body: { value: { entries: [], unconsumed: [] }, watermark: 1 },
        });
      }),
    );

    const onSelectWorkspace = vi.fn();
    const onExitChildStream = vi.fn();
    const { Wrapper } = makeHarness();

    render(
      <StudioStreamPane
        projectId="prj_wave_c"
        hiddenOnMobile={false}
        streamWorkspaceId="ws_l2_sqlite"
        onSelectWorkspace={onSelectWorkspace}
        onExitChildStream={onExitChildStream}
      />,
      { wrapper: Wrapper },
    );

    const breadcrumb = await screen.findByTestId("stream-ancestor-breadcrumb");
    expect(breadcrumb.textContent).toContain("Arbor");
    expect(breadcrumb.textContent).toContain("infra-adapters");
    expect(breadcrumb.textContent).toContain("persistence-sqlite");

    fireEvent.click(
      within(breadcrumb).getByRole("button", { name: "infra-adapters" }),
    );
    expect(onSelectWorkspace).toHaveBeenCalledWith("ws_l1_infra");

    fireEvent.click(within(breadcrumb).getByRole("button", { name: "Arbor" }));
    expect(onExitChildStream).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "返回主工作区" }));
    expect(onExitChildStream).toHaveBeenCalledTimes(2);
  });
});

describe("Wave C — Deliverable 6: StudioTopologyCanvas depth badges, write-scope & pending proposals", () => {
  it("computes depth L1/L2/L3, renders badges, write-scope summary, and pending proposal indicator from props and cache", () => {
    const depthMap = computeWorkspaceDepthMap(HIERARCHY_NODES);
    expect(depthMap.get("ws_l0")).toBe(0);
    expect(depthMap.get("ws_l1_infra")).toBe(1);
    expect(depthMap.get("ws_l2_sqlite")).toBe(2);
    expect(depthMap.get("ws_l3_migrations")).toBe(3);

    const layout = computeTopologyLayout({
      nodes: HIERARCHY_NODES,
      dependenciesByWorkspace: new Map(),
      pendingProposalCountByWorkspace: new Map([["ws_l0", 3]]),
      writeScopeByWorkspace: new Map([["ws_l1_infra", ["adapters/**"]]]),
      selectedWorkspaceId: null,
      showDependencies: false,
      onSelect: vi.fn(),
    });
    expect(
      layout.flowNodes.find((n) => n.id === "ws_l3_migrations")?.data.depth,
    ).toBe(3);
    expect(
      layout.flowNodes.find((n) => n.id === "ws_l0")?.data.pendingProposalCount,
    ).toBe(3);
    expect(
      layout.flowNodes.find((n) => n.id === "ws_l1_infra")?.data
        .writeScopeSummary,
    ).toBe("adapters/**");

    const { queryClient, Wrapper } = makeHarness();
    queryClient.setQueryData(["view", "inbox-view", { workspaceId: "ws_l0" }], {
      unconsumed: [
        {
          entryKey: "gov:fpr_topo_1:1",
          kind: "Governance",
          summary: 'formation proposal "x" revision 1 awaiting human decision',
          watermark: 1,
        },
        {
          entryKey: "gov:fpr_topo_2:1",
          kind: "Governance",
          summary: 'formation proposal "y" revision 1 awaiting human decision',
          watermark: 2,
        },
      ],
    });
    queryClient.setQueryData(
      ["view", "workspace-detail", { workspaceId: "ws_l1_infra" }],
      {
        responsibilityScope: { allowedWriteGlobs: ["adapters/**"] },
      },
    );

    render(
      <StudioTopologyCanvas
        nodes={HIERARCHY_NODES}
        selectedWorkspaceId={null}
        onSelectWorkspace={vi.fn()}
        onDiveWorkspace={vi.fn()}
      />,
      { wrapper: Wrapper },
    );

    expect(screen.getByText("主工作区")).toBeTruthy();
    const depthBadges = screen
      .getAllByTestId("topology-depth-badge")
      .map((el) => el.textContent);
    expect(depthBadges).toEqual(["L1", "L1", "L2", "L3"]);
    expect(screen.getByTestId("topology-write-scope").textContent).toBe(
      "adapters/**",
    );
    expect(
      screen.getByTestId("topology-pending-proposals-badge").textContent,
    ).toBe("2 待审提案");
  });
});
