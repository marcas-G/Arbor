import { useEffect, useId, useState } from "react";
import {
  fetchFinOpsBudgetSettings,
  saveFinOpsBudgetSettings,
} from "../../api/workspaceFilesFinops.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";

export function FinOpsBudgetCard({
  token,
}: {
  readonly token?: string | null;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en";
  const workCostId = useId();
  const dailyCostId = useId();
  const workTokensId = useId();
  const [expanded, setExpanded] = useState(false);
  const [maxWorkCostUsd, setMaxWorkCostUsd] = useState("");
  const [maxDailyCostUsd, setMaxDailyCostUsd] = useState("");
  const [maxWorkTokens, setMaxWorkTokens] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (!expanded) return;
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
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [expanded, token]);

  const parseCapInput = (
    raw: string,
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
    return { valid: true, value: num };
  };

  const handleSave = async (): Promise<void> => {
    const workCost = parseCapInput(maxWorkCostUsd);
    const dailyCost = parseCapInput(maxDailyCostUsd);
    const workTokens = parseCapInput(maxWorkTokens);
    if (!workCost.valid || !dailyCost.valid || !workTokens.valid) {
      setFeedback(
        isEn
          ? "Budget caps must be positive numbers (or leave blank for unlimited)."
          : "预算上限须为大于 0 的数字（留空表示不限）。",
      );
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await saveFinOpsBudgetSettings(
        {
          maxWorkCostUsd: workCost.value,
          maxDailyCostUsd: dailyCost.value,
          maxWorkTokens: workTokens.value,
          warningRatio: 0.8,
        },
        token,
      );
      setFeedback(
        saved !== null
          ? isEn
            ? "Budget caps saved."
            : "预算上限已保存。"
          : isEn
            ? "Save failed."
            : "保存失败，请重试。",
      );
    } catch {
      setFeedback(isEn ? "Save failed." : "保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="rounded-lg border border-solid border-border/65 bg-card p-ui-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="m-0 text-small font-semibold text-foreground">
            {isEn ? "Budget Limits" : "费用与用量预算"}
          </h3>
          <p className="m-0 mt-0.5 text-caption text-muted-foreground">
            {isEn
              ? "Set optional per-work and daily USD / token caps with warning thresholds."
              : "配置单次任务与每日费用、Token 限额及预警阈值。"}
          </p>
        </div>
        <Button
          type="button"
          variant="quiet"
          className="h-8 min-h-8 px-3 text-caption"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded
            ? isEn
              ? "Collapse"
              : "收起"
            : isEn
              ? "Configure"
              : "配置"}
        </Button>
      </div>
      {expanded ? (
        <div className="mt-4 border-t border-solid border-border/55 pt-4">
          <div className="grid grid-cols-1 gap-3 text-caption md:grid-cols-3">
            <label
              htmlFor={workCostId}
              className="flex flex-col gap-1 text-foreground"
            >
              <span className="text-caption text-muted-foreground">
                {isEn ? "Per-work cap (USD)" : "单次任务限额 (USD)"}
              </span>
              <Input
                id={workCostId}
                type="number"
                step="0.5"
                min="0"
                placeholder={isEn ? "Unlimited" : "不限"}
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
                {isEn ? "Daily cap (USD)" : "每日总花费限额 (USD)"}
              </span>
              <Input
                id={dailyCostId}
                type="number"
                step="1"
                min="0"
                placeholder={isEn ? "Unlimited" : "不限"}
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
                {isEn ? "Per-work token cap" : "单次任务 Token 限额"}
              </span>
              <Input
                id={workTokensId}
                type="number"
                step="10000"
                min="0"
                placeholder={isEn ? "Unlimited" : "不限"}
                value={maxWorkTokens}
                onChange={(e) => setMaxWorkTokens(e.target.value)}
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
                ? isEn
                  ? "Saving…"
                  : "保存中…"
                : isEn
                  ? "Save Caps"
                  : "保存预算"}
            </Button>
            {feedback !== null ? (
              <span role="status" className="text-muted-foreground">
                {feedback}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
