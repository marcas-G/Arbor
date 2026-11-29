/**
 * P13-004 shared rendering helpers. Views receive ONLY api-contracts DTOs
 * (`03` §1.1); unknown enum labels render verbatim through `statusTone`
 * (unmapped → muted). Optional-absent fields are blank slots, never zeros.
 */

import type { ExecutionSummary, UsageRow } from "@arbor/api-contracts";
import { Badge } from "../components/Badge.js";
import { MonoText } from "../components/MonoText.js";
import { TimeText } from "../components/TimeText.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";

export { MonoText as Mono, TimeText };

/** Enum-ish label badge: text verbatim, tone via the frozen statusTone map. */
export function EnumBadge({ label }: { readonly label: string }) {
  return <Badge tone={statusTone(label)}>{label}</Badge>;
}

export function workLifecycleLabel(lifecycle: string): string {
  return (
    { Open: "进行中", Completed: "已完成", Cancelled: "已取消" }[lifecycle] ??
    lifecycle
  );
}

/** P12 `04` TR-5: `UsageCost` ADT — `_tag` discriminant; Unknown renders
 * non-zero unavailable text, never 0. Known renders `amount currency`. */
export function formatCost(cost: UsageRow["cost"]): string {
  return cost._tag === "Known"
    ? `${String(cost.amount)} ${cost.currency}`
    : "暂不可用";
}

export function SandboxPolicySummary({
  policy,
}: {
  readonly policy: NonNullable<ExecutionSummary["sandboxPolicy"]>;
}) {
  return (
    <dl
      className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}
      aria-label="Sandbox policy"
    >
      <div>
        <dt>Sandbox status</dt>
        <dd>
          <EnumBadge label={policy.status} />
        </dd>
      </div>
      <div>
        <dt>Profile</dt>
        <dd>{policy.profile}</dd>
      </div>
      <div>
        <dt>Boundary</dt>
        <dd>
          {policy.kind === "OsEnforced"
            ? "OS enforced"
            : "Trusted local / unconfined"}
        </dd>
      </div>
      <div>
        <dt>Provider</dt>
        <dd>
          {policy.kind === "OsEnforced" ? policy.providerId : "Trusted local"}
        </dd>
      </div>
      {policy.kind === "OsEnforced" ? (
        <div>
          <dt>Network mode</dt>
          <dd>{policy.networkMode}</dd>
        </div>
      ) : null}
      <div>
        <dt>Policy revision</dt>
        <dd>
          <MonoText>{String(policy.policyRevision)}</MonoText>
        </dd>
      </div>
      <div>
        <dt>Expires at</dt>
        <dd>
          <TimeText at={policy.expiresAt} />
        </dd>
      </div>
    </dl>
  );
}
