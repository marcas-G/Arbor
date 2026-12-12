import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResolveControlApprovalForm } from "../src/commands/forms/ResolveControlApprovalForm.js";
import { RetryVerificationForm } from "../src/commands/forms/RetryVerificationForm.js";
import { SteerWorkForm } from "../src/commands/forms/SteerWorkForm.js";

const committed = (commandId = "cmd_ok") =>
  new Response(
    JSON.stringify({
      ok: true,
      status: 200,
      body: { commandId, resolution: "Committed" },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const nonRetryableProblem = () =>
  new Response(
    JSON.stringify({
      ok: false,
      status: 403,
      problem: {
        code: "authority/denied",
        category: "forbidden",
        message: "authority denied",
        correlationId: "cor_403",
        retryDisposition: "non-retryable",
        safeDetails: { reason: "NoApplicableGrant" },
      },
    }),
    { status: 403, headers: { "content-type": "application/json" } },
  );

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("command submission safety state machine", () => {
  it("locks inputs on retryable failure to prevent Approve->Reject payload mismatch, retries exact original request, and unlocks with refetch on abandon", async () => {
    const envelopes: Array<Record<string, unknown>> = [];
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        attempt += 1;
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        envelopes.push(parsed);
        if (attempt === 1) {
          throw new Error("network timeout");
        }
        return committed(String(parsed.commandId));
      }),
    );

    const onAbandonRefetch = vi.fn();
    const onSubmitted = vi.fn();
    render(
      <ResolveControlApprovalForm
        actor="user:test"
        projectId="prj_1"
        approvalId="cap_123"
        approvalRevision={2}
        summary="Approve sensitive command"
        onSubmitted={onSubmitted}
        onAbandonRefetch={onAbandonRefetch}
      />,
    );

    const approveBtn = screen.getByRole("button", {
      name: "批准并继续",
    }) as HTMLButtonElement;
    const redoBtn = screen.getByRole("button", {
      name: "纠正并让 Agent 重做",
    }) as HTMLButtonElement;
    const directRejectBtn = screen.getByRole("button", {
      name: "直接拒绝",
    }) as HTMLButtonElement;

    fireEvent.click(approveBtn);

    await waitFor(() =>
      expect(screen.getByText("提交结果待确认，已暂锁表单")).toBeTruthy(),
    );

    // All action buttons are locked while retry-locked
    expect(approveBtn.disabled).toBe(true);
    expect(redoBtn.disabled).toBe(true);
    expect(directRejectBtn.disabled).toBe(true);

    // Clicking "放弃并解锁" triggers view refetch first, shows unconfirmed notice, and unlocks inputs
    fireEvent.click(screen.getByRole("button", { name: "放弃并解锁" }));
    expect(onAbandonRefetch).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/请核对最新状态以确认上次提交是否生效/u),
    ).toBeTruthy();
    expect(approveBtn.disabled).toBe(false);
    expect(redoBtn.disabled).toBe(false);
    expect(directRejectBtn.disabled).toBe(false);

    // Now user deliberately switches to Reject with correction and submits under a brand new commandId
    fireEvent.click(redoBtn);
    fireEvent.change(screen.getByLabelText("修改要求（退回给 Agent 重做）"), {
      target: { value: "Need safer path" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "退回并让 Agent 重做" }),
    );

    await waitFor(() => expect(envelopes).toHaveLength(2));
    expect(envelopes[0]?.payload).toMatchObject({ decision: "Approve" });
    expect(envelopes[1]?.payload).toMatchObject({
      decision: "Reject",
      reason: "Need safer path",
    });
    expect(envelopes[1]?.commandId).not.toBe(envelopes[0]?.commandId);
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it("retryPending resends the exact original commandId and payload after retryable failure", async () => {
    const envelopes: Array<Record<string, unknown>> = [];
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        attempt += 1;
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        envelopes.push(parsed);
        if (attempt === 1) {
          throw new Error("socket hang up");
        }
        return committed(String(parsed.commandId));
      }),
    );

    const onSubmitted = vi.fn();
    render(
      <ResolveControlApprovalForm
        actor="user:test"
        projectId="prj_1"
        approvalId="cap_456"
        approvalRevision={5}
        summary="Approve assignment"
        onSubmitted={onSubmitted}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "批准并继续" }));
    const retryBtn = await screen.findByRole("button", { name: "重试原请求" });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(envelopes).toHaveLength(2));
    expect(envelopes[1]?.commandId).toBe(envelopes[0]?.commandId);
    expect(envelopes[1]?.payload).toEqual(envelopes[0]?.payload);
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it("immediately unlocks form and releases preallocated IDs on non-retryable Problem (failed-editable)", async () => {
    const envelopes: Array<Record<string, unknown>> = [];
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        attempt += 1;
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        envelopes.push(parsed);
        return attempt === 1
          ? nonRetryableProblem()
          : committed(String(parsed.commandId));
      }),
    );

    render(
      <RetryVerificationForm
        actor="user:test"
        projectId="prj_1"
        workId="wrk_1"
        verificationId="ver_1"
        expectedWorkRevision={2}
        onSubmitted={vi.fn()}
      />,
    );

    const reasonInput = screen.getByLabelText(
      "重试说明",
    ) as HTMLTextAreaElement;
    fireEvent.change(reasonInput, { target: { value: "首次重试原因" } });
    fireEvent.click(screen.getByRole("button", { name: "提交重试" }));

    await waitFor(() =>
      expect(
        screen.getByText("请求未被执行，可直接修改后重新提交。"),
      ).toBeTruthy(),
    );
    expect(reasonInput.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "重试原请求" })).toBeNull();

    // Edit and resubmit with Ctrl+Enter -> new commandId AND new preallocated ver_/exe_ IDs
    fireEvent.change(reasonInput, { target: { value: "修正权限后重试" } });
    fireEvent.keyDown(reasonInput, { key: "Enter", ctrlKey: true });

    await waitFor(() => expect(envelopes).toHaveLength(2));
    expect(envelopes[1]?.commandId).not.toBe(envelopes[0]?.commandId);
    const firstPayload = envelopes[0]?.payload as Record<string, unknown>;
    const secondPayload = envelopes[1]?.payload as Record<string, unknown>;
    expect(secondPayload.summaryContent).toBe("修正权限后重试");
    expect(secondPayload.successorVerificationId).not.toBe(
      firstPayload.successorVerificationId,
    );
    expect(secondPayload.verifierExecutionId).not.toBe(
      firstPayload.verifierExecutionId,
    );
  });

  it("wires Field aria-invalid/aria-describedby and supports Cmd+Enter on SteerWorkForm", async () => {
    const envelopes: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
        envelopes.push(parsed);
        return committed(String(parsed.commandId));
      }),
    );

    render(
      <SteerWorkForm
        actor="user:test"
        projectId="prj_1"
        workId="wrk_1"
        workspaceId="ws_1"
        objective="完成模块重构"
        expectedWorkRevision={3}
        onSubmitted={vi.fn()}
      />,
    );

    const textarea = screen.getByLabelText("调整说明") as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "发送调整" }));
    await waitFor(() =>
      expect(textarea.getAttribute("aria-invalid")).toBe("true"),
    );
    expect(textarea.getAttribute("aria-describedby")).toBeTruthy();

    fireEvent.change(textarea, { target: { value: "优先补齐回归测试" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

    await waitFor(() => expect(envelopes).toHaveLength(1));
    expect(envelopes[0]?.commandType).toBe("SteerWork");
  });
});
