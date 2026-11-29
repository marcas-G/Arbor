import type { WorkspaceDetailRes } from "@arbor/api-contracts";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DecideSandboxPolicyForm } from "../src/commands/forms/DecideSandboxPolicyForm.js";
import { GrantPermissionForm } from "../src/commands/forms/GrantPermissionForm.js";
import { RevokePermissionForm } from "../src/commands/forms/RevokePermissionForm.js";

type Envelope = Record<string, unknown>;

interface FetchMock {
  readonly mock: {
    readonly calls: ReadonlyArray<readonly [string, RequestInit]>;
  };
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
type FetchFn = ReturnType<typeof vi.fn<FetchImpl>> & FetchMock;

const committed = (commandId = "cmd_server_1") =>
  new Response(
    JSON.stringify({
      ok: true,
      status: 200,
      body: { commandId, resolution: "Committed" },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const terminalRejected = (
  rejection: string,
  safeDetails?: Readonly<Record<string, unknown>>,
) =>
  new Response(
    JSON.stringify({
      ok: true,
      status: 200,
      body: {
        commandId: "cmd_server_rej",
        resolution: "TerminalRejected",
        rejection,
        ...(safeDetails === undefined ? {} : { safeDetails }),
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

function stubFetch(impl: FetchImpl): FetchFn {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock as unknown as FetchFn;
}

function readCall(
  fetchMock: FetchMock,
  index = 0,
): {
  readonly url: string;
  readonly init: RequestInit;
  readonly envelope: Envelope;
} {
  const call = fetchMock.mock.calls[index];
  if (call === undefined) {
    throw new Error(`fetch call ${index} was not made`);
  }
  const [url, init] = call;
  return {
    url,
    init,
    envelope: JSON.parse(String(init.body)) as Envelope,
  };
}

function readCommandCall(fetchMock: FetchMock) {
  const index = fetchMock.mock.calls.findIndex(([url]) => url === "/commands");
  if (index < 0) throw new Error("/commands fetch was not made");
  return readCall(fetchMock, index);
}

const payloadOf = (envelope: Envelope): Record<string, unknown> =>
  envelope.payload as Record<string, unknown>;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GrantPermissionForm", () => {
  it("grants a capability to an explicit subject and target with 8h default duration", async () => {
    const now = Date.parse("2026-11-29T12:00:00.000Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const fetchMock = stubFetch(() => Promise.resolve(committed()));
    render(
      <GrantPermissionForm
        actor="human:admin"
        projectId="prj_1"
        onSubmitted={vi.fn()}
      />,
    );
    expect((screen.getByLabelText("过期时间") as HTMLSelectElement).value).toBe(
      "8h",
    );
    fireEvent.change(screen.getByLabelText("允许的操作"), {
      target: { value: "RecordDecision" },
    });
    fireEvent.change(screen.getByLabelText("适用范围"), {
      target: { value: "ws_9" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开放操作" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const { envelope } = readCall(fetchMock);
    expect(envelope.commandType).toBe("GrantPermission");
    expect(envelope.actor).toBe("human:admin");
    const payload = payloadOf(envelope);
    expect(payload.capability).toBe("RecordDecision");
    expect(payload.target).toBe("ws_9");
    expect(payload.subject).toEqual({
      _tag: "HumanPrincipal",
      principal: "human:admin",
    });
    expect(payload.issuer).toBe("human:admin");
    expect(payload.expiresAt).toBe(new Date(now + 8 * 3_600_000).toISOString());
    expect(String(payload.permissionGrantId)).toMatch(/^pgr_[0-9a-f-]{36}$/);
  });

  it("requires a target and future custom expiry for a free-text capability", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(committed()));
    render(
      <GrantPermissionForm
        actor="human:admin"
        projectId="prj_1"
        onSubmitted={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("允许的操作"), {
      target: { value: "__custom__" },
    });
    fireEvent.change(screen.getByLabelText("操作名称"), {
      target: { value: "RegisterProjectTool" },
    });
    fireEvent.change(screen.getByLabelText("过期时间"), {
      target: { value: "custom" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开放操作" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(0));
    expect(screen.getByText("授权目标必填；请填写精确的资源标识")).toBeTruthy();
    expect(screen.getByText("请选择有效的未来日期时间")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("适用范围"), {
      target: { value: "ws_9" },
    });
    fireEvent.change(screen.getByLabelText("自定义过期时间"), {
      target: { value: "2099-10-12T08:30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "开放操作" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const payload = payloadOf(readCall(fetchMock).envelope);
    expect(payload.capability).toBe("RegisterProjectTool");
    expect(payload.target).toBe("ws_9");
    expect(payload.expiresAt).toBe(
      new Date(Date.parse("2099-10-12T08:30")).toISOString(),
    );
  });

  it.each([
    [
      "calendar-invalid custom expiry",
      "ws_9",
      "2099-02-30T08:30",
      /未来日期时间/,
    ],
    ["past custom expiry", "ws_9", "2020-01-01T08:30", /未来日期时间/],
    ["padded target", " ws_9 ", "2099-10-12T08:30", /首尾空格/],
  ] as const)(
    "does not submit a %s",
    async (_caseName, target, customExpiry, expectedError) => {
      const fetchMock = stubFetch(() => Promise.resolve(committed()));
      render(
        <GrantPermissionForm
          actor="human:admin"
          projectId="prj_1"
          onSubmitted={vi.fn()}
        />,
      );
      fireEvent.change(screen.getByLabelText("适用范围"), {
        target: { value: target },
      });
      fireEvent.change(screen.getByLabelText("过期时间"), {
        target: { value: "custom" },
      });
      fireEvent.change(screen.getByLabelText("自定义过期时间"), {
        target: { value: customExpiry },
      });
      fireEvent.click(screen.getByRole("button", { name: "开放操作" }));

      await waitFor(() => expect(fetchMock.mock.calls.length).toBe(0));
      expect(screen.getByText(expectedError)).toBeTruthy();
    },
  );
});

describe("RevokePermissionForm", () => {
  const grants = [
    {
      grantId: "pgr_1",
      principal: "human:reviewer",
      commandType: "RecordDecision",
    },
    {
      grantId: "pgr_2",
      principal: "agent:ops",
      commandType: "RegisterProjectTool",
    },
  ];

  it("revokes the selected grant by permissionGrantId only", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(committed()));
    render(
      <RevokePermissionForm
        actor="human:admin"
        projectId="prj_1"
        grants={grants}
        onSubmitted={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("选择授权"), {
      target: { value: "pgr_2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "撤销授权" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const { envelope } = readCall(fetchMock);
    expect(envelope.commandType).toBe("RevokePermission");
    expect(payloadOf(envelope)).toEqual({ permissionGrantId: "pgr_2" });
  });

  it("renders an empty state and no submit control without grants", () => {
    const fetchMock = stubFetch(() => Promise.resolve(committed()));
    render(
      <RevokePermissionForm
        actor="human:admin"
        projectId="prj_1"
        grants={[]}
        onSubmitted={vi.fn()}
      />,
    );
    expect(screen.getByText("暂无可撤销的授权")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "撤销授权" })).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(0);
  });
});

describe("DecideSandboxPolicyForm", () => {
  type CandidateRead = NonNullable<
    WorkspaceDetailRes["sandboxPolicyCandidateRead"]
  >;
  const candidateRead = {
    reason: "InitialDecision",
    commonPreconditions: {
      expectedEpisodeRevision: 4,
      latestCommittedPolicyRevision: 0,
      episodeBinding: {
        _tag: "WorkEpisode",
        workId: "wrk_v6_ui",
        targetWorkRevision: 3,
      },
      workspaceRevision: 9,
      resourceBoundaryRevision: 2,
      authorityBundleRevision: 6,
      authorityBundleDigest: "a".repeat(64),
      operatorConfigRevision: 3,
      operatorConfigDigest: "b".repeat(64),
    },
    candidates: [
      {
        kind: "OsEnforced",
        candidateId: `spc2_${"1".repeat(64)}`,
        sandboxHandleBindingDigest: "c".repeat(64),
        providerId: "linux-bwrap",
        providerVersion: "bwrap-v2",
        capabilityRevision: 7,
        profile: "WorkspaceWrite",
        networkMode: "Restricted",
        providerRegistryRevision: 6,
        providerRegistryDigest: "d".repeat(64),
      },
      {
        kind: "TrustedLocalUnconfinedV1",
        candidateId:
          "spc2_5ed13734a81314c653c0487eea6a454283c800b71f9c0a2bed72f4a6d49cc98d",
        sandboxHandleBindingDigest: "e".repeat(64),
      },
    ],
  } as unknown as CandidateRead;
  const props = {
    actor: "user:test",
    projectId: "prj_1",
    workspaceId: "ws_1",
    executionId: "exe_1",
    candidateRead,
    onSubmitted: vi.fn(),
    onStaleReceipt: vi.fn(),
    onCandidateSelected: vi.fn(),
  };

  it("requires an explicit OS candidate selection and submits only its digest and registry tuple", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(committed()));
    render(<DecideSandboxPolicyForm {...props} />);
    const submit = screen.getByRole("button", { name: "明确提交此策略" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("c".repeat(64))).toBeNull();
    expect((screen.getByLabelText("过期时间") as HTMLSelectElement).value).toBe(
      "8h",
    );
    fireEvent.click(
      screen.getByRole("radio", {
        name: /工作区写入隔离.*linux-bwrap.*能力版本 7/u,
      }),
    );
    fireEvent.change(
      screen.getByLabelText("受限网络目的地（每行一个 HTTPS 地址）"),
      { target: { value: "https://b.example\nhttps://a.example" } },
    );
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const { envelope } = readCommandCall(fetchMock);
    expect(envelope.commandType).toBe("DecideSandboxPolicy");
    const payload = payloadOf(envelope);
    expect(payload).toMatchObject({
      projectId: "prj_1",
      workspaceId: "ws_1",
      executionId: "exe_1",
      expectedEpisodeRevision: 4,
      expectedPolicyRevision: 0,
      expectedWorkspaceRevision: 9,
      expectedResourceBoundaryRevision: 2,
      expectedSandboxHandleBindingDigest: "c".repeat(64),
      expectedProviderRegistryRevision: 6,
      expectedProviderRegistryDigest: "d".repeat(64),
      profile: "WorkspaceWrite",
      providerId: "linux-bwrap",
      providerVersion: "bwrap-v2",
      capabilityRevision: 7,
      networkPolicy: {
        kind: "OsEnforced",
        policy: {
          version: 1,
          mode: "Restricted",
          destinations: ["https://a.example", "https://b.example"],
        },
      },
    });
    expect(payload).not.toHaveProperty("candidateId");
    expect(props.onSubmitted).toHaveBeenCalledTimes(1);
  });

  it("requires separate high-risk TrustedLocal confirmation and sends no registry fields", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(committed()));
    render(<DecideSandboxPolicyForm {...props} />);
    fireEvent.change(screen.getByLabelText("过期时间"), {
      target: { value: "24h" },
    });
    fireEvent.click(
      screen.getByRole("radio", { name: /本机可信运行：完全访问/u }),
    );
    const submit = screen.getByRole("button", { name: "明确提交此策略" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /我了解本机可信运行不提供 OS 隔离/u,
      }),
    );
    fireEvent.click(submit);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const payload = payloadOf(readCommandCall(fetchMock).envelope);
    expect(payload).toMatchObject({
      expectedSandboxHandleBindingDigest: "e".repeat(64),
      profile: "FullAccess",
      providerId: "TrustedLocal",
      networkPolicy: { kind: "TrustedLocalUnconfinedV1", version: 1 },
    });
    expect(payload).not.toHaveProperty("expectedProviderRegistryRevision");
    expect(payload).not.toHaveProperty("expectedProviderRegistryDigest");
    expect(payload).not.toHaveProperty("candidateId");
  });

  it.each(["ActionRevision", "ExecutableApprovalRevision"] as const)(
    "maps %s stale receipts to the generic refetch state without auto-retry",
    async (field) => {
      const onStaleReceipt = vi.fn();
      const fetchMock = stubFetch(() =>
        Promise.resolve(
          terminalRejected("StaleSandboxPolicyInputs", { field }),
        ),
      );
      render(
        <DecideSandboxPolicyForm {...props} onStaleReceipt={onStaleReceipt} />,
      );
      fireEvent.click(
        screen.getByRole("radio", { name: /工作区写入隔离.*linux-bwrap/u }),
      );
      fireEvent.change(
        screen.getByLabelText("受限网络目的地（每行一个 HTTPS 地址）"),
        { target: { value: "https://a.example" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "明确提交此策略" }));
      await waitFor(() => expect(onStaleReceipt).toHaveBeenCalledTimes(1));
      expect(
        fetchMock.mock.calls.filter(([url]) => url === "/commands"),
      ).toHaveLength(1);
      expect(screen.getByRole("status").textContent).toContain("正在重新读取");
      expect(screen.getByRole("status").textContent).not.toContain(field);
    },
  );
});
