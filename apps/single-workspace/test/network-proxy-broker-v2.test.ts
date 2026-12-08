import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { ProjectId, parse } from "@arbor/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openNetworkProxyBrokerV2 } from "../src/transport/network-proxy-broker-v2.js";

const tempDirs: string[] = [];
const makeTempDir = async (prefix = "arbor-nb-v2-test-") => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const enabledPolicy = {
  version: 1,
  mode: "Enabled",
  destinations: [],
} as const;

const runUnixSocketClient = (
  socketPath: string,
  rawRequest: string,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const script =
      "import {createConnection} from 'node:net';" +
      "const c=createConnection({path:process.argv[1]});" +
      "const chunks=[];" +
      "c.on('data',d=>chunks.push(d));" +
      "c.once('error',e=>{process.stderr.write(String(e));process.exit(1);});" +
      "c.once('close',()=>process.stdout.write(Buffer.concat(chunks)));" +
      "c.once('connect',()=>c.write(process.argv[2]));";
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, socketPath, rawRequest],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(Buffer.concat(err).toString("utf8")));
        return;
      }
      resolve(Buffer.concat(out).toString("utf8"));
    });
  });

const createMockSocket = (
  onData: (chunk: Buffer, socket: Duplex) => void,
  succeedConnect = true,
): Duplex => {
  const sock = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      onData(Buffer.from(chunk), sock);
      callback();
    },
  });
  Object.assign(sock, {
    setTimeout: () => sock,
    setNoDelay: () => sock,
    setKeepAlive: () => sock,
  });
  queueMicrotask(() => {
    if (succeedConnect) {
      sock.emit("connect");
    } else {
      sock.destroy(new Error("ENETUNREACH"));
    }
  });
  return sock;
};

describe("network proxy broker v2", () => {
  it("supports IPv6 CONNECT dialing and falls back across validated address candidates", async () => {
    const dialed: Array<{ host: string; port: number; family: 4 | 6 }> = [];
    const broker = await openNetworkProxyBrokerV2(enabledPolicy, {
      upstreamProxy: null,
      resolveAll: async () => ["2606:4700:4700::1111", "8.8.8.8"],
      connect: (options) => {
        dialed.push(options);
        if (options.family === 6) {
          return createMockSocket(() => {}, false) as never;
        }
        return createMockSocket((chunk, socket) => {
          socket.push(chunk);
          socket.push(null);
        }, true) as never;
      },
    });
    try {
      const response = await runUnixSocketClient(
        broker.socketPath,
        "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\nhello-v6-fallback",
      );
      expect(response).toContain("HTTP/1.1 200 Connection Established");
      expect(response).toContain("hello-v6-fallback");
      expect(dialed).toEqual([
        { host: "2606:4700:4700::1111", port: 443, family: 6 },
        { host: "8.8.8.8", port: 443, family: 4 },
      ]);
    } finally {
      await broker.close();
    }
  });

  it("proxies Enabled HTTP port 80 GET/HEAD requests and returns 3xx redirects verbatim without following private Location", async () => {
    const dialed: Array<{ host: string; port: number; family: 4 | 6 }> = [];
    const broker = await openNetworkProxyBrokerV2(enabledPolicy, {
      upstreamProxy: null,
      resolveAll: async () => ["8.8.8.8"],
      connect: (options) => {
        dialed.push(options);
        return createMockSocket((chunk, socket) => {
          const text = chunk.toString("utf8");
          const firstLine = text.split("\r\n")[0] ?? "";
          if (firstLine.includes("/redirect")) {
            socket.push(
              "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9999/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            );
          } else {
            const pathPart = firstLine.split(" ")[1] ?? "/";
            const body = `ok:registry.npmjs.org:${pathPart}`;
            socket.push(
              `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            );
          }
          socket.push(null);
        }, true) as never;
      },
    });
    try {
      const ok = await runUnixSocketClient(
        broker.socketPath,
        "GET http://registry.npmjs.org/effect/-/effect-4.0.0.tgz HTTP/1.1\r\nHost: registry.npmjs.org\r\nConnection: close\r\n\r\n",
      );
      expect(ok).toContain("HTTP/1.1 200 OK");
      expect(ok).toContain("ok:registry.npmjs.org:/effect/-/effect-4.0.0.tgz");
      expect(dialed[0]).toEqual({ host: "8.8.8.8", port: 80, family: 4 });

      const redirect = await runUnixSocketClient(
        broker.socketPath,
        "GET http://registry.npmjs.org/redirect HTTP/1.1\r\nHost: registry.npmjs.org\r\nConnection: close\r\n\r\n",
      );
      expect(redirect).toContain("HTTP/1.1 302 Found");
      expect(redirect.toLowerCase()).toContain(
        "location: http://127.0.0.1:9999/secret",
      );

      const denied = await runUnixSocketClient(
        broker.socketPath,
        "GET http://127.0.0.1/admin HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
      );
      expect(denied).toContain("403");
      expect(denied).toContain("sandbox/network-denied");

      const originForm = await runUnixSocketClient(
        broker.socketPath,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
      );
      expect(originForm).toContain("405");
      expect(originForm).toContain("sandbox/connect-required");
    } finally {
      await broker.close();
    }
  });

  it("dials a configured host upstream proxy with host Basic credentials without exposing credentials or allowing localhost", async () => {
    const upstreamScript =
      "import {createServer} from 'node:http';" +
      "const seen=[];" +
      "const s=createServer((_q,r)=>r.writeHead(405).end());" +
      "s.on('connect',(req,sock,head)=>{" +
      "  seen.push({url:req.url,proxyAuth:req.headers['proxy-authorization']});" +
      "  sock.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');" +
      "  if(head.byteLength>0)sock.write(head);" +
      "  sock.on('data',c=>{sock.write(c);sock.end();});" +
      "});" +
      "s.listen(0,'127.0.0.1',()=>process.stdout.write(String(s.address().port)+'\\n'));" +
      "process.stdin.on('data',()=>{process.stdout.write(JSON.stringify(seen));s.close(()=>process.exit(0));});";

    const proxyProc = spawn(
      process.execPath,
      ["--input-type=module", "-e", upstreamScript],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const proxyPort = await new Promise<number>((resolve, reject) => {
      let buf = "";
      proxyProc.stdout.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) resolve(Number(buf.slice(0, nl).trim()));
      });
      proxyProc.once("error", reject);
    });

    const broker = await openNetworkProxyBrokerV2(enabledPolicy, {
      upstreamProxy: {
        httpsProxy: `http://corp-user:corp-secret@127.0.0.1:${proxyPort}`,
        noProxy: "direct.example.org",
      },
      resolveAll: async () => ["8.8.8.8"],
    });
    try {
      const response = await runUnixSocketClient(
        broker.socketPath,
        "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\nProxy-Authorization: Basic c2FuZGJveDpmYWtl\r\n\r\nvia-upstream",
      );
      expect(response).toContain("HTTP/1.1 200 Connection Established");
      expect(response).toContain("via-upstream");
      expect(response).not.toContain("corp-secret");

      const blockedLocal = await runUnixSocketClient(
        broker.socketPath,
        "CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n",
      );
      expect(blockedLocal).toContain("403 Forbidden");
      expect(blockedLocal).toContain("sandbox/network-denied");

      const remaining = await new Promise<string>((resolve) => {
        const chunks: Buffer[] = [];
        proxyProc.stdout.on("data", (d: Buffer) => chunks.push(d));
        proxyProc.once("close", () =>
          resolve(Buffer.concat(chunks).toString("utf8")),
        );
        proxyProc.stdin.write("dump\n");
      });
      expect(JSON.parse(remaining)).toEqual([
        {
          url: "registry.npmjs.org:443",
          proxyAuth: `Basic ${Buffer.from("corp-user:corp-secret").toString("base64")}`,
        },
      ]);
    } finally {
      await broker.close();
      proxyProc.kill();
    }
  });

  it("places broker sockets under ARBOR_DATA_DIR/nb instead of tmpdir and enforces sun_path bounds", async () => {
    const dataDir = await makeTempDir("arbor-data-");
    await chmod(dataDir, 0o700);
    vi.stubEnv("ARBOR_DATA_DIR", dataDir);
    const broker = await openNetworkProxyBrokerV2(enabledPolicy, {
      upstreamProxy: null,
    });
    try {
      expect(broker.socketDirectory.startsWith(join(dataDir, "nb"))).toBe(true);
      expect(broker.socketPath).toBe(
        join(broker.socketDirectory, "egress.sock"),
      );
    } finally {
      await broker.close();
    }

    const longBase = await makeTempDir("arbor-long-base-");
    const deepDir = join(
      longBase,
      "a".repeat(40),
      "b".repeat(40),
      "c".repeat(40),
    );
    await mkdir(deepDir, { recursive: true });
    const shortBroker = await openNetworkProxyBrokerV2(enabledPolicy, {
      socketBaseDirectory: deepDir,
      upstreamProxy: null,
    });
    try {
      expect(Buffer.byteLength(shortBroker.socketPath)).toBeLessThanOrEqual(
        104,
      );
      expect(shortBroker.socketDirectory.startsWith(join(dataDir, "nb"))).toBe(
        true,
      );
    } finally {
      await shortBroker.close();
    }
  });

  it("never falls back to tmpdir() when explicit socketBaseDirectory and env dirs are unset or too long (BE-P1-08)", async () => {
    const longBase = await makeTempDir("arbor-long-only-");
    const deepDir = join(
      longBase,
      "x".repeat(40),
      "y".repeat(40),
      "z".repeat(40),
    );
    await mkdir(deepDir, { recursive: true });
    vi.stubEnv("ARBOR_DATA_DIR", deepDir);
    vi.stubEnv("ARBOR_RUNTIME_DIR", deepDir);
    vi.stubEnv("XDG_RUNTIME_DIR", deepDir);
    vi.stubEnv("HOME", deepDir);
    await expect(
      openNetworkProxyBrokerV2(enabledPolicy, {
        socketBaseDirectory: deepDir,
        upstreamProxy: null,
      }),
    ).rejects.toThrow("sandbox/network-socket-path-too-long");
  });

  it("wires optional per-project git smart proxy socket into the broker binding", async () => {
    const projectId = parse(ProjectId)(
      "prj_00000000-0000-7000-8000-000000000042",
    );
    const broker = await openNetworkProxyBrokerV2(enabledPolicy, {
      upstreamProxy: null,
      gitCredentials: {
        projectId,
        hosts: ["github.com"],
        resolveCredential: async ({ host }) =>
          host === "github.com"
            ? { username: "x-access-token", password: "ghs_project_only" }
            : null,
      },
    });
    try {
      expect(broker.extraSocketNames).toContain("git-proxy.sock");
      expect(broker.gitProxyPort).toBe(3129);
      expect(broker.gitProxyHosts).toEqual(["github.com"]);
    } finally {
      await broker.close();
    }
  });
});
