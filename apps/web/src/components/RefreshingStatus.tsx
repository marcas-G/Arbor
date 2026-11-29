import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useI18n } from "../i18n/I18nProvider.js";

/** Announces server refetches while cached data remains available. */
export function RefreshingStatus() {
  const { t } = useI18n();
  const fetching = useIsFetching();
  const queryClient = useQueryClient();
  const refreshingCachedData =
    fetching > 0 &&
    queryClient
      .getQueryCache()
      .getAll()
      .some(
        (query) =>
          query.state.data !== undefined &&
          query.state.fetchStatus === "fetching",
      );
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!refreshingCachedData) {
      setShow(false);
      return;
    }
    const timer = setTimeout(() => setShow(true), 250);
    return () => clearTimeout(timer);
  }, [refreshingCachedData]);
  if (!refreshingCachedData || !show) {
    return null;
  }
  return (
    <span
      className={"text-muted-foreground text-caption whitespace-nowrap"}
      role="status"
      aria-live="polite"
    >
      {t("shell.refreshing.updating")}
    </span>
  );
}
