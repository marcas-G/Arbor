import { existsSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";

const [socketPath, portText, readyPath] = process.argv.slice(2);
if (
  socketPath !== "/arbor/network/egress.sock" ||
  !/^\d{4,5}$/.test(portText ?? "") ||
  readyPath !== "/tmp/arbor-network-ready"
)
  process.exit(127);

const sockets = new Set();
const track = (a, b) => {
  sockets.add(a);
  sockets.add(b);
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
  a.on("close", () => {
    sockets.delete(a);
    b.destroy();
  });
  b.on("close", () => {
    sockets.delete(b);
    a.destroy();
  });
};

const previewSocketPath = "/arbor/network/preview.sock";
const openPreviewChannel = () => {
  if (!existsSync(previewSocketPath)) return Promise.resolve();
  return new Promise((resolve) => {
    const control = createConnection({ path: previewSocketPath });
    sockets.add(control);
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    let buffer = "";
    control.once("connect", () => {
      control.write("REGISTER\n");
      done();
    });
    control.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        const match = /^DIAL\s+([a-f0-9]+)\s+(\d{1,5})$/.exec(line);
        if (match === null) continue;
        const token = match[1];
        const targetPort = Number(match[2]);
        const hostStream = createConnection({ path: previewSocketPath });
        const localTarget = createConnection(targetPort, "127.0.0.1");
        track(hostStream, localTarget);
        let hostReady = false;
        let localReady = false;
        const startPipe = () => {
          if (!hostReady || !localReady) return;
          hostStream.pipe(localTarget);
          localTarget.pipe(hostStream);
        };
        hostStream.once("connect", () => {
          hostStream.write(`STREAM ${token}\n`);
          hostReady = true;
          startPipe();
        });
        localTarget.once("connect", () => {
          localReady = true;
          startPipe();
        });
      }
    });
    control.on("error", () => done());
    control.on("close", () => {
      sockets.delete(control);
      done();
    });
  });
};

const server = createServer((client) => {
  const channel = createConnection({ path: socketPath });
  track(client, channel);
  client.pipe(channel);
  channel.pipe(client);
});
server.maxConnections = 32;
server.on("error", () => process.exit(127));

const gitSocketPath = "/arbor/network/git-proxy.sock";
let gitProxyServer;
const listenGitProxyIfPresent = () => {
  if (!existsSync(gitSocketPath)) return Promise.resolve();
  return new Promise((resolveListen, rejectListen) => {
    gitProxyServer = createServer((client) => {
      const channel = createConnection({ path: gitSocketPath });
      track(client, channel);
      client.pipe(channel);
      channel.pipe(client);
    });
    gitProxyServer.maxConnections = 32;
    gitProxyServer.on("error", rejectListen);
    gitProxyServer.listen(Number(portText) + 1, "127.0.0.1", resolveListen);
  });
};

server.listen(Number(portText), "127.0.0.1", () => {
  void listenGitProxyIfPresent()
    .then(() => openPreviewChannel())
    .then(() => writeFileSync(readyPath, "ready", { flag: "wx", mode: 0o600 }))
    .catch(() => process.exit(127));
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.once(signal, () => {
    for (const socket of sockets) socket.destroy();
    if (gitProxyServer !== undefined) {
      gitProxyServer.close();
    }
    server.close(() => process.exit(0));
  });
}
