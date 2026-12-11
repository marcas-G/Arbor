/**
 * P13-004 shared rendering helpers. Views receive ONLY api-contracts DTOs
 * (`03` §1.1); closed enums map via `enumMaps.ts` while tone stays bound to
 * the canonical raw value (`statusTone`). Optional-absent fields are blank slots.
 */

import type { ExecutionSummary, UsageRow } from "@arbor/api-contracts";
import { Badge } from "../components/Badge.js";
import { MonoText } from "../components/MonoText.js";
import { TimeText } from "../components/TimeText.js";
import {
  resolveEnumLabel,
  SANDBOX_NETWORK_MODE_MAP,
  SANDBOX_POLICY_KIND_MAP,
  SANDBOX_POLICY_PROFILE_MAP,
  SANDBOX_POLICY_STATUS_MAP,
  WORK_LIFECYCLE_MAP,
} from "../i18n/enumMaps.js";
import { formatMessage, useI18n } from "../i18n/I18nProvider.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";
import type { TranslateFn } from "../i18n/types.js";
import { cn } from "../lib/utils.js";
import { statusTone, type Tone } from "../tokens.js";

export { MonoText as Mono, TimeText };

/** Enum badge: displays translated text (or unknown-status fallback with raw
 * value in `<details>`), while resolving tone from the canonical raw value. */
export function EnumBadge({
  label,
  raw,
  known = true,
  tone,
}: {
  readonly label: string;
  readonly raw?: string | undefined;
  readonly known?: boolean | undefined;
  readonly tone?: Tone | undefined;
}) {
  const { t } = useI18n();
  if (!known) {
    return (
      <span title={raw ?? label} className="inline-flex items-center">
        <Badge tone="muted">{t("views.unknownStatus")}</Badge>
      </span>
    );
  }
  return <Badge tone={tone ?? statusTone(raw ?? label)}>{label}</Badge>;
}

export function workLifecycleLabel(
  lifecycle: string,
  translate?: TranslateFn,
): string {
  const t: TranslateFn =
    translate ?? ((key, params) => formatMessage(zhCNMessages, key, params));
  return resolveEnumLabel(WORK_LIFECYCLE_MAP, lifecycle, t).label;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

/** P12 `04` TR-5: `UsageCost` ADT — `_tag` discriminant; Unknown renders
 * non-zero unavailable text, never 0. Known renders `amount currency`. */
export function formatCost(
  cost: UsageRow["cost"],
  translate?: TranslateFn,
): string {
  if (cost._tag === "Known") {
    return `${String(cost.amount)} ${cost.currency}`;
  }
  const t: TranslateFn =
    translate ?? ((key, params) => formatMessage(zhCNMessages, key, params));
  return t("views.usage.costUnavailable");
}

export function SandboxPolicySummary({
  policy,
}: {
  readonly policy: NonNullable<ExecutionSummary["sandboxPolicy"]>;
}) {
  const { t } = useI18n();
  const status = resolveEnumLabel(SANDBOX_POLICY_STATUS_MAP, policy.status, t);
  const profile = resolveEnumLabel(
    SANDBOX_POLICY_PROFILE_MAP,
    policy.profile,
    t,
  );
  const kind = resolveEnumLabel(SANDBOX_POLICY_KIND_MAP, policy.kind, t);
  const networkMode =
    policy.kind === "OsEnforced"
      ? resolveEnumLabel(SANDBOX_NETWORK_MODE_MAP, policy.networkMode, t)
      : null;

  return (
    <dl
      className={cn(
        "arbor-view-stack",
        "m-0 grid grid-cols-2 gap-x-4 gap-y-2 max-[32rem]:grid-cols-1 [&>div]:min-w-0 [&_dt]:font-sans [&_dt]:text-caption [&_dt]:text-subtle [&_dd]:m-0 [&_dd]:mt-0.5 [&_dd]:text-small [&_dd]:text-foreground",
      )}
      aria-label={t("views.sandboxPolicy.ariaLabel")}
    >
      <div>
        <dt>{t("views.sandboxPolicy.statusLabel")}</dt>
        <dd>
          <EnumBadge
            label={status.label}
            raw={status.raw}
            known={status.known}
            tone={status.known ? statusTone(status.raw) : "muted"}
          />
        </dd>
      </div>
      <div>
        <dt>{t("views.sandboxPolicy.profileLabel")}</dt>
        <dd>
          {profile.known ? (
            profile.label
          ) : (
            <EnumBadge label={profile.label} raw={profile.raw} known={false} />
          )}
        </dd>
      </div>
      <div>
        <dt>{t("views.sandboxPolicy.boundaryLabel")}</dt>
        <dd>
          {kind.known ? (
            kind.label
          ) : (
            <EnumBadge label={kind.label} raw={kind.raw} known={false} />
          )}
        </dd>
      </div>
      <div>
        <dt>{t("views.sandboxPolicy.providerLabel")}</dt>
        <dd>
          {policy.kind === "OsEnforced" ? (
            policy.providerId
          ) : policy.kind === "TrustedLocalUnconfinedV1" ? (
            t("views.sandboxPolicy.trustedLocalProvider")
          ) : (
            <EnumBadge
              label={t("views.unknownStatus")}
              raw={kind.raw}
              known={false}
            />
          )}
        </dd>
      </div>
      {networkMode !== null ? (
        <div>
          <dt>{t("views.sandboxPolicy.networkModeLabel")}</dt>
          <dd>
            {networkMode.known ? (
              networkMode.label
            ) : (
              <EnumBadge
                label={networkMode.label}
                raw={networkMode.raw}
                known={false}
              />
            )}
          </dd>
        </div>
      ) : null}
      <div>
        <dt>{t("views.sandboxPolicy.policyRevisionLabel")}</dt>
        <dd>
          <MonoText>{String(policy.policyRevision)}</MonoText>
        </dd>
      </div>
      <div>
        <dt>{t("views.sandboxPolicy.expiresAtLabel")}</dt>
        <dd>
          <TimeText at={policy.expiresAt} />
        </dd>
      </div>
    </dl>
  );
}
