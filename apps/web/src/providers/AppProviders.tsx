/**
 * W-00/W-02 — the app provider tree (frozen §4 state ownership):
 * ErrorBoundary > SessionProvider > QueryClientProvider > WSInvalidation.
 *
 * TanStack Query owns ALL server state (`['view', viewId, request]` keys,
 * staleTime Infinity — freshness is WS-driven); the WS channel's ONLY
 * effect is queryClient.invalidateQueries per invalidated view (frames
 * never write cache content). The channel's connection state feeds the
 * FreshnessContext consumed by the shell's FreshnessChip.
 */
import type { ViewId } from "@arbor/api-contracts";
import {
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { subscribeModelConfigured } from "../api/modelConfigurationEvents.js";
import { parseRoute } from "../api/router.js";
import {
  fetchProjectDirectory,
  type ProjectDirectoryEntry,
  type ViewOutcome,
} from "../api/transport.js";
import {
  connectInvalidation,
  type InvalidationConnection,
  type InvalidationScope,
} from "../data/invalidation.js";
import {
  SessionContext,
  SessionProvider,
  useSession,
} from "../session/SessionContext.js";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
});

const wsUrl = (): string =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;

export type FreshnessState = "fresh" | "stale" | "idle" | "offline";

export interface FreshnessValue {
  readonly state: FreshnessState;
  readonly lastWatermark: number | null;
  readonly disconnected: boolean;
  readonly reconnecting: boolean;
  readonly reconnect: () => void;
}

const FreshnessContext = createContext<FreshnessValue>({
  state: "offline",
  lastWatermark: null,
  disconnected: false,
  reconnecting: false,
  reconnect: () => undefined,
});

export const useFreshness = (): FreshnessValue => useContext(FreshnessContext);

function WSInvalidationProvider({
  children,
}: {
  readonly children: ReactNode;
}) {
  const client = useQueryClient();
  const session = useSession();
  const path = usePath();
  const routeProjectId = parseRoute(path)?.projectId ?? null;
  const sessionIdentity = useRef({
    token: session.token,
    actor: session.actor,
  });
  const channelRef = useRef<InvalidationConnection | null>(null);
  const routeSelection = useRef({
    path,
    token: session.token,
    generation: 0,
    pendingGeneration: null as number | null,
    validatedGeneration: null as number | null,
  });
  const [modelConfigEpoch, setModelConfigEpoch] = useState(0);
  const [freshnessState, setFreshnessState] = useState<{
    readonly state: FreshnessState;
    readonly lastWatermark: number | null;
    readonly disconnected: boolean;
    readonly reconnecting: boolean;
  }>({
    state: "offline",
    lastWatermark: null,
    disconnected: false,
    reconnecting: false,
  });

  useEffect(() => {
    return subscribeModelConfigured(() => {
      routeSelection.current = {
        ...routeSelection.current,
        pendingGeneration: null,
        validatedGeneration: null,
      };
      setModelConfigEpoch((epoch) => epoch + 1);
      channelRef.current?.reconnect();
      void client.invalidateQueries();
    });
  }, [client]);

  useEffect(() => {
    const prev = sessionIdentity.current;
    if (prev.token !== session.token || prev.actor !== session.actor) {
      sessionIdentity.current = {
        token: session.token,
        actor: session.actor,
      };
      if (session.token === null) {
        client.clear();
      } else {
        client.removeQueries({ type: "inactive" });
        void client.resetQueries();
      }
    }
  }, [client, session.actor, session.token]);

  // The route is the project identity. Mirror a verified route into the
  // Session's recent-project memory so the invalidation socket follows direct
  // links, refreshes, and popstate navigation. Each distinct path receives a
  // generation so an old A request cannot win after A → B → A.
  // biome-ignore lint/correctness/useExhaustiveDependencies: modelConfigEpoch re-runs route validation after in-place model setup
  useEffect(() => {
    if (
      routeSelection.current.path !== path ||
      routeSelection.current.token !== session.token
    ) {
      routeSelection.current = {
        path,
        token: session.token,
        generation: routeSelection.current.generation + 1,
        pendingGeneration: null,
        validatedGeneration: null,
      };
    }
    const generation = routeSelection.current.generation;
    const isCurrentGeneration = (): boolean =>
      routeSelection.current.path === path &&
      routeSelection.current.token === session.token &&
      routeSelection.current.generation === generation;

    if (path === "/" || path === "") {
      routeSelection.current = {
        ...routeSelection.current,
        pendingGeneration: null,
        validatedGeneration: generation,
      };
      return;
    }
    if (session.token === null || routeProjectId === null) {
      routeSelection.current = {
        ...routeSelection.current,
        pendingGeneration: null,
        validatedGeneration: generation,
      };
      session.setProjectId(null);
      return;
    }
    if (routeSelection.current.validatedGeneration === generation) return;
    if (routeSelection.current.pendingGeneration === generation) return;

    routeSelection.current = {
      ...routeSelection.current,
      pendingGeneration: generation,
    };

    const cachedDirectory = client.getQueryData<
      ViewOutcome<{ readonly projects: ReadonlyArray<ProjectDirectoryEntry> }>
    >(["project-directory"]);
    const cachedRouteExists =
      cachedDirectory?.ok === true &&
      cachedDirectory.dto.projects.some(
        (project) => project.projectId === routeProjectId,
      );

    // Disconnect any prior project's invalidation stream while an unverified
    // route is checked against the canonical local directory.
    if (session.projectId !== routeProjectId && !cachedRouteExists) {
      session.setProjectId(null);
    }
    void client
      .fetchQuery({
        queryKey: ["project-directory", "route-selection", path, generation],
        queryFn: ({ signal }) =>
          fetchProjectDirectory({
            token: session.token,
            signal,
            onUnauthenticated: session.reportUnauthenticated,
          }),
        staleTime: 0,
      })
      .then((data) => {
        if (!isCurrentGeneration()) return;
        routeSelection.current = {
          ...routeSelection.current,
          pendingGeneration: null,
          validatedGeneration: generation,
        };
        if (data?.ok === true) {
          const routeExists = data.dto.projects.some(
            (project) => project.projectId === routeProjectId,
          );
          session.setProjectId(routeExists ? routeProjectId : null);
        } else if (cachedRouteExists) {
          session.setProjectId(routeProjectId);
        }
      })
      .catch(() => {
        if (isCurrentGeneration()) {
          routeSelection.current = {
            ...routeSelection.current,
            pendingGeneration: null,
            validatedGeneration: generation,
          };
          if (cachedRouteExists) {
            session.setProjectId(routeProjectId);
          }
        }
      });
  }, [
    path,
    client,
    routeProjectId,
    session.projectId,
    session.reportUnauthenticated,
    session.setProjectId,
    session.token,
    modelConfigEpoch,
  ]);

  useEffect(() => {
    if (session.token === null) {
      channelRef.current = null;
      setFreshnessState({
        state: "offline",
        lastWatermark: null,
        disconnected: false,
        reconnecting: false,
      });
      return;
    }
    if (session.projectId === null) {
      channelRef.current = null;
      setFreshnessState({
        state: "idle",
        lastWatermark: null,
        disconnected: false,
        reconnecting: false,
      });
      return;
    }
    setFreshnessState((previous) => ({
      ...previous,
      disconnected: false,
      reconnecting: false,
    }));
    let lastRecoveryAt = 0;
    const channel = connectInvalidation(
      wsUrl(),
      {
        onOpen: () => {
          void client.invalidateQueries({ queryKey: ["view"] });
          void client.invalidateQueries({
            queryKey: ["workspace-clarifications"],
          });
          setFreshnessState((previous) => ({
            ...previous,
            state: "fresh",
            disconnected: false,
            reconnecting: false,
          }));
        },
        onRecover: () => {
          const now = Date.now();
          if (now - lastRecoveryAt < 1000) {
            return;
          }
          lastRecoveryAt = now;
          void client.invalidateQueries({ queryKey: ["view"] });
          void client.invalidateQueries({
            queryKey: ["workspace-clarifications"],
          });
        },
        onClose: () => {
          setFreshnessState((previous) => ({
            ...previous,
            state: "offline",
            reconnecting: false,
          }));
        },
        onDisconnected: () => {
          setFreshnessState((previous) => ({
            ...previous,
            state: "offline",
            disconnected: true,
            reconnecting: false,
          }));
        },
        onUnauthenticated: session.reportUnauthenticated,
        onInvalidate: (
          view: ViewId,
          watermark: number,
          scope?: InvalidationScope,
        ) => {
          if (
            scope?.projectId !== undefined &&
            scope.projectId !== session.projectId
          ) {
            return;
          }
          setFreshnessState({
            state: "fresh",
            lastWatermark: watermark,
            disconnected: false,
            reconnecting: false,
          });
          const targetWorkspaceId = scope?.workspaceId;
          const targetProjectId = scope?.projectId;
          void client.invalidateQueries({
            queryKey: ["view", view],
            ...(targetWorkspaceId !== undefined
              ? {
                  predicate: (query) =>
                    query.queryKey.some((part) => {
                      if (part === targetWorkspaceId) return true;
                      if (typeof part === "object" && part !== null) {
                        return (
                          (part as { readonly workspaceId?: unknown })
                            .workspaceId === targetWorkspaceId
                        );
                      }
                      return false;
                    }),
                }
              : targetProjectId !== undefined
                ? {
                    predicate: (query) => {
                      let hasProjectField = false;
                      for (const part of query.queryKey) {
                        if (part === targetProjectId) return true;
                        if (typeof part === "object" && part !== null) {
                          const rec = part as { readonly projectId?: unknown };
                          if (rec.projectId !== undefined) {
                            hasProjectField = true;
                            if (rec.projectId === targetProjectId) {
                              return true;
                            }
                          }
                        }
                      }
                      return !hasProjectField;
                    },
                  }
                : {}),
          });
          if (
            view === "inbox-view" ||
            view === "attention" ||
            view === "current-work" ||
            view === "workspace-detail" ||
            view === "transcript"
          ) {
            void client.invalidateQueries({
              queryKey:
                targetWorkspaceId !== undefined
                  ? ["workspace-clarifications", targetWorkspaceId]
                  : ["workspace-clarifications"],
            });
          }
          if (view === "workspace-detail") {
            void client.invalidateQueries({
              queryKey:
                targetWorkspaceId !== undefined
                  ? ["workspace-permission-mode", targetWorkspaceId]
                  : ["workspace-permission-mode"],
            });
          }
        },
      },
      {
        firstView: {
          token: session.token,
          view: "attention",
          request: { projectId: session.projectId },
        },
      },
    );
    channelRef.current = channel;
    return () => {
      if (channelRef.current === channel) {
        channelRef.current = null;
      }
      channel.close();
    };
  }, [client, session.projectId, session.reportUnauthenticated, session.token]);

  const reconnect = useCallback(() => {
    if (channelRef.current === null) {
      return;
    }
    setFreshnessState((previous) => ({
      ...previous,
      reconnecting: true,
    }));
    channelRef.current.reconnect();
  }, []);

  const freshness = useMemo<FreshnessValue>(
    () => ({
      ...freshnessState,
      reconnect,
    }),
    [freshnessState, reconnect],
  );

  return (
    <FreshnessContext.Provider value={freshness}>
      {children}
    </FreshnessContext.Provider>
  );
}

/** Re-render on history navigation (the typed router is history-based). */
export const usePath = (): string => {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const onPop = (): void => {
      setPath(location.pathname);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
    };
  }, []);
  return path;
};

export function AppProviders({ children }: { readonly children: ReactNode }) {
  const existingSession = useContext(SessionContext);
  const content = (
    <QueryClientProvider client={queryClient}>
      <WSInvalidationProvider>{children}</WSInvalidationProvider>
    </QueryClientProvider>
  );
  return existingSession !== null ? (
    content
  ) : (
    <SessionProvider>{content}</SessionProvider>
  );
}
