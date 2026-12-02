import { request as httpRequest } from "node:http";
import { createConnection, createServer as netServer, Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { openNetworkProxyBrokerV2 } from "../../../apps/single-workspace/src/transport/network-proxy-broker-v2.js";

const policy = {
  version: 1,
  mode: "Restricted",
  destinations: ["https://registry.npmjs.org"],
} as const;

/** Real Unix client/HTTP response boundary, with controlled DNS and pending
 * upstream sockets. These are T2 lifecycle checks, not Internet qualification. */
describe("V2 CONNECT connection lifecycle (T2)", () => {
  const barrier = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((complete) => {
      resolve = complete;
    });
    return { promise, resolve };
  };
  const connectClient = (socketPath: string, earlyPayload = "") => {
    const client = createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let ended = false;
    const response = new Promise<string>((resolveResponse, rejectResponse) => {
      client.on("data", (data) => chunks.push(Buffer.from(data)));
      client.once("error", rejectResponse);
      client.once("end", () => {
        ended = true;
        resolveResponse(Buffer.concat(chunks).toString());
      });
      client.once("close", () => {
        if (!ended) resolveResponse(Buffer.concat(chunks).toString());
      });
      client.once("connect", () =>
        client.write(
          `CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n${earlyPayload}`,
        ),
      );
    });
    return { client, response };
  };

  it("returns a readable failure when an upstream closes before connecting", async () => {
    const upstream = new Socket();
    const dialed = barrier<void>();
    const broker = await openNetworkProxyBrokerV2(policy, {
      upstreamProxy: null,
      resolveAll: async () => ["8.8.8.8"],
      connect: (options) => {
        expect(options).toEqual({ host: "8.8.8.8", port: 443, family: 4 });
        dialed.resolve();
        return upstream;
      },
    });
    const attempt = connectClient(broker.socketPath);
    try {
      await dialed.promise;
      upstream.destroy();
      const response = await Promise.race([
        attempt.response,
        new Promise<string>((resolveTimeout) =>
          setTimeout(() => resolveTimeout("client still waiting"), 1000),
        ),
      ]);
      expect(response).toContain("502 Bad Gateway");
      expect(response).toContain("sandbox/upstream-connect-failed");
    } finally {
      attempt.client.destroy();
      await broker.close();
      await attempt.response.catch(() => undefined);
    }
  });

  it("closes the pending upstream when its client disconnects", async () => {
    const upstream = new Socket();
    const dialed = barrier<void>();
    const broker = await openNetworkProxyBrokerV2(policy, {
      upstreamProxy: null,
      resolveAll: async () => ["8.8.8.8"],
      connect: () => {
        dialed.resolve();
        return upstream;
      },
    });
    const attempt = connectClient(broker.socketPath);
    try {
      await dialed.promise;
      attempt.client.destroy();
      await vi.waitFor(() => expect(upstream.destroyed).toBe(true), {
        timeout: 1000,
      });
    } finally {
      attempt.client.destroy();
      await broker.close();
      await attempt.response.catch(() => undefined);
    }
  });

  it("bounds client bytes buffered behind a pending upstream", async () => {
    const upstream = new Socket();
    const dialed = barrier<void>();
    const broker = await openNetworkProxyBrokerV2(policy, {
      upstreamProxy: null,
      resolveAll: async () => ["8.8.8.8"],
      connect: () => {
        dialed.resolve();
        return upstream;
      },
    });
    const attempt = connectClient(broker.socketPath);
    try {
      await dialed.promise;
      attempt.client.write(Buffer.alloc(64 * 1024 + 1, 97));
      const response = await attempt.response;
      expect(response).toContain("502 Bad Gateway");
      expect(response).toContain("sandbox/proxy-buffer-limit");
      expect(upstream.destroyed).toBe(true);
    } finally {
      attempt.client.destroy();
      await broker.close();
      await attempt.response.catch(() => undefined);
    }
  });

  it("rejects ordinary HTTP requests instead of leaving them unanswered", async () => {
    const connect = vi.fn();
    const broker = await openNetworkProxyBrokerV2(policy, {
      upstreamProxy: null,
      connect,
    });
    try {
      const response = await new Promise<{
        status: number | undefined;
        body: string;
      }>((resolveResponse, rejectResponse) => {
        const request = httpRequest(
          { socketPath: broker.socketPath, path: "/", method: "GET" },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            incoming.once("end", () =>
              resolveResponse({
                status: incoming.statusCode,
                body: Buffer.concat(chunks).toString(),
              }),
            );
          },
        );
        request.once("error", rejectResponse);
        request.end();
      });
      expect(response).toEqual({
        status: 405,
        body: "sandbox/connect-required",
      });
      expect(connect).not.toHaveBeenCalled();
    } finally {
      await broker.close();
    }
  });

  it.each(["DNS", "connect"])(
    "bounds stalled %s with a readable timeout and cancellation",
    async (stage) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const started = barrier<void>();
      const upstream = new Socket();
      let operationSignal: AbortSignal | undefined;
      const broker = await openNetworkProxyBrokerV2(policy, {
        upstreamProxy: null,
        resolveAll: async (_hostname, signal) => {
          operationSignal = signal;
          if (stage === "connect") return ["8.8.8.8"];
          started.resolve();
          return new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        },
        connect: () => {
          started.resolve();
          return upstream;
        },
      });
      const attempt = connectClient(broker.socketPath);
      try {
        await started.promise;
        await vi.advanceTimersByTimeAsync(10_001);
        expect(await attempt.response).toContain("504 Gateway Timeout");
        expect(operationSignal?.aborted).toBe(true);
        if (stage === "connect") expect(upstream.destroyed).toBe(true);
      } finally {
        attempt.client.destroy();
        await broker.close();
        await attempt.response.catch(() => undefined);
        vi.useRealTimers();
      }
    },
  );

  it("preserves early bytes and a large response under backpressure", async () => {
    const lookupStarted = barrier<void>();
    const allowLookup = barrier<ReadonlyArray<string>>();
    const sent = "early-client-bytes|later-client-bytes";
    const payload = "opaque-response|".repeat(150_000);
    let received = "";
    const origin = netServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        received += chunk.toString();
        if (received.length === sent.length) socket.end(payload);
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      origin.once("error", rejectListen);
      origin.listen(0, "127.0.0.1", resolveListen);
    });
    const address = origin.address();
    if (address === null || typeof address === "string")
      throw new Error("no fixture TCP port");
    const broker = await openNetworkProxyBrokerV2(policy, {
      upstreamProxy: null,
      resolveAll: () => {
        lookupStarted.resolve();
        return allowLookup.promise;
      },
      connect: () =>
        createConnection({ host: "127.0.0.1", port: address.port }),
    });
    const attempt = connectClient(broker.socketPath, "early-client-bytes|");
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await lookupStarted.promise;
      attempt.client.write("later-client-bytes");
      attempt.client.pause();
      allowLookup.resolve(["8.8.8.8"]);
      resumeTimer = setTimeout(() => attempt.client.resume(), 50);
      expect(await attempt.response).toBe(
        `HTTP/1.1 200 Connection Established\r\n\r\n${payload}`,
      );
      expect(received).toBe(sent);
    } finally {
      clearTimeout(resumeTimer);
      attempt.client.destroy();
      await broker.close();
      await attempt.response.catch(() => undefined);
      await new Promise<void>((resolveClose) =>
        origin.close(() => resolveClose()),
      );
    }
  });
});
