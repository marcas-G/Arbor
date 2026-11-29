import { resolveEnumLabel, WORKSPACE_STATUS_MAP } from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { statusTone, type Tone } from "../tokens.js";
import { Badge } from "./Badge.js";
import { MonoText } from "./MonoText.js";

/** W-01 StatusBadge: renders translated WorkspaceStatusLabel or explicit
 * displayLabel, while ALWAYS computing tone from the raw canonical `label`
 * (or explicit `tone` override) so tones stay invariant across locales. */
export function StatusBadge({
  label,
  displayLabel,
  tone,
}: {
  readonly label: string;
  readonly displayLabel?: string | undefined;
  readonly tone?: Tone | undefined;
}) {
  const { t } = useI18n();
  if (displayLabel !== undefined) {
    return (
      <span className="inline-flex items-center">
        <Badge tone={tone ?? statusTone(label)}>{displayLabel}</Badge>
      </span>
    );
  }
  const resolved = resolveEnumLabel(WORKSPACE_STATUS_MAP, label, t);
  if (resolved.known) {
    return (
      <span className="inline-flex items-center">
        <Badge tone={tone ?? statusTone(label)}>{resolved.label}</Badge>
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge tone={tone ?? "muted"}>{resolved.label}</Badge>
      <details
        className="text-caption text-muted-foreground [&_summary]:cursor-pointer"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <summary>{t("views.technicalDetails")}</summary>
        <MonoText>{label}</MonoText>
      </details>
    </span>
  );
}
