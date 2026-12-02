import { resolve } from "node:path";
import { sha256Hex } from "@arbor/ports";
import { describe, expect, it } from "vitest";
import {
  canonicalP6InboxJson,
  deriveTrustedSchema48Signature,
  inboxManifestEnvelope,
  inboxRebuildUsage,
  parseInboxRebuildArguments,
  validateP6InboxManifestText,
} from "../src/maintenance/inbox-rebuild-operator.js";
import { descriptorHashesThrough } from "../src/maintenance/schema-upgrade-manifest.js";
import { rejectSqliteArtifactAliases } from "../src/schema-upgrade.js";
import {
  cleanupProcessTreeUntilDeadline,
  runTaskkillHelperWithTimeout,
  type TaskkillHelperControl,
} from "./inbox-rebuild-operator-process.js";

describe("operator subprocess timeout cleanup", () => {
  it("bounds repeated taskkill failures by one total deadline", async () => {
    let fakeNow = 0;
    let attempts = 0;
    const result = await cleanupProcessTreeUntilDeadline({
      totalDeadlineMs: 100,
      retryDelayMs: 10,
      now: () => fakeNow,
      killTree: async (remainingMs) => {
        attempts += 1;
        fakeNow += Math.min(20, remainingMs);
        return {
          exitCode: 1,
          helperStopped: true,
          error: "fake taskkill failure",
        };
      },
      waitForDirectExit: async (remainingMs) => {
        fakeNow += Math.min(20, remainingMs);
        return false;
      },
      isRootAlive: () => true,
      sleep: async (durationMs) => {
        fakeNow += durationMs;
      },
    });
    expect(result.confirmed).toBe(false);
    expect(result.lastTaskkillExit).toBe(1);
    expect(result.lastTaskkillError).toBe("fake taskkill failure");
    expect(result.directExited).toBe(false);
    expect(result.rootAlive).toBe(true);
    expect(result.elapsedMs).toBeLessThanOrEqual(100);
    expect(attempts).toBe(result.attempts);
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThan(10);
  });

  it("does not launch another taskkill while a timed-out helper is still active", async () => {
    let fakeNow = 0;
    let killTreeCalls = 0;
    const result = await cleanupProcessTreeUntilDeadline({
      totalDeadlineMs: 100,
      retryDelayMs: 10,
      now: () => fakeNow,
      killTree: async () => {
        killTreeCalls += 1;
        fakeNow += 10;
        return {
          exitCode: null,
          helperStopped: false,
          error: "fake helper termination was not confirmed",
        };
      },
      waitForDirectExit: async (remainingMs) => {
        fakeNow += remainingMs;
        return false;
      },
      isRootAlive: () => true,
      sleep: async (durationMs) => {
        fakeNow += durationMs;
      },
    });
    expect(result.confirmed).toBe(false);
    expect(result.helperStopped).toBe(false);
    expect(killTreeCalls).toBe(1);
    expect(result.attempts).toBe(1);
  });

  it("terminates a timed-out taskkill helper and waits for its close", async () => {
    let resolveHelperExit:
      | ((value: { exitCode: number | null }) => void)
      | null = null;
    let terminateCalls = 0;
    let helperActive = true;
    const helper: TaskkillHelperControl = {
      exited: new Promise((resolveExit) => {
        resolveHelperExit = resolveExit;
      }),
      terminate: () => {
        terminateCalls += 1;
        helperActive = false;
        resolveHelperExit?.({ exitCode: null });
        return true;
      },
    };
    const result = await runTaskkillHelperWithTimeout(helper, 5, 100);
    expect(terminateCalls).toBe(1);
    expect(helperActive).toBe(false);
    expect(result.helperStopped).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.error).toContain("terminateRequested=true");
  });
});

describe("Inbox operator rebuild CLI contract unit invariants", () => {
  it("requires explicit absolute database, sidecar and JSONL manifest paths", () => {
    expect(() => parseInboxRebuildArguments([])).toThrow(/required/u);
    expect(() =>
      parseInboxRebuildArguments([
        "--database",
        "relative.sqlite",
        "--p39-sidecar",
        "C:\\tmp\\p39.sqlite",
        "--manifest",
        "C:\\tmp\\manifest.jsonl",
      ]),
    ).toThrow(/absolute/u);
    expect(
      parseInboxRebuildArguments([
        "--database",
        resolve("p6-cli-contract", "primary.sqlite"),
        "--p39-sidecar",
        resolve("p6-cli-contract", "p39.sqlite"),
        "--manifest",
        resolve("p6-cli-contract", "manifest.jsonl"),
      ]),
    ).toMatchObject({ resume: false });
  });

  it("rejects unknown/repeated options and documents the isolated operator-only flags", () => {
    expect(() =>
      parseInboxRebuildArguments([
        "--database",
        "C:\\tmp\\primary.sqlite",
        "--database",
        "C:\\tmp\\other.sqlite",
        "--p39-sidecar",
        "C:\\tmp\\p39.sqlite",
        "--manifest",
        "C:\\tmp\\manifest.jsonl",
      ]),
    ).toThrow(/unsupported/u);
    expect(inboxRebuildUsage()).toContain("--p39-sidecar");
    expect(inboxRebuildUsage()).toContain("--manifest");
  });

  it("derives the exact version-48 schema signature from trusted descriptors", async () => {
    expect(await deriveTrustedSchema48Signature()).toMatch(/^[0-9a-f]{64}$/u);
  }, 120_000);

  it("validates the canonical manifest hash-chain and rejects tamper/torn records", () => {
    const created = inboxManifestEnvelope(0, null, {
      kind: "Created",
      schema: "arbor-p6-unbound-legacy-inbox-rebuild-manifest/v1",
      nonce: "a".repeat(64),
      operation: "rebuild-unbound-legacy-inbox-projections",
      schemaVersion: 48,
      schemaSignature: "b".repeat(64),
      descriptors: descriptorHashesThrough(48),
      initialDatabaseDigest: "c".repeat(64),
    });
    const prepared = inboxManifestEnvelope(1, created.hash, {
      kind: "Prepared",
      nonce: "a".repeat(64),
      schemaVersion: 48,
      schemaSignature: "b".repeat(64),
      preWriteDatabaseDigest: "c".repeat(64),
      canonicalInputDigest: "d".repeat(64),
      projectionBefore: [],
      projectionBeforeDigest: sha256Hex("[]"),
      operationId: "f".repeat(64),
    });
    const text = `${canonicalP6InboxJson(created)}\n${canonicalP6InboxJson(prepared)}\n`;
    expect(validateP6InboxManifestText(text)).toHaveLength(2);
    expect(() =>
      validateP6InboxManifestText(
        `${text.replace('"kind":"Prepared"', '"kind":"Committed"')}`,
      ),
    ).toThrow(/hash chain/u);
    expect(() => validateP6InboxManifestText(text.slice(0, -1))).toThrow(
      /torn/u,
    );
  });

  it("rejects operator evidence paths aliasing every SQLite protected-file suffix", () => {
    const primary = "C:\\Arbor\\primary.sqlite";
    const reportSidecar = "C:\\Arbor\\p39-report.sqlite";
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      expect(() =>
        rejectSqliteArtifactAliases([primary], [`${primary}${suffix}`]),
      ).toThrow(/sidecar/u);
      expect(() =>
        rejectSqliteArtifactAliases(
          [reportSidecar],
          [`${reportSidecar}${suffix}`],
        ),
      ).toThrow(/sidecar/u);
    }
  });
});
