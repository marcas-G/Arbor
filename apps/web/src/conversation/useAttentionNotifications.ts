import { useEffect, useRef } from "react";

/**
 * Batch 1 (Issue 211): Zero-telemetry client attention notifications.
 * Updates document title unread badge and dispatches opt-in browser
 * `Notification API` alerts when pending ActionRequired count rises.
 */
export function useAttentionNotifications(options: {
  readonly pendingCount: number;
  readonly tabBadgeEnabled?: boolean;
  readonly browserNotificationsEnabled?: boolean;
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
    if (
      options.browserNotificationsEnabled !== true ||
      options.pendingCount <= previous ||
      typeof window === "undefined" ||
      !("Notification" in window) ||
      window.Notification.permission !== "granted"
    ) {
      return;
    }
    try {
      const isEn =
        typeof document !== "undefined" &&
        document.documentElement.lang.startsWith("en");
      new window.Notification(
        isEn ? "Arbor Action Required" : "Arbor 待处理提醒",
        {
          body:
            options.latestSummary ??
            (isEn
              ? `${options.pendingCount} item(s) waiting for approval or acceptance.`
              : `当前有 ${options.pendingCount} 项待审批或待验收事项。`),
        },
      );
    } catch {
      // Ignore Notification constructor errors in restricted browser contexts
    }
  }, [
    options.pendingCount,
    options.browserNotificationsEnabled,
    options.latestSummary,
  ]);
}
