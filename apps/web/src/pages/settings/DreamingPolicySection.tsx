import type { DreamingGuardrailPolicyDto } from "@arbor/api-contracts";
import { useEffect, useId, useState } from "react";
import {
  fetchDreamingPolicyResult,
  saveDreamingPolicyResult,
} from "../../api/workspaceMemory.js";
import { Button } from "../../components/Button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import { useI18n } from "../../i18n/I18nProvider.js";

const DEFAULT_POLICY: DreamingGuardrailPolicyDto = {
  enabled: false,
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
  const [idleInput, setIdleInput] = useState(
    String(DEFAULT_POLICY.minIdleMinutes),
  );
  const [capInput, setCapInput] = useState(
    String(DEFAULT_POLICY.maxDailyAutoRunsPerWorkspace),
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    let active = true;
    void fetchDreamingPolicyResult(token).then((res) => {
      if (!active) return;
      if (!res.ok) {
        setErrorMsg(res.error);
        return;
      }
      setPolicy(res.data);
      setBaseline(res.data);
      setIdleInput(String(res.data.minIdleMinutes));
      setCapInput(String(res.data.maxDailyAutoRunsPerWorkspace));
    });
    return () => {
      active = false;
    };
  }, [token]);

  const parsedIdle = Number(idleInput);
  const parsedCap = Number(capInput);
  const idleValid =
    idleInput.trim().length > 0 &&
    Number.isInteger(parsedIdle) &&
    parsedIdle >= 1 &&
    parsedIdle <= 1440;
  const capValid =
    capInput.trim().length > 0 &&
    Number.isInteger(parsedCap) &&
    parsedCap >= 0 &&
    parsedCap <= 24;

  const isDirty =
    policy.enabled !== baseline.enabled ||
    parsedIdle !== baseline.minIdleMinutes ||
    parsedCap !== baseline.maxDailyAutoRunsPerWorkspace;

  const handleSave = async (): Promise<void> => {
    setErrorMsg(null);
    setSavedNotice(false);
    if (!idleValid) {
      setErrorMsg(t("settings.ext.dreaming.invalidIdleRange"));
      return;
    }
    if (!capValid) {
      setErrorMsg(t("settings.ext.dreaming.invalidCapRange"));
      return;
    }
    if (!isDirty) return;
    setSaving(true);
    const nextPolicy: DreamingGuardrailPolicyDto = {
      enabled: policy.enabled,
      minIdleMinutes: parsedIdle,
      maxDailyAutoRunsPerWorkspace: parsedCap,
    };
    const res = await saveDreamingPolicyResult(nextPolicy, token);
    setSaving(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setPolicy(res.data);
    setBaseline(res.data);
    setIdleInput(String(res.data.minIdleMinutes));
    setCapInput(String(res.data.maxDailyAutoRunsPerWorkspace));
    setSavedNotice(true);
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

      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}

      <Checkbox
        id={`${idPrefix}-enabled`}
        disabled={saving}
        checked={policy.enabled}
        onCheckedChange={(checked) => {
          setSavedNotice(false);
          setErrorMsg(null);
          setPolicy((prev) => ({ ...prev, enabled: checked }));
        }}
        label={t("studio.dreamingPolicyEnabledLabel")}
      />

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
            step={1}
            disabled={saving}
            value={idleInput}
            onChange={(e) => {
              setSavedNotice(false);
              setErrorMsg(null);
              setIdleInput(e.target.value);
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
            step={1}
            disabled={saving}
            value={capInput}
            onChange={(e) => {
              setSavedNotice(false);
              setErrorMsg(null);
              setCapInput(e.target.value);
            }}
            className="h-7 w-24 text-caption tabular-nums"
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span role="status" className="text-caption text-primary">
          {savedNotice ? t("studio.dreamingPolicySavedNotice") : ""}
        </span>
        <Button
          type="button"
          variant={isDirty ? "primary" : "secondary"}
          loading={saving}
          disabled={saving || !isDirty}
          onClick={() => void handleSave()}
        >
          {t("studio.dreamingPolicySaveCta")}
        </Button>
      </div>
    </div>
  );
}
