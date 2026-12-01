import { chmod, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { ProjectId } from "@arbor/domain";
import { canonicalDnsName } from "./network-egress.js";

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

const isSafeCredentialField = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\r\n\0]/u.test(value);

export const openGitHttpsCredentialServer = async (input: {
  readonly socketPath: string;
  readonly projectId: ProjectId;
  readonly resolveCredential: GitHttpsCredentialResolver;
}): Promise<GitHttpsCredentialServerHandle> => {
  const { socketPath, projectId, resolveCredential } = input;
  const sockets = new Set<Socket>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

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
      if (handled || closing) return;
      if (Buffer.byteLength(buffered) + chunk.byteLength > MAX_REQUEST_BYTES) {
        replyAndClose({});
        return;
      }
      buffered += chunk.toString("utf8");
      const newlineIndex = buffered.indexOf("\n");
      if (newlineIndex < 0) return;
      const line = buffered.slice(0, newlineIndex).trim();
      void (async () => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (
            typeof parsed !== "object" ||
            parsed === null ||
            Array.isArray(parsed) ||
            parsed.protocol !== "https" ||
            typeof parsed.host !== "string" ||
            !canonicalDnsName(parsed.host)
          ) {
            replyAndClose({});
            return;
          }
          const credential = await resolveCredential({
            projectId,
            host: parsed.host,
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
    server.close();
    await rm(socketPath, { force: true });
    throw error;
  }

  return {
    socketPath,
    close() {
      closing = true;
      closePromise ??= (async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(socketPath, { force: true });
      })();
      return closePromise;
    },
  };
};
