import type { ProviderFailure } from "@arbor/ports";

export const SAFE_DIAGNOSTIC_MAX_LENGTH = 240;

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{6,}\b/gu;
const GOOGLE_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{12,}\b/gu;
const KEY_VALUE_SECRET_PATTERN =
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|authorization)(\s*[:=]\s*)([^\s,;'"&]+)/giu;

/**
 * Redacts common credential patterns and bounds length so upstream diagnostic
 * messages are safe to persist in `provider_attempts.transport_metadata_json`
 * and display in UI status surfaces.
 */
export const sanitizeSafeDiagnostic = (
  raw: string | undefined | null,
  maxLength: number = SAFE_DIAGNOSTIC_MAX_LENGTH,
): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const redacted = raw
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(SK_KEY_PATTERN, "[REDACTED]")
    .replace(GOOGLE_KEY_PATTERN, "[REDACTED]")
    .replace(KEY_VALUE_SECRET_PATTERN, "$1$2[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim();
  if (redacted.length === 0) return undefined;
  const bound = Math.max(1, Math.floor(maxLength));
  if (redacted.length <= bound) return redacted;
  return `${redacted.slice(0, Math.max(1, bound - 1)).trimEnd()}…`;
};

const HTTP_CODE_PATTERN = /^http[-_\s:]?(\d{3})(?:[:\s_-]+(.*))?$/iu;

/**
 * Formats a concise, redacted, bounded diagnostic string from a `ProviderFailure`
 * (for example `"HTTP 503 · ProviderUnavailable"` or
 * `"HTTP 401 · AuthenticationFailed · upstream_authentication_required"`).
 */
export const formatProviderFailureDiagnostic = (
  failure: Pick<ProviderFailure, "kind" | "safeDiagnostic">,
  maxLength: number = SAFE_DIAGNOSTIC_MAX_LENGTH,
): string | undefined => {
  const sanitizedDetail = sanitizeSafeDiagnostic(
    failure.safeDiagnostic,
    maxLength,
  );
  if (sanitizedDetail === undefined) {
    return sanitizeSafeDiagnostic(failure.kind, maxLength);
  }
  const httpMatch = HTTP_CODE_PATTERN.exec(sanitizedDetail);
  if (httpMatch !== null) {
    const status = httpMatch[1];
    const trailing = sanitizeSafeDiagnostic(httpMatch[2], maxLength);
    const formatted =
      trailing === undefined
        ? `HTTP ${status} · ${failure.kind}`
        : `HTTP ${status} · ${failure.kind} · ${trailing}`;
    return sanitizeSafeDiagnostic(formatted, maxLength);
  }
  if (sanitizedDetail.includes(failure.kind)) {
    return sanitizedDetail;
  }
  return sanitizeSafeDiagnostic(
    `${failure.kind} · ${sanitizedDetail}`,
    maxLength,
  );
};
