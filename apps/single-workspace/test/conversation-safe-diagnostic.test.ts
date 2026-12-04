import { describe, expect, it } from "vitest";
import {
  type ConversationJobViewRow,
  extractSafeDiagnosticFromAttempt,
  responseStatusOf,
} from "../src/runtime/projection-query/types-and-helpers.js";

const baseRow = (
  overrides: Partial<ConversationJobViewRow>,
): ConversationJobViewRow => ({
  message_id: "msg_1",
  job_state: "NeedsAttention",
  job_revision: 2,
  active_execution_id: null,
  next_attempt_no: 2,
  next_eligible_at: null,
  attention_reason: "AuthenticationFailed",
  response_execution_id: null,
  ...overrides,
});

describe("Conversation response safeDiagnostic projection helpers", () => {
  it("extracts and redacts safeDiagnostic from provider_attempts transport_metadata_json", () => {
    const metadata = JSON.stringify({
      updatedAt: "2026-12-04T00:00:00.000Z",
      safeDiagnostic:
        "HTTP 503 · ProviderUnavailable · Bearer leaked_secret_token",
    });
    const extracted = extractSafeDiagnosticFromAttempt(
      metadata,
      "ProviderUnavailable",
    );
    expect(extracted).toBe(
      "HTTP 503 · ProviderUnavailable · Bearer [REDACTED]",
    );
  });

  it("falls back to provider_error_kind when transport_metadata_json has no safeDiagnostic", () => {
    expect(
      extractSafeDiagnosticFromAttempt(
        JSON.stringify({ updatedAt: "2026-12-04T00:00:00.000Z" }),
        "RateLimited",
      ),
    ).toBe("RateLimited");
    expect(
      extractSafeDiagnosticFromAttempt("not-json", "ProviderUnavailable"),
    ).toBe("ProviderUnavailable");
  });

  it("surfaces safeDiagnostic on NeedsAttention and RetryScheduled response statuses", () => {
    const attention = responseStatusOf(
      baseRow({
        job_state: "NeedsAttention",
        attention_reason: "AuthenticationFailed",
      }),
      "HTTP 401 · AuthenticationFailed · upstream_authentication_required",
    );
    expect(attention).toEqual({
      state: "NeedsAttention",
      revision: 2,
      reason: "AuthenticationFailed",
      canResume: true,
      safeDiagnostic:
        "HTTP 401 · AuthenticationFailed · upstream_authentication_required",
    });

    const retryScheduled = responseStatusOf(
      baseRow({
        job_state: "RetryScheduled",
        next_eligible_at: "2026-12-04T00:01:00.000Z",
        attention_reason: "Provider 暂时不可用",
      }),
      "HTTP 503 · ProviderUnavailable",
    );
    expect(retryScheduled).toEqual({
      state: "RetryScheduled",
      revision: 2,
      nextEligibleAt: "2026-12-04T00:01:00.000Z",
      safeReason: "Provider 暂时不可用",
      safeDiagnostic: "HTTP 503 · ProviderUnavailable",
    });
  });
});
