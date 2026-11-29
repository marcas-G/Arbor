import { createConnection } from "node:net";

const operation = process.argv[2];
if (operation !== "get") {
  process.exit(0);
}

const socketPath =
  process.env.ARBOR_GIT_CREDENTIAL_SOCKET || "/arbor/network/git-cred.sock";

const readStdin = () =>
  new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () =>
      resolve(Buffer.concat(chunks).toString("utf8")),
    );
    process.stdin.on("error", () => resolve(""));
  });

const queryHost = (payload) =>
  new Promise((resolve) => {
    const client = createConnection({ path: socketPath });
    const chunks = [];
    client.setTimeout(5000, () => {
      client.destroy();
      resolve({});
    });
    client.on("data", (chunk) => chunks.push(chunk));
    client.on("error", () => resolve({}));
    client.on("close", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(typeof parsed === "object" && parsed !== null ? parsed : {});
      } catch {
        resolve({});
      }
    });
    client.on("connect", () => {
      client.end(`${JSON.stringify(payload)}\n`);
    });
  });

const safeValue = (value) =>
  typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value)
    ? value
    : null;

const raw = await readStdin();
let protocol = "";
let host = "";
for (const line of raw.split(/\r?\n/)) {
  if (line.length === 0) break;
  const eq = line.indexOf("=");
  if (eq <= 0) continue;
  const key = line.slice(0, eq);
  const val = line.slice(eq + 1);
  if (key === "protocol") protocol = val;
  if (key === "host") host = val;
}

if (protocol !== "https" || host.length === 0) {
  process.exit(0);
}

const reply = await queryHost({ protocol, host });
const username = safeValue(reply.username);
const password = safeValue(reply.password);
if (username !== null && password !== null) {
  process.stdout.write(`username=${username}\npassword=${password}\n`);
}
