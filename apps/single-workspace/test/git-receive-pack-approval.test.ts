import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxViewRes } from "@arbor/api-contracts";
import {
  ActionApprovalStore,
  ProjectionQueryPort,
  TransactionPort,
  WorkspacePermissionStore,
} from "@arbor/ports";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type CurrentSchemaTestDatabaseFactory,
  createCurrentSchemaTestDatabaseFactory,
} from "../../../tests/support/schema44-database.js";
import {
  createGitReceivePackCoordinator,
  type GitReceivePackBypassAuditEvent,
} from "../src/transport/git-receive-pack-coordinator.js";
import {
  openGitSmartHttpProxyServer,
  parseGitSmartHttpRoute,
} from "../src/transport/git-smart-http-proxy.js";
import {
  createE2eFixture,
  executionId,
  projectId,
  workspaceId,
} from "./controlled-network-domain-approvals-support.js";

const tempDirs: string[] = [];

const sendOverSocket = (
  socketPath: string,
  options: {
    readonly method: string;
    readonly path: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const bodyText = options.body ?? "";
    const headerEntries = Object.entries(options.headers ?? {})
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    const contentLenHeader =
      bodyText.length > 0
        ? `Content-Length: ${Buffer.byteLength(bodyText)}\r\n`
        : "";
    const rawRequest = `${options.method} ${options.path} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n${contentLenHeader}${headerEntries}\r\n${bodyText}`;
    const script =
      "import {createConnection} from 'node:net';" +
      "const s=createConnection({path:process.argv[1]});" +
      "const b=[];" +
      "s.on('data',d=>b.push(d));" +
      "s.on('close',()=>process.stdout.write(Buffer.concat(b)));" +
      "s.on('connect',()=>s.write(process.argv[2]));";
    execFile(
      process.execPath,
      ["--input-type=module", "-e", script, socketPath, rawRequest],
      { encoding: "utf8" },
      (err, stdout) => {
        if (err !== null) {
          reject(err);
          return;
        }
        const splitIdx = stdout.indexOf("\r\n\r\n");
        const head = splitIdx >= 0 ? stdout.slice(0, splitIdx) : stdout;
        const body = splitIdx >= 0 ? stdout.slice(splitIdx + 4) : "";
        const [statusLine] = head.split("\r\n");
        const status = Number.parseInt(
          /^HTTP\/1\.[01]\s+(\d{3})/u.exec(statusLine ?? "")?.[1] ?? "0",
          10,
        );
        resolve({ status, body });
      },
    );
  });

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
};

const requireId = (ids: ReadonlyArray<string>, index: number): string => {
  const value = ids[index];
  if (value === undefined) throw new Error(`Missing id at ${index}`);
  return value;
};

describe("V4-S1 Git Smart HTTP receive-pack approval routing (#430)", () => {
  let dbFactory: CurrentSchemaTestDatabaseFactory;

  beforeAll(async () => {
    dbFactory = await createCurrentSchemaTestDatabaseFactory();
  }, 120_000);

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    dbFactory?.cleanup();
  });

  it("distinguishes git-upload-pack vs git-receive-pack and extracts canonical targetRepo", () => {
    expect(
      parseGitSmartHttpRoute(
        "GET",
        "/github.com/org/repo.git/info/refs?service=git-upload-pack",
        undefined,
      ),
    ).toEqual({
      host: "github.com",
      upstreamPath: "/org/repo.git/info/refs?service=git-upload-pack",
      method: "GET",
      service: "git-upload-pack",
      repoPath: "/org/repo.git",
      targetRepo: "https://github.com/org/repo.git",
      phase: "refs",
    });

    expect(
      parseGitSmartHttpRoute(
        "GET",
        "/github.com/org/repo.git/info/refs?service=git-receive-pack",
        undefined,
      ),
    ).toEqual({
      host: "github.com",
      upstreamPath: "/org/repo.git/info/refs?service=git-receive-pack",
      method: "GET",
      service: "git-receive-pack",
      repoPath: "/org/repo.git",
      targetRepo: "https://github.com/org/repo.git",
      phase: "refs",
    });

    expect(
      parseGitSmartHttpRoute(
        "POST",
        "/gitlab.com/team/sub/repo.git/git-receive-pack",
        "application/x-git-receive-pack-request",
      ),
    ).toEqual({
      host: "gitlab.com",
      upstreamPath: "/team/sub/repo.git/git-receive-pack",
      method: "POST",
      service: "git-receive-pack",
      repoPath: "/team/sub/repo.git",
      targetRepo: "https://gitlab.com/team/sub/repo.git",
      phase: "pack",
    });
  });

  it("hard-rejects git-receive-pack in Plan mode while allowing git-upload-pack, and allows with audit in Bypass mode", async () => {
    const fixture = await createE2eFixture(dbFactory);
    const dir = await mkdtemp(join(tmpdir(), "arbor-git-push-plan-"));
    tempDirs.push(dir);
    try {
      const services = await fixture.run(
        Effect.gen(function* () {
          return {
            tx: yield* TransactionPort,
            actionApprovals: yield* ActionApprovalStore,
            workspacePermissions: yield* WorkspacePermissionStore,
          };
        }),
      );
      const createdIds: string[] = [];
      const bypassAudits: GitReceivePackBypassAuditEvent[] = [];
      const coordinator = createGitReceivePackCoordinator({
        tx: services.tx,
        actionApprovals: services.actionApprovals,
        workspacePermissions: services.workspacePermissions,
        pollIntervalMs: 25,
        onApprovalCreated: (record) => createdIds.push(record.approvalId),
        onBypassAudit: (ev) => bypassAudits.push(ev),
      });
      const seenUpstream: string[] = [];
      const proxy = await openGitSmartHttpProxyServer({
        socketPath: join(dir, "git-proxy.sock"),
        projectId,
        allowedHosts: ["github.com"],
        resolveCredential: async () => ({
          username: "x-access-token",
          password: "tok",
        }),
        authorizeReceivePack: (req) =>
          coordinator.authorize({
            projectId,
            workspaceId,
            executionId,
            host: req.host,
            repoPath: req.repoPath,
            targetRepo: req.targetRepo,
            phase: req.phase,
            signal: req.signal,
          }),
        upstreamRequest: async (input) => {
          seenUpstream.push(`${input.method} ${input.path}`);
          return { statusCode: 200, headers: {}, body: Buffer.from("0000") };
        },
      });
      try {
        // Plan mode: hard-reject receive-pack (both info/refs and POST), allow upload-pack
        const planMode = await fixture.submitCommand(
          "SetWorkspacePermissionMode",
          {
            workspaceId,
            permissionMode: "Plan",
            expectedRevision: 0,
            reason: "Plan mode check",
          },
        );
        expect(planMode.resolution._tag).toBe("Committed");

        const uploadRes = await sendOverSocket(proxy.socketPath, {
          method: "GET",
          path: "/github.com/org/app.git/info/refs?service=git-upload-pack",
        });
        expect(uploadRes.status).toBe(200);

        const pushRefsPlan = await sendOverSocket(proxy.socketPath, {
          method: "GET",
          path: "/github.com/org/app.git/info/refs?service=git-receive-pack",
        });
        expect(pushRefsPlan.status).toBe(403);
        expect(pushRefsPlan.body).toContain("sandbox/git-push-denied-in-plan");

        const pushPackPlan = await sendOverSocket(proxy.socketPath, {
          method: "POST",
          path: "/github.com/org/app.git/git-receive-pack",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
          },
          body: "0000",
        });
        expect(pushPackPlan.status).toBe(403);
        expect(createdIds).toHaveLength(0);

        // Bypass mode: allow receive-pack without prompting + emit audit
        const bypassMode = await fixture.submitCommand(
          "SetWorkspacePermissionMode",
          {
            workspaceId,
            permissionMode: "Bypass",
            expectedRevision: 1,
            reason: "Bypass mode check",
          },
        );
        expect(bypassMode.resolution._tag).toBe("Committed");

        const pushRefsBypass = await sendOverSocket(proxy.socketPath, {
          method: "GET",
          path: "/github.com/org/app.git/info/refs?service=git-receive-pack",
        });
        expect(pushRefsBypass.status).toBe(200);

        const pushPackBypass = await sendOverSocket(proxy.socketPath, {
          method: "POST",
          path: "/github.com/org/app.git/git-receive-pack",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
          },
          body: "0000",
        });
        expect(pushPackBypass.status).toBe(200);
        expect(createdIds).toHaveLength(0);
        expect(bypassAudits).toHaveLength(2);
        expect(bypassAudits[0]).toMatchObject({
          workspaceId,
          targetRepo: "https://github.com/org/app.git",
          phase: "refs",
        });
      } finally {
        await proxy.close();
        await coordinator.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("triggers Command approval in Ask mode showing target repo, supports single-use refs->pack flow, ApproveAndRemember, Reject, and StopExecution cancellation", async () => {
    const fixture = await createE2eFixture(dbFactory);
    const dir = await mkdtemp(join(tmpdir(), "arbor-git-push-ask-"));
    tempDirs.push(dir);
    try {
      const services = await fixture.run(
        Effect.gen(function* () {
          return {
            tx: yield* TransactionPort,
            actionApprovals: yield* ActionApprovalStore,
            workspacePermissions: yield* WorkspacePermissionStore,
          };
        }),
      );
      const createdIds: string[] = [];
      const coordinator = createGitReceivePackCoordinator({
        tx: services.tx,
        actionApprovals: services.actionApprovals,
        workspacePermissions: services.workspacePermissions,
        timeoutMs: 5_000,
        pollIntervalMs: 25,
        onApprovalCreated: (record) => createdIds.push(record.approvalId),
      });
      const proxy = await openGitSmartHttpProxyServer({
        socketPath: join(dir, "git-proxy.sock"),
        projectId,
        allowedHosts: ["github.com"],
        resolveCredential: async () => ({
          username: "x-access-token",
          password: "tok",
        }),
        authorizeReceivePack: (req) =>
          coordinator.authorize({
            projectId,
            workspaceId,
            executionId,
            host: req.host,
            repoPath: req.repoPath,
            targetRepo: req.targetRepo,
            phase: req.phase,
            signal: req.signal,
          }),
        upstreamRequest: async () => ({
          statusCode: 200,
          headers: {},
          body: Buffer.from("0000"),
        }),
      });
      try {
        // 1. Ask mode: GET info/refs?service=git-receive-pack triggers Command approval showing targetRepo
        const refsPromise = sendOverSocket(proxy.socketPath, {
          method: "GET",
          path: "/github.com/org/app.git/info/refs?service=git-receive-pack",
        });
        await waitFor(() => createdIds.length === 1);
        const firstId = requireId(createdIds, 0);

        const stored = await fixture.run(
          services.tx.transact(services.actionApprovals.findById(firstId)),
        );
        expect(stored._tag).toBe("Some");
        if (stored._tag === "Some") {
          expect(stored.value.approvalKind).toBe("Command");
          expect(stored.value.targetRef).toBe("https://github.com/org/app.git");
        }

        const inbox = await fixture.run(
          Effect.gen(function* () {
            const queries = yield* ProjectionQueryPort;
            const res = yield* queries.query<
              { readonly workspaceId: typeof workspaceId },
              InboxViewRes
            >("inbox-view", { workspaceId });
            return res.value;
          }),
        );
        const capEntry = inbox.unconsumed.find(
          (e) => e.entryKey === `cap:${firstId}:0`,
        );
        expect(capEntry).toBeDefined();
        expect(capEntry?.summary).toContain("https://github.com/org/app.git");

        // ApproveOnce unblocks info/refs AND allows the paired POST git-receive-pack once
        const approveOnce = await fixture.submitCommand("ResolveApproval", {
          approvalId: firstId,
          expectedRevision: 0,
          decision: "ApproveOnce",
          reason: null,
        });
        expect(approveOnce.resolution._tag).toBe("Committed");
        coordinator.notifyResolved(firstId);

        expect((await refsPromise).status).toBe(200);
        const pairedPack = await sendOverSocket(proxy.socketPath, {
          method: "POST",
          path: "/github.com/org/app.git/git-receive-pack",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
          },
          body: "0000",
        });
        expect(pairedPack.status).toBe(200);
        expect(createdIds).toHaveLength(1);

        // 2. Direct POST without refs (after single-use token consumed) prompts again; Reject -> 403
        const rejectPack = sendOverSocket(proxy.socketPath, {
          method: "POST",
          path: "/github.com/org/app.git/git-receive-pack",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
          },
          body: "0000",
        });
        await waitFor(() => createdIds.length === 2);
        const secondId = requireId(createdIds, 1);
        const rejectReceipt = await fixture.submitCommand("ResolveApproval", {
          approvalId: secondId,
          expectedRevision: 0,
          decision: "RejectWithFeedback",
          reason: "Push blocked by reviewer",
        });
        expect(rejectReceipt.resolution._tag).toBe("Committed");
        coordinator.notifyResolved(secondId);
        const rejectedRes = await rejectPack;
        expect(rejectedRes.status).toBe(403);
        expect(rejectedRes.body).toContain("sandbox/git-push-approval-denied");

        // 3. ApproveAndRemember persists Command rule -> subsequent pushes pass without prompting
        const rememberReq = sendOverSocket(proxy.socketPath, {
          method: "GET",
          path: "/github.com/org/app.git/info/refs?service=git-receive-pack",
        });
        await waitFor(() => createdIds.length === 3);
        const thirdId = requireId(createdIds, 2);
        const rememberReceipt = await fixture.submitCommand("ResolveApproval", {
          approvalId: thirdId,
          expectedRevision: 0,
          decision: "ApproveAndRemember",
          reason: null,
          rememberPatternMode: "Exact",
          rememberExpiresAt: null,
        });
        expect(rememberReceipt.resolution._tag).toBe("Committed");
        coordinator.notifyResolved(thirdId);
        expect((await rememberReq).status).toBe(200);

        const pushAfterRemember = await sendOverSocket(proxy.socketPath, {
          method: "POST",
          path: "/github.com/org/app.git/git-receive-pack",
          headers: {
            "content-type": "application/x-git-receive-pack-request",
          },
          body: "0000",
        });
        expect(pushAfterRemember.status).toBe(200);
        expect(createdIds).toHaveLength(3);

        // 4. Different repo still prompts, and StopExecution cancels it -> 403
        const otherRepoReq = sendOverSocket(proxy.socketPath, {
          method: "GET",
          path: "/github.com/org/other.git/info/refs?service=git-receive-pack",
        });
        await waitFor(() => createdIds.length === 4);
        const stopReceipt = await fixture.submitCommand("StopExecution", {
          executionId,
        });
        expect(stopReceipt.resolution._tag).toBe("Committed");
        expect((await otherRepoReq).status).toBe(403);
      } finally {
        await proxy.close();
        await coordinator.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });
});
