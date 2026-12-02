import type { NotificationSettingsDto } from "@arbor/api-contracts";
import { useEffect, useState } from "react";
import {
  fetchNotificationSettings,
  saveNotificationSettings,
} from "../../api/workspaceInteractions.js";
import { Button } from "../../components/Button.js";
import { Card } from "../../components/Card.js";

export function NotificationSettingsPanel({
  token,
}: {
  readonly token?: string | null;
}) {
  const [settings, setSettings] = useState<NotificationSettingsDto | null>(
    null,
  );
  const [browserEnabled, setBrowserEnabled] = useState(false);
  const [tabBadgeEnabled, setTabBadgeEnabled] = useState(true);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchNotificationSettings(token, controller.signal).then((dto) => {
      if (dto === null) return;
      setSettings(dto);
      setBrowserEnabled(dto.browserNotificationsEnabled);
      setTabBadgeEnabled(dto.tabBadgeEnabled);
      setSoundEnabled(dto.soundEnabled);
      setWebhookUrl(dto.webhookUrl ?? "");
    });
    return () => controller.abort();
  }, [token]);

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
  };

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await saveNotificationSettings(
        {
          browserNotificationsEnabled: browserEnabled,
          tabBadgeEnabled,
          soundEnabled,
          webhookUrl: webhookUrl.trim().length > 0 ? webhookUrl.trim() : null,
          webhookEvents: settings?.webhookEvents ?? [
            "ActionRequired",
            "VerificationReady",
          ],
        },
        token,
      );
      if (saved !== null) {
        setSettings(saved);
        setFeedback("通知偏好已保存 / Notification settings saved.");
      } else {
        setFeedback(
          "保存失败，请检查 Webhook URL（需 https:// 或 localhost）。",
        );
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title="通知与阻塞提醒 / Notifications & Alerts">
      <div className="flex flex-col gap-2.5 text-caption">
        <label className="flex min-h-6 cursor-pointer items-center gap-2 text-foreground">
          <input
            type="checkbox"
            checked={tabBadgeEnabled}
            onChange={(e) => setTabBadgeEnabled(e.target.checked)}
          />
          <span>标签页标题未读角标 / Tab title unread badge</span>
        </label>
        <label className="flex min-h-6 cursor-pointer items-center gap-2 text-foreground">
          <input
            type="checkbox"
            checked={browserEnabled}
            onChange={(e) => void requestPermissionAndToggle(e.target.checked)}
          />
          <span>
            浏览器桌面通知（阻塞审批或验证完成时提醒）/ Browser desktop
            notifications
          </span>
        </label>
        <label className="flex min-h-6 cursor-pointer items-center gap-2 text-foreground">
          <input
            type="checkbox"
            checked={soundEnabled}
            onChange={(e) => setSoundEnabled(e.target.checked)}
          />
          <span>提示音 / Sound alert</span>
        </label>
        <label className="flex flex-col gap-1 text-foreground">
          <span>
            可选外部 Webhook URL（默认关闭、零后台遥测）/ Optional Webhook URL
          </span>
          <input
            type="url"
            placeholder="https://hooks.example.com/..."
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            className="rounded border border-solid border-border bg-card px-2.5 py-1.5 text-caption text-foreground"
          />
        </label>
        <div className="flex items-center gap-3">
          <Button
            type="button"
            variant="primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : "保存通知设置 / Save"}
          </Button>
          {feedback !== null ? (
            <span className="text-muted-foreground">{feedback}</span>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
