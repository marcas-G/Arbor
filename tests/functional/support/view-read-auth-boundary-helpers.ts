import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { ConversationProgressHub } from "../../../apps/single-workspace/src/transport/conversation-progress.js";
import type { WebTransportHandle } from "../../../apps/single-workspace/src/transport/server.js";

export interface ViewObservation {
  readonly status: number;
  readonly denied: boolean;
  readonly canonicalPathReturned: boolean;
  readonly workspaceIdReturned: boolean;
  readonly projectNameReturned: boolean;
  readonly projectIdReturned: boolean;
}

export interface CatalogObservation {
  readonly status: number;
  readonly denied: boolean;
  readonly canonicalPathReturned: boolean;
}

export interface ProgressObservation {
  readonly status: number;
  readonly denied: boolean;
  readonly eventStream: boolean;
}

export interface WebSocketOpenObservation {
  readonly socket: WebSocket;
  readonly opened: boolean;
}

export interface SanitizedWebSocketMessage {
  readonly kind: string;
  readonly ok?: boolean;
  readonly status?: number;
}

export const openWebSocket = (
  port: number,
): Promise<WebSocketOpenObservation> =>
  new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
    let settled = false;
    const finish = (opened: boolean): void => {
      if (settled) return;
      settled = true;
      resolve({ socket, opened });
    };
    socket.onopen = () => finish(true);
    socket.onerror = () => finish(false);
    socket.onclose = () => finish(false);
  });

export const nextWebSocketMessage = (
  socket: WebSocket,
  timeoutMs = 150,
): Promise<unknown | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.onmessage = null;
      resolve(null);
    }, timeoutMs);
    socket.onmessage = (event) => {
      clearTimeout(timer);
      socket.onmessage = null;
      try {
        resolve(JSON.parse(String(event.data)) as unknown);
      } catch {
        resolve(null);
      }
    };
  });

export const waitForWebSocketClose = (
  socket: WebSocket,
  timeoutMs = 150,
): Promise<boolean> =>
  new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onclose = null;
      resolve(closed);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.onclose = () => finish(true);
  });

export const sanitizeWebSocketMessage = (
  value: unknown,
): SanitizedWebSocketMessage => {
  if (typeof value !== "object" || value === null) return { kind: "other" };
  const record = value as Record<string, unknown>;
  if (record.kind === "invalidate") return { kind: "invalidate" };
  return {
    kind: "response",
    ok: record.ok === true,
    ...(typeof record.status === "number" ? { status: record.status } : {}),
  };
};

export const containsValue = (value: unknown, expected: string): boolean => {
  if (typeof value === "string") return value === expected;
  if (Array.isArray(value))
    return value.some((item) => containsValue(item, expected));
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((item) => containsValue(item, expected));
  }
  return false;
};

export const insertPendingHumanMessage = (
  sql: SqlClient,
  input: {
    readonly messageId: string;
    readonly projectId: string;
    readonly rootWorkspaceId: string;
    readonly bodyRef: string;
    readonly commandId: string;
    readonly fingerprint: string;
  },
) =>
  sql.unsafe(
    `INSERT INTO human_messages (
       message_id, project_id, root_workspace_id, human_principal,
       body_ref, command_id, fingerprint, state, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending', ?)`,
    [
      input.messageId,
      input.projectId,
      input.rootWorkspaceId,
      "user:local",
      input.bodyRef,
      input.commandId,
      input.fingerprint,
      "2026-10-10T00:00:00.000Z",
    ],
  );

export const wrapTracedProgressHub = (
  baseHub: ConversationProgressHub,
  onSubscribe: () => void,
): ConversationProgressHub => ({
  publish: (...args) => baseHub.publish(...args),
  subscribe: (...args) => {
    onSubscribe();
    return baseHub.subscribe(...args);
  },
  close: () => baseHub.close(),
});

export interface ViewObservationContext {
  readonly canonicalPath: string;
  readonly rootWorkspaceId: string;
  readonly projectId: string;
  readonly projectName: string;
}

export const queryViewObservation = (
  context: ViewObservationContext,
  port: number,
  view: string,
  request: unknown,
  token?: string,
) =>
  Effect.promise(async (): Promise<ViewObservation> => {
    const response = await fetch(
      `http://127.0.0.1:${String(port)}/views/${view}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(request),
      },
    );
    const body: unknown = await response.json();
    return {
      status: response.status,
      denied: response.status >= 400,
      canonicalPathReturned: containsValue(body, context.canonicalPath),
      workspaceIdReturned: containsValue(body, context.rootWorkspaceId),
      projectNameReturned: containsValue(body, context.projectName),
      projectIdReturned: containsValue(body, context.projectId),
    };
  });

export const readProjectsObservation = (
  context: ViewObservationContext,
  port: number,
  token?: string,
) =>
  Effect.promise(async (): Promise<ViewObservation> => {
    const response = await fetch(
      `http://127.0.0.1:${String(port)}/projects`,
      token === undefined
        ? {}
        : { headers: { authorization: `Bearer ${token}` } },
    );
    const body: unknown = await response.json();
    return {
      status: response.status,
      denied: response.status >= 400,
      canonicalPathReturned: containsValue(body, context.canonicalPath),
      workspaceIdReturned: containsValue(body, context.rootWorkspaceId),
      projectNameReturned: containsValue(body, context.projectName),
      projectIdReturned: containsValue(body, context.projectId),
    };
  });

export const readCatalogObservation = (
  canonicalPath: string,
  port: number,
  token?: string,
) =>
  Effect.promise(async (): Promise<CatalogObservation> => {
    const response = await fetch(
      `http://127.0.0.1:${String(port)}/project-resources`,
      token === undefined
        ? {}
        : { headers: { authorization: `Bearer ${token}` } },
    );
    const body: unknown = await response.json();
    return {
      status: response.status,
      denied: response.status >= 400,
      canonicalPathReturned: containsValue(body, canonicalPath),
    };
  });

export const readProgressObservation = (
  port: number,
  messageId: string,
  token?: string,
) =>
  Effect.promise(async (): Promise<ProgressObservation> => {
    const response = await fetch(
      `http://127.0.0.1:${String(port)}/conversation-progress/${messageId}`,
      {
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
      },
    );
    const observation = {
      status: response.status,
      denied: response.status >= 400,
      eventStream:
        response.headers.get("content-type")?.includes("text/event-stream") ??
        false,
    };
    await response.body?.cancel();
    return observation;
  });

export const probeUnsupportedViewMethods = (
  port: number,
  readProjectionCount: () => number,
) =>
  Effect.promise(async () => {
    const before = readProjectionCount();
    const observations: Array<{ method: string; status: number }> = [];
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const response = await fetch(
        `http://127.0.0.1:${String(port)}/views/workspace-detail`,
        { method },
      );
      observations.push({ method, status: response.status });
      await response.body?.cancel();
    }
    return {
      observations,
      sourceCalls: readProjectionCount() - before,
    };
  });

export const qualifyAuthenticatedWebSocket = (
  remoteWithAuth: WebTransportHandle,
  projectId: unknown,
  readProjectionCount: () => number,
) =>
  Effect.promise(async () => {
    const unproved = await openWebSocket(remoteWithAuth.port);
    let preProofMessage: unknown | null = null;
    let preProofQueryCalls = 0;
    if (unproved.opened) {
      const before = readProjectionCount();
      const nextMessage = nextWebSocketMessage(unproved.socket);
      remoteWithAuth.fanout.publishWatermark(880);
      preProofMessage = await nextMessage;
      preProofQueryCalls = readProjectionCount() - before;
      unproved.socket.close();
    }

    const deniedFrames: Array<{
      readonly opened: boolean;
      readonly closed: boolean;
      readonly response: SanitizedWebSocketMessage | null;
      readonly queryCalls: number;
    }> = [];
    for (const token of [undefined, "invalid-token", "foreign-user-token"]) {
      const connection = await openWebSocket(remoteWithAuth.port);
      if (!connection.opened) {
        deniedFrames.push({
          opened: false,
          closed: true,
          response: null,
          queryCalls: 0,
        });
        continue;
      }
      const before = readProjectionCount();
      const message = nextWebSocketMessage(connection.socket);
      const closed = waitForWebSocketClose(connection.socket);
      connection.socket.send(
        JSON.stringify({
          kind: "view",
          ...(token === undefined ? {} : { token }),
          view: "responsibility-tree",
          request: { projectId },
        }),
      );
      const [rawMessage, socketClosed] = await Promise.all([message, closed]);
      deniedFrames.push({
        opened: true,
        closed: socketClosed,
        response:
          rawMessage === null ? null : sanitizeWebSocketMessage(rawMessage),
        queryCalls: readProjectionCount() - before,
      });
      connection.socket.close();
    }

    const authorized = await openWebSocket(remoteWithAuth.port);
    let authorizedResponse: SanitizedWebSocketMessage | null = null;
    let authorizedInvalidation: SanitizedWebSocketMessage | null = null;
    let authorizedQueryCalls = 0;
    if (authorized.opened) {
      const before = readProjectionCount();
      const response = nextWebSocketMessage(authorized.socket);
      authorized.socket.send(
        JSON.stringify({
          kind: "view",
          token: "valid-local-token",
          view: "responsibility-tree",
          request: { projectId },
        }),
      );
      const rawResponse = await response;
      authorizedResponse =
        rawResponse === null ? null : sanitizeWebSocketMessage(rawResponse);
      authorizedQueryCalls = readProjectionCount() - before;
      const invalidation = nextWebSocketMessage(authorized.socket);
      remoteWithAuth.fanout.publishWatermark(881);
      const rawInvalidation = await invalidation;
      authorizedInvalidation =
        rawInvalidation === null
          ? null
          : sanitizeWebSocketMessage(rawInvalidation);
      authorized.socket.close();
    }

    const commandOnly = await openWebSocket(remoteWithAuth.port);
    let commandOnlyInvalidation: SanitizedWebSocketMessage | null = null;
    let commandOnlyQueryCalls = 0;
    if (commandOnly.opened) {
      const commandResponse = nextWebSocketMessage(commandOnly.socket);
      commandOnly.socket.send(
        JSON.stringify({
          kind: "command",
          token: "valid-local-token",
          envelope: {},
        }),
      );
      await commandResponse;
      const invalidation = nextWebSocketMessage(commandOnly.socket);
      const before = readProjectionCount();
      remoteWithAuth.fanout.publishWatermark(882);
      const rawInvalidation = await invalidation;
      commandOnlyInvalidation =
        rawInvalidation === null
          ? null
          : sanitizeWebSocketMessage(rawInvalidation);
      commandOnlyQueryCalls = readProjectionCount() - before;
      commandOnly.socket.close();
    }

    return {
      unproved: {
        opened: unproved.opened,
        message:
          preProofMessage === null
            ? null
            : sanitizeWebSocketMessage(preProofMessage),
        queryCalls: preProofQueryCalls,
      },
      deniedFrames,
      authorized: {
        opened: authorized.opened,
        response: authorizedResponse,
        invalidation: authorizedInvalidation,
        queryCalls: authorizedQueryCalls,
      },
      commandOnly: {
        opened: commandOnly.opened,
        invalidation: commandOnlyInvalidation,
        queryCalls: commandOnlyQueryCalls,
      },
    };
  });

export const requestSimpleObservation = async (
  port: number,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<{ readonly status: number; readonly eventStream: boolean }> => {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const result = {
    status: response.status,
    eventStream:
      response.headers.get("content-type")?.includes("text/event-stream") ??
      false,
  };
  await response.body?.cancel();
  return result;
};

export const qualifyLoopbackWebSocket = async (
  loopback: WebTransportHandle,
  projectId: unknown,
): Promise<{
  readonly opened: boolean;
  readonly response: SanitizedWebSocketMessage | null;
  readonly invalidation: SanitizedWebSocketMessage | null;
}> => {
  const loopbackSocket = await openWebSocket(loopback.port);
  let loopbackSocketResponse: SanitizedWebSocketMessage | null = null;
  let loopbackSocketInvalidation: SanitizedWebSocketMessage | null = null;
  if (loopbackSocket.opened) {
    const response = nextWebSocketMessage(loopbackSocket.socket);
    loopbackSocket.socket.send(
      JSON.stringify({
        kind: "view",
        view: "responsibility-tree",
        request: { projectId },
      }),
    );
    const rawResponse = await response;
    loopbackSocketResponse =
      rawResponse === null ? null : sanitizeWebSocketMessage(rawResponse);
    const invalidation = nextWebSocketMessage(loopbackSocket.socket);
    loopback.fanout.publishWatermark(884);
    const rawInvalidation = await invalidation;
    loopbackSocketInvalidation =
      rawInvalidation === null
        ? null
        : sanitizeWebSocketMessage(rawInvalidation);
    loopbackSocket.socket.close();
  }
  return {
    opened: loopbackSocket.opened,
    response: loopbackSocketResponse,
    invalidation: loopbackSocketInvalidation,
  };
};
