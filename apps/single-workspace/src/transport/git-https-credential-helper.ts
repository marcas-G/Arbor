import { chmod, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { NetworkPolicyV1, ProjectId } from "@arbor/domain";
import {
  authorizeEgressConnectV2,
  canonicalDnsName,
} from "./network-egress.js";

export const GIT_CREDENTIAL_HELPER_PATH = fileURLToPath(
  new URL("../../src/transport/git-credential-helper.mjs", import.meta.url),
);

export interface GitHttpsCredential {
  readonly username: string;
  readonly password: string;
}

export type GitHttpsCredentialResolver = (input: {
  readonly projectId: ProjectId;
  readonly host: string;
}) => Promise<GitHttpsCredential | null | undefined>;

export interface GitHttpsCredentialServerHandle {
  readonly socketPath: string;
  readonly close: () => Promise<void>;
}

const MAX_REQUEST_BYTES = 4096;
const SOCKET_TIMEOUT_MS = 5000;
const DEFAULT_MAX_REQUESTS = 32;

const isSafeCredentialField = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\r\n\0]/u.test(value);

const parseCredentialRequest = (
  line: string,
): { readonly host: string } | null => {
  const parsed = JSON.parse(line) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.protocol !== "https" || typeof record.host !== "string") {
    return null;
  }
  if (!canonicalDnsName(record.host)) return null;
  return { host: record.host };
};

export const openGitHttpsCredentialServer = async (input: {
  readonly socketPath: string;
  readonly projectId: ProjectId;
  readonly resolveCredential: GitHttpsCredentialResolver;
  readonly networkPolicy?: NetworkPolicyV1 | undefined;
  readonly maxRequests?: number | undefined;
  readonly ttlMs?: number | undefined;
}): Promise<GitHttpsCredentialServerHandle> => {
  const { socketPath, projectId, resolveCredential, networkPolicy } = input;
  const maxRequests = Math.max(1, input.maxRequests ?? DEFAULT_MAX_REQUESTS);
  const sockets = new Set<Socket>();
  let closing = false;
  let expired = false;
  let requestCount = 0;
  let closePromise: Promise<void> | undefined;
  let ttlTimer: ReturnType<typeof setTimeout> | undefined;

  if (
    input.ttlMs !== undefined &&
    Number.isFinite(input.ttlMs) &&
    input.ttlMs > 0
  ) {
    ttlTimer = setTimeout(() => {
      expired = true;
      for (const socket of sockets) socket.destroy();
    }, input.ttlMs);
    ttlTimer.unref();
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());

    let buffered = "";
    let handled = false;

    const replyAndClose = (payload: Record<string, string>) => {
      if (handled || socket.destroyed) return;
      handled = true;
      socket.end(`${JSON.stringify(payload)}\n`);
    };

    socket.on("data", (chunk: Buffer) => {
      if (handled || closing || expired) {
        replyAndClose({});
        return;
      }
      if (Buffer.byteLength(buffered) + chunk.byteLength > MAX_REQUEST_BYTES) {
        replyAndClose({});
        return;
      }
      buffered += chunk.toString("utf8");
      const newlineIndex = buffered.indexOf("\n");
      if (newlineIndex < 0) return;
      const line = buffered.slice(0, newlineIndex).trim();
      requestCount += 1;
      if (requestCount > maxRequests) {
        replyAndClose({});
        return;
      }
      void (async () => {
        try {
          const request = parseCredentialRequest(line);
          if (request === null) {
            replyAndClose({});
            return;
          }
          const allowedHost =
            networkPolicy === undefined
              ? true
              : authorizeEgressConnectV2(networkPolicy, request.host);
          if (!allowedHost) {
            replyAndClose({});
            return;
          }
          const credential = await resolveCredential({
            projectId,
            host: request.host,
          });
          if (
            credential != null &&
            isSafeCredentialField(credential.username) &&
            isSafeCredentialField(credential.password)
          ) {
            replyAndClose({
              username: credential.username,
              password: credential.password,
            });
            return;
          }
          replyAndClose({});
        } catch {
          replyAndClose({});
        }
      })();
    });
  });

  server.maxConnections = 16;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    await chmod(socketPath, 0o600);
  } catch (error) {
    if (ttlTimer !== undefined) clearTimeout(ttlTimer);
    server.close();
    await rm(socketPath, { force: true });
    throw error;
  }

  return {
    socketPath,
    close() {
      closing = true;
      if (ttlTimer !== undefined) {
        clearTimeout(ttlTimer);
        ttlTimer = undefined;
      }
      closePromise ??= (async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(socketPath, { force: true });
      })();
      return closePromise;
    },
  };
};
