import type { ViewResponseMap } from "@arbor/api-contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

function selectPassiveCachedView<K extends keyof ViewResponseMap>(
  queryClient: QueryClient,
  view: K,
  projectId: string | null,
): ViewResponseMap[K] | undefined {
  if (projectId === null) {
    return undefined;
  }
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ["view", view, { projectId }],
    exact: false,
  });
  let latest: ViewResponseMap[K] | undefined;
  let latestUpdatedAt = -1;
  for (const query of queries) {
    const data = query.state.data as ViewResponseMap[K] | undefined;
    if (data !== undefined && query.state.dataUpdatedAt >= latestUpdatedAt) {
      latestUpdatedAt = query.state.dataUpdatedAt;
      latest = data;
    }
  }
  return latest;
}

export function usePassiveCachedView<K extends keyof ViewResponseMap>(
  view: K,
  projectId: string | null,
): ViewResponseMap[K] | undefined {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (projectId === null) {
        return () => undefined;
      }
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (
          key[0] === "view" &&
          key[1] === view &&
          typeof key[2] === "object" &&
          key[2] !== null &&
          (key[2] as { readonly projectId?: unknown }).projectId === projectId
        ) {
          onStoreChange();
        }
      });
    },
    [queryClient, view, projectId],
  );
  const getSnapshot = useCallback(
    () => selectPassiveCachedView(queryClient, view, projectId),
    [queryClient, view, projectId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
