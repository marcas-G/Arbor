/**
 * P13-004 Problem render coverage (`03` §5 hard requirement 3): the six
 * frozen categories, retryDisposition-driven retry affordances, and the
 * CommandReceiptView TerminalRejected inline error.
 */

import type { Problem } from "@arbor/api-contracts";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../src/ErrorBoundary.js";
import { CommandInlineError } from "../src/problems/CommandInlineError.js";
import { ProblemCard } from "../src/problems/ProblemCard.js";
import { D0_PROBLEM_FIXTURES } from "./fixtures/views.js";

const problem = (overrides: Partial<Problem>): Problem => ({
  code: "test/problem",
  category: "unavailable",
  message: "test/problem",
  correlationId: null,
  retryDisposition: "non-retryable",
  safeDetails: {},
  ...overrides,
});

describe("ProblemCard treatments", () => {
  it("handles every frozen D0 Problem fixture with its explicit treatment", () => {
    const headings = {
      unauthenticated: "连接已失效",
      forbidden: "无操作权限",
      "not-found": "对象不存在",
      "invalid-request": "输入有误",
      stale: "数据滞后",
      unavailable: "服务不可用",
    } as const satisfies Record<keyof typeof D0_PROBLEM_FIXTURES, string>;

    for (const [category, fixture] of Object.entries(D0_PROBLEM_FIXTURES)) {
      const rendered = render(<ProblemCard problem={fixture} />);
      expect(
        screen.getByText(headings[category as keyof typeof headings]),
      ).toBeTruthy();
      rendered.unmount();
    }
  });

  it("unauthenticated: global state, reconnect hint, no retry button", () => {
    render(
      <ProblemCard
        problem={problem({
          code: "auth/token-missing",
          category: "unauthenticated",
          retryDisposition: "non-retryable",
        })}
      />,
    );
    expect(screen.getByText("连接已失效")).toBeTruthy();
    expect(screen.getByText(/重新连接 Arbor/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("forbidden: denial panel stays human-readable without raw diagnostic expander", () => {
    const { container } = render(
      <ProblemCard
        problem={problem({
          code: "authority/denied",
          category: "forbidden",
          safeDetails: { reason: "缺少 RecordDecision 权限" },
        })}
      />,
    );
    expect(screen.getByText("无操作权限")).toBeTruthy();
    expect(screen.getByText("当前会话没有执行该操作的权限。")).toBeTruthy();
    expect(container.querySelector("details.arbor-problem-details")).toBeNull();
  });

  it("not-found: empty state with optional back action", () => {
    const onBack = vi.fn();
    const { rerender } = render(
      <ProblemCard
        problem={problem({
          code: "workspace/not-found",
          category: "not-found",
        })}
        onBack={onBack}
      />,
    );
    expect(screen.getByText("对象不存在")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    rerender(
      <ProblemCard
        problem={problem({
          code: "workspace/not-found",
          category: "not-found",
        })}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("invalid-request: error card stays concise without raw JSON diagnostic dump", () => {
    const { container } = render(
      <ProblemCard
        problem={problem({
          code: "transport/invalid-request",
          category: "invalid-request",
          correlationId: "corr-123",
          safeDetails: {
            field: "depth",
            issue: "must be a non-negative integer",
          },
        })}
      />,
    );
    expect(screen.getByText("输入有误")).toBeTruthy();
    expect(screen.getByText("请检查输入")).toBeTruthy();
    expect(container.querySelector("details.arbor-problem-details")).toBeNull();
  });

  it("stale: lag card with retry when onRetry provided", () => {
    const onRetry = vi.fn();
    render(
      <ProblemCard
        problem={problem({
          code: "projection/stale",
          category: "stale",
          retryDisposition: "retryable",
        })}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText("数据滞后")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("stale without onRetry renders no retry button", () => {
    render(
      <ProblemCard
        problem={problem({
          code: "projection/stale",
          category: "stale",
          retryDisposition: "retryable",
        })}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("unavailable retryable shows the retry button", () => {
    const onRetry = vi.fn();
    render(
      <ProblemCard
        problem={problem({
          code: "projection/unavailable",
          category: "unavailable",
          retryDisposition: "retryable",
        })}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText("服务不可用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("explains unavailable sandbox policy authority without choosing a fallback", () => {
    render(
      <ProblemCard
        problem={problem({
          code: "projection/unavailable",
          category: "unavailable",
          retryDisposition: "retryable",
          safeDetails: {
            sourceTag: "SandboxPolicyCandidateAuthorityUnavailable",
          },
        })}
      />,
    );
    expect(screen.getByText("沙箱策略配置不可用")).toBeTruthy();
    expect(screen.getByText(/请修复策略配置后重试/u)).toBeTruthy();
    expect(screen.getByText(/不会自动降级为非隔离运行/u)).toBeTruthy();
  });

  it("unavailable non-retryable shows no retry button even with onRetry", () => {
    const onRetry = vi.fn();
    render(
      <ProblemCard
        problem={problem({
          code: "projection/unavailable",
          category: "unavailable",
          retryDisposition: "non-retryable",
        })}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByText("服务不可用")).toBeTruthy();
    expect(screen.getByText("暂时无法恢复")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("unknown category receives an explicit Unknown Problem treatment", () => {
    render(<ProblemCard problem={problem({ category: "cosmic" })} />);
    expect(screen.getByText("未知问题")).toBeTruthy();
  });

  it("names all frozen global states in text as well as status styling", () => {
    const categories = [
      ["unauthenticated", "需要重新连接"],
      ["forbidden", "没有操作权限"],
      ["invalid-request", "请检查输入"],
      ["stale", "正在同步"],
      ["unavailable", "暂时无法恢复"],
    ] as const;
    for (const [category, label] of categories) {
      const rendered = render(<ProblemCard problem={problem({ category })} />);
      expect(screen.getByText(label)).toBeTruthy();
      rendered.unmount();
    }
  });

  it("displays safeDetails reason or detail in ForbiddenTreatment when present", () => {
    const { rerender } = render(
      <ProblemCard
        problem={problem({
          category: "forbidden",
          safeDetails: { reason: "UnsupportedOrigin:CancelWork" },
        })}
      />,
    );
    expect(screen.getByText("UnsupportedOrigin:CancelWork")).toBeTruthy();

    rerender(
      <ProblemCard
        problem={problem({
          category: "forbidden",
          safeDetails: { detail: "workspace ceiling exceeded" },
        })}
      />,
    );
    expect(screen.getByText("workspace ceiling exceeded")).toBeTruthy();
  });
});

describe("CommandInlineError (TerminalRejected)", () => {
  it("shows a user-facing retry hint and keeps rejection in details", () => {
    render(
      <CommandInlineError rejection="authority/denied: 缺少 RecordDecision 权限" />,
    );
    expect(
      screen.getByText("authority/denied: 缺少 RecordDecision 权限"),
    ).toBeTruthy();
    expect(screen.getByText(/重新提交/)).toBeTruthy();
    expect(screen.queryByText(/commandId/)).toBeNull();
  });

  it("names exact frozen RevisionConflict and AuthorityDenied rejection tags", () => {
    const { rerender } = render(
      <CommandInlineError rejection="RevisionConflict" />,
    );
    expect(screen.getByText("版本冲突")).toBeTruthy();
    rerender(<CommandInlineError rejection="AuthorityDenied" />);
    expect(screen.getByText("权限不足")).toBeTruthy();
  });

  it("displays rejectionReason visibly even when rejection is AuthorityDenied", () => {
    render(
      <CommandInlineError
        rejection="AuthorityDenied"
        rejectionReason="environment recovery check failed: provider offline"
      />,
    );
    expect(screen.getByText("权限不足")).toBeTruthy();
    expect(
      screen.getByText("environment recovery check failed: provider offline"),
    ).toBeTruthy();
  });
});

describe("ErrorBoundary", () => {
  it("keeps raw render errors in a collapsed detail", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const Crash = () => {
      throw new Error("private renderer detail");
    };
    const { container } = render(
      <ErrorBoundary>
        <Crash />
      </ErrorBoundary>,
    );
    expect(screen.getByText("页面出现异常")).toBeTruthy();
    const details = container.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("private renderer detail");
    expect(screen.getByRole("button", { name: "重新加载页面" })).toBeTruthy();
    consoleError.mockRestore();
  });
});
