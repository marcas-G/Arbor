import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  isSafeServiceEndpoint,
  type NotificationSettingsDto,
  type UpsertNotificationSettingsInput,
} from "@arbor/api-contracts";

const DEFAULT_SETTINGS = (): NotificationSettingsDto => ({
  browserNotificationsEnabled: false,
  tabBadgeEnabled: true,
  soundEnabled: false,
  webhookEvents: ["ActionRequired", "VerificationReady"],
  updatedAt: new Date(0).toISOString(),
});

const atomicWritePrivateJson = (filePath: string, payload: unknown): void => {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileSync(tempPath, content, { mode: 0o600, encoding: "utf8" });
  const fd = openSync(tempPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tempPath, filePath);
};

export interface NotificationSettingsStore {
  readonly read: () => NotificationSettingsDto;
  readonly update: (
    input: UpsertNotificationSettingsInput,
  ) => NotificationSettingsDto;
  readonly dispatchWebhook: (event: {
    readonly kind: "ActionRequired" | "VerificationReady";
    readonly workspaceId: string;
    readonly title: string;
    readonly summary: string;
    readonly overrideUrl?: string;
    readonly force?: boolean;
  }) => Promise<{
    readonly sent: boolean;
    readonly status?: number;
    readonly error?: string;
  }>;
}

export const makeNotificationSettingsStore = (
  dataDir: string,
  fetchImpl: typeof fetch = fetch,
): NotificationSettingsStore => {
  const filePath = join(dataDir, "notification-settings.json");

  const read = (): NotificationSettingsDto => {
    if (!existsSync(filePath)) return DEFAULT_SETTINGS();
    try {
      const raw = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as Partial<NotificationSettingsDto>;
      return {
        browserNotificationsEnabled: raw.browserNotificationsEnabled === true,
        tabBadgeEnabled: raw.tabBadgeEnabled !== false,
        soundEnabled: raw.soundEnabled === true,
        ...(typeof raw.webhookUrl === "string" &&
        raw.webhookUrl.trim().length > 0
          ? { webhookUrl: raw.webhookUrl.trim() }
          : {}),
        webhookEvents: Array.isArray(raw.webhookEvents)
          ? raw.webhookEvents.filter(
              (ev): ev is "ActionRequired" | "VerificationReady" =>
                ev === "ActionRequired" || ev === "VerificationReady",
            )
          : ["ActionRequired", "VerificationReady"],
        updatedAt:
          typeof raw.updatedAt === "string"
            ? raw.updatedAt
            : new Date().toISOString(),
      };
    } catch {
      return DEFAULT_SETTINGS();
    }
  };

  const update = (
    input: UpsertNotificationSettingsInput,
  ): NotificationSettingsDto => {
    const cleanedUrl =
      typeof input.webhookUrl === "string" ? input.webhookUrl.trim() : "";
    if (cleanedUrl.length > 0 && !isSafeServiceEndpoint(cleanedUrl)) {
      throw new Error(
        "Notification webhookUrl must be a valid https:// URL (or http://localhost)",
      );
    }
    const next: NotificationSettingsDto = {
      browserNotificationsEnabled: input.browserNotificationsEnabled,
      tabBadgeEnabled: input.tabBadgeEnabled,
      soundEnabled: input.soundEnabled,
      ...(cleanedUrl.length > 0 ? { webhookUrl: cleanedUrl } : {}),
      webhookEvents: [...new Set(input.webhookEvents)],
      updatedAt: new Date().toISOString(),
    };
    atomicWritePrivateJson(filePath, next);
    return next;
  };

  const dispatchWebhook = async (event: {
    readonly kind: "ActionRequired" | "VerificationReady";
    readonly workspaceId: string;
    readonly title: string;
    readonly summary: string;
    readonly overrideUrl?: string;
    readonly force?: boolean;
  }): Promise<{
    readonly sent: boolean;
    readonly status?: number;
    readonly error?: string;
  }> => {
    const current = read();
    const targetUrl =
      typeof event.overrideUrl === "string" &&
      event.overrideUrl.trim().length > 0
        ? event.overrideUrl.trim()
        : current.webhookUrl;
    if (targetUrl === undefined) {
      return { sent: false, error: "Webhook URL is not configured" };
    }
    if (!isSafeServiceEndpoint(targetUrl)) {
      return {
        sent: false,
        error: "Webhook URL must be a valid https:// URL (or http://localhost)",
      };
    }
    if (event.force !== true && !current.webhookEvents.includes(event.kind)) {
      return { sent: false };
    }
    try {
      const res = await fetchImpl(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: "arbor",
          event: event.kind,
          workspaceId: event.workspaceId,
          title: event.title,
          summary: event.summary,
          occurredAt: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      return {
        sent: res.ok,
        status: res.status,
        ...(!res.ok ? { error: `HTTP ${res.status}` } : {}),
      };
    } catch (error) {
      const isTimeout =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      return {
        sent: false,
        error: isTimeout
          ? "Webhook request timed out"
          : "Webhook delivery failed (network error)",
      };
    }
  };

  return { read, update, dispatchWebhook };
};
