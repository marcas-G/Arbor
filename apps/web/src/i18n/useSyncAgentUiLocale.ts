import { useEffect, useRef } from "react";
import { updateAgentPreferences } from "../api/agentPreferences.js";
import type { Locale } from "./types.js";

/**
 * Best-effort, deduplicated sync of the active UI locale to the daemon's
 * agent-preferences store whenever an authenticated session is active.
 */
export function useSyncAgentUiLocale(
  locale: Locale,
  token: string | null,
): void {
  const lastSyncedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (token === null) {
      lastSyncedKeyRef.current = null;
      return;
    }

    const syncKey = `${token}:${locale}`;
    if (lastSyncedKeyRef.current === syncKey) {
      return;
    }

    lastSyncedKeyRef.current = syncKey;
    void updateAgentPreferences({ uiLocale: locale }, token).catch(
      () => undefined,
    );
  }, [locale, token]);
}
