import { describe, expect, it } from "vitest";
import {
  formatProviderFailureDiagnostic,
  SAFE_DIAGNOSTIC_MAX_LENGTH,
  sanitizeSafeDiagnostic,
} from "../src/runtime/safe-diagnostic.js";

describe("Safe upstream provider diagnostic sanitization", () => {
  it("redacts Bearer tokens, sk- keys, Google API keys, and key=value secrets", () => {
    const raw =
      "HTTP 401 failed with Bearer eyJhbGciOiJIUzI1NiJ9.abc.def, " +
      "key sk-proj-superSecretKey123456, AIzaSyD1234567890abcdef, " +
      "api_key=my_secret_key&token=tok_987654321";

    const sanitized = sanitizeSafeDiagnostic(raw);
    expect(sanitized).toBeDefined();
    expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(sanitized).not.toContain("sk-proj-superSecretKey123456");
    expect(sanitized).not.toContain("AIzaSyD1234567890abcdef");
    expect(sanitized).not.toContain("my_secret_key");
    expect(sanitized).not.toContain("tok_987654321");
    expect(sanitized).toContain("Bearer [REDACTED]");
    expect(sanitized).toContain("[REDACTED]");
    expect(sanitized).toContain("api_key=[REDACTED]");
    expect(sanitized).toContain("token=[REDACTED]");
  });

  it("bounds diagnostic strings to SAFE_DIAGNOSTIC_MAX_LENGTH", () => {
    const longInput = `upstream_error_${"x".repeat(400)}`;
    const sanitized = sanitizeSafeDiagnostic(longInput);
    expect(sanitized).toBeDefined();
    expect(sanitized?.length).toBeLessThanOrEqual(SAFE_DIAGNOSTIC_MAX_LENGTH);
    expect(sanitized?.endsWith("…")).toBe(true);
  });

  it("returns undefined for empty or whitespace-only inputs", () => {
    expect(sanitizeSafeDiagnostic(undefined)).toBeUndefined();
    expect(sanitizeSafeDiagnostic(null)).toBeUndefined();
    expect(sanitizeSafeDiagnostic("   \n\t  ")).toBeUndefined();
  });

  it("formats ProviderFailure HTTP status and kind into a safe diagnostic", () => {
    expect(
      formatProviderFailureDiagnostic({
        kind: "ProviderUnavailable",
        safeDiagnostic: "http-503",
      }),
    ).toBe("HTTP 503 · ProviderUnavailable");

    expect(
      formatProviderFailureDiagnostic({
        kind: "AuthenticationFailed",
        safeDiagnostic: "http-401: upstream_authentication_required",
      }),
    ).toBe(
      "HTTP 401 · AuthenticationFailed · upstream_authentication_required",
    );

    expect(
      formatProviderFailureDiagnostic({
        kind: "RateLimited",
      }),
    ).toBe("RateLimited");

    const redacted = formatProviderFailureDiagnostic({
      kind: "AuthenticationFailed",
      safeDiagnostic: "rejected Bearer secret_token_value",
    });
    expect(redacted).toBe("AuthenticationFailed · rejected Bearer [REDACTED]");
  });
});
