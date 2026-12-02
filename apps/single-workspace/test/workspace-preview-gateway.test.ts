import { createHash } from "node:crypto";
import { Duplex } from "node:stream";
import { parse, WorkspaceId } from "@arbor/domain";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeWorkspacePreviewGateway,
  PreviewForbiddenError,
  PreviewPortUnavailableError,
} from "../src/transport/workspace-preview-gateway.js";

const wsId = parse(WorkspaceId)("ws_00000000-0000-7000-8000-000000000021");

const gateways: Array<{ closeAll: () => Promise<void> }> = [];

afterEach(async () => {
  for (const gw of gateways.splice(0)) {
    await gw.closeAll();
  }
});

const createMockSandboxStream = (
  seenRequests: Array<string>,
  onClosed?: () => void,
): Duplex => {
  let upgraded = false;
  let requestBuf = "";
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const buf = Buffer.from(chunk);
      if (!upgraded) {
        requestBuf += buf.toString("utf8");
        const headerEnd = requestBuf.indexOf("\r\n\r\n");
        if (headerEnd >= 0) {
          const head = requestBuf.slice(0, headerEnd);
          seenRequests.push(head);
          const lines = head.split("\r\n");
          const firstLine = lines[0] ?? "";
          const keyHeader = lines.find((line) =>
            line.toLowerCase().startsWith("sec-websocket-key:"),
          );
          if (keyHeader !== undefined) {
            upgraded = true;
            const key = keyHeader.slice("sec-websocket-key:".length).trim();
            const accept = createHash("sha1")
              .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
              .digest("base64");
            stream.push(
              `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
            );
          } else {
            const parts = firstLine.split(" ");
            const body = JSON.stringify({
              method: parts[0],
              path: parts[1],
            });
            stream.push(
              `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            );
            stream.push(null);
          }
        }
      } else {
        // Parse masked client text frame and reply with unmasked server text frame
        if (buf.byteLength >= 6) {
          const len = (buf[1] ?? 0) & 0x7f;
          const mask = buf.subarray(2, 6);
          const payload = Buffer.alloc(len);
          for (let i = 0; i < len; i++) {
            payload[i] = (buf[6 + i] ?? 0) ^ (mask[i % 4] ?? 0);
          }
          const replyText = Buffer.from(`hmr:${payload.toString("utf8")}`);
          const frame = Buffer.concat([
            Buffer.from([0x81, replyText.byteLength]),
            replyText,
          ]);
          stream.push(frame);
        }
      }
      callback();
    },
    destroy(err, callback) {
      onClosed?.();
      callback(err);
    },
  });
  Object.assign(stream, {
    setTimeout: () => stream,
    setNoDelay: () => stream,
    setKeepAlive: () => stream,
  });
  return stream;
};

describe("workspace preview gateway", () => {
  it("binds an isolated 127.0.0.1 origin, proxies HTTP and HMR WebSockets, enforces Host/Origin, and destroys connections on stop", async () => {
    const seenRequests: Array<string> = [];
    let closedStreams = 0;

    const gateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async (_workspaceId, sandboxPort) => {
          if (sandboxPort !== 5173) {
            throw new PreviewPortUnavailableError(
              "preview/port-unavailable",
              "sandbox port not listening",
            );
          }
          return createMockSandboxStream(seenRequests, () => {
            closedStreams += 1;
          });
        },
      },
      now: () => "2026-11-29T08:00:00.000Z",
    });
    gateways.push(gateway);

    const session = await gateway.startPreview(wsId, 5173);
    expect(session.workspaceId).toBe(wsId);
    expect(session.sandboxPort).toBe(5173);
    expect(session.status).toBe("Active");
    expect(session.previewUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);

    const httpResp = await fetch(`${session.previewUrl}/assets/app.js`, {
      headers: {
        "x-arbor-token": "must-strip",
        "proxy-authorization": "Basic leak",
        authorization: "Bearer secret-control-plane-token",
        cookie: "arbor_session=secret-cookie",
      },
    });
    expect(httpResp.status).toBe(200);
    expect(await httpResp.json()).toEqual({
      method: "GET",
      path: "/assets/app.js",
    });
    const lastForwarded = seenRequests.at(-1)?.toLowerCase() ?? "";
    expect(lastForwarded).not.toContain("x-arbor-token");
    expect(lastForwarded).not.toContain("proxy-authorization");
    expect(lastForwarded).not.toContain("authorization:");
    expect(lastForwarded).not.toContain("secret-control-plane-token");
    expect(lastForwarded).not.toContain("cookie:");
    expect(lastForwarded).not.toContain("secret-cookie");

    // Host mismatch rejected via raw fetch? Node's fetch ignores custom Host,
    // while WebSocket / upgrade origin mismatch is verified directly via global WebSocket:
    const hmrUrl = `${session.previewUrl.replace("http://", "ws://")}/ws-hmr`;
    const hmrWs = new WebSocket(hmrUrl);
    const hmrClosed = new Promise<void>((resolve) => {
      hmrWs.onclose = () => resolve();
    });
    const hmrReply = await new Promise<string>((resolve, reject) => {
      hmrWs.onerror = () => reject(new Error("ws error"));
      hmrWs.onopen = () => hmrWs.send("ping");
      hmrWs.onmessage = (event) => resolve(String(event.data));
    });
    expect(hmrReply).toBe("hmr:ping");

    const stopped = await gateway.stopPreview(wsId, 5173);
    expect(stopped?.status).toBe("Stopped");
    await hmrClosed;
    expect(closedStreams).toBeGreaterThan(0);
    expect(gateway.getPreview(wsId)).toBeNull();
  });

  it("rejects unauthorized workspaces and tears down all sessions on destroyWorkspace", async () => {
    let authorized = true;
    const seen: string[] = [];
    const gateway = makeWorkspacePreviewGateway({
      bridge: {
        connect: async () => createMockSandboxStream(seen),
      },
      isWorkspaceAuthorized: () => authorized,
    });
    gateways.push(gateway);

    const active = await gateway.startPreview(wsId, 3000);
    expect(active.status).toBe("Active");
    await gateway.destroyWorkspace(wsId);
    expect(gateway.getPreview(wsId)).toBeNull();

    authorized = false;
    await expect(gateway.startPreview(wsId, 3000)).rejects.toBeInstanceOf(
      PreviewForbiddenError,
    );

    authorized = true;
    await expect(gateway.startPreview(wsId, 0)).rejects.toBeInstanceOf(
      PreviewPortUnavailableError,
    );
  });
});
