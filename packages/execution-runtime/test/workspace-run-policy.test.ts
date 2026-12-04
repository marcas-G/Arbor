import {
  type ExecutionEpisodeBinding,
  type ExecutionSettlement,
  MessageId,
  parse,
  turnBudgetHandoffSettlement,
  WorkId,
  WorkRevision,
} from "@arbor/domain";
import { describe, expect, it } from "vitest";
import {
  classifyUnifiedRunFailure,
  classifyWorkspaceRun,
  decideWorkspaceWakeContinuation,
  extractSafeRunDiagnostic,
} from "../src/workspace-run-policy.js";

const workIdA = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789d1");
const workIdB = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-0123456789d2");
const messageId = parse(MessageId)("msg_018f2b3c-4d5e-7abc-8def-0123456789d1");

const conversationEpisode: ExecutionEpisodeBinding = {
  _tag: "ConversationResponseEpisode",
  messageId,
  responseJobRevision: 1,
};

const workEpisodeValue: ExecutionEpisodeBinding = {
  _tag: "WorkEpisode",
  workId: workIdA,
  targetWorkRevision: parse(WorkRevision)(1),
};

describe("Unified WorkspaceRunPolicy & failure classification", () => {
  it("classifies plain conversation executions as Conversational", () => {
    const policy = classifyWorkspaceRun({
      episode: conversationEpisode,
      conversation: true,
    });
    expect(policy).toEqual({
      mode: "Conversational",
      settleOnTextOnly: true,
      nudgeOnTextOnly: false,
      handoffOnTurnBudgetExhausted: false,
      allowAutoContinuation: false,
      promotedFromConversational: false,
    });
  });

  it("keeps Conversational settlement intact when an Open Work is initiated while marking promotedWorkId for GoalDirected WorkEpisode scheduling", () => {
    const policy = classifyWorkspaceRun({
      episode: conversationEpisode,
      conversation: true,
      initiatedOpenWorkId: workIdA,
    });
    expect(policy).toEqual({
      mode: "Conversational",
      settleOnTextOnly: true,
      nudgeOnTextOnly: false,
      handoffOnTurnBudgetExhausted: false,
      allowAutoContinuation: false,
      promotedFromConversational: true,
      promotedWorkId: workIdA,
    });
  });

  it("classifies WorkEpisode executions as GoalDirected with bounded auto-continuation", () => {
    const policy = classifyWorkspaceRun({
      episode: workEpisodeValue,
      conversation: false,
    });
    expect(policy.mode).toBe("GoalDirected");
    expect(policy.nudgeOnTextOnly).toBe(true);
    expect(policy.allowAutoContinuation).toBe(true);

    const step1 = decideWorkspaceWakeContinuation({
      runPolicy: policy,
      settlement: turnBudgetHandoffSettlement(),
      workId: workIdA,
      lastContinuedWorkId: undefined,
      consecutiveAutoContinuations: 0,
      maxAutoContinuations: 2,
    });
    expect(step1).toEqual({
      shouldContinue: true,
      nextContinuedWorkId: workIdA,
      nextConsecutiveAutoContinuations: 1,
    });

    const step2 = decideWorkspaceWakeContinuation({
      runPolicy: policy,
      settlement: turnBudgetHandoffSettlement(),
      workId: workIdA,
      lastContinuedWorkId: workIdA,
      consecutiveAutoContinuations: 1,
      maxAutoContinuations: 2,
    });
    expect(step2.shouldContinue).toBe(true);
    expect(step2.nextConsecutiveAutoContinuations).toBe(2);

    const exhausted = decideWorkspaceWakeContinuation({
      runPolicy: policy,
      settlement: turnBudgetHandoffSettlement(),
      workId: workIdA,
      lastContinuedWorkId: workIdA,
      consecutiveAutoContinuations: 2,
      maxAutoContinuations: 2,
    });
    expect(exhausted.shouldContinue).toBe(false);

    // Switching to a different Work resets the consecutive counter.
    const switched = decideWorkspaceWakeContinuation({
      runPolicy: policy,
      settlement: turnBudgetHandoffSettlement(),
      workId: workIdB,
      lastContinuedWorkId: workIdA,
      consecutiveAutoContinuations: 2,
      maxAutoContinuations: 2,
    });
    expect(switched).toEqual({
      shouldContinue: true,
      nextContinuedWorkId: workIdB,
      nextConsecutiveAutoContinuations: 1,
    });
  });

  it("unifies failure classification, safe diagnostic redaction, and Attention escalation across Conversation and Work tracks", () => {
    const transientSettlement: ExecutionSettlement = {
      _tag: "Failed",
      failure: {
        _tag: "ExecutionFailure",
        reason: "ProviderFailure:ProviderUnavailable",
      },
    };
    const providerFailure = {
      kind: "ProviderUnavailable" as const,
      httpStatus: 503,
      safeDiagnostic: "upstream_overloaded Bearer secret_token_xyz",
    };

    const convRetryable = classifyUnifiedRunFailure({
      track: "Conversation",
      settlement: transientSettlement,
      providerFailure,
      retryBudgetExhausted: false,
    });
    const workRetryable = classifyUnifiedRunFailure({
      track: "Work",
      settlement: transientSettlement,
      providerFailure,
      retryBudgetExhausted: false,
    });
    expect(convRetryable.disposition).toBe("Retryable");
    expect(workRetryable.disposition).toBe("Retryable");
    expect(convRetryable.shouldEscalateAttention).toBe(false);
    expect(workRetryable.shouldEscalateAttention).toBe(false);
    expect(convRetryable.safeDiagnostic).toBe(
      "HTTP 503 · ProviderUnavailable · upstream_overloaded Bearer [REDACTED]",
    );
    expect(workRetryable.safeDiagnostic).toBe(convRetryable.safeDiagnostic);

    const convExhausted = classifyUnifiedRunFailure({
      track: "Conversation",
      settlement: transientSettlement,
      providerFailure,
      retryBudgetExhausted: true,
    });
    expect(convExhausted.disposition).toBe("FailClosedAttention");
    expect(convExhausted.shouldEscalateAttention).toBe(true);
    expect(convExhausted.attentionReason).toBe("RetryBudgetExhausted");

    const authFailed = classifyUnifiedRunFailure({
      track: "Work",
      settlement: {
        _tag: "Failed",
        failure: {
          _tag: "ExecutionFailure",
          reason: "ProviderFailure:AuthenticationFailed",
        },
      },
      rawDiagnostic: "HTTP 401 invalid sk-secretkey1234567890",
    });
    expect(authFailed.disposition).toBe("FailClosedAttention");
    expect(authFailed.retryable).toBe(false);
    expect(authFailed.shouldEscalateAttention).toBe(true);
    expect(authFailed.attentionReason).toBe("AuthenticationFailed");
    expect(authFailed.safeDiagnostic).toBe("HTTP 401 invalid [REDACTED]");

    expect(
      extractSafeRunDiagnostic("https://api.example.com?api_key=abc123"),
    ).toBe("https://api.example.com?api_key=[REDACTED]");
  });
});
