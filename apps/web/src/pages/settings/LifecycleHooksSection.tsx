import type {
  LifecycleHookEvent,
  LifecycleHookRuleDto,
  LifecycleHookTestResultDto,
} from "@arbor/api-contracts";
import { useCallback, useEffect, useId, useState } from "react";
import {
  fetchLifecycleHooksResult,
  saveLifecycleHooksResult,
  testLifecycleHookResult,
} from "../../api/mcpHooksTerminal.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import { Select } from "../../components/ui/select.js";
import { useI18n } from "../../i18n/I18nProvider.js";

const HOOK_EVENTS: ReadonlyArray<LifecycleHookEvent> = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PreCompact",
  "PreClaimCompletion",
  "OnStop",
];

const splitArgs = (raw: string): ReadonlyArray<string> =>
  raw
    .trim()
    .split(/\s+/u)
    .filter((s) => s.length > 0);

export function LifecycleHooksSection({
  token,
  workspaceId,
}: {
  readonly token?: string | null | undefined;
  readonly workspaceId?: string | undefined;
}) {
  const { t } = useI18n();
  const uid = useId();

  const [hooks, setHooks] = useState<ReadonlyArray<LifecycleHookRuleDto>>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testOutput, setTestOutput] = useState<{
    readonly hookId: string;
    readonly result: LifecycleHookTestResultDto;
  } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Add / Edit form
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [event, setEvent] = useState<LifecycleHookEvent>("PreToolUse");
  const [kind, setKind] = useState<"command" | "webhook">("command");
  const [matcher, setMatcher] = useState("shell");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [timeoutMs, setTimeoutMs] = useState("15000");
  const [failClosed, setFailClosed] = useState(false);

  const loadHooks = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const res = await fetchLifecycleHooksResult(token, workspaceId);
    setLoading(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setHooks(res.data);
  }, [token, workspaceId]);

  useEffect(() => {
    void loadHooks();
  }, [loadHooks]);

  const resetForm = (): void => {
    setEditingId(null);
    setEvent("PreToolUse");
    setKind("command");
    setMatcher("shell");
    setCommand("");
    setArgsText("");
    setWebhookUrl("");
    setTimeoutMs("15000");
    setFailClosed(false);
  };

  const openEdit = (rule: LifecycleHookRuleDto): void => {
    setEditingId(rule.id);
    setEvent(rule.event);
    setKind(rule.kind);
    setMatcher(rule.matcher ?? "*");
    setCommand(rule.command ?? "");
    setArgsText((rule.args ?? []).join(" "));
    setWebhookUrl(rule.webhookUrl ?? "");
    setTimeoutMs(String(rule.timeoutMs ?? 15000));
    setFailClosed(rule.failClosed === true);
    setFormOpen(true);
  };

  const persistHooks = async (
    nextHooks: ReadonlyArray<LifecycleHookRuleDto>,
    successNotice: string,
  ): Promise<boolean> => {
    setSaving(true);
    setErrorMsg(null);
    setStatusMsg(null);
    const res = await saveLifecycleHooksResult(nextHooks, token);
    setSaving(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return false;
    }
    setHooks(res.data);
    setStatusMsg(successNotice);
    return true;
  };

  const handleSaveRule = async (): Promise<void> => {
    const parsedTimeout = Number.parseInt(timeoutMs, 10);
    if (
      !Number.isFinite(parsedTimeout) ||
      parsedTimeout < 500 ||
      parsedTimeout > 60_000
    ) {
      setErrorMsg(t("settings.ext.hooks.invalidTimeoutError"));
      return;
    }
    if (kind === "command" && command.trim().length === 0) {
      setErrorMsg(t("settings.ext.hooks.missingCommandError"));
      return;
    }
    if (kind === "webhook" && webhookUrl.trim().length === 0) {
      setErrorMsg(t("settings.ext.hooks.missingWebhookError"));
      return;
    }
    const existing =
      editingId !== null ? hooks.find((h) => h.id === editingId) : undefined;
    const rule: LifecycleHookRuleDto = {
      id: editingId ?? `hook_${Date.now()}`,
      event,
      enabled: existing?.enabled ?? true,
      matcher: matcher.trim() || "*",
      kind,
      ...(kind === "command"
        ? { command: command.trim(), args: splitArgs(argsText) }
        : { webhookUrl: webhookUrl.trim() }),
      timeoutMs: parsedTimeout,
      failClosed,
    };
    const nextHooks =
      editingId !== null
        ? hooks.map((h) => (h.id === editingId ? rule : h))
        : [...hooks, rule];
    const ok = await persistHooks(
      nextHooks,
      t("settings.extensions.hookSavedNotice"),
    );
    if (ok) {
      setFormOpen(false);
      resetForm();
    }
  };

  const handleToggle = async (rule: LifecycleHookRuleDto): Promise<void> => {
    const next = hooks.map((h) =>
      h.id === rule.id ? { ...h, enabled: !h.enabled } : h,
    );
    await persistHooks(
      next,
      rule.enabled
        ? t("settings.ext.hooks.disabledNotice")
        : t("settings.ext.hooks.enabledNotice"),
    );
  };

  const handleDelete = async (id: string): Promise<void> => {
    const next = hooks.filter((h) => h.id !== id);
    await persistHooks(next, t("settings.ext.hooks.deletedNotice"));
  };

  const handleTestRule = async (rule: LifecycleHookRuleDto): Promise<void> => {
    setTestingId(rule.id);
    setErrorMsg(null);
    setTestOutput(null);
    const res = await testLifecycleHookResult(
      {
        rule,
        event: rule.event,
        ...(workspaceId ? { workspaceId } : {}),
        toolName:
          rule.matcher && rule.matcher !== "*"
            ? rule.matcher.replace(/\*/gu, "")
            : "shell",
      },
      token,
    );
    setTestingId(null);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    setTestOutput({ hookId: rule.id, result: res.data });
  };

  const hookEventOptions = HOOK_EVENTS.map((ev) => ({
    value: ev,
    label: t(`settings.extensions.hookEvents.${ev}`),
  }));

  const canSubmitHook =
    kind === "command"
      ? command.trim().length > 0
      : webhookUrl.trim().length > 0;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-sans text-small font-medium text-foreground">
          {t("settings.extensions.hooksHeading", { count: hooks.length })}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="quiet"
            loading={loading}
            onClick={() => void loadHooks()}
          >
            {t("settings.ext.common.refresh")}
          </Button>
        </div>
      </div>

      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}
      {statusMsg !== null ? (
        <div
          role="status"
          className="rounded-md border border-border bg-secondary/40 px-3 py-2 text-caption text-foreground"
        >
          {statusMsg}
        </div>
      ) : null}

      <div className="flex flex-col gap-2.5 rounded-md border border-border bg-background/80 p-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-event`}>
              {t("settings.ext.hooks.eventLabel")}
            </label>
            <Select
              id={`${uid}-event`}
              value={event}
              options={hookEventOptions}
              onValueChange={(v) => setEvent(v as LifecycleHookEvent)}
            />
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-kind`}>
              {t("settings.ext.hooks.kindLabel")}
            </label>
            <Select
              id={`${uid}-kind`}
              value={kind}
              options={[
                {
                  value: "command",
                  label: t("settings.ext.hooks.kindCommand"),
                },
                {
                  value: "webhook",
                  label: t("settings.ext.hooks.kindWebhook"),
                },
              ]}
              onValueChange={(v) => setKind(v as "command" | "webhook")}
            />
          </div>
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-matcher`}>
              {t("settings.ext.hooks.matcherLabel")}
            </label>
            <Input
              id={`${uid}-matcher`}
              value={matcher}
              placeholder={t("settings.extensions.hookMatcherPlaceholder")}
              onChange={(e) => setMatcher(e.target.value)}
            />
          </div>
        </div>
        {kind === "command" ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-cmd`}>
                {t("settings.ext.hooks.commandLabel")}
              </label>
              <Input
                id={`${uid}-cmd`}
                value={command}
                placeholder={t("settings.extensions.hookCommandPlaceholder")}
                onChange={(e) => setCommand(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1 text-caption text-muted-foreground">
              <label htmlFor={`${uid}-args`}>
                {t("settings.ext.hooks.argsLabel")}
              </label>
              <Input
                id={`${uid}-args`}
                value={argsText}
                placeholder="--check"
                onChange={(e) => setArgsText(e.target.value)}
              />
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-webhook`}>
              {t("settings.ext.hooks.webhookUrlLabel")}
            </label>
            <Input
              id={`${uid}-webhook`}
              value={webhookUrl}
              placeholder="https://hooks.example.com/arbor"
              onChange={(e) => setWebhookUrl(e.target.value)}
            />
          </div>
        )}
        <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-2">
          <div className="flex flex-col gap-1 text-caption text-muted-foreground">
            <label htmlFor={`${uid}-timeout`}>
              {t("settings.ext.hooks.timeoutLabel")}
            </label>
            <Input
              id={`${uid}-timeout`}
              type="number"
              min={500}
              max={60000}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value)}
            />
          </div>
          <Checkbox
            checked={failClosed}
            onCheckedChange={setFailClosed}
            label={t("settings.ext.hooks.failClosedLabel")}
          />
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            loading={saving}
            disabled={!canSubmitHook}
            onClick={() => void handleSaveRule()}
          >
            {editingId
              ? t("settings.ext.hooks.updateHookAction")
              : t("settings.extensions.addHookAction")}
          </Button>
          {editingId || formOpen ? (
            <Button
              variant="quiet"
              onClick={() => {
                setFormOpen(false);
                resetForm();
              }}
            >
              {t("settings.ext.common.cancel")}
            </Button>
          ) : null}
        </div>
      </div>

      {hooks.length === 0 && !loading ? (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">
          {t("settings.ext.hooks.emptyHint")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {hooks.map((h) => (
            <div
              key={h.id}
              className="flex flex-col gap-2 rounded-md border border-border bg-background/60 p-3"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={h.enabled ? "leaf" : "muted"}>
                      {h.enabled
                        ? t("settings.ext.common.enabled")
                        : t("settings.ext.common.disabled")}
                    </Badge>
                    <span className="font-sans text-small font-medium text-foreground">
                      {t(`settings.extensions.hookEvents.${h.event}`)}
                    </span>
                    <span className="rounded bg-secondary/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {h.matcher ?? "*"}
                    </span>
                    <Badge tone="muted">{h.kind}</Badge>
                    {h.failClosed ? (
                      <Badge tone="attention">failClosed</Badge>
                    ) : null}
                  </div>
                  <div className="break-all font-mono text-caption text-muted-foreground">
                    {h.kind === "webhook"
                      ? h.webhookUrl
                      : [h.command ?? "", ...(h.args ?? [])].join(" ").trim()}
                    {h.timeoutMs ? ` (${h.timeoutMs}ms)` : ""}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    variant="quiet"
                    disabled={saving}
                    onClick={() => void handleToggle(h)}
                  >
                    {h.enabled
                      ? t("settings.ext.common.disable")
                      : t("settings.ext.common.enable")}
                  </Button>
                  <Button
                    variant="secondary"
                    loading={testingId === h.id}
                    onClick={() => void handleTestRule(h)}
                  >
                    {t("settings.ext.common.test")}
                  </Button>
                  <Button variant="quiet" onClick={() => openEdit(h)}>
                    {t("settings.ext.common.edit")}
                  </Button>
                  <Button
                    variant="quiet"
                    disabled={saving}
                    onClick={() => void handleDelete(h.id)}
                  >
                    {t("settings.ext.common.delete")}
                  </Button>
                </div>
              </div>

              {testOutput !== null && testOutput.hookId === h.id ? (
                <div className="rounded bg-secondary/30 px-2.5 py-1.5 font-mono text-caption text-foreground">
                  {testOutput.result.allowed
                    ? t("settings.ext.hooks.testAllowed")
                    : t("settings.ext.hooks.testBlocked", {
                        reason: testOutput.result.feedbackToModel ?? "",
                      })}
                  {testOutput.result.records[0]?.stderr ? (
                    <div className="mt-1 text-destructive">
                      {testOutput.result.records[0].stderr}
                    </div>
                  ) : null}
                  {testOutput.result.records[0]?.stdout ? (
                    <div className="mt-1 text-muted-foreground">
                      {testOutput.result.records[0].stdout.slice(0, 300)}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
