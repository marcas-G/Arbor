import type { CronScheduleRuleDto } from "@arbor/api-contracts";
import { useId } from "react";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Input } from "../../components/ui/input.js";
import { Textarea } from "../../components/ui/textarea.js";
import type { TranslateFn } from "../../i18n/types.js";

export function CronSchedulesTab({
  t,
  schedules,
  editingSchedId,
  schedName,
  schedCron,
  schedPrompt,
  savingSched,
  runningSchedId,
  onChangeName,
  onChangeCron,
  onChangePrompt,
  onSave,
  onCancelEdit,
  onRunNow,
  onToggle,
  onEdit,
  onDelete,
}: {
  readonly t: TranslateFn;
  readonly schedules: ReadonlyArray<CronScheduleRuleDto>;
  readonly editingSchedId: string | null;
  readonly schedName: string;
  readonly schedCron: string;
  readonly schedPrompt: string;
  readonly savingSched: boolean;
  readonly runningSchedId: string | null;
  readonly onChangeName: (v: string) => void;
  readonly onChangeCron: (v: string) => void;
  readonly onChangePrompt: (v: string) => void;
  readonly onSave: () => void;
  readonly onCancelEdit: () => void;
  readonly onRunNow: (rule: CronScheduleRuleDto) => void;
  readonly onToggle: (rule: CronScheduleRuleDto) => void;
  readonly onEdit: (rule: CronScheduleRuleDto) => void;
  readonly onDelete: (id: string) => void;
}) {
  const uid = useId();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 font-sans text-small font-medium text-foreground">
          {t("settings.automation.schedulesHeading", {
            count: schedules.length,
          })}
        </h3>
      </div>
      <p className="m-0 text-caption text-muted-foreground">
        {t("settings.ext.automation.schedulesHint")}
      </p>
      <div className="flex flex-col gap-2 rounded-md border border-border bg-background/70 p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-name`}>
              {t("settings.ext.automation.scheduleNameLabel")}
            </label>
            <Input
              id={`${uid}-name`}
              value={schedName}
              placeholder={t("settings.ext.automation.scheduleNamePlaceholder")}
              onChange={(e) => onChangeName(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-cron`}>
              {t("settings.ext.automation.scheduleCronLabel")}
            </label>
            <Input
              id={`${uid}-cron`}
              className="font-mono"
              value={schedCron}
              placeholder="0 9 * * 1-5"
              onChange={(e) => onChangeCron(e.target.value)}
            />
          </div>
        </div>
        <Textarea
          rows={2}
          aria-label="Scheduled prompt"
          placeholder={t("settings.automation.schedulePromptPlaceholder")}
          value={schedPrompt}
          onChange={(e) => onChangePrompt(e.target.value)}
        />
        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            loading={savingSched}
            disabled={schedPrompt.trim().length === 0}
            onClick={onSave}
          >
            {editingSchedId
              ? t("settings.ext.automation.updateScheduleAction")
              : t("settings.automation.addScheduleAction")}
          </Button>
          {editingSchedId ? (
            <Button variant="quiet" onClick={onCancelEdit}>
              {t("settings.ext.common.cancel")}
            </Button>
          ) : null}
        </div>
      </div>

      {schedules.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">
          {t("settings.ext.automation.emptySchedulesHint")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {schedules.map((s) => (
            <div
              key={s.id}
              className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border bg-background/60 p-3"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={s.enabled ? "leaf" : "muted"}>
                    {s.enabled
                      ? t("settings.ext.automation.statusRunning")
                      : t("settings.ext.automation.statusPaused")}
                  </Badge>
                  <span className="font-sans text-small font-medium text-foreground">
                    {s.name}
                  </span>
                  <span className="rounded bg-secondary/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    {s.cronExpression} (UTC)
                  </span>
                </div>
                {s.prompt.trim() !== s.name.trim() ? (
                  <p className="m-0 text-caption text-muted-foreground">
                    {s.prompt}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground/80">
                  <span className="font-mono">
                    {t("settings.ext.automation.workspacePrefix")}
                    {s.workspaceId}
                  </span>
                  <span>
                    {t("settings.ext.automation.lastRunPrefix")}
                    {s.lastRunAt
                      ? new Date(s.lastRunAt).toLocaleString()
                      : t("settings.ext.automation.neverRan")}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  variant="secondary"
                  loading={runningSchedId === s.id}
                  onClick={() => onRunNow(s)}
                >
                  {t("settings.ext.automation.runNowAction")}
                </Button>
                <Button variant="quiet" onClick={() => onToggle(s)}>
                  {s.enabled
                    ? t("settings.ext.automation.pauseAction")
                    : t("settings.ext.common.enable")}
                </Button>
                <Button variant="quiet" onClick={() => onEdit(s)}>
                  {t("settings.ext.common.edit")}
                </Button>
                <Button variant="quiet" onClick={() => onDelete(s.id)}>
                  {t("settings.ext.common.delete")}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
