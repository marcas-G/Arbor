import type { SandboxAuthorityBundleSnapshotCurrent } from "@arbor/domain";
import {
  decodeEffectivePolicySummaryV1,
  encodeSandboxEnforcementRuleSetV2,
  sandboxEnforcementRuleSetV2ForProvider,
} from "@arbor/domain";
import type { EnvironmentResolverService } from "@arbor/ports";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  fixedWindowsNativeProductionArtifactPaths,
  type WindowsNativeQualificationIo,
} from "../../../adapters/sandbox-windows/src/index.js";
import { sandboxPolicyCurrentHostV1 } from "../src/current-sandbox-authority-snapshot-port.js";
import {
  authority,
  authorityBundleSnapshot,
  commandId,
  fixture,
  hash,
  limits,
  makeSignedWindowsAuthority,
  osPayload,
  outcomeOf,
  payload,
  primaryWorktree,
  resolver,
} from "./sandbox-policy-decision-preparation-support.js";

describe("production sandbox decision materializer", () => {
  it.skipIf(process.platform !== "linux")(
    "materializes the installed Linux V2 authority without requiring Windows V3 trust",
    async () => {
      const host = sandboxPolicyCurrentHostV1();
      const rules = sandboxEnforcementRuleSetV2ForProvider("linux-bwrap");
      if (host === undefined || rules === undefined)
        throw new Error("Linux rules unavailable");
      const row = {
        providerId: "linux-bwrap",
        providerVersion: "linux-v2",
        capabilityRevision: 1,
        osFamily: "Linux" as const,
        osBuild: host.osBuild,
        tuple: {
          profile: "ReadOnly" as const,
          networkMode: "Enabled" as const,
          networkPolicyCodecVersion: 1 as const,
          enforcementRuleSetDigest: hash(
            encodeSandboxEnforcementRuleSetV2(rules),
          ),
        },
        status: "Supported" as const,
        qualificationEvidenceRef: `blob:sha256:${"a".repeat(64)}`,
      };
      const snapshot = {
        ...authorityBundleSnapshot,
        bundle: {
          ...authorityBundleSnapshot.bundle,
          providerRegistry: {
            version: 1 as const,
            revision: 3,
            entries: [row],
          },
        },
      };
      const request = osPayload({
        providerId: row.providerId,
        providerVersion: row.providerVersion,
        capabilityRevision: row.capabilityRevision,
        networkPolicy: {
          kind: "OsEnforced",
          policy: { version: 1, mode: "Enabled", destinations: [] },
        },
      });
      const { preparation } = fixture(undefined, resolver, snapshot);
      await expect(
        Effect.runPromise(preparation.prepare(request, authority)),
      ).resolves.toMatchObject({
        version: 2,
        kind: "OsEnforced",
        providerId: row.providerId,
        qualificationEvidenceRef: row.qualificationEvidenceRef,
        osBuild: host.osBuild,
      });
      const duplicate = {
        ...snapshot,
        bundle: {
          ...snapshot.bundle,
          providerRegistry: {
            ...snapshot.bundle.providerRegistry,
            entries: [row, row],
          },
        },
      };
      await expect(
        Effect.runPromise(
          fixture(undefined, resolver, duplicate).preparation.prepare(
            request,
            authority,
          ),
        ),
      ).rejects.toMatchObject({ _tag: "TransactionOperationalFailure" });
    },
  );

  it.skipIf(process.platform !== "win32")(
    "selects one exact Supported OS tuple only after V3 signed evidence verifies",
    async () => {
      const signed = makeSignedWindowsAuthority();
      const { preparation, transaction } = fixture(
        undefined,
        resolver,
        signed.snapshot,
        signed.io,
      );
      const request = osPayload({
        providerId: signed.row.providerId,
        providerVersion: signed.row.providerVersion,
        capabilityRevision: signed.row.capabilityRevision,
        expectedProviderRegistryRevision: 3,
        expectedProviderRegistryDigest: "3".repeat(64),
      });
      const prepared = await Effect.runPromise(
        preparation.prepare(request, authority),
      );
      expect(prepared).toMatchObject({
        kind: "OsEnforced",
        providerId: signed.row.providerId,
        providerVersion: signed.row.providerVersion,
        capabilityRevision: signed.row.capabilityRevision,
        osFamily: signed.host.osFamily,
        osBuild: signed.host.osBuild,
        qualificationEvidenceRef: signed.row.qualificationEvidenceRef,
        providerRegistryRevision: 3,
        providerRegistryDigest: "3".repeat(64),
        networkPolicy: request.networkPolicy.policy,
      });
      expect(decodeEffectivePolicySummaryV1(prepared, hash)).toEqual(prepared);
      expect(JSON.stringify(prepared)).not.toContain("/repo/workspace");
      const current = await Effect.runPromise(
        transaction.transact(preparation.currentPreconditions(request)),
      );
      expect(current.kind).toBe("OsEnforced");
      expect(current.sandboxHandleBindingDigest).toBe(
        prepared.sandboxHandleBindingDigest,
      );
    },
  );

  it.skipIf(process.platform !== "win32")(
    "rejects absent, duplicate, non-Supported, and mismatched exact tuples",
    async () => {
      const signed = makeSignedWindowsAuthority();
      const exactRow = signed.row;
      const request = osPayload({
        providerId: signed.row.providerId,
        providerVersion: signed.row.providerVersion,
        capabilityRevision: signed.row.capabilityRevision,
      });
      const cases = [
        [],
        [{ ...exactRow, status: "Experimental" as const }],
        [exactRow, { ...exactRow }],
        [{ ...exactRow, qualificationEvidenceRef: null }],
        [{ ...exactRow, providerVersion: "other-version" }],
      ];
      for (const entries of cases) {
        const snapshot = {
          ...signed.snapshot,
          bundle: {
            ...signed.snapshot.bundle,
            providerRegistry: { version: 1 as const, revision: 3, entries },
          },
        } satisfies SandboxAuthorityBundleSnapshotCurrent;
        const { preparation } = fixture(
          undefined,
          resolver,
          snapshot,
          signed.io,
        );
        await expect(
          Effect.runPromise(preparation.prepare(request, authority)),
        ).rejects.toMatchObject({
          _tag: "TransactionOperationalFailure",
        });
      }
      const paths = fixedWindowsNativeProductionArtifactPaths();
      const badSignatureIo: WindowsNativeQualificationIo = {
        ...signed.io,
        read: (path) =>
          path === paths.signature
            ? Buffer.from("tampered signature")
            : signed.io.read(path),
      };
      const { preparation } = fixture(
        undefined,
        resolver,
        signed.snapshot,
        badSignatureIo,
      );
      await expect(
        Effect.runPromise(preparation.prepare(request, authority)),
      ).rejects.toMatchObject({
        _tag: "TransactionOperationalFailure",
      });
    },
  );

  it("binds preparation to complete current V3 bundle revision/digest", async () => {
    const v3 = {
      ...authorityBundleSnapshot,
      bundle: {
        ...authorityBundleSnapshot.bundle,
        version: 3 as const,
        bundleRevision: 6,
        windowsOperatorTrustSetRevision: 1,
        windowsOperatorTrustSetDigest: "6".repeat(64),
        windowsOperatorTrustSet: {
          version: 1 as const,
          revision: 1,
          sourceIdentity: "host:test",
          providerId: "windows-restricted-appcontainer-job" as const,
          keys: [
            {
              keyId: "operator-2026-a",
              algorithm: "Ed25519" as const,
              publicKeySpkiDerBase64:
                "MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
              publicKeySpkiSha256:
                "06e3fd8fda29bb60ab59557de61edb0aecdb231134be30e75b455f8e1b792fa9",
              validFrom: "2026-10-20T00:00:00.000Z",
              validUntil: "2027-10-20T00:00:00.000Z",
              status: "Active" as const,
            },
          ],
          revokedKeyIds: [],
        },
      },
      bundleDigest: "7".repeat(64),
    } satisfies SandboxAuthorityBundleSnapshotCurrent;
    const { preparation } = fixture(undefined, resolver, v3);
    const v3Payload = payload({
      expectedAuthorityBundleRevision: 6,
      expectedAuthorityBundleDigest: "7".repeat(64),
    });
    const v3Authority = {
      ...(authority as object),
      authorityBundleRevision: 6,
      authorityBundleDigest: "7".repeat(64),
    } as never;
    const prepared = await Effect.runPromise(
      preparation.prepare(v3Payload, v3Authority),
    );
    expect(prepared).toMatchObject({
      authorityBundleRevision: 6,
      authorityBundleDigest: "7".repeat(64),
    });
  });

  it("materializes TrustedLocal from one V2 bundle and complete boundary", async () => {
    const { preparation, transaction } = fixture();
    const request = payload();
    const prepared = await Effect.runPromise(
      preparation.prepare(request, authority),
    );
    expect(prepared).toMatchObject({
      kind: "TrustedLocalUnconfinedV1",
      profile: "FullAccess",
      trustedRuntimeIdentity: "TrustedLocal",
      trustedRuntimeVersion: "builtin-v1",
      environmentAllowlist: ["PATH"],
      limits,
      authorityBundleRevision: 5,
      authorityBundleDigest: "4".repeat(64),
      operatorConfigRevision: 2,
      operatorConfigDigest: "2".repeat(64),
      auditRefs: [String(commandId)],
    });
    expect(decodeEffectivePolicySummaryV1(prepared, hash)).toEqual(prepared);
    expect(JSON.stringify(prepared)).not.toContain("/repo/workspace");
    expect(prepared.sandboxHandleBindingDigest).not.toBe("5".repeat(64));
    const current = await Effect.runPromise(
      transaction.transact(preparation.currentPreconditions(request)),
    );
    expect(current.sandboxHandleBindingDigest).toBe(
      prepared.sandboxHandleBindingDigest,
    );
    expect(current.kind).toBe("TrustedLocalUnconfinedV1");
  });

  it("fails closed for missing, duplicate, or retired managed worktrees", async () => {
    for (const worktrees of [
      [],
      [primaryWorktree, { ...primaryWorktree, worktreeId: "wt_duplicate" }],
      [{ ...primaryWorktree, state: "Retired" as const }],
    ]) {
      const { preparation } = fixture((state) => {
        state.worktrees = worktrees;
      });
      const outcome = await outcomeOf(
        preparation.prepare(payload(), authority),
      );
      expect(outcome._tag).toBe("Left");
    }
  });

  it("never downgrades an OsEnforced request to TrustedLocal", async () => {
    const { preparation } = fixture();
    const outcome = await outcomeOf(
      preparation.prepare(osPayload(), authority),
    );
    expect(outcome).toMatchObject({
      _tag: "Left",
      error: { _tag: "TransactionOperationalFailure" },
    });
  });

  it("fails closed when the startup V2 authority snapshot is unavailable", async () => {
    const { preparation } = fixture(undefined, resolver, null);
    const outcome = await outcomeOf(preparation.prepare(payload(), authority));
    expect(outcome).toMatchObject({
      _tag: "Left",
      error: { _tag: "TransactionOperationalFailure" },
    });
  });

  it("rejects inconsistent observation entries and normalized region set", async () => {
    const inconsistentResolver: EnvironmentResolverService = {
      observe: (project, addresses) =>
        resolver.observe(project, addresses).pipe(
          Effect.map((observation) => ({
            ...observation,
            changedRegions: [],
          })),
        ),
    };
    const { preparation } = fixture(undefined, inconsistentResolver);
    const result = await outcomeOf(preparation.prepare(payload(), authority));
    expect(result).toMatchObject({
      _tag: "Left",
      error: { _tag: "TransactionOperationalFailure" },
    });
  });
});
