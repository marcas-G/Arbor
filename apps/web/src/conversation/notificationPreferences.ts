import type { NotificationSettingsDto } from "@arbor/api-contracts";
import { useSyncExternalStore } from "react";

export interface NotificationPreferencesSnapshot {
  readonly tabBadgeEnabled: boolean;
  readonly browserNotificationsEnabled: boolean;
  readonly soundEnabled: boolean;
}

const STORAGE_KEY = "arbor.notification-prefs.v1";

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferencesSnapshot =
  {
    tabBadgeEnabled: true,
    browserNotificationsEnabled: false,
    soundEnabled: false,
  };

const listeners = new Set<() => void>();
let cachedSnapshot: NotificationPreferencesSnapshot =
  DEFAULT_NOTIFICATION_PREFERENCES;
let lastStorageRaw: string | null | undefined;

function snapshotEquals(
  a: NotificationPreferencesSnapshot,
  b: NotificationPreferencesSnapshot,
): boolean {
  return (
    a.tabBadgeEnabled === b.tabBadgeEnabled &&
    a.browserNotificationsEnabled === b.browserNotificationsEnabled &&
    a.soundEnabled === b.soundEnabled
  );
}

function readFromStorage(): NotificationPreferencesSnapshot {
  if (typeof window === "undefined") {
    return cachedSnapshot;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === lastStorageRaw) {
      return cachedSnapshot;
    }
    lastStorageRaw = raw;
    if (raw === null) {
      cachedSnapshot = DEFAULT_NOTIFICATION_PREFERENCES;
      return cachedSnapshot;
    }
    const parsed = JSON.parse(raw) as Partial<NotificationPreferencesSnapshot>;
    const next: NotificationPreferencesSnapshot = {
      tabBadgeEnabled: parsed.tabBadgeEnabled !== false,
      browserNotificationsEnabled: parsed.browserNotificationsEnabled === true,
      soundEnabled: parsed.soundEnabled === true,
    };
    if (!snapshotEquals(cachedSnapshot, next)) {
      cachedSnapshot = next;
    }
    return cachedSnapshot;
  } catch {
    return cachedSnapshot;
  }
}

export function readNotificationPreferences(): NotificationPreferencesSnapshot {
  return readFromStorage();
}

export function publishNotificationPreferences(
  next:
    | NotificationPreferencesSnapshot
    | Pick<
        NotificationSettingsDto,
        "tabBadgeEnabled" | "browserNotificationsEnabled" | "soundEnabled"
      >,
): void {
  const normalized: NotificationPreferencesSnapshot = {
    tabBadgeEnabled: next.tabBadgeEnabled !== false,
    browserNotificationsEnabled: next.browserNotificationsEnabled === true,
    soundEnabled: next.soundEnabled === true,
  };
  const changed = !snapshotEquals(cachedSnapshot, normalized);
  if (changed) {
    cachedSnapshot = normalized;
  }
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(normalized);
      lastStorageRaw = serialized;
      window.localStorage.setItem(STORAGE_KEY, serialized);
    } catch {
      // Ignore storage access errors
    }
  }
  if (changed) {
    for (const listener of listeners) {
      listener();
    }
  }
}

export function subscribeNotificationPreferences(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNotificationPreferences(): NotificationPreferencesSnapshot {
  return useSyncExternalStore(
    subscribeNotificationPreferences,
    readNotificationPreferences,
    () => DEFAULT_NOTIFICATION_PREFERENCES,
  );
}
