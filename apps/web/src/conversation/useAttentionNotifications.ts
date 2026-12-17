import { useEffect, useRef } from "react";
import { formatMessage } from "../i18n/I18nProvider.js";
import { enMessages } from "../i18n/locales/en/index.js";
import { zhCNMessages } from "../i18n/locales/zh-CN/index.js";

/**
 * Batch 1 (Issue 211): Zero-telemetry client attention notifications.
 * Updates document title unread badge and dispatches opt-in browser
 * `Notification API` alerts when pending ActionRequired count rises.
 */
const playAttentionChime = (): void => {
  if (typeof window === "undefined") return;
  const webkitCtor = Reflect.get(window, "webkitAudioContext");
  const AudioCtx =
    typeof window.AudioContext === "function"
      ? window.AudioContext
      : typeof webkitCtor === "function"
        ? (webkitCtor as typeof AudioContext)
        : undefined;
  if (AudioCtx === undefined) return;
  try {
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.12);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch {
    // Ignore audio errors in restricted/headless contexts
  }
};

export function useAttentionNotifications(options: {
  readonly pendingCount: number;
  readonly tabBadgeEnabled?: boolean;
  readonly browserNotificationsEnabled?: boolean;
  readonly soundEnabled?: boolean;
  readonly latestSummary?: string;
}): void {
  const prevCountRef = useRef<number>(options.pendingCount);
  const baseTitleRef = useRef<string>(
    typeof document !== "undefined"
      ? document.title.replace(/^\(\d+\)\s+/u, "")
      : "Arbor",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const base = baseTitleRef.current || "Arbor";
    if (options.tabBadgeEnabled !== false && options.pendingCount > 0) {
      document.title = `(${options.pendingCount}) ${base}`;
    } else {
      document.title = base;
    }
  }, [options.pendingCount, options.tabBadgeEnabled]);

  useEffect(() => {
    const previous = prevCountRef.current;
    prevCountRef.current = options.pendingCount;
    if (options.pendingCount <= previous) {
      return;
    }
    if (options.soundEnabled === true) {
      playAttentionChime();
    }
    if (
      options.browserNotificationsEnabled !== true ||
      typeof window === "undefined" ||
      !("Notification" in window) ||
      window.Notification.permission !== "granted"
    ) {
      return;
    }
    try {
      const dict =
        typeof document !== "undefined" &&
        document.documentElement.lang.startsWith("en")
          ? enMessages
          : zhCNMessages;
      new window.Notification(formatMessage(dict, "studio.notificationTitle"), {
        body:
          options.latestSummary ??
          formatMessage(dict, "studio.notificationPendingBody", {
            count: options.pendingCount,
          }),
      });
    } catch {
      // Ignore Notification constructor errors in restricted browser contexts
    }
  }, [
    options.pendingCount,
    options.browserNotificationsEnabled,
    options.soundEnabled,
    options.latestSummary,
  ]);
}
