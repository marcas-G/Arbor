import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetExecutionMessageLinks } from "../src/transport/conversation-progress-bridge.js";

export const createM3bTestHarness = () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  const makeTmp = (prefix = "arbor-m3b-"): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  const addCleanup = (fn: () => Promise<void> | void): void => {
    cleanups.push(fn);
  };

  const cleanup = async (): Promise<void> => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    __resetExecutionMessageLinks();
  };

  return { makeTmp, addCleanup, cleanup };
};

export const runNodeProbe = (
  script: string,
  args: ReadonlyArray<string>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script, ...args],
      { encoding: "utf8" },
      (err, stdout) => {
        if (err !== null) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });

export const rawSocketQuery = (
  socketPath: string,
  payload: string,
): Promise<string> =>
  runNodeProbe(
    "import {createConnection} from 'node:net';" +
      "const c=createConnection({path:process.argv[1]});" +
      "const b=[];" +
      "c.on('data',d=>b.push(d));" +
      "c.on('error',e=>{console.error(e);process.exit(1);});" +
      "c.on('close',()=>process.stdout.write(Buffer.concat(b)));" +
      "c.on('connect',()=>c.end(process.argv[2]+'\\n'));",
    [socketPath, payload],
  );

export const sendRawTcpHttpRequest = (
  host: string,
  port: number,
  rawRequest: string,
): Promise<string> =>
  runNodeProbe(
    "import {createConnection} from 'node:net';" +
      "const s=createConnection({host:process.argv[1],port:Number(process.argv[2])});" +
      "const b=[];" +
      "s.on('data',d=>b.push(d));" +
      "s.on('error',e=>{console.error(e);process.exit(1);});" +
      "s.on('end',()=>process.stdout.write(Buffer.concat(b)));" +
      "s.on('connect',()=>s.end(process.argv[3]));",
    [host, String(port), rawRequest],
  );

export const probeWebSocketUpgradeStatus = async (
  port: number,
): Promise<number> => {
  const resText = await sendRawTcpHttpRequest(
    "127.0.0.1",
    port,
    `GET /ws HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`,
  );
  const match = /^HTTP\/1\.[01]\s+(\d{3})/u.exec(resText);
  return Number(match?.[1] ?? 0);
};

export const connectPreviewControlAndStreamBinary = (
  sockPath: string,
  binaryPayload: Buffer,
): Promise<{ readonly close: () => void }> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import {createConnection} from 'node:net';" +
          "const bin=Buffer.from(process.argv[2],'base64');" +
          "const c=createConnection({path:process.argv[1]});" +
          "c.on('error',()=>process.exit(1));" +
          "c.on('connect',()=>{c.write('REGISTER\\n');process.stdout.write('READY\\n');});" +
          "c.on('data',d=>{" +
          "  const m=/^DIAL\\s+([a-f0-9]+)\\s+(\\d+)/u.exec(d.toString('utf8').trim());" +
          "  if(m){" +
          "    const s=createConnection({path:process.argv[1]});" +
          "    s.on('connect',()=>{s.write(Buffer.concat([Buffer.from('STREAM '+m[1]+'\\n','utf8'),bin]));s.end();});" +
          "  }" +
          "});",
        sockPath,
        binaryPayload.toString("base64"),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.once("data", () => {
      resolve({
        close: () => {
          child.kill("SIGKILL");
        },
      });
    });
    child.once("error", reject);
  });
