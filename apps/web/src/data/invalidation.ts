import type { Problem } from "@arbor/api-contracts";

/**
 * P13-006 WS invalidation face (`05` §3 / `01` §3 I4): frames are
 * invalidation-only — {kind:"invalidate", view, watermark} with NO payload. A
 * frame triggers refetch of currently subscribed, viewId-matching entries; it
 * never carries view data and never updates cache content. No event replay,
 * no local state derivation: unsubscribed or malformed frames are dropped, and
 * the next successful fetch is the only freshness source. Connection failures
 * never throw; a closed socket reports onClose and schedules a reconnect.
 */

export interface InvalidationScope {
  readonly projectId?: string | undefined;
  readonly workspaceId?: string | undefined;
}

export interface InvalidationHandlers {
  onInvalidate(
    view: string,
    watermark: number,
    scope?: InvalidationScope,
  ): void;
  onOpen?(): void;
  onClose?(): void;
  onDisconnected?(): void;
  onRecover?(): void;
  onUnauthenticated?(problem: Problem): void;
}

export interface InvalidationConnection {
  close(): void;
  reconnect(): void;
}

interface SocketLike {
  send(data: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onopen: (() => void) | null;
  onclose:
    | ((event?: { readonly code: number; readonly reason?: string }) => void)
    | null;
  close(): void;
}

const isPermanentAuthClose = (
  event: { readonly code: number; readonly reason?: string } | undefined,
  state: {
    readonly firstViewAccepted: boolean;
    readonly authenticationRejected: boolean;
  },
): boolean => {
  if (event?.code !== 1008) {
    return false;
  }
  const reason = (event.reason ?? "").trim().toLowerCase();
  if (
    reason.includes("backpressure") ||
    reason.includes("rate limit") ||
    reason.includes("timeout")
  ) {
    return false;
  }
  if (
    reason.includes("authentication required") ||
    reason.includes("authentication failed") ||
    reason.includes("unauthorized") ||
    reason.includes("forbidden")
  ) {
    return true;
  }
  return (
    reason.length === 0 &&
    !state.firstViewAccepted &&
    state.authenticationRejected
  );
};

export interface InitialViewProof {
  readonly token: string;
  readonly view: string;
  readonly request: unknown;
}

export interface InvalidationConnectionOptions {
  /** First normal view frame authenticates and seeds the read subscription. */
  readonly firstView: InitialViewProof;
  readonly maxReconnectAttempts?: number | undefined;
  readonly baseReconnectDelayMs?: number | undefined;
  readonly maxReconnectDelayMs?: number | undefined;
}

export const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000] as const;

const resolveReconnectDelayMs = (
  attempt: number,
  options: InvalidationConnectionOptions,
): number | undefined => {
  const maxAttempts =
    options.maxReconnectAttempts ?? RECONNECT_DELAYS_MS.length;
  if (attempt >= maxAttempts) {
    return undefined;
  }
  if (
    options.baseReconnectDelayMs === undefined &&
    options.maxReconnectDelayMs === undefined &&
    attempt < RECONNECT_DELAYS_MS.length
  ) {
    return RECONNECT_DELAYS_MS[attempt];
  }
  const base = options.baseReconnectDelayMs ?? RECONNECT_DELAYS_MS[0];
  const cap = options.maxReconnectDelayMs ?? 30_000;
  return Math.min(cap, base * 2 ** attempt);
};

interface ParsedInvalidationFrame {
  readonly kind: "invalidate";
  readonly view: string;
  readonly watermark: number;
  readonly projectId?: string | undefined;
  readonly workspaceId?: string | undefined;
}

const isInvalidationFrame = (
  value: unknown,
): value is ParsedInvalidationFrame => {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.kind === "invalidate" &&
    typeof record.view === "string" &&
    typeof record.watermark === "number" &&
    Number.isFinite(record.watermark) &&
    (record.projectId === undefined || typeof record.projectId === "string") &&
    (record.workspaceId === undefined || typeof record.workspaceId === "string")
  );
};

const scopeOfFrame = (
  frame: Pick<ParsedInvalidationFrame, "projectId" | "workspaceId">,
): InvalidationScope | undefined => {
  if (frame.projectId === undefined && frame.workspaceId === undefined) {
    return undefined;
  }
  return {
    ...(frame.projectId !== undefined ? { projectId: frame.projectId } : {}),
    ...(frame.workspaceId !== undefined
      ? { workspaceId: frame.workspaceId }
      : {}),
  };
};

const scopeKeyFor = (
  view: string,
  scope: InvalidationScope | undefined,
): string => `${view}::${scope?.projectId ?? ""}::${scope?.workspaceId ?? ""}`;

const detach = (socket: SocketLike): void => {
  socket.onmessage = null;
  socket.onopen = null;
  socket.onclose = null;
};

export function connectInvalidation(
  url: string,
  handlers: InvalidationHandlers,
  options: InvalidationConnectionOptions,
): InvalidationConnection {
  let socket: SocketLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let closed = false;
  let authRejectedPermanently = false;

  const scheduleReconnectOrDisconnect = (authRejected: boolean): void => {
    if (authRejected) {
      authRejectedPermanently = true;
    }
    if (closed || authRejected || reconnectTimer !== null) {
      return;
    }
    const delay = resolveReconnectDelayMs(reconnectAttempt, options);
    if (delay === undefined) {
      handlers.onDisconnected?.();
      return;
    }
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      openSocket();
    }, delay);
  };

  const openSocket = (): void => {
    if (closed) {
      return;
    }
    const socketFactory = (
      globalThis as unknown as {
        WebSocket?: new (url: string) => SocketLike;
      }
    ).WebSocket;
    if (socketFactory === undefined) {
      handlers.onClose?.();
      scheduleReconnectOrDisconnect(false);
      return;
    }
    let nextSocket: SocketLike;
    try {
      nextSocket = new socketFactory(url);
    } catch {
      handlers.onClose?.();
      scheduleReconnectOrDisconnect(false);
      return;
    }

    socket = nextSocket;
    let firstViewAccepted = false;
    let authenticationRejected = false;
    const pendingInvalidations = new Map<
      string,
      {
        readonly view: string;
        readonly watermark: number;
        readonly scope?: InvalidationScope | undefined;
      }
    >();
    const lastDeliveredAt = new Map<string, number>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flushInvalidations = (): void => {
      flushTimer = null;
      const queued = [...pendingInvalidations.entries()];
      pendingInvalidations.clear();
      for (const [key, item] of queued) {
        lastDeliveredAt.set(key, Date.now());
        if (item.scope !== undefined) {
          handlers.onInvalidate(item.view, item.watermark, item.scope);
        } else {
          handlers.onInvalidate(item.view, item.watermark);
        }
      }
    };
    const queueInvalidation = (
      view: string,
      watermark: number,
      scope?: InvalidationScope,
    ): void => {
      const key = scopeKeyFor(view, scope);
      const previous = pendingInvalidations.get(key)?.watermark ?? -1;
      if (watermark <= previous) return;
      const last = lastDeliveredAt.get(key) ?? 0;
      if (flushTimer === null && Date.now() - last >= 50) {
        lastDeliveredAt.set(key, Date.now());
        if (scope !== undefined) {
          handlers.onInvalidate(view, watermark, scope);
        } else {
          handlers.onInvalidate(view, watermark);
        }
        return;
      }
      pendingInvalidations.set(key, { view, watermark, scope });
      if (flushTimer === null) {
        flushTimer = setTimeout(
          flushInvalidations,
          Math.max(1, 50 - (Date.now() - last)),
        );
      }
    };
    nextSocket.onopen = () => {
      const firstView = options.firstView;
      nextSocket.send(
        JSON.stringify({
          kind: "view",
          token: firstView.token,
          view: firstView.view,
          request: firstView.request,
        }),
      );
    };
    nextSocket.onclose = (event) => {
      const authClose = isPermanentAuthClose(event, {
        firstViewAccepted,
        authenticationRejected,
      });
      if (authClose) {
        if (!authenticationRejected && !firstViewAccepted) {
          handlers.onUnauthenticated?.({
            code: "auth/ws-rejected",
            category: "unauthenticated",
            message:
              typeof event?.reason === "string" &&
              event.reason.trim().length > 0
                ? event.reason.trim()
                : "WebSocket authentication rejected",
            correlationId: null,
            retryDisposition: "non-retryable",
            safeDetails: {
              reason: event?.reason ?? "authentication failed",
            },
          });
        }
        authenticationRejected = true;
      }
      detach(nextSocket);
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingInvalidations.clear();
      lastDeliveredAt.clear();
      if (socket === nextSocket) {
        socket = null;
      }
      handlers.onClose?.();
      scheduleReconnectOrDisconnect(authenticationRejected);
    };
    nextSocket.onmessage = (event) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isInvalidationFrame(parsed)) {
        if (!firstViewAccepted) {
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "ok" in parsed &&
            parsed.ok === true &&
            "status" in parsed &&
            parsed.status === 200
          ) {
            firstViewAccepted = true;
            reconnectAttempt = 0;
            handlers.onOpen?.();
            for (const item of pendingInvalidations.values()) {
              queueInvalidation(item.view, item.watermark, item.scope);
            }
          } else {
            const record =
              typeof parsed === "object" && parsed !== null
                ? (parsed as Record<string, unknown>)
                : {};
            authenticationRejected =
              record.status === 401 || record.status === 403;
            const problem = record.problem;
            if (
              record.status === 401 &&
              typeof problem === "object" &&
              problem !== null &&
              "category" in problem &&
              problem.category === "unauthenticated"
            ) {
              handlers.onUnauthenticated?.(problem as Problem);
            }
            nextSocket.close();
          }
          return;
        }
        return;
      }
      const scope = scopeOfFrame(parsed);
      if (!firstViewAccepted) {
        const key = scopeKeyFor(parsed.view, scope);
        const previous = pendingInvalidations.get(key)?.watermark ?? -1;
        if (parsed.watermark > previous) {
          pendingInvalidations.set(key, {
            view: parsed.view,
            watermark: parsed.watermark,
            scope,
          });
        }
        return;
      }
      queueInvalidation(parsed.view, parsed.watermark, scope);
    };
  };

  const reconnectNow = (): void => {
    if (closed || authRejectedPermanently) {
      return;
    }
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (socket !== null) {
      detach(socket);
      socket.close();
      socket = null;
    }
    reconnectAttempt = 0;
    openSocket();
  };

  const onRecoverSignal = (): void => {
    if (closed || authRejectedPermanently) {
      return;
    }
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }
    if (socket === null) {
      reconnectNow();
      return;
    }
    handlers.onRecover?.();
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onRecoverSignal);
    window.addEventListener("focus", onRecoverSignal);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onRecoverSignal);
  }

  openSocket();
  return {
    close() {
      if (closed) {
        return;
      }
      closed = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onRecoverSignal);
        window.removeEventListener("focus", onRecoverSignal);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onRecoverSignal);
      }
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket !== null) {
        detach(socket);
        socket.close();
        socket = null;
      }
    },
    reconnect() {
      reconnectNow();
    },
  };
}

/**
 * Per-view subscription face consumed by useView: connectInvalidation frames
 * are adapted into filtered per-view callbacks (frame.view →
 * store.invalidate(view)). A frame for a view nobody subscribed to is
 * dropped here — "currently subscribed and viewId-matching" (rule 2).
 */
export interface ViewInvalidationChannel {
  subscribeView(
    viewId: string,
    listener: (watermark: number) => void,
  ): () => void;
}

export function createViewInvalidationChannel(
  url: string,
  firstView: InitialViewProof,
): ViewInvalidationChannel & { close(): void; reconnect(): void } {
  const listenersByView = new Map<string, Set<(watermark: number) => void>>();
  const connection = connectInvalidation(
    url,
    {
      onInvalidate: (view, watermark) => {
        const listeners = listenersByView.get(view);
        if (listeners === undefined) {
          return;
        }
        for (const listener of [...listeners]) {
          listener(watermark);
        }
      },
    },
    { firstView },
  );
  return {
    subscribeView(viewId, listener) {
      const existing = listenersByView.get(viewId);
      if (existing === undefined) {
        listenersByView.set(viewId, new Set([listener]));
        return () => {
          listenersByView.get(viewId)?.delete(listener);
        };
      }
      existing.add(listener);
      return () => {
        listenersByView.get(viewId)?.delete(listener);
      };
    },
    close: connection.close,
    reconnect: connection.reconnect,
  };
}
