import type {
  InboxViewRes,
  ViewResponseMap,
  WorkspaceDetailRes,
} from "@arbor/api-contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { parseGovernanceEntryKey } from "../queue/governance-target.js";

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

export interface PassivePendingProposalEntry {
  readonly workspaceId: string;
  readonly entryKey: string;
  readonly proposalId: string;
}

export interface PassivePendingProposalsSnapshot {
  readonly entries: ReadonlyArray<PassivePendingProposalEntry>;
  readonly countByWorkspace: ReadonlyMap<string, number>;
  readonly totalCount: number;
}

const EMPTY_PENDING_PROPOSALS: PassivePendingProposalsSnapshot = {
  entries: [],
  countByWorkspace: new Map(),
  totalCount: 0,
};

function selectPassiveCachedWorkspaceView<
  T extends InboxViewRes | WorkspaceDetailRes,
>(
  queryClient: QueryClient,
  view: "inbox-view" | "workspace-detail",
  workspaceId: string,
): T | undefined {
  const queries = queryClient.getQueryCache().findAll({
    queryKey: ["view", view, { workspaceId }],
    exact: false,
  });
  let latest: T | undefined;
  let latestUpdatedAt = -1;
  for (const query of queries) {
    const data = query.state.data as T | undefined;
    if (data !== undefined && query.state.dataUpdatedAt >= latestUpdatedAt) {
      latestUpdatedAt = query.state.dataUpdatedAt;
      latest = data;
    }
  }
  return latest;
}

function buildPendingProposalsSnapshot(
  queryClient: QueryClient,
  workspaceIds: ReadonlyArray<string>,
): {
  readonly signature: string;
  readonly snapshot: PassivePendingProposalsSnapshot;
} {
  if (workspaceIds.length === 0) {
    return { signature: "", snapshot: EMPTY_PENDING_PROPOSALS };
  }
  const entries: PassivePendingProposalEntry[] = [];
  const countByWorkspace = new Map<string, number>();
  const seenKeys = new Set<string>();
  const sigParts: string[] = [];

  for (const workspaceId of workspaceIds) {
    const inbox = selectPassiveCachedWorkspaceView<InboxViewRes>(
      queryClient,
      "inbox-view",
      workspaceId,
    );
    const unconsumed = Array.isArray(inbox?.unconsumed) ? inbox.unconsumed : [];
    for (const item of unconsumed) {
      const target = parseGovernanceEntryKey(item.entryKey, item.kind);
      if (target === null) continue;
      if (seenKeys.has(item.entryKey)) continue;
      seenKeys.add(item.entryKey);
      entries.push({
        workspaceId,
        entryKey: item.entryKey,
        proposalId: target.proposalId,
      });
      countByWorkspace.set(
        workspaceId,
        (countByWorkspace.get(workspaceId) ?? 0) + 1,
      );
      sigParts.push(`${workspaceId}:${item.entryKey}`);
    }
  }

  if (entries.length === 0) {
    return { signature: "", snapshot: EMPTY_PENDING_PROPOSALS };
  }
  return {
    signature: sigParts.join("|"),
    snapshot: {
      entries,
      countByWorkspace,
      totalCount: entries.length,
    },
  };
}

/**
 * Passively observes cached `inbox-view` queries for the given workspaces and
 * extracts deduplicated pending `gov:` formation proposals without issuing
 * network requests.
 */
export function usePassiveCachedPendingProposals(
  workspaceIds: ReadonlyArray<string>,
): PassivePendingProposalsSnapshot {
  const queryClient = useQueryClient();
  const idsKey = workspaceIds.join(",");
  const stableIds = useMemo(
    () => (idsKey.length === 0 ? [] : idsKey.split(",")),
    [idsKey],
  );
  const cacheRef = useRef<{
    readonly signature: string;
    readonly snapshot: PassivePendingProposalsSnapshot;
  }>({ signature: "", snapshot: EMPTY_PENDING_PROPOSALS });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (stableIds.length === 0) {
        return () => undefined;
      }
      const idSet = new Set(stableIds);
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (
          key[0] === "view" &&
          key[1] === "inbox-view" &&
          typeof key[2] === "object" &&
          key[2] !== null &&
          idSet.has(
            String((key[2] as { readonly workspaceId?: unknown }).workspaceId),
          )
        ) {
          onStoreChange();
        }
      });
    },
    [queryClient, stableIds],
  );

  const getSnapshot = useCallback(() => {
    const next = buildPendingProposalsSnapshot(queryClient, stableIds);
    if (next.signature === cacheRef.current.signature) {
      return cacheRef.current.snapshot;
    }
    cacheRef.current = next;
    return next.snapshot;
  }, [queryClient, stableIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const EMPTY_SCOPE_MAP: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

/**
 * Passively observes cached `workspace-detail` queries for the given workspaces
 * and extracts allowed write globs (`responsibilityScope.allowedWriteGlobs` or
 * `responsibility.includes`) without issuing network requests.
 */
export function usePassiveCachedWorkspaceWriteScopes(
  workspaceIds: ReadonlyArray<string>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const queryClient = useQueryClient();
  const idsKey = workspaceIds.join(",");
  const stableIds = useMemo(
    () => (idsKey.length === 0 ? [] : idsKey.split(",")),
    [idsKey],
  );
  const cacheRef = useRef<{
    readonly signature: string;
    readonly snapshot: ReadonlyMap<string, ReadonlyArray<string>>;
  }>({ signature: "", snapshot: EMPTY_SCOPE_MAP });

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (stableIds.length === 0) {
        return () => undefined;
      }
      const idSet = new Set(stableIds);
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (
          key[0] === "view" &&
          key[1] === "workspace-detail" &&
          typeof key[2] === "object" &&
          key[2] !== null &&
          idSet.has(
            String((key[2] as { readonly workspaceId?: unknown }).workspaceId),
          )
        ) {
          onStoreChange();
        }
      });
    },
    [queryClient, stableIds],
  );

  const getSnapshot = useCallback(() => {
    if (stableIds.length === 0) return EMPTY_SCOPE_MAP;
    const map = new Map<string, ReadonlyArray<string>>();
    const sigParts: string[] = [];
    for (const workspaceId of stableIds) {
      const detail = selectPassiveCachedWorkspaceView<WorkspaceDetailRes>(
        queryClient,
        "workspace-detail",
        workspaceId,
      );
      const globs =
        detail?.responsibilityScope?.allowedWriteGlobs ??
        detail?.responsibility?.includes;
      if (Array.isArray(globs) && globs.length > 0) {
        map.set(workspaceId, globs);
        sigParts.push(`${workspaceId}=${globs.join(",")}`);
      }
    }
    const signature = sigParts.join("|");
    if (signature === cacheRef.current.signature) {
      return cacheRef.current.snapshot;
    }
    const snapshot = map.size === 0 ? EMPTY_SCOPE_MAP : map;
    cacheRef.current = { signature, snapshot };
    return snapshot;
  }, [queryClient, stableIds]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
