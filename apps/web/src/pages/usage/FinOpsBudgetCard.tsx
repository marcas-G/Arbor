import { useEffect, useState } from "react";
import {
  fetchFinOpsBudgetSettings,
  saveFinOpsBudgetSettings,
} from "../../api/workspaceFilesFinops.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";

export function FinOpsBudgetCard({
  token,
}: {
  readonly token?: string | null;
}) {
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

  const parsePositiveOrNull = (raw: string): number | null => {
    const num = Number(raw.trim());
    return raw.trim().length > 0 && Number.isFinite(num) && num > 0
      ? num
      : null;
  };

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await saveFinOpsBudgetSettings(
        {
          maxWorkCostUsd: parsePositiveOrNull(maxWorkCostUsd),
          maxDailyCostUsd: parsePositiveOrNull(maxDailyCostUsd),
          maxWorkTokens: parsePositiveOrNull(maxWorkTokens),
          warningRatio: 0.8,
        },
        token,
      );
      setFeedback(
        saved !== null
          ? "预算上限已保存 / FinOps budget caps saved."
          : "保存失败 / Save failed.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title="成本与 Token 预算治理 / FinOps Budget">
      {!expanded ? (
        <div className="flex items-center justify-between gap-3 text-caption">
          <span className="text-muted-foreground">
            配置单次 Work 与每日 USD / Token 预算限额及预警阈值。
          </span>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setExpanded(true)}
          >
            配置预算规则 / Configure Budget
          </Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 text-caption md:grid-cols-3">
            <label className="flex flex-col gap-1 text-foreground">
              <span>单次 Work 限额 (USD)</span>
              <input
                type="number"
                step="0.5"
                min="0"
                placeholder="不限"
                value={maxWorkCostUsd}
                onChange={(e) => setMaxWorkCostUsd(e.target.value)}
                className="rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-foreground">
              <span>每日总花费限额 (USD)</span>
              <input
                type="number"
                step="1"
                min="0"
                placeholder="不限"
                value={maxDailyCostUsd}
                onChange={(e) => setMaxDailyCostUsd(e.target.value)}
                className="rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
            </label>
            <label className="flex flex-col gap-1 text-foreground">
              <span>单次 Work Token 限额</span>
              <input
                type="number"
                step="10000"
                min="0"
                placeholder="不限"
                value={maxWorkTokens}
                onChange={(e) => setMaxWorkTokens(e.target.value)}
                className="rounded border border-solid border-border bg-card px-2 py-1 text-foreground"
              />
            </label>
          </div>
          <div className="mt-3 flex items-center gap-3 text-caption">
            <Button
              type="button"
              variant="primary"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存预算规则 / Save Budget Caps"}
            </Button>
            {feedback !== null ? (
              <span className="text-muted-foreground">{feedback}</span>
            ) : null}
          </div>
        </>
      )}
    </Card>
  );
}
