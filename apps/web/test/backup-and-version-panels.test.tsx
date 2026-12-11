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
import { BackupRestorePanel } from "../src/pages/settings/BackupRestorePanel.js";
import { VersionCheckPanel } from "../src/pages/settings/VersionCheckPanel.js";
import { SessionContext } from "../src/session/SessionContext.js";

const sessionValue = {
  token: "tok_ops",
  actor: "user:local",
  projectId: "prj_ops",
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
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("F3.3 BackupRestorePanel — SQLite + .blobs backups and Missing-Blob wizard", () => {
  it("handles 404 on /api/v1/maintenance/backups gracefully with zero fake or mock backup rows", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("Not Found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <BackupRestorePanel />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(/当前守护进程尚未挂载在线备份接口/),
    ).toBeTruthy();
    expect(screen.getByText(/最近 5 份/)).toBeTruthy();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("creates a manual backup, lists automatic & manual snapshots with copyable CLI restore commands, and runs the Missing-Blob targeted restore wizard", async () => {
    let backups: Array<{
      readonly backupId: string;
      readonly kind: "automatic" | "manual";
      readonly createdAt: string;
      readonly sizeBytes: number;
      readonly path: string;
      readonly restoreCommand: string;
    }> = [
      {
        backupId: "bkp_auto_1",
        kind: "automatic",
        createdAt: "2026-11-28T09:00:00Z",
        sizeBytes: 15_728_640,
        path: "/var/lib/arbor/backups/20261128-auto.tar.zst",
        restoreCommand:
          'arbor restore --from "/var/lib/arbor/backups/20261128-auto.tar.zst"',
      },
    ];
    let missingBlobs = [
      {
        blobHash:
          "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
        referencedBy: "验证产物日志",
        candidateBackupIds: ["bkp_auto_1"],
      },
    ];

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/v1/maintenance/backups" && init?.method === "POST") {
          backups = [
            {
              backupId: "bkp_manual_2",
              kind: "manual" as const,
              createdAt: "2026-11-29T10:30:00Z",
              sizeBytes: 16_252_928,
              path: "/var/lib/arbor/backups/20261129-manual.tar.zst",
              restoreCommand:
                'arbor restore --from "/var/lib/arbor/backups/20261129-manual.tar.zst"',
            },
            ...backups,
          ];
          return new Response(
            JSON.stringify({
              ok: true,
              body: backups[0],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url === "/api/v1/maintenance/blobs/scan" &&
          init?.method === "POST"
        ) {
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                checkedAt: "2026-11-29T10:31:00Z",
                totalReferenced: 1,
                missingBlobRefs: missingBlobs.map((m) => m.blobHash),
                recoverable: missingBlobs.length > 0,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url === "/api/v1/maintenance/blobs/recover" &&
          init?.method === "POST"
        ) {
          const body = JSON.parse(String(init.body)) as {
            readonly blobRefs?: ReadonlyArray<string>;
          };
          missingBlobs = [];
          return new Response(
            JSON.stringify({
              ok: true,
              body: {
                recoveredBlobRefs: body.blobRefs ?? [],
                backupIdUsed: "bkp_auto_1",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            body: { backups },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <QueryClientProvider client={makeClient()}>
          <SessionContext.Provider value={sessionValue}>
            <BackupRestorePanel />
          </SessionContext.Provider>
        </QueryClientProvider>
      </I18nProvider>,
    );

    expect(
      await screen.findByText("/var/lib/arbor/backups/20261128-auto.tar.zst"),
    ).toBeTruthy();
    expect(screen.getByText("自动备份")).toBeTruthy();
    expect(screen.getByText("15.0 MB")).toBeTruthy();

    // Copy CLI restore command
    fireEvent.click(screen.getByRole("button", { name: /复制恢复命令/ }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        'arbor restore --from "/var/lib/arbor/backups/20261128-auto.tar.zst"',
      ),
    );

    // Create manual backup now
    fireEvent.click(screen.getByRole("button", { name: "立即创建备份" }));
    expect(
      await screen.findByText("/var/lib/arbor/backups/20261129-manual.tar.zst"),
    ).toBeTruthy();
    expect(screen.getByText("手动备份")).toBeTruthy();

    // Zero automatic blobs/scan on mount
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).includes("/maintenance/blobs/scan"),
      ),
    ).toBe(false);

    // Explicit click runs Missing-Blob scan & targeted restore wizard
    fireEvent.click(screen.getByRole("button", { name: "扫描孤立数据" }));
    expect(await screen.findByText(/检测到缺失的 Blob 内容块/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /从所选备份定向恢复缺失 Blob/ }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/检测到缺失的 Blob 内容块/)).toBeNull(),
    );
    expect(screen.getByText(/已完成缺失 Blob 定向恢复/)).toBeTruthy();
  });
});

describe("F3.3 VersionCheckPanel — zero background polling & manual update check", () => {
  it("makes ZERO network requests on mount and queries /api/v1/maintenance/version-check only when clicked", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          body: {
            currentVersion: "1.0.0",
            commitSha: "b7610647a1b2c3d4",
            sandboxQualification: "Linux bwrap (WorkspaceWrite × Enabled)",
            updateAvailable: true,
            latestVersion: "1.1.0",
            releaseSummary: "新增受控多端口预览与离线备份校验增强。",
            sha256:
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            upgradeCommand: "arbor upgrade",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <SessionContext.Provider value={sessionValue}>
          <VersionCheckPanel
            buildInfo={{
              currentVersion: "1.0.0",
              commitSha: "b7610647a1b2c3d4",
              sandboxQualification: "Linux bwrap (WorkspaceWrite × Enabled)",
            }}
          />
        </SessionContext.Provider>
      </I18nProvider>,
    );

    // Zero polling on mount!
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("1.0.0")).toBeTruthy();
    expect(
      screen.getByText("Linux bwrap (WorkspaceWrite × Enabled)"),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "/api/v1/maintenance/version-check",
    );

    expect(await screen.findByText("1.1.0")).toBeTruthy();
    expect(
      screen.getByText("新增受控多端口预览与离线备份校验增强。"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /复制升级命令/ }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "arbor upgrade",
      ),
    );
  });

  it("supports English locale and up-to-date status without fabricating qualification", async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          body: {
            currentVersion: "1.0.0",
            commitSha: "b7610647",
            sandboxQualification: "Pending host qualification check",
            updateAvailable: false,
            latestVersion: "1.0.0",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <I18nProvider>
        <SessionContext.Provider value={sessionValue}>
          <VersionCheckPanel />
        </SessionContext.Provider>
      </I18nProvider>,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText("Supported")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));
    expect(
      await screen.findByText(/already on the latest version/i),
    ).toBeTruthy();
  });
});
