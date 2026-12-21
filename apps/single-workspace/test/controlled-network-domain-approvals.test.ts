import type { InboxViewRes } from "@arbor/api-contracts";
import { DOMAIN_APPROVAL_TIMEOUT_MS } from "@arbor/domain";
import {
  ActionApprovalStore,
  ExecutableApprovalStore,
  ProjectionQueryPort,
  TransactionPort,
  WorkspacePermissionStore,
  WorkspaceRepository,
  WorkspaceSandboxAuthorizationStore,
} from "@arbor/ports";
import { downloadPublicHttp } from "@arbor/tool-runtime";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import { createDomainEgressRuntimeWiring } from "../src/composition/domain-egress-wiring.js";
import {
  createDomainEgressCoordinator,
  type DomainEgressBypassAuditEvent,
} from "../src/transport/domain-egress-coordinator.js";
import { openNetworkProxyBrokerV2 } from "../src/transport/network-proxy-broker-v2.js";
import {
  createE2eFixture,
  createMockConnectSocket,
  executionId,
  humanPrincipal,
  NOW,
  projectId,
  restrictedEmptyPolicy,
  sendProxyRaw,
  workspaceId,
} from "./controlled-network-domain-approvals-support.js";

const requireId = (ids: ReadonlyArray<string>, index: number): string => {
  const value = ids[index];
  if (value === undefined) {
    throw new Error(`Expected approvalId at index ${index}`);
  }
  return value;
};

const buildSharedRuntime = async (
  fixture: Awaited<ReturnType<typeof createE2eFixture>>,
  options?: {
    readonly timeoutMs?: number;
    readonly onBypassAudit?: (event: DomainEgressBypassAuditEvent) => void;
    readonly onApprovalCreated?: (approvalId: string) => void;
  },
) => {
  const services = await fixture.run(
    Effect.gen(function* () {
      return {
        tx: yield* TransactionPort,
        actionApprovals: yield* ActionApprovalStore,
        executableApprovals: yield* ExecutableApprovalStore,
        workspacePermissions: yield* WorkspacePermissionStore,
        workspaces: yield* WorkspaceRepository,
        authorizations: yield* WorkspaceSandboxAuthorizationStore,
      };
    }),
  );

  const coordinator = createDomainEgressCoordinator({
    tx: services.tx,
    actionApprovals: services.actionApprovals,
    workspacePermissions: services.workspacePermissions,
    timeoutMs: options?.timeoutMs ?? 5_000,
    pollIntervalMs: 25,
    ...(options?.onBypassAudit === undefined
      ? {}
      : { onBypassAudit: options.onBypassAudit }),
    onApprovalCreated: (record) =>
      options?.onApprovalCreated?.(record.approvalId),
  });

  return { services, coordinator };
};

const openTestBroker = (
  coordinator: ReturnType<typeof createDomainEgressCoordinator>,
  isVerificationCopy = false,
) =>
  openNetworkProxyBrokerV2(restrictedEmptyPolicy, {
    upstreamProxy: null,
    resolveAll: async () => ["93.184.216.34"],
    connect: () => createMockConnectSocket("TLS-OK") as never,
    authorizeConnect: ({ hostname, port, signal }) =>
      coordinator.authorize({
        projectId,
        workspaceId,
        executionId,
        hostname,
        port,
        initiator: "sandbox-proxy",
        networkPolicy: restrictedEmptyPolicy,
        isVerificationCopy,
        signal,
      }),
  });

describe("V4-S1 controlled network & shared Domain approvals (#425 + #426)", () => {
  let dbFactory: CurrentSchemaTestDatabaseFactory;

  beforeAll(async () => {
    dbFactory = await createCurrentSchemaTestDatabaseFactory();
  }, 120_000);

  afterAll(() => {
    dbFactory?.cleanup();
  });

  it("exposes the frozen 300s default approval timeout constant", () => {
    expect(DOMAIN_APPROVAL_TIMEOUT_MS).toBe(300_000);
  });

  it("allows preset domains via proxy CONNECT and fetch@1 while rejecting plaintext HTTP (:80)", async () => {
    const fixture = await createE2eFixture(dbFactory);
    try {
      const { services } = await buildSharedRuntime(fixture);
      const wiring = createDomainEgressRuntimeWiring();
      wiring.bindCoordinator(services);

      const broker = await openNetworkProxyBrokerV2(restrictedEmptyPolicy, {
        upstreamProxy: null,
        resolveAll: async () => ["104.16.25.34"],
        connect: () => createMockConnectSocket("NPM-OK") as never,
        authorizeConnect: ({ hostname, port, signal }) =>
          wiring.authorizeProxyConnect({
            executionId,
            networkPolicy: restrictedEmptyPolicy,
            hostname,
            port,
            signal,
          }),
      });
      try {
        // Preset exact + wildcard subdomain pass over HTTPS CONNECT (:443)
        const npmRes = await sendProxyRaw(
          broker.socketPath,
          "CONNECT registry.npmjs.org:443 HTTP/1.1\r\nHost: registry.npmjs.org:443\r\n\r\n",
        );
        expect(npmRes).toContain("200 Connection Established");

        const ghSubRes = await sendProxyRaw(
          broker.socketPath,
          "CONNECT raw.githubusercontent.com:443 HTTP/1.1\r\nHost: raw.githubusercontent.com:443\r\n\r\n",
        );
        expect(ghSubRes).toContain("200 Connection Established");

        // Plaintext HTTP (:80) is rejected even for preset domains (R5)
        const httpRes = await sendProxyRaw(
          broker.socketPath,
          "GET http://registry.npmjs.org/effect HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n",
        );
        expect(httpRes).toContain("403 Forbidden");

        // fetch@1 allows HTTPS preset domain and denies plaintext HTTP in Restricted
        const fetchHttps = await wiring.authorizeFetchDomain({
          projectId,
          workspaceId,
          executionId,
          url: new URL("https://registry.npmjs.org/effect"),
          signal: new AbortController().signal,
        });
        expect(fetchHttps).toMatchObject({
          allowed: true,
          source: "PresetAllowlist",
        });

        const fetchHttp = await wiring.authorizeFetchDomain({
          projectId,
          workspaceId,
          executionId,
          url: new URL("http://registry.npmjs.org/effect"),
          signal: new AbortController().signal,
        });
        expect(fetchHttp).toEqual({
          allowed: false,
          reason: "sandbox/https-required",
        });
      } finally {
        await broker.close();
        await wiring.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("coalesces concurrent proxy CONNECT + fetch@1 to one Domain approval, projects dap: inbox target, and supports ApproveOnce vs ApproveAndRemember", async () => {
    const fixture = await createE2eFixture(dbFactory);
    try {
      const createdIds: string[] = [];
      const { coordinator } = await buildSharedRuntime(fixture, {
        onApprovalCreated: (id) => createdIds.push(id),
      });
      const broker = await openTestBroker(coordinator);
      try {
        // Launch 2 proxy CONNECTs + 1 fetch@1 concurrently to the same unlisted host
        const p1 = sendProxyRaw(
          broker.socketPath,
          "CONNECT api.partner.example:443 HTTP/1.1\r\nHost: api.partner.example:443\r\n\r\n",
        );
        const p2 = sendProxyRaw(
          broker.socketPath,
          "CONNECT api.partner.example:443 HTTP/1.1\r\nHost: api.partner.example:443\r\n\r\n",
        );
        const f1 = coordinator.authorize({
          projectId,
          workspaceId,
          executionId,
          hostname: "api.partner.example",
          port: 443,
          initiator: "fetch",
          networkPolicy: restrictedEmptyPolicy,
          signal: new AbortController().signal,
        });

        // Wait until the single coalesced approval is created AND all 3 requests
        // (both Unix socket CONNECTs + in-process fetch@1) are waiting on it.
        await viWaitFor(() => createdIds.length === 1);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(createdIds).toHaveLength(1);
        const firstApprovalId = requireId(createdIds, 0);

        // Verify ProjectionQueryPort projects the dap: inbox entry with DomainApproval target
        const inboxBefore = await fixture.run(
          Effect.gen(function* () {
            const queries = yield* ProjectionQueryPort;
            const res = yield* queries.query<
              { readonly workspaceId: typeof workspaceId },
              InboxViewRes
            >("inbox-view", { workspaceId });
            return res.value;
          }),
        );
        const domainEntries = inboxBefore.unconsumed.filter(
          (entry) => entry.target?.kind === "DomainApproval",
        );
        expect(domainEntries).toHaveLength(1);
        expect(domainEntries[0]?.target).toMatchObject({
          kind: "DomainApproval",
          approvalId: firstApprovalId,
          revision: 0,
          targetDomain: "api.partner.example",
          port: 443,
        });

        // Resolve once -> ALL 3 concurrent requests unblock and inbox entry is consumed
        const onceReceipt = await fixture.submitCommand("ResolveApproval", {
          approvalId: firstApprovalId,
          expectedRevision: 0,
          decision: "ApproveOnce",
          reason: null,
        });
        expect(onceReceipt.resolution._tag).toBe("Committed");
        coordinator.notifyResolved(firstApprovalId);

        const [r1, r2, rf1] = await Promise.all([p1, p2, f1]);
        expect(r1).toContain("200 Connection Established");
        expect(r2).toContain("200 Connection Established");
        expect(rf1).toMatchObject({ allowed: true });

        const inboxAfterOnce = await fixture.run(
          Effect.gen(function* () {
            const queries = yield* ProjectionQueryPort;
            const res = yield* queries.query<
              { readonly workspaceId: typeof workspaceId },
              InboxViewRes
            >("inbox-view", { workspaceId });
            return res.value;
          }),
        );
        expect(
          inboxAfterOnce.unconsumed.filter(
            (entry) => entry.target?.kind === "DomainApproval",
          ),
        ).toHaveLength(0);

        // ApproveOnce did NOT remember: next request prompts again
        const p3 = sendProxyRaw(
          broker.socketPath,
          "CONNECT api.partner.example:443 HTTP/1.1\r\nHost: api.partner.example:443\r\n\r\n",
        );
        await viWaitFor(() => createdIds.length === 2);
        const secondApprovalId = requireId(createdIds, 1);

        // Resolve with ApproveAndRemember -> persists rule_kind='Domain'
        const rememberReceipt = await fixture.submitCommand("ResolveApproval", {
          approvalId: secondApprovalId,
          expectedRevision: 0,
          decision: "ApproveAndRemember",
          reason: null,
          rememberPatternMode: "Exact",
          rememberExpiresAt: null,
        });
        expect(rememberReceipt.resolution._tag).toBe("Committed");
        coordinator.notifyResolved(secondApprovalId);
        expect(await p3).toContain("200 Connection Established");

        // Subsequent proxy CONNECT and fetch@1 pass immediately without prompting
        const p4 = await sendProxyRaw(
          broker.socketPath,
          "CONNECT api.partner.example:443 HTTP/1.1\r\nHost: api.partner.example:443\r\n\r\n",
        );
        expect(p4).toContain("200 Connection Established");
        const f2 = await coordinator.authorize({
          projectId,
          workspaceId,
          executionId,
          hostname: "api.partner.example",
          port: 443,
          initiator: "fetch",
          networkPolicy: restrictedEmptyPolicy,
        });
        expect(f2).toEqual({ allowed: true, source: "RememberedDomain" });
        expect(createdIds).toHaveLength(2);
      } finally {
        await broker.close();
        await coordinator.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("handles RejectWithFeedback, timeout expiration (403), Bypass audit, and verification-copy strict deny", async () => {
    const fixture = await createE2eFixture(dbFactory);
    try {
      const createdIds: string[] = [];
      const bypassAudits: DomainEgressBypassAuditEvent[] = [];
      const { services, coordinator } = await buildSharedRuntime(fixture, {
        timeoutMs: 140,
        onApprovalCreated: (id) => createdIds.push(id),
        onBypassAudit: (ev) => bypassAudits.push(ev),
      });
      const broker = await openTestBroker(coordinator, false);
      const verifierBroker = await openTestBroker(coordinator, true);
      try {
        // 1. RejectWithFeedback -> HTTP 403
        const rejectReq = sendProxyRaw(
          broker.socketPath,
          "CONNECT denied.example:443 HTTP/1.1\r\nHost: denied.example:443\r\n\r\n",
        );
        await viWaitFor(() => createdIds.length === 1);
        const rejectId = requireId(createdIds, 0);
        const rejectReceipt = await fixture.submitCommand("ResolveApproval", {
          approvalId: rejectId,
          expectedRevision: 0,
          decision: "RejectWithFeedback",
          reason: "Untrusted domain",
        });
        expect(rejectReceipt.resolution._tag).toBe("Committed");
        coordinator.notifyResolved(rejectId);
        const rejectRes = await rejectReq;
        expect(rejectRes).toContain("403 Forbidden");
        expect(rejectRes).toContain("sandbox/domain-approval-denied");

        // 2. Timeout -> marks Expired, returns HTTP 403
        const timeoutRes = await sendProxyRaw(
          broker.socketPath,
          "CONNECT slow-approval.example:443 HTTP/1.1\r\nHost: slow-approval.example:443\r\n\r\n",
        );
        expect(timeoutRes).toContain("403 Forbidden");
        expect(timeoutRes).toContain("sandbox/domain-approval-timeout");
        const expiredId = requireId(createdIds, 1);
        const expiredRow = await fixture.run(
          services.tx.transact(services.actionApprovals.findById(expiredId)),
        );
        expect(expiredRow._tag === "Some" && expiredRow.value.state).toBe(
          "Expired",
        );

        // 3. Remember a domain, then verify verification copy ignores remembered domains
        await fixture.run(
          services.tx.transact(
            services.workspacePermissions.putRule({
              ruleId: "wpr_domain_verify_check",
              projectId,
              workspaceId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "remembered.example",
              toolName: "network:domain",
              commandPattern: "remembered.example",
              expiresAt: null,
              createdAt: NOW,
              createdBy: humanPrincipal,
              revokedAt: null,
              revokedBy: null,
            }),
          ),
        );
        const verifierPreset = await sendProxyRaw(
          verifierBroker.socketPath,
          "CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n",
        );
        expect(verifierPreset).toContain("200 Connection Established");

        const approvalsBeforeVerifier = createdIds.length;
        const verifierRemembered = await sendProxyRaw(
          verifierBroker.socketPath,
          "CONNECT remembered.example:443 HTTP/1.1\r\nHost: remembered.example:443\r\n\r\n",
        );
        expect(verifierRemembered).toContain("403 Forbidden");
        expect(createdIds.length).toBe(approvalsBeforeVerifier);

        // 4. Bypass mode passes unlisted domain without approval + records audit
        const bypassModeReceipt = await fixture.submitCommand(
          "SetWorkspacePermissionMode",
          {
            workspaceId,
            permissionMode: "Bypass",
            expectedRevision: 0,
            reason: "Test bypass audit",
          },
        );
        expect(bypassModeReceipt.resolution._tag).toBe("Committed");
        const bypassRes = await sendProxyRaw(
          broker.socketPath,
          "CONNECT bypass-target.example:443 HTTP/1.1\r\nHost: bypass-target.example:443\r\n\r\n",
        );
        expect(bypassRes).toContain("200 Connection Established");
        expect(bypassAudits).toHaveLength(1);
        expect(bypassAudits[0]).toMatchObject({
          workspaceId,
          hostname: "bypass-target.example",
          initiator: "sandbox-proxy",
        });
      } finally {
        await verifierBroker.close();
        await broker.close();
        await coordinator.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("re-validates redirect targets in fetch@1 (INV-04) and cancels pending approvals on StopExecution, Revoke, and Restart", async () => {
    const fixture = await createE2eFixture(dbFactory);
    try {
      const createdIds: string[] = [];
      const { services, coordinator } = await buildSharedRuntime(fixture, {
        timeoutMs: 5_000,
        onApprovalCreated: (id) => createdIds.push(id),
      });
      const broker = await openTestBroker(coordinator);
      try {
        // 1. fetch@1 redirect from preset github.com -> unlisted redirect-dest.example triggers approval
        let hops = 0;
        const redirectFetch = downloadPublicHttp(
          { url: "https://github.com/start" },
          {
            resolveHost: async () => ["93.184.216.34"],
            authorizeTarget: ({ url, signal }) =>
              coordinator.authorize({
                projectId,
                workspaceId,
                executionId,
                hostname: url.hostname,
                port: 443,
                initiator: "fetch",
                networkPolicy: restrictedEmptyPolicy,
                signal,
              }),
            request: async ({ url }) => {
              hops += 1;
              if (url.hostname === "github.com") {
                return {
                  status: 302,
                  headers: { location: "https://redirect-dest.example/final" },
                  body: (async function* () {})(),
                  close: () => {},
                };
              }
              return {
                status: 200,
                headers: { "content-type": "text/plain" },
                body: (async function* () {
                  yield new TextEncoder().encode("redirect-body-ok");
                })(),
                close: () => {},
              };
            },
          },
        );
        await viWaitFor(() => createdIds.length === 1);
        const redirectApprovalId = requireId(createdIds, 0);
        await fixture.submitCommand("ResolveApproval", {
          approvalId: redirectApprovalId,
          expectedRevision: 0,
          decision: "ApproveOnce",
          reason: null,
        });
        coordinator.notifyResolved(redirectApprovalId);
        const redirectResult = await redirectFetch;
        expect(hops).toBe(2);
        expect(new TextDecoder().decode(redirectResult.bytes)).toBe(
          "redirect-body-ok",
        );

        // 2. StopExecution cancels pending Domain approval -> 403
        const stopReq = sendProxyRaw(
          broker.socketPath,
          "CONNECT stop-cancel.example:443 HTTP/1.1\r\nHost: stop-cancel.example:443\r\n\r\n",
        );
        await viWaitFor(() => createdIds.length === 2);
        const stopReceipt = await fixture.submitCommand("StopExecution", {
          executionId,
        });
        expect(stopReceipt.resolution._tag).toBe("Committed");
        expect(await stopReq).toContain("403 Forbidden");

        // 3. Remember a domain, start another pending approval, then RevokeWorkspaceSandboxAuthorization
        await fixture.run(
          services.tx.transact(
            services.workspacePermissions.putRule({
              ruleId: "wpr_domain_before_revoke",
              projectId,
              workspaceId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "kept-until-revoke.example",
              toolName: "network:domain",
              commandPattern: "kept-until-revoke.example",
              expiresAt: null,
              createdAt: NOW,
              createdBy: humanPrincipal,
              revokedAt: null,
              revokedBy: null,
            }),
          ),
        );
        const revokeReq = sendProxyRaw(
          broker.socketPath,
          "CONNECT revoke-cancel.example:443 HTTP/1.1\r\nHost: revoke-cancel.example:443\r\n\r\n",
        );
        await viWaitFor(() => createdIds.length === 3);
        const revokeReceipt = await fixture.submitCommand(
          "RevokeWorkspaceSandboxAuthorization",
          {
            workspaceId,
            expectedAuthorizationRevision: 1,
          },
        );
        expect(revokeReceipt.resolution._tag).toBe("Committed");
        expect(await revokeReq).toContain("403 Forbidden");

        // 4. Daemon restart (close) cancels pending Domain approvals while preserving remembered rules
        await fixture.run(
          services.tx.transact(
            services.workspacePermissions.putRule({
              ruleId: "wpr_domain_survives_restart",
              projectId,
              workspaceId,
              ruleKind: "Domain",
              matchMode: "Exact",
              targetPattern: "survives-restart.example",
              toolName: "network:domain",
              commandPattern: "survives-restart.example",
              expiresAt: null,
              createdAt: NOW,
              createdBy: humanPrincipal,
              revokedAt: null,
              revokedBy: null,
            }),
          ),
        );
        const restartReq = sendProxyRaw(
          broker.socketPath,
          "CONNECT restart-cancel.example:443 HTTP/1.1\r\nHost: restart-cancel.example:443\r\n\r\n",
        );
        await viWaitFor(() => createdIds.length === 4);
        await coordinator.close();
        expect(await restartReq).toContain("403 Forbidden");

        // Remembered domain survives restart in a fresh coordinator instance
        const coordinatorAfterRestart = createDomainEgressCoordinator({
          tx: services.tx,
          actionApprovals: services.actionApprovals,
          workspacePermissions: services.workspacePermissions,
        });
        try {
          const afterRestart = await coordinatorAfterRestart.authorize({
            projectId,
            workspaceId,
            executionId,
            hostname: "survives-restart.example",
            port: 443,
            initiator: "fetch",
            networkPolicy: restrictedEmptyPolicy,
          });
          expect(afterRestart).toEqual({
            allowed: true,
            source: "RememberedDomain",
          });
        } finally {
          await coordinatorAfterRestart.close();
        }
      } finally {
        await broker.close();
        await coordinator.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });
});

const viWaitFor = async (
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
};
