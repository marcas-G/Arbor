import type { DreamingGuardrailPolicyDto } from "@arbor/api-contracts";
import { useEffect, useId, useState } from "react";
import {
  fetchDreamingPolicy,
  saveDreamingPolicy,
} from "../../api/workspaceMemory.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";

const DEFAULT_POLICY: DreamingGuardrailPolicyDto = {
  enabled: true,
  minIdleMinutes: 10,
  maxDailyAutoRunsPerWorkspace: 2,
};

export function DreamingPolicySection({
  token,
}: {
  readonly token?: string | null | undefined;
}) {
  const { t } = useI18n();
  const idPrefix = useId();
  const [policy, setPolicy] =
    useState<DreamingGuardrailPolicyDto>(DEFAULT_POLICY);
  const [baseline, setBaseline] =
    useState<DreamingGuardrailPolicyDto>(DEFAULT_POLICY);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchDreamingPolicy(token).then((loaded) => {
      if (active && loaded !== null) {
        setPolicy(loaded);
        setBaseline(loaded);
      }
    });
    return () => {
      active = false;
    };
  }, [token]);

  const isDirty =
    policy.enabled !== baseline.enabled ||
    policy.minIdleMinutes !== baseline.minIdleMinutes ||
    policy.maxDailyAutoRunsPerWorkspace !==
      baseline.maxDailyAutoRunsPerWorkspace;

  const handleSave = async (): Promise<void> => {
    if (!isDirty) return;
    setSaving(true);
    setSavedNotice(false);
    try {
      const saved = await saveDreamingPolicy(policy, token);
      if (saved !== null) {
        setPolicy(saved);
        setBaseline(saved);
        setSavedNotice(true);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      data-testid="dreaming-policy-section"
      className="flex flex-col gap-3 py-5"
    >
      <div className="flex flex-col gap-0.5">
        <h3 className="m-0 font-sans text-small font-semibold text-foreground">
          {t("studio.dreamingPolicyHeading")}
        </h3>
        <span className="text-caption text-muted-foreground">
          {t("studio.dreamingPolicyDesc")}
        </span>
      </div>

      <label
        htmlFor={`${idPrefix}-enabled`}
        className="flex cursor-pointer items-center gap-2 text-small text-foreground"
      >
        <input
          id={`${idPrefix}-enabled`}
          type="checkbox"
          checked={policy.enabled}
          onChange={(e) => {
            setSavedNotice(false);
            setPolicy((prev) => ({ ...prev, enabled: e.target.checked }));
          }}
        />
        <span>{t("studio.dreamingPolicyEnabledLabel")}</span>
      </label>

      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        <div className="flex items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-surface-subtle/40 px-3 py-2">
          <label
            htmlFor={`${idPrefix}-idle`}
            className="text-caption text-foreground"
          >
            {t("studio.dreamingPolicyIdleLabel")}
          </label>
          <Input
            id={`${idPrefix}-idle`}
            type="number"
            min={1}
            max={1440}
            value={policy.minIdleMinutes}
            onChange={(e) => {
              setSavedNotice(false);
              const next = Number(e.target.value);
              if (Number.isFinite(next)) {
                setPolicy((prev) => ({ ...prev, minIdleMinutes: next }));
              }
            }}
            className="h-7 w-24 text-caption tabular-nums"
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg border border-solid border-border/65 bg-surface-subtle/40 px-3 py-2">
          <label
            htmlFor={`${idPrefix}-cap`}
            className="text-caption text-foreground"
          >
            {t("studio.dreamingPolicyDailyCapLabel")}
          </label>
          <Input
            id={`${idPrefix}-cap`}
            type="number"
            min={0}
            max={24}
            value={policy.maxDailyAutoRunsPerWorkspace}
            onChange={(e) => {
              setSavedNotice(false);
              const next = Number(e.target.value);
              if (Number.isFinite(next)) {
                setPolicy((prev) => ({
                  ...prev,
                  maxDailyAutoRunsPerWorkspace: next,
                }));
              }
            }}
            className="h-7 w-24 text-caption tabular-nums"
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="text-caption text-primary">
          {savedNotice ? t("studio.dreamingPolicySavedNotice") : ""}
        </span>
        <Button
          type="button"
          variant={isDirty ? "primary" : "secondary"}
          disabled={saving || !isDirty}
          onClick={() => void handleSave()}
        >
          {t("studio.dreamingPolicySaveCta")}
        </Button>
      </div>
    </div>
  );
}
