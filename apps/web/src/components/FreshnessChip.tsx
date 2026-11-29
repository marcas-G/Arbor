import { useI18n } from "../i18n/I18nProvider.js";
import type { MessageKey } from "../i18n/types.js";
import type { Tone } from "../tokens.js";
import { Badge } from "./Badge.js";

export type FreshnessState = "fresh" | "stale" | "idle" | "offline";

const FRESHNESS: Readonly<
  Record<FreshnessState, { readonly tone: Tone; readonly labelKey: MessageKey }>
> = {
  fresh: { tone: "leaf", labelKey: "shell.freshness.fresh" },
  stale: { tone: "attention", labelKey: "shell.freshness.stale" },
  idle: { tone: "muted", labelKey: "shell.freshness.idle" },
  offline: { tone: "muted", labelKey: "shell.freshness.offline" },
};

/** W-01 FreshnessChip: view freshness indicator — fresh / stale / idle / offline. */
export function FreshnessChip({ state }: { readonly state: FreshnessState }) {
  const { t } = useI18n();
  const meta = FRESHNESS[state];
  return (
    <span className={"inline-flex items-center"}>
      <Badge tone={meta.tone}>{t(meta.labelKey)}</Badge>
    </span>
  );
}
