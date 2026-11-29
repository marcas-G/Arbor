import type { TranslateFn } from "../../i18n/types.js";

export type DurationPreset = "1h" | "8h" | "24h" | "7d" | "custom";

const DURATION_MS: Readonly<Record<Exclude<DurationPreset, "custom">, number>> =
  {
    "1h": 1 * 3_600_000,
    "8h": 8 * 3_600_000,
    "24h": 24 * 3_600_000,
    "7d": 7 * 24 * 3_600_000,
  };

const isValidLocalDateTime = (value: string): boolean => {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/u.exec(
      value,
    );
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return (
    year > 0 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (daysInMonth[month - 1] ?? 0) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59
  );
};

export function durationPresetOptions(t: TranslateFn) {
  return [
    { value: "1h", label: t("governance.forms.duration1h") },
    { value: "8h", label: t("governance.forms.duration8h") },
    { value: "24h", label: t("governance.forms.duration24h") },
    { value: "7d", label: t("governance.forms.duration7d") },
    { value: "custom", label: t("governance.forms.durationCustom") },
  ];
}

export function resolveDurationExpiryIso(
  preset: DurationPreset,
  customLocalValue: string,
  t: TranslateFn,
):
  | { readonly ok: true; readonly iso: string }
  | { readonly ok: false; readonly error: string } {
  if (preset !== "custom") {
    if (!Object.hasOwn(DURATION_MS, preset)) {
      return { ok: false, error: t("governance.forms.customExpiryInvalid") };
    }
    return {
      ok: true,
      iso: new Date(Date.now() + DURATION_MS[preset]).toISOString(),
    };
  }
  const trimmed = customLocalValue.trim();
  if (trimmed.length === 0 || !isValidLocalDateTime(trimmed)) {
    return { ok: false, error: t("governance.forms.customExpiryInvalid") };
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= Date.now()) {
    return { ok: false, error: t("governance.forms.customExpiryInvalid") };
  }
  return { ok: true, iso: new Date(parsed).toISOString() };
}
