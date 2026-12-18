import type { NotificationSettingsDto } from "@arbor/api-contracts";
import { useEffect, useId, useState } from "react";
import {
  fetchNotificationSettings,
  saveNotificationSettingsResult,
  testNotificationWebhookResult,
} from "../../api/workspaceInteractions.js";
import { Button } from "../../components/Button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import {
  publishNotificationPreferences,
  readNotificationPreferences,
} from "../../conversation/notificationPreferences.js";
import { useI18n } from "../../i18n/I18nProvider.js";

type WebhookEventKind = "ActionRequired" | "VerificationReady";

const DEFAULT_WEBHOOK_EVENTS: ReadonlyArray<WebhookEventKind> = [
  "ActionRequired",
  "VerificationReady",
];

const normalizeWebhookEvents = (
  raw: unknown,
): ReadonlyArray<WebhookEventKind> => {
  if (!Array.isArray(raw)) return DEFAULT_WEBHOOK_EVENTS;
  return raw.filter(
    (e): e is WebhookEventKind =>
      e === "ActionRequired" || e === "VerificationReady",
  );
};

export function NotificationSettingsPanel({
  token,
}: {
  readonly token?: string | null;
}) {
  const { t } = useI18n();
  const webhookId = useId();
  const initialPrefs = readNotificationPreferences();
  const [browserEnabled, setBrowserEnabled] = useState(
    initialPrefs.browserNotificationsEnabled,
  );
  const [tabBadgeEnabled, setTabBadgeEnabled] = useState(
    initialPrefs.tabBadgeEnabled,
  );
  const [soundEnabled, setSoundEnabled] = useState(initialPrefs.soundEnabled);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookEvents, setWebhookEvents] = useState<
    ReadonlyArray<WebhookEventKind>
  >(["ActionRequired", "VerificationReady"]);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    void fetchNotificationSettings(token, controller.signal)
      .then((dto: NotificationSettingsDto | null) => {
        if (dto === null) return;
        setBrowserEnabled(dto.browserNotificationsEnabled);
        setTabBadgeEnabled(dto.tabBadgeEnabled);
        setSoundEnabled(dto.soundEnabled);
        setWebhookUrl(dto.webhookUrl ?? "");
        setWebhookEvents(normalizeWebhookEvents(dto.webhookEvents));
        publishNotificationPreferences(dto);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [token]);

  const persistSettings = async (next: {
    readonly browserNotificationsEnabled: boolean;
    readonly tabBadgeEnabled: boolean;
    readonly soundEnabled: boolean;
    readonly webhookUrl: string;
    readonly webhookEvents: ReadonlyArray<WebhookEventKind>;
  }): Promise<void> => {
    const prevPrefs = {
      browserNotificationsEnabled: browserEnabled,
      tabBadgeEnabled,
      soundEnabled,
    };
    setSaving(true);
    setFeedback(null);
    setErrorMsg(null);
    setBrowserEnabled(next.browserNotificationsEnabled);
    setTabBadgeEnabled(next.tabBadgeEnabled);
    setSoundEnabled(next.soundEnabled);
    setWebhookUrl(next.webhookUrl);
    setWebhookEvents(next.webhookEvents);
    publishNotificationPreferences(next);

    const res = await saveNotificationSettingsResult(
      {
        browserNotificationsEnabled: next.browserNotificationsEnabled,
        tabBadgeEnabled: next.tabBadgeEnabled,
        soundEnabled: next.soundEnabled,
        webhookUrl:
          next.webhookUrl.trim().length > 0 ? next.webhookUrl.trim() : null,
        webhookEvents: [...next.webhookEvents],
      },
      token,
    );
    setSaving(false);
    if (!res.ok) {
      setBrowserEnabled(prevPrefs.browserNotificationsEnabled);
      setTabBadgeEnabled(prevPrefs.tabBadgeEnabled);
      setSoundEnabled(prevPrefs.soundEnabled);
      publishNotificationPreferences(prevPrefs);
      setErrorMsg(
        res.code === "notifications/invalid-webhook-url"
          ? t("settings.notifications.invalidWebhookNotice")
          : res.error,
      );
      return;
    }
    setBrowserEnabled(res.data.browserNotificationsEnabled);
    setTabBadgeEnabled(res.data.tabBadgeEnabled);
    setSoundEnabled(res.data.soundEnabled);
    setWebhookUrl(res.data.webhookUrl ?? "");
    setWebhookEvents(normalizeWebhookEvents(res.data.webhookEvents));
    publishNotificationPreferences(res.data);
    setFeedback(t("settings.notifications.savedNotice"));
  };

  const requestPermissionAndToggle = async (
    checked: boolean,
  ): Promise<void> => {
    if (checked && typeof window !== "undefined") {
      if (!("Notification" in window)) {
        setErrorMsg(t("settings.ext.notifications.browserUnsupported"));
        return;
      }
      if (window.Notification.permission === "default") {
        try {
          await window.Notification.requestPermission();
        } catch {
          // ignore
        }
      }
      if (window.Notification.permission === "denied") {
        setErrorMsg(t("settings.ext.notifications.browserDenied"));
        return;
      }
    }
    void persistSettings({
      browserNotificationsEnabled: checked,
      tabBadgeEnabled,
      soundEnabled,
      webhookUrl,
      webhookEvents,
    });
  };

  const toggleWebhookEvent = (ev: WebhookEventKind, checked: boolean): void => {
    const next = checked
      ? Array.from(new Set([...webhookEvents, ev]))
      : webhookEvents.filter((item) => item !== ev);
    void persistSettings({
      browserNotificationsEnabled: browserEnabled,
      tabBadgeEnabled,
      soundEnabled,
      webhookUrl,
      webhookEvents: next,
    });
  };

  const handleTestWebhook = async (): Promise<void> => {
    setTesting(true);
    setFeedback(null);
    setErrorMsg(null);
    const res = await testNotificationWebhookResult(webhookUrl, token);
    setTesting(false);
    if (!res.ok) {
      setErrorMsg(res.error);
      return;
    }
    if (res.sent) {
      setFeedback(
        t("settings.ext.notifications.testWebhookSuccess", {
          status: res.status ?? 200,
        }),
      );
    } else {
      setErrorMsg(
        res.error ?? t("settings.ext.notifications.testWebhookFailed"),
      );
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between px-0.5">
        <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
          {t("settings.notifications.title")}
        </h3>
        {feedback !== null ? (
          <span role="status" className="text-caption text-primary">
            {feedback}
          </span>
        ) : null}
      </div>
      {errorMsg !== null ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-caption text-destructive"
        >
          {errorMsg}
        </div>
      ) : null}
      <div className="divide-y divide-border/55 rounded-lg border border-solid border-border/65 bg-card">
        <div className="flex flex-col gap-2 px-4 py-3.5">
          <Checkbox
            disabled={saving}
            checked={tabBadgeEnabled}
            onCheckedChange={(checked) => {
              void persistSettings({
                browserNotificationsEnabled: browserEnabled,
                tabBadgeEnabled: checked,
                soundEnabled,
                webhookUrl,
                webhookEvents,
              });
            }}
            label={t("settings.notifications.tabBadgeLabel")}
          />
          <Checkbox
            disabled={saving}
            checked={browserEnabled}
            onCheckedChange={(checked) =>
              void requestPermissionAndToggle(checked)
            }
            label={t("settings.notifications.browserLabel")}
          />
          <Checkbox
            disabled={saving}
            checked={soundEnabled}
            onCheckedChange={(checked) => {
              void persistSettings({
                browserNotificationsEnabled: browserEnabled,
                tabBadgeEnabled,
                soundEnabled: checked,
                webhookUrl,
                webhookEvents,
              });
            }}
            label={t("settings.notifications.soundLabel")}
          />
        </div>

        <div className="flex flex-col gap-2.5 px-4 py-3.5">
          <label
            htmlFor={webhookId}
            className="font-sans text-caption font-medium text-muted-foreground"
          >
            {t("settings.notifications.webhookLabel")}
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={webhookId}
              type="url"
              disabled={saving}
              placeholder="https://hooks.example.com/..."
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              className="min-w-52 flex-1"
            />
            <Button
              type="button"
              variant="secondary"
              loading={testing}
              disabled={saving || webhookUrl.trim().length === 0}
              onClick={() => void handleTestWebhook()}
            >
              {t("settings.ext.notifications.testWebhookAction")}
            </Button>
            <Button
              type="button"
              variant="primary"
              loading={saving}
              onClick={() =>
                void persistSettings({
                  browserNotificationsEnabled: browserEnabled,
                  tabBadgeEnabled,
                  soundEnabled,
                  webhookUrl,
                  webhookEvents,
                })
              }
            >
              {t("settings.notifications.saveAction")}
            </Button>
          </div>
          <div className="flex flex-wrap gap-4 pt-1">
            <Checkbox
              disabled={saving}
              checked={webhookEvents.includes("ActionRequired")}
              onCheckedChange={(checked) =>
                toggleWebhookEvent("ActionRequired", checked)
              }
              label={t("settings.ext.notifications.eventActionRequired")}
            />
            <Checkbox
              disabled={saving}
              checked={webhookEvents.includes("VerificationReady")}
              onCheckedChange={(checked) =>
                toggleWebhookEvent("VerificationReady", checked)
              }
              label={t("settings.ext.notifications.eventVerificationReady")}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
