import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CommandGateway,
  type DecideSandboxPolicyPayload,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  CommandId,
  encodeSandboxAuthorityBundleV2,
  PermissionGrantId,
  parse,
  produceSandboxBoundaryV1,
  type SandboxAuthorityBundleSnapshotV2,
  SemanticRequestFingerprint,
} from "@arbor/domain";
import {
  CommandStore,
  PermissionGrantRepository,
  TransactionPort,
} from "@arbor/ports";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql/SqlClient";
import { describe, expect, it } from "vitest";
import {
  actor,
  commandId,
  committedResultJson,
  decisionFingerprint,
  envelope,
  episodeBinding,
  executionCounts,
  executionId,
  grant,
  makeAuthority,
  makeTestStack,
  makeTrustedAuthoritySource,
  payload,
  principal,
  projectId,
  provenance,
  seedManagedWorktree,
  seedSchema50AndGrant,
  workspaceId,
} from "./sandbox-policy-decision-gateway.support.js";

describe("schema-50 SQLite DecideSandboxPolicy Gateway atomicity", () => {
  it("commits decision, canonical result, receipt and event; exact replay does not reprepare", async () => {
    // The implementation below uses a fresh in-memory SQLite database and the
    // exact schema-50 migration chain. No repository-owned or online DB is opened.
    const stack = makeTestStack();
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const sql = yield* SqlClient;
          const gateway = yield* CommandGateway;
          const auth = makeAuthority(decisionFingerprint());
          const first = yield* gateway.execute(
            envelope(),
            { _tag: "External", principal },
            auth,
          );
          const replay = yield* gateway.execute(
            envelope(),
            { _tag: "External", principal },
            auth,
          );
          const changedTuplePayload = {
            ...payload,
            providerVersion: "0.9.0",
          };
          const changedTuple = yield* gateway.execute(
            envelope(commandId, changedTuplePayload),
            { _tag: "External", principal },
            makeAuthority(decisionFingerprint(changedTuplePayload)),
          );
          const rows = yield* sql.unsafe<{
            decisions: number;
            commands: number;
            events: number;
          }>(
            `SELECT
              (SELECT COUNT(*) FROM sandbox_policy_decisions WHERE decision_command_id = ?) AS decisions,
              (SELECT COUNT(*) FROM commands WHERE command_id = ?) AS commands,
              (SELECT COUNT(*) FROM domain_events WHERE event_type = 'SandboxPolicyDecisionRecorded') AS events`,
            [commandId, commandId],
          );
          return { first, replay, changedTuple, counts: rows[0] };
        }),
        stack.app,
      ),
    );
    expect(result.first.resolution._tag).toBe("Committed");
    expect(result.replay.resolution).toEqual(result.first.resolution);
    expect(result.changedTuple.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: { _tag: "IdempotencyConflict" },
    });
    expect(result.counts).toEqual({ decisions: 1, commands: 1, events: 1 });
    expect(stack.preparationCalls()).toBe(1);
  });

  it("replays an exact schema-1 legacy receipt before preparation", async () => {
    const stack = makeTestStack();
    const {
      providerVersion: _providerVersion,
      capabilityRevision: _capabilityRevision,
      ...legacyPayload
    } = payload;
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const transactions = yield* TransactionPort;
          const commandStore = yield* CommandStore;
          const priorFingerprint = semanticRequestFingerprint({
            commandType: "DecideSandboxPolicy",
            projectId,
            actor,
            schemaVersion: "1",
            payload: legacyPayload,
          });
          yield* transactions.transact(
            commandStore.insertCommitted(
              commandId,
              projectId,
              priorFingerprint,
              "1",
              1,
              committedResultJson(),
            ),
          );
          const gateway = yield* CommandGateway;
          return yield* gateway.execute(
            envelope(commandId, legacyPayload),
            { _tag: "External", principal },
            makeAuthority(decisionFingerprint(legacyPayload)),
          );
        }),
        stack.app,
      ),
    );
    expect(result.schemaVersion).toBe("1");
    expect(result.resolution._tag).toBe("Committed");
    expect(stack.preparationCalls()).toBe(0);
  });

  it("commits a schema-2 SandboxAuthorityUnavailable receipt for legacy OS input without a prior receipt", async () => {
    const stack = makeTestStack();
    const {
      providerVersion: _providerVersion,
      capabilityRevision: _capabilityRevision,
      ...legacyPayload
    } = payload;
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const sql = yield* SqlClient;
          const gateway = yield* CommandGateway;
          const receipt = yield* gateway.execute(
            envelope(commandId, legacyPayload),
            { _tag: "External", principal },
            makeAuthority(decisionFingerprint(legacyPayload)),
          );
          const rows = yield* sql.unsafe<{
            schemaVersion: string;
            resolution: string;
            terminalErrorJson: string | null;
            decisions: number;
            receipts: number;
            events: number;
          }>(
            `SELECT c.schema_version AS schemaVersion, c.resolution,
                    c.terminal_error_json AS terminalErrorJson,
                    (SELECT COUNT(*) FROM sandbox_policy_decisions WHERE decision_command_id = ?) AS decisions,
                    (SELECT COUNT(*) FROM commands WHERE command_id = ?) AS receipts,
                    (SELECT COUNT(*) FROM domain_events WHERE event_type = 'SandboxPolicyDecisionRecorded') AS events
               FROM commands c WHERE c.command_id = ?`,
            [commandId, commandId, commandId],
          );
          return { receipt, row: rows[0] };
        }),
        stack.app,
      ),
    );
    expect(result.receipt.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: { _tag: "SandboxAuthorityUnavailable" },
    });
    expect(result.row).toMatchObject({
      schemaVersion: "2",
      resolution: "TerminalRejected",
      decisions: 0,
      receipts: 1,
      events: 0,
    });
    expect(JSON.parse(result.row?.terminalErrorJson ?? "null")).toMatchObject({
      _tag: "SandboxAuthorityUnavailable",
    });
    expect(stack.preparationCalls()).toBe(0);
  });

  it("rolls decision and receipt back when event append fails, then retry commits once", async () => {
    const stack = makeTestStack({ failDecisionEventOnce: true });
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const sql = yield* SqlClient;
          const gateway = yield* CommandGateway;
          const auth = makeAuthority(decisionFingerprint());
          const first = yield* Effect.match(
            gateway.execute(envelope(), { _tag: "External", principal }, auth),
            {
              onFailure: (error) => ({ _tag: "Failure" as const, error }),
              onSuccess: (receipt) => ({ _tag: "Receipt" as const, receipt }),
            },
          );
          const afterFailure = yield* executionCounts(sql, commandId);
          const retry = yield* gateway.execute(
            envelope(),
            { _tag: "External", principal },
            auth,
          );
          const afterRetry = yield* executionCounts(sql, commandId);
          return {
            first,
            afterFailure: afterFailure[0],
            retry,
            afterRetry: afterRetry[0],
          };
        }),
        stack.app,
      ),
    );
    expect(result.first._tag).toBe("Failure");
    expect(result.afterFailure).toEqual({
      decisions: 0,
      receipts: 0,
      events: 0,
    });
    expect(result.retry.resolution._tag).toBe("Committed");
    expect(result.afterRetry).toEqual({ decisions: 1, receipts: 1, events: 1 });
    expect(stack.preparationCalls()).toBe(2);
  });

  it.each([
    [
      "workspace revision",
      { staleWorkspaceRevision: true } as const,
      { field: "WorkspaceRevision" },
    ],
    [
      "handle-binding digest",
      { staleHandleBindingDigest: true } as const,
      { field: "SandboxHandleBindingDigest" },
    ],
  ])(
    "persists only the safe stale-CAS receipt for a stale %s, with no decision or event",
    async (_label, options, safeDetails) => {
      const stack = makeTestStack(options);
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            yield* seedSchema50AndGrant;
            const sql = yield* SqlClient;
            const gateway = yield* CommandGateway;
            const receipt = yield* gateway.execute(
              envelope(),
              { _tag: "External", principal },
              makeAuthority(decisionFingerprint()),
            );
            return {
              receipt,
              counts: (yield* executionCounts(sql, commandId))[0],
            };
          }),
          stack.app,
        ),
      );
      expect(result.receipt.resolution).toMatchObject({
        _tag: "TerminalRejected",
        error: {
          _tag: "StaleSandboxPolicyInputs",
          safeDetails,
        },
      });
      expect(result.counts).toEqual({ decisions: 0, receipts: 1, events: 0 });
    },
  );

  it("commits and replays a pre-intent source stale receipt without a decision or event", async () => {
    const stack = makeTestStack({
      preIntentSourceStaleField: "ExecutableApprovalRevision",
    });
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const sql = yield* SqlClient;
          const gateway = yield* CommandGateway;
          const auth = makeAuthority(decisionFingerprint());
          const first = yield* gateway.execute(
            envelope(),
            { _tag: "External", principal },
            auth,
          );
          const replay = yield* gateway.execute(
            envelope(),
            { _tag: "External", principal },
            auth,
          );
          return {
            first,
            replay,
            counts: (yield* executionCounts(sql, commandId))[0],
          };
        }),
        stack.app,
      ),
    );
    expect(result.first.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: {
        _tag: "StaleSandboxPolicyInputs",
        safeDetails: { field: "ExecutableApprovalRevision" },
      },
    });
    expect(result.replay.resolution).toEqual(result.first.resolution);
    expect(result.counts).toEqual({ decisions: 0, receipts: 1, events: 0 });
    expect(stack.preIntentSourceChecks()).toBe(1);
  });

  it("rejects expectedPolicyRevision against an existing SQLite decision head", async () => {
    const stack = makeTestStack();
    const retryCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789a4",
    );
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const gateway = yield* CommandGateway;
          const fingerprint = decisionFingerprint();
          const committed = yield* gateway.execute(
            envelope(),
            { _tag: "External", principal },
            makeAuthority(fingerprint),
          );
          stack.setLatestPolicyRevision(1);
          const stale = yield* gateway.execute(
            envelope(retryCommandId),
            { _tag: "External", principal },
            makeAuthority(fingerprint, retryCommandId),
          );
          return { committed, stale };
        }),
        stack.app,
      ),
    );
    expect(result.committed.resolution._tag).toBe("Committed");
    expect(result.stale.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: {
        _tag: "StaleSandboxPolicyInputs",
        safeDetails: { field: "PolicyRevision" },
      },
    });
  });

  it("uses production materialization with schema-50 SQLite commit, replay, and stale policy-head CAS", async () => {
    const trusted = makeTrustedAuthoritySource();
    const authoritySnapshot: SandboxAuthorityBundleSnapshotV2 = {
      bundle: trusted.bundle,
      bundleDigest: trusted.bundleDigest,
      canonicalJson: encodeSandboxAuthorityBundleV2(trusted.bundle),
    };
    const stack = makeTestStack({
      productionPreparation: true,
      authoritySnapshot,
    });
    const worktreePath = process.cwd();
    const p11Region = {
      resourceSpaceId: "filesystem",
      normalizedRegion: { kind: "GitWorktree", path: worktreePath },
    } as const;
    const p11Boundary = {
      basisResponsibilityRevision: 1 as never,
      addresses: [{ _tag: "GitWorktree" as const, path: worktreePath }],
    } as const;
    const boundary = produceSandboxBoundaryV1(
      {
        workspaceId,
        resourceBoundaryRevision: 1,
        responsibilityRevision: 1 as never,
        boundary: p11Boundary,
        resolvedRegions: [p11Region],
        primaryResourceRegion: p11Region,
        ownershipClaims: [],
        policyKind: "TrustedLocalUnconfinedV1",
        profile: "FullAccess",
      },
      (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    );
    expect(boundary).toBeDefined();
    if (boundary === undefined) return;
    const trustedPayload: DecideSandboxPolicyPayload = {
      projectId,
      workspaceId,
      executionId,
      episodeBinding,
      expectedEpisodeRevision: 2,
      expectedPolicyRevision: 0,
      expectedWorkspaceRevision: 3,
      expectedResourceBoundaryRevision: 1,
      expectedSandboxHandleBindingDigest: boundary.sandboxHandleBindingDigest,
      expectedAuthorityBundleRevision: trusted.bundle.bundleRevision,
      expectedAuthorityBundleDigest: trusted.bundleDigest,
      expectedOperatorConfigRevision: trusted.bundle.operatorConfigRevision,
      expectedOperatorConfigDigest: trusted.bundle.operatorConfigDigest,
      profile: "FullAccess",
      providerId: "TrustedLocal",
      networkPolicy: { kind: "TrustedLocalUnconfinedV1", version: 1 },
      decisionExpiresAt: "2099-10-19T12:00:00.000Z",
    };
    const v2GrantId = parse(PermissionGrantId)(
      "pgr_018f2b3c-4d5e-7abc-8def-0123456789a3",
    );
    const v2GrantCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789a3",
    );
    const v2Grant = { ...grant, permissionGrantId: v2GrantId };
    const v2Provenance = {
      ...provenance,
      permissionGrantId: v2GrantId,
      grantPermissionCommandId: v2GrantCommandId,
      operatorConfigRevision: trusted.bundle.operatorConfigRevision,
      operatorConfigDigest: trusted.bundle.operatorConfigDigest,
    };
    const retryCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789a6",
    );
    const reusedIssuerDigestCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789aa",
    );
    const staleBundleCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789ab",
    );
    const staleEpisodeCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789ac",
    );
    const authorityFor = (
      id: CommandId,
      candidate: DecideSandboxPolicyPayload,
    ) => ({
      ...makeAuthority(decisionFingerprint(candidate), id),
      permissionGrant: v2Grant,
      issuerProvenance: v2Provenance,
      authorityBundleRevision: trusted.bundle.bundleRevision,
      authorityBundleDigest: trusted.bundleDigest,
      providerRegistryRevision: trusted.bundle.providerRegistryRevision,
      providerRegistryDigest: trusted.bundle.providerRegistryDigest,
      operatorConfigRevision: trusted.bundle.operatorConfigRevision,
      operatorConfigDigest: trusted.bundle.operatorConfigDigest,
    });
    const reusedIssuerDigestPayload: DecideSandboxPolicyPayload = {
      ...trustedPayload,
      expectedOperatorConfigDigest: trusted.bundle.issuerConfigDigest,
    };
    const staleBundlePayload: DecideSandboxPolicyPayload = {
      ...trustedPayload,
      expectedAuthorityBundleDigest: "0".repeat(64),
    };
    const staleEpisodePayload: DecideSandboxPolicyPayload = {
      ...trustedPayload,
      expectedEpisodeRevision: 1,
    };
    const executeTrusted = (
      id: CommandId,
      candidate: DecideSandboxPolicyPayload,
    ) =>
      Effect.gen(function* () {
        const gateway = yield* CommandGateway;
        return yield* gateway.execute(
          envelope(id, candidate),
          { _tag: "External", principal },
          authorityFor(id, candidate),
        );
      });
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          yield* seedSchema50AndGrant;
          const sql = yield* SqlClient;
          yield* seedManagedWorktree(sql, worktreePath);
          const transactions = yield* TransactionPort;
          const grants = yield* PermissionGrantRepository;
          const commandStore = yield* CommandStore;
          yield* transactions.transact(
            Effect.gen(function* () {
              yield* commandStore.insertCommitted(
                v2GrantCommandId,
                projectId,
                parse(SemanticRequestFingerprint)("v".repeat(64)),
                "1",
                1,
                JSON.stringify({
                  permissionGrantId: v2GrantId,
                  state: "Active",
                }),
              );
              yield* grants.put(v2Grant, projectId);
              yield* grants.insertSandboxPolicyGrantIssuerProvenance(
                v2Provenance,
              );
            }),
          );
          const reusedIssuerDigest = yield* executeTrusted(
            reusedIssuerDigestCommandId,
            reusedIssuerDigestPayload,
          );
          const staleBundle = yield* executeTrusted(
            staleBundleCommandId,
            staleBundlePayload,
          );
          const staleEpisode = yield* executeTrusted(
            staleEpisodeCommandId,
            staleEpisodePayload,
          );
          const staleEpisodeReplay = yield* executeTrusted(
            staleEpisodeCommandId,
            staleEpisodePayload,
          );
          const first = yield* executeTrusted(commandId, trustedPayload);
          const replay = yield* executeTrusted(commandId, trustedPayload);
          const stale = yield* executeTrusted(retryCommandId, trustedPayload);
          const rows = yield* sql.unsafe<{
            decisions: number;
            receipts: number;
            events: number;
            operatorConfigRevision: number;
            operatorConfigDigest: string;
          }>(
            `SELECT
              (SELECT COUNT(*) FROM sandbox_policy_decisions WHERE execution_id = ?) AS decisions,
              (SELECT COUNT(*) FROM commands WHERE command_id IN (?, ?, ?, ?, ?)) AS receipts,
              (SELECT COUNT(*) FROM domain_events WHERE event_type = 'SandboxPolicyDecisionRecorded') AS events,
              (SELECT operator_config_revision FROM sandbox_policy_decisions WHERE execution_id = ? LIMIT 1) AS operatorConfigRevision,
              (SELECT operator_config_digest FROM sandbox_policy_decisions WHERE execution_id = ? LIMIT 1) AS operatorConfigDigest`,
            [
              executionId,
              commandId,
              retryCommandId,
              reusedIssuerDigestCommandId,
              staleBundleCommandId,
              staleEpisodeCommandId,
              executionId,
              executionId,
            ],
          );
          return {
            first,
            replay,
            stale,
            reusedIssuerDigest,
            staleBundle,
            staleEpisode,
            staleEpisodeReplay,
            counts: rows[0],
          };
        }),
        stack.app,
      ),
    );
    expect(result.first.resolution._tag).toBe("Committed");
    expect(result.replay.resolution).toEqual(result.first.resolution);
    expect(result.stale.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: {
        _tag: "StaleSandboxPolicyInputs",
        safeDetails: { field: "PolicyRevision" },
      },
    });
    expect(result.reusedIssuerDigest.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: {
        _tag: "StaleSandboxPolicyInputs",
        safeDetails: { field: "OperatorConfigRevision" },
      },
    });
    expect(result.staleBundle.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: {
        _tag: "StaleSandboxPolicyInputs",
        safeDetails: { field: "AuthorityBundleRevision" },
      },
    });
    expect(result.staleEpisode.resolution).toMatchObject({
      _tag: "TerminalRejected",
      error: {
        _tag: "StaleSandboxPolicyInputs",
        safeDetails: { field: "EpisodeRevision" },
      },
    });
    expect(result.staleEpisodeReplay.resolution).toEqual(
      result.staleEpisode.resolution,
    );
    expect(result.counts).toEqual({
      decisions: 1,
      receipts: 5,
      events: 1,
      operatorConfigRevision: trusted.bundle.operatorConfigRevision,
      operatorConfigDigest: trusted.bundle.operatorConfigDigest,
    });
  });

  it("survives child-process kills immediately before and after the SQLite commit", async () => {
    const folder = mkdtempSync(join(tmpdir(), "arbor-sandbox-decision-crash-"));
    const childPath = fileURLToPath(
      new URL(
        "./sandbox-policy-decision-gateway.crash-child.ts",
        import.meta.url,
      ),
    );
    const worktreePath = process.cwd();
    const crashBoundary = produceSandboxBoundaryV1(
      {
        workspaceId,
        resourceBoundaryRevision: 1,
        responsibilityRevision: 1 as never,
        boundary: {
          basisResponsibilityRevision: 1 as never,
          addresses: [{ _tag: "GitWorktree", path: worktreePath }],
        },
        resolvedRegions: [
          {
            resourceSpaceId: "filesystem",
            normalizedRegion: { kind: "GitWorktree", path: worktreePath },
          },
        ],
        primaryResourceRegion: {
          resourceSpaceId: "filesystem",
          normalizedRegion: { kind: "GitWorktree", path: worktreePath },
        },
        ownershipClaims: [],
        policyKind: "TrustedLocalUnconfinedV1",
        profile: "FullAccess",
      },
      (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    );
    expect(crashBoundary).toBeDefined();
    if (crashBoundary === undefined) return;
    const launch = (databaseFile: string, stage: string, nonce: string) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          childPath,
          databaseFile,
          stage,
          nonce,
          worktreePath,
          crashBoundary.sandboxHandleBindingDigest,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
    const expectChildHandshake = (
      result: ReturnType<typeof launch>,
      nonce: string,
      stage: string,
    ) => {
      const escapedNonce = nonce.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const marker = new RegExp(
        `^ARBOR_SANDBOX_GATEWAY_KILL_V1:${escapedNonce}:${stage}:([0-9]+)$`,
        "gmu",
      );
      const matches = [...result.stdout.matchAll(marker)];
      expect(matches, JSON.stringify(result)).toHaveLength(1);
      expect(matches[0]?.[1]).toBe(String(result.pid));
    };
    const expectExactKillResult = (result: ReturnType<typeof launch>) => {
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe("");
      if (process.platform === "win32") {
        expect(result.status).toBe(1);
        expect(result.signal).toBeNull();
      } else {
        expect(result.signal).toBe("SIGKILL");
        expect([null, 137]).toContain(result.status);
      }
    };
    const crashCommandId = parse(CommandId)(
      "cmd_018f2b3c-4d5e-7abc-8def-0123456789a3",
    );
    const readCounts = Effect.gen(function* () {
      const sql = yield* SqlClient;
      return yield* executionCounts(sql, crashCommandId);
    });
    const seedDatabase = (stack: ReturnType<typeof makeTestStack>) =>
      Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            yield* seedSchema50AndGrant;
            const sql = yield* SqlClient;
            yield* seedManagedWorktree(sql, worktreePath);
          }),
          stack.app,
        ),
      );
    try {
      const beforeDb = join(folder, "before.db");
      const beforeStack = makeTestStack({}, beforeDb);
      await seedDatabase(beforeStack);
      const beforeNonce = randomUUID();
      const before = launch(beforeDb, "before-commit", beforeNonce);
      expectChildHandshake(before, beforeNonce, "before-commit");
      expectExactKillResult(before);
      expect(
        await Effect.runPromise(Effect.provide(readCounts, beforeStack.app)),
      ).toEqual([{ decisions: 0, receipts: 0, events: 0 }]);

      const afterDb = join(folder, "after.db");
      const afterStack = makeTestStack({}, afterDb);
      await seedDatabase(afterStack);
      const afterNonce = randomUUID();
      const after = launch(afterDb, "after-commit", afterNonce);
      expectChildHandshake(after, afterNonce, "after-commit");
      expectExactKillResult(after);
      expect(
        await Effect.runPromise(Effect.provide(readCounts, afterStack.app)),
      ).toEqual([{ decisions: 1, receipts: 1, events: 1 }]);
      const replayNonce = randomUUID();
      const replay = launch(afterDb, "replay", replayNonce);
      expectChildHandshake(replay, replayNonce, "replay");
      expect(replay.status).toBe(0);
      expect(replay.signal).toBeNull();
      expect(replay.stderr).toBe("");
      expect(
        await Effect.runPromise(Effect.provide(readCounts, afterStack.app)),
      ).toEqual([{ decisions: 1, receipts: 1, events: 1 }]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);
});
