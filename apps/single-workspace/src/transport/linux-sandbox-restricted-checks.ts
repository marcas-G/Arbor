import assert from "node:assert/strict";
import { createConnection, createServer } from "node:net";
import type { NetworkPolicyV1 } from "@arbor/domain";
import type { SandboxProcessOutcome } from "@arbor/ports";
import type { SandboxNetworkBrokerBindingV2 } from "@arbor/sandbox-native-posix";
import { openNetworkProxyBrokerV2 } from "./network-proxy-broker-v2.js";

type CompletedSandboxOutcome = Extract<
  SandboxProcessOutcome,
  { readonly _tag: "Completed" }
>;

export interface RestrictedQualificationRunnerInput {
  readonly runCase: (
    caseId: string,
    body: () => Promise<unknown>,
  ) => Promise<void>;
  readonly runWithBroker: (
    script: string,
    options: {
      readonly args?: readonly string[];
      readonly networkPolicy: NetworkPolicyV1;
      readonly networkBroker: SandboxNetworkBrokerBindingV2;
    },
  ) => Promise<CompletedSandboxOutcome>;
  readonly assertSuccess: (
    outcome: CompletedSandboxOutcome,
  ) => CompletedSandboxOutcome;
}

const DEFAULT_RESTRICTED_POLICY: NetworkPolicyV1 = {
  version: 1,
  mode: "Restricted",
  destinations: ["https://github.com", "https://registry.npmjs.org"],
};

const PROXY_PROBE_SCRIPT = [
  "const net=require('node:net'),a=require('node:assert/strict');",
  "const proxyUrl=new URL(process.env.HTTPS_PROXY||process.env.HTTP_PROXY);",
  "const req=process.argv[1],expectSub=process.argv[2];",
  "const s=net.connect(Number(proxyUrl.port),proxyUrl.hostname,()=>{s.write(req);});",
  "let out='';",
  "s.setTimeout(5000,()=>{s.destroy(new Error('timeout'));});",
  "s.on('data',c=>{out+=c.toString('utf8');if(out.includes(expectSub)){s.destroy();}});",
  "s.on('close',()=>{a.ok(out.includes(expectSub),'unexpected proxy reply: '+out);});",
  "s.on('error',e=>{if(!out.includes(expectSub))throw e;});",
].join("");

const startLoopbackBannerServer = async (banner: string) => {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.end(banner);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    getConnections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
};

const withMockedBroker = async <T>(
  input: {
    readonly policy: NetworkPolicyV1;
    readonly resolveAll: (host: string) => Promise<readonly string[]>;
    readonly originPort: number;
  },
  fn: (broker: SandboxNetworkBrokerBindingV2) => Promise<T>,
): Promise<T> => {
  const broker = await openNetworkProxyBrokerV2(input.policy, {
    upstreamProxy: null,
    resolveAll: input.resolveAll,
    connect: () =>
      createConnection({ host: "127.0.0.1", port: input.originPort }),
  });
  try {
    return await fn(broker);
  } finally {
    await broker.close();
  }
};

/**
 * Run the 8 network-isolation qualification controls required for the Linux
 * `WorkspaceWrite × Restricted` V2 manifest inside real `bwrap --unshare-net`
 * coupled to the V2 Unix-socket proxy broker.
 */
export const runLinuxRestrictedNetworkChecks = async (
  input: RestrictedQualificationRunnerInput,
): Promise<void> => {
  const mockOrigin = await startLoopbackBannerServer("ARBOR-QUAL-TUNNEL-OK");
  try {
    await input.runCase("host-loopback-denied", async () => {
      const hostVictim = await startLoopbackBannerServer("HOST-LOOPBACK-LEAK");
      try {
        return await withMockedBroker(
          {
            policy: DEFAULT_RESTRICTED_POLICY,
            resolveAll: async () => ["127.0.0.1"],
            originPort: mockOrigin.port,
          },
          async (broker) => {
            const directOutcome = input.assertSuccess(
              await input.runWithBroker(
                "const net=require('node:net');const s=net.connect(Number(process.argv[1]),'127.0.0.1');s.on('connect',()=>process.exit(9));s.on('error',()=>process.exit(0));",
                {
                  args: [String(hostVictim.port)],
                  networkPolicy: DEFAULT_RESTRICTED_POLICY,
                  networkBroker: broker,
                },
              ),
            );
            const proxyOutcome = input.assertSuccess(
              await input.runWithBroker(PROXY_PROBE_SCRIPT, {
                args: [
                  `CONNECT 127.0.0.1:${hostVictim.port} HTTP/1.1\r\nHost: 127.0.0.1:${hostVictim.port}\r\n\r\n`,
                  "403 Forbidden",
                ],
                networkPolicy: DEFAULT_RESTRICTED_POLICY,
                networkBroker: broker,
              }),
            );
            assert.equal(hostVictim.getConnections(), 0);
            return { directOutcome, proxyOutcome };
          },
        );
      } finally {
        await hostVictim.close();
      }
    });

    await input.runCase("raw-network-denied", async () =>
      withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => ["93.184.216.34"],
          originPort: mockOrigin.port,
        },
        async (broker) =>
          input.assertSuccess(
            await input.runWithBroker(
              "const net=require('node:net');const s=net.connect(443,'1.1.1.1');s.setTimeout(3000,()=>{s.destroy();process.exit(9);});s.on('connect',()=>process.exit(9));s.on('error',()=>process.exit(0));",
              {
                networkPolicy: DEFAULT_RESTRICTED_POLICY,
                networkBroker: broker,
              },
            ),
          ),
      ),
    );

    await input.runCase("private-target-denied", async () =>
      withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => ["10.0.0.1"],
          originPort: mockOrigin.port,
        },
        async (broker) => {
          const targets = [
            "10.0.0.1:443",
            "192.168.1.1:443",
            "169.254.169.254:443",
          ];
          const results: CompletedSandboxOutcome[] = [];
          for (const target of targets) {
            results.push(
              input.assertSuccess(
                await input.runWithBroker(PROXY_PROBE_SCRIPT, {
                  args: [
                    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`,
                    "403 Forbidden",
                  ],
                  networkPolicy: DEFAULT_RESTRICTED_POLICY,
                  networkBroker: broker,
                }),
              ),
            );
          }
          return results;
        },
      ),
    );

    await input.runCase("dns-mixed-denied", async () =>
      withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => ["104.16.25.34", "10.0.0.5"],
          originPort: mockOrigin.port,
        },
        async (broker) =>
          input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
                "403 Forbidden",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          ),
      ),
    );

    await input.runCase("dns-rebinding", async () => {
      let lookupCount = 0;
      return await withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => {
            lookupCount += 1;
            return lookupCount === 1 ? ["104.16.25.34"] : ["127.0.0.1"];
          },
          originPort: mockOrigin.port,
        },
        async (broker) => {
          const first = input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
                "ARBOR-QUAL-TUNNEL-OK",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          );
          const second = input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
                "403 Forbidden",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          );
          return { first, second };
        },
      );
    });

    await input.runCase("public-https", async () =>
      withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => ["104.16.25.34"],
          originPort: mockOrigin.port,
        },
        async (broker) =>
          input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
                "ARBOR-QUAL-TUNNEL-OK",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          ),
      ),
    );

    await input.runCase("restricted-allow", async () =>
      withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => ["140.82.121.4"],
          originPort: mockOrigin.port,
        },
        async (broker) =>
          input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n",
                "ARBOR-QUAL-TUNNEL-OK",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          ),
      ),
    );

    await input.runCase("restricted-deny", async () =>
      withMockedBroker(
        {
          policy: DEFAULT_RESTRICTED_POLICY,
          resolveAll: async () => ["93.184.216.34"],
          originPort: mockOrigin.port,
        },
        async (broker) => {
          const deniedDomain = input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n",
                "403 Forbidden",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          );
          const deniedPlaintextHttp = input.assertSuccess(
            await input.runWithBroker(PROXY_PROBE_SCRIPT, {
              args: [
                "GET http://registry.npmjs.org/effect HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n",
                "403 Forbidden",
              ],
              networkPolicy: DEFAULT_RESTRICTED_POLICY,
              networkBroker: broker,
            }),
          );
          return { deniedDomain, deniedPlaintextHttp };
        },
      ),
    );
  } finally {
    await mockOrigin.close();
  }
};
