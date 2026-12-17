import type { NotificationSettingsDto } from "@arbor/api-contracts";
import { useEffect, useId, useState } from "react";
import {
  fetchNotificationSettings,
  saveNotificationSettings,
} from "../../api/workspaceInteractions.js";
import { Button } from "../../components/Button.js";
import { Checkbox } from "../../components/ui/checkbox.js";
import { Input } from "../../components/ui/input.js";
import {
  publishNotificationPreferences,
  readNotificationPreferences,
} from "../../conversation/notificationPreferences.js";
import { useI18n } from "../../i18n/I18nProvider.js";

export function NotificationSettingsPanel({
  token,
}: {
  readonly token?: string | null;
}) {
  const { t } = useI18n();
  const webhookId = useId();
  const initialPrefs = readNotificationPreferences();
  const [settings, setSettings] = useState<NotificationSettingsDto | null>(
    null,
  );
  const [browserEnabled, setBrowserEnabled] = useState(
    initialPrefs.browserNotificationsEnabled,
  );
  const [tabBadgeEnabled, setTabBadgeEnabled] = useState(
    initialPrefs.tabBadgeEnabled,
  );
  const [soundEnabled, setSoundEnabled] = useState(initialPrefs.soundEnabled);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchNotificationSettings(token, controller.signal)
      .then((dto) => {
        if (dto === null) return;
        setSettings(dto);
        setBrowserEnabled(dto.browserNotificationsEnabled);
        setTabBadgeEnabled(dto.tabBadgeEnabled);
        setSoundEnabled(dto.soundEnabled);
        setWebhookUrl(dto.webhookUrl ?? "");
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
  }): Promise<void> => {
    setSaving(true);
    setFeedback(null);
    publishNotificationPreferences(next);
    try {
      const saved = await saveNotificationSettings(
        {
          browserNotificationsEnabled: next.browserNotificationsEnabled,
          tabBadgeEnabled: next.tabBadgeEnabled,
          soundEnabled: next.soundEnabled,
          webhookUrl:
            next.webhookUrl.trim().length > 0 ? next.webhookUrl.trim() : null,
          webhookEvents: settings?.webhookEvents ?? [
            "ActionRequired",
            "VerificationReady",
          ],
        },
        token,
      );
      if (saved !== null) {
        setSettings(saved);
        setBrowserEnabled(saved.browserNotificationsEnabled);
        setTabBadgeEnabled(saved.tabBadgeEnabled);
        setSoundEnabled(saved.soundEnabled);
        setWebhookUrl(saved.webhookUrl ?? "");
        publishNotificationPreferences(saved);
        setFeedback(t("settings.notifications.savedNotice"));
      } else {
        setFeedback(t("settings.notifications.invalidWebhookNotice"));
      }
    } catch {
      setFeedback(t("settings.notifications.saveFailedNotice"));
    } finally {
      setSaving(false);
    }
  };

  const requestPermissionAndToggle = async (
    checked: boolean,
  ): Promise<void> => {
    if (
      checked &&
      typeof window !== "undefined" &&
      "Notification" in window &&
      window.Notification.permission === "default"
    ) {
      try {
        await window.Notification.requestPermission();
      } catch {
        // Ignore denied prompt
      }
    }
    setBrowserEnabled(checked);
    void persistSettings({
      browserNotificationsEnabled: checked,
      tabBadgeEnabled,
      soundEnabled,
      webhookUrl,
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between px-0.5">
        <h3 className="m-0 font-sans text-caption font-semibold text-muted-foreground">
          {t("settings.notifications.title")}
        </h3>
        {feedback !== null ? (
          <span role="status" className="text-caption text-muted-foreground">
            {feedback}
          </span>
        ) : null}
      </div>
      <div className="divide-y divide-border/55 rounded-lg border border-solid border-border/65 bg-card">
        <div className="flex flex-col gap-2 px-4 py-3.5">
          <Checkbox
            checked={tabBadgeEnabled}
            onCheckedChange={(checked) => {
              setTabBadgeEnabled(checked);
              void persistSettings({
                browserNotificationsEnabled: browserEnabled,
                tabBadgeEnabled: checked,
                soundEnabled,
                webhookUrl,
              });
            }}
            label={t("settings.notifications.tabBadgeLabel")}
          />
          <Checkbox
            checked={browserEnabled}
            onCheckedChange={(checked) =>
              void requestPermissionAndToggle(checked)
            }
            label={t("settings.notifications.browserLabel")}
          />
          <Checkbox
            checked={soundEnabled}
            onCheckedChange={(checked) => {
              setSoundEnabled(checked);
              void persistSettings({
                browserNotificationsEnabled: browserEnabled,
                tabBadgeEnabled,
                soundEnabled: checked,
                webhookUrl,
              });
            }}
            label={t("settings.notifications.soundLabel")}
          />
        </div>

        <div className="flex flex-col gap-1.5 px-4 py-3.5">
          <label
            htmlFor={webhookId}
            className="font-sans text-caption font-medium text-muted-foreground"
          >
            {t("settings.notifications.webhookLabel")}
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={webhookId}
              type="url"
              placeholder="https://hooks.example.com/..."
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              className="flex-1"
            />
            <Button
              type="button"
              variant="secondary"
              loading={saving}
              onClick={() =>
                void persistSettings({
                  browserNotificationsEnabled: browserEnabled,
                  tabBadgeEnabled,
                  soundEnabled,
                  webhookUrl,
                })
              }
            >
              {t("settings.notifications.saveAction")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
