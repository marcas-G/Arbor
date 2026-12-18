import { useEffect, useId, useState } from "react";
import {
  fetchFinOpsBudgetSettings,
  saveFinOpsBudgetSettingsResult,
} from "../../api/workspaceFilesFinops.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";

export function FinOpsBudgetCard({
  token,
  defaultExpanded = false,
}: {
  readonly token?: string | null;
  readonly defaultExpanded?: boolean;
}) {
  const { t } = useI18n();
  const workCostId = useId();
  const dailyCostId = useId();
  const workTokensId = useId();
  const warningPctId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [maxWorkCostUsd, setMaxWorkCostUsd] = useState("");
  const [maxDailyCostUsd, setMaxDailyCostUsd] = useState("");
  const [maxWorkTokens, setMaxWorkTokens] = useState("");
  const [warningPercent, setWarningPercent] = useState("80");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!expanded || !token) return;
    const controller = new AbortController();
    void fetchFinOpsBudgetSettings(token, controller.signal)
      .then((dto) => {
        if (dto === null) return;
        setMaxWorkCostUsd(
          dto.maxWorkCostUsd !== null ? String(dto.maxWorkCostUsd) : "",
        );
        setMaxDailyCostUsd(
          dto.maxDailyCostUsd !== null ? String(dto.maxDailyCostUsd) : "",
        );
        setMaxWorkTokens(
          dto.maxWorkTokens !== null ? String(dto.maxWorkTokens) : "",
        );
        setWarningPercent(String(Math.round((dto.warningRatio ?? 0.8) * 100)));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [expanded, token]);

  const parseCapInput = (
    raw: string,
    requireInteger = false,
  ):
    | { readonly valid: true; readonly value: number | null }
    | { readonly valid: false } => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return { valid: true, value: null };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) {
      return { valid: false };
    }
    if (requireInteger && !Number.isInteger(num)) {
      return { valid: false };
    }
    return { valid: true, value: num };
  };

  const handleSave = async (): Promise<void> => {
    setFeedback(null);
    setErrorMsg(null);
    const workCost = parseCapInput(maxWorkCostUsd);
    const dailyCost = parseCapInput(maxDailyCostUsd);
    const workTokens = parseCapInput(maxWorkTokens, true);
    const warnNum = Number(warningPercent.trim());
    if (!workCost.valid || !dailyCost.valid || !workTokens.valid) {
      setErrorMsg(t("settings.budget.invalidPositiveNotice"));
      return;
    }
    if (!Number.isFinite(warnNum) || warnNum < 10 || warnNum > 100) {
      setErrorMsg(t("settings.ext.budget.invalidWarningThreshold"));
      return;
    }
    setSaving(true);
    const res = await saveFinOpsBudgetSettingsResult(
      {
        maxWorkCostUsd: workCost.value,
        maxDailyCostUsd: dailyCost.value,
        maxWorkTokens: workTokens.value,
        warningRatio: Math.round(warnNum) / 100,
      },
      token,
    );
    setSaving(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setFeedback(t("settings.budget.savedNotice"));
  };

  return (
    <section className="rounded-lg border border-solid border-border/65 bg-card p-ui-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="m-0 text-small font-semibold text-foreground">
            {t("settings.budget.title")}
          </h3>
          <p className="m-0 mt-0.5 text-caption text-muted-foreground">
            {t("settings.budget.desc")}
          </p>
        </div>
        <Button
          type="button"
          variant={expanded ? "quiet" : "secondary"}
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? t("settings.budget.collapseAction")
            : t("settings.budget.configureAction")}
        </Button>
      </div>
      {expanded ? (
        <div className="mt-4 border-t border-solid border-border/55 pt-4">
          {errorMsg !== null ? (
            <div
              role="alert"
              className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
            >
              {errorMsg}
            </div>
          ) : null}
          <div className="grid grid-cols-1 gap-3 text-caption md:grid-cols-4">
            <label
              htmlFor={workCostId}
              className="flex flex-col gap-1 text-foreground"
            >
              <span className="text-caption text-muted-foreground">
                {t("settings.budget.perWorkUsdLabel")}
              </span>
              <Input
                id={workCostId}
                type="number"
                step="0.5"
                min="0.01"
                placeholder={t("settings.budget.unlimitedPlaceholder")}
                value={maxWorkCostUsd}
                onChange={(e) => setMaxWorkCostUsd(e.target.value)}
                className="h-8 min-h-8 text-small"
              />
            </label>
            <label
              htmlFor={dailyCostId}
              className="flex flex-col gap-1 text-foreground"
            >
              <span className="text-caption text-muted-foreground">
                {t("settings.budget.dailyUsdLabel")}
              </span>
              <Input
                id={dailyCostId}
                type="number"
                step="1"
                min="0.01"
                placeholder={t("settings.budget.unlimitedPlaceholder")}
                value={maxDailyCostUsd}
                onChange={(e) => setMaxDailyCostUsd(e.target.value)}
                className="h-8 min-h-8 text-small"
              />
            </label>
            <label
              htmlFor={workTokensId}
              className="flex flex-col gap-1 text-foreground"
            >
              <span className="text-caption text-muted-foreground">
                {t("settings.budget.perWorkTokensLabel")}
              </span>
              <Input
                id={workTokensId}
                type="number"
                step="10000"
                min="1"
                placeholder={t("settings.budget.unlimitedPlaceholder")}
                value={maxWorkTokens}
                onChange={(e) => setMaxWorkTokens(e.target.value)}
                className="h-8 min-h-8 text-small"
              />
            </label>
            <label
              htmlFor={warningPctId}
              className="flex flex-col gap-1 text-foreground"
            >
              <span className="text-caption text-muted-foreground">
                {t("settings.ext.budget.warningThresholdLabel")}
              </span>
              <Input
                id={warningPctId}
                type="number"
                step="5"
                min="10"
                max="100"
                value={warningPercent}
                onChange={(e) => setWarningPercent(e.target.value)}
                className="h-8 min-h-8 text-small"
              />
            </label>
          </div>
          <div className="mt-3 flex items-center gap-3 text-caption">
            <Button
              type="button"
              variant="primary"
              loading={saving}
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving
                ? t("settings.budget.savingAction")
                : t("settings.budget.saveAction")}
            </Button>
            {feedback !== null ? (
              <span role="status" className="text-primary">
                {feedback}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
