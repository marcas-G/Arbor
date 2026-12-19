import type { StepCheckpointDto } from "@arbor/api-contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../src/i18n/I18nProvider.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { SessionContext } from "../src/session/SessionContext.js";
import { WorkspaceCheckpointsPanel } from "../src/views/WorkspaceCheckpointsPanel.js";
import { WorkspaceGitPrPanel } from "../src/views/WorkspaceGitPrPanel.js";

const sessionValue = {
  token: "tok_p1",
  actor: "user:local",
  projectId: "prj_p1",
  unauthenticatedProblem: null,
  setSession: () => undefined,
  clearSession: () => undefined,
  setProjectId: () => undefined,
  reportUnauthenticated: vi.fn(),
};

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LOCALE_STORAGE_KEY, "en");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Pillar 1B — WorkspaceCheckpointsPanel", () => {
  it("lists auto/manual snapshots, creates a snapshot, previews rewind diff, and executes rewind with undo backup", async () => {
    const checkpoints: StepCheckpointDto[] = [
      {
        checkpointId: "chk_auto1",
        workspaceId: "wks_1",
        label: "Before edit",
        createdAt: "2026-12-19T02:00:00.000Z",
        fileCount: 3,
        files: ["src/a.ts", "src/b.ts", "README.md"],
        kind: "auto-turn" as const,
        snapshotMode: "workspace" as const,
      },
    ];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/checkpoints") && method === "GET") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { checkpoints, branches: [] },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/checkpoints") && method === "POST") {
          const created = {
            checkpointId: "chk_manual2",
            workspaceId: "wks_1",
            label: "Before refactor",
            createdAt: "2026-12-19T02:05:00.000Z",
            fileCount: 3,
            files: ["src/a.ts"],
            kind: "manual" as const,
            snapshotMode: "workspace" as const,
          };
          checkpoints.unshift(created);
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: { checkpoint: created, checkpoints, branches: [] },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/checkpoints/chk_auto1/preview")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                checkpoint: checkpoints[checkpoints.length - 1],
                willRestore: ["src/a.ts"],
                willDelete: ["src/temp.ts"],
                unchangedCount: 2,
                diffs: [
                  { path: "src/a.ts", status: "modified" },
                  { path: "src/temp.ts", status: "added-since" },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/checkpoints/chk_auto1/rewind")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                restored: true,
                restoredFiles: ["src/a.ts"],
                deletedFiles: ["src/temp.ts"],
                safetyCheckpointId: "chk_safety3",
                checkpoints,
              },
            }),
            { status: 200 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <WorkspaceCheckpointsPanel workspaceId="wks_1" token="tok_p1" />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText("Before edit")).toBeTruthy();
    expect(screen.getByText("Auto")).toBeTruthy();

    fireEvent.change(
      screen.getByPlaceholderText("Checkpoint label (optional)"),
      {
        target: { value: "Before refactor" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save Snapshot" }));
    expect(await screen.findByText("Workspace snapshot saved.")).toBeTruthy();

    const previewButtons = screen.getAllByRole("button", { name: "Preview" });
    const lastPreviewButton = previewButtons[previewButtons.length - 1];
    expect(lastPreviewButton).toBeDefined();
    if (lastPreviewButton !== undefined) fireEvent.click(lastPreviewButton);
    expect(await screen.findByTestId("checkpoint-rewind-preview")).toBeTruthy();
    expect(screen.getByText("src/temp.ts")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm Rewind" }));
    expect(
      await screen.findByText(/Rewound workspace \(1 restored, 1 removed\)/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo Rewind" })).toBeTruthy();
  });
});

describe("Pillar 1C — WorkspaceGitPrPanel", () => {
  it("displays git status, commits changes, loads PR CI/comments, and sends feedback to the workspace agent", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/git/status")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                isGitRepo: true,
                branch: "feat/demo",
                defaultBaseBranch: "main",
                headSha: "1234567890",
                ahead: 1,
                behind: 0,
                remoteUrl: "git@github.com:acme/demo.git",
                owner: "acme",
                repo: "demo",
                staged: [],
                unstaged: [
                  {
                    path: "src/index.ts",
                    indexStatus: " ",
                    worktreeStatus: "M",
                  },
                ],
                untracked: [],
                recentCommits: [],
                githubTokenConfigured: true,
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/git/prs") && method === "GET") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                githubConfigured: true,
                owner: "acme",
                repo: "demo",
                pullRequests: [
                  {
                    number: 77,
                    title: "Add rewind panel",
                    state: "open",
                    htmlUrl: "https://github.com/acme/demo/pull/77",
                    headBranch: "feat/demo",
                    baseBranch: "main",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/git/commit") && method === "POST") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                commit: {
                  sha: "abcdef123456",
                  branch: "feat/demo",
                  summary: "fix: review",
                },
                status: {},
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/git/prs/77/feedback")) {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                pullNumber: 77,
                comments: [
                  {
                    id: 1,
                    kind: "review_comment",
                    author: "alice",
                    body: "Please add unit test.",
                    path: "src/index.ts",
                    line: 12,
                    createdAt: "2026-12-19T02:00:00Z",
                  },
                ],
                checks: {
                  total: 2,
                  passed: 1,
                  failed: 1,
                  pending: 0,
                  checks: [
                    {
                      name: "test",
                      status: "completed",
                      conclusion: "failure",
                    },
                    {
                      name: "lint",
                      status: "completed",
                      conclusion: "success",
                    },
                  ],
                },
              },
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/git/prs/77/address-comments") && method === "POST") {
          return new Response(
            JSON.stringify({
              ok: true,
              status: 200,
              body: {
                submitted: true,
                commandId: "cmd_1",
                messageId: "msg_1",
                promptPreview: "Please address PR #77",
              },
            }),
            { status: 200 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <WorkspaceGitPrPanel workspaceId="wks_1" token="tok_p1" />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText("feat/demo")).toBeTruthy();
    expect(await screen.findByText(/#77 Add rewind panel/)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("Commit message"), {
      target: { value: "fix: review" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Commit" }));
    expect(await screen.findByText("Committed abcdef12.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "CI & Comments" }));
    expect(await screen.findByText(/CI: 1\/2 \(1 failed\)/)).toBeTruthy();
    expect(screen.getByText(/Please add unit test\./)).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Send Comments to Agent" }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(
          "Submitted PR #77 review feedback to the workspace agent.",
        ),
      ).toBeTruthy(),
    );
  });
});
