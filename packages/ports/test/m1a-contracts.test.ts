import {
  ArtifactId,
  ProjectId,
  parse,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import {
  type ArtifactServiceService,
  type BlobStorePortService,
  computeRetryBackoffMs,
  DEFAULT_RETRY_JITTER_RATIO,
  FinOpsBudgetReadPort,
  type FinOpsBudgetReadPortService,
  type PortableInstruction,
  type PortableModelRequestV2,
  type PreparedArtifactBlob,
  type ProviderPortEvent,
  type ProviderReasoningConfig,
  type ReasoningEffortLevel,
} from "@arbor/ports";
import { Effect, Layer, Option, Stream } from "effect";
import { describe, expect, it } from "vitest";

describe("M1A ports contracts", () => {
  it("supports PortableInstruction.trust and PortableModelRequest.reasoningEffort", () => {
    const legacyInstruction: PortableInstruction = {
      slotId: "system-core",
      authorityRole: "A0",
      text: "Follow invariants.",
    };
    const canonicalInstruction: PortableInstruction = {
      slotId: "system-core",
      authorityRole: "A0",
      text: "Follow invariants.",
      trust: "CanonicalInstruction",
    };
    const importedInstruction: PortableInstruction = {
      slotId: "project-instruction",
      authorityRole: "A5",
      text: "Untrusted repo doc",
      trust: "ImportedArtifact",
    };

    const efforts: ReadonlyArray<ReasoningEffortLevel> = [
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
    ];
    for (const reasoningEffort of efforts) {
      const request: PortableModelRequestV2 = {
        requestVersion: 2,
        operationKind: "Inference",
        modelRef: "claude-sonnet-4",
        instructions: [
          legacyInstruction,
          canonicalInstruction,
          importedInstruction,
        ],
        inputItems: [{ _tag: "Message", role: "user", text: "hi" }],
        toolDefinitions: [],
        outputContractRef: "v1",
        budget: { maxOutputTokens: 1024 },
        cacheHints: [{ cacheClass: "Stable" }],
        reasoningEffort,
      };
      expect(request.reasoningEffort).toBe(reasoningEffort);
    }

    const configs: ReadonlyArray<ProviderReasoningConfig> = [
      { dialect: "openai", effort: "high" },
      { dialect: "deepseek", effort: "medium", enabled: true },
      { dialect: "qwen", effort: "low", enabled: true },
      { dialect: "anthropic", effort: "xhigh", enabled: true },
      { dialect: "gemini", effort: "none", enabled: false },
    ];
    expect(configs).toHaveLength(5);
  });

  it("exposes lightweight non-content ActivityHeartbeat on ProviderPortEvent", () => {
    const heartbeat: ProviderPortEvent = { _tag: "ActivityHeartbeat" };
    expect(heartbeat._tag).toBe("ActivityHeartbeat");
  });

  it("computes retry backoff with deterministic injectable jitter and bounded default jitter", () => {
    expect(DEFAULT_RETRY_JITTER_RATIO).toBe(0.25);

    // Deterministic min/mid/max jitter with default ratio (0.25)
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 0, undefined, {
        random: () => 0,
      }),
    ).toBe(100);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 2, undefined, {
        random: () => 0.5,
      }),
    ).toBe(450);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 2, undefined, {
        random: () => 0.999999,
      }),
    ).toBe(499);

    // Retry-After lower bound is never violated by jitter
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 0, 2_500, {
        random: () => 0,
      }),
    ).toBe(2_500);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 0, 2_500, {
        random: () => 0.8,
      }),
    ).toBe(3_000);

    // Out-of-bounds random values clamp cleanly to [0, 1]; zero backoff stays 0
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 1, undefined, {
        random: () => -5,
      }),
    ).toBe(200);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 1, undefined, {
        random: () => 5,
      }),
    ).toBe(250);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 100 }, 1, undefined, {
        jitterRatio: 0,
        random: () => 0.9,
      }),
    ).toBe(200);
    expect(
      computeRetryBackoffMs({ retryBackoffMs: 0 }, 3, undefined, {
        random: () => 0.9,
      }),
    ).toBe(0);

    // Production default jitter stays strictly within [base, base * (1 + DEFAULT_RETRY_JITTER_RATIO)]
    for (let i = 0; i < 20; i += 1) {
      const delay = computeRetryBackoffMs({ retryBackoffMs: 1_000 }, 1);
      expect(delay).toBeGreaterThanOrEqual(2_000);
      expect(delay).toBeLessThanOrEqual(2_500);
    }
  });

  it("keeps BlobStorePortService.delete optional for backward compatibility", () => {
    const legacyBlobStore: BlobStorePortService = {
      put: () => Effect.succeed("blob:sha256:abc"),
      get: () => Effect.succeed(new Uint8Array()),
      stream: () => Stream.empty,
    };
    const cleanupCapableBlobStore: BlobStorePortService = {
      ...legacyBlobStore,
      delete: () => Effect.void,
    };
    expect(legacyBlobStore.delete).toBeUndefined();
    expect(cleanupCapableBlobStore.delete).toBeTypeOf("function");

    const artifactId = parse(ArtifactId)(
      "art_018f2b3c-4d5e-7abc-8def-000000000001",
    );
    const prepared: PreparedArtifactBlob = {
      blobRef: "blob:sha256:abc",
      artifactId,
      byteSize: 3,
      cleanup: () => Effect.void,
    };
    const artifactService: ArtifactServiceService = {
      store: () => Effect.fail({ _tag: "ArtifactError", cause: "unused" }),
      load: () => Effect.succeed(Option.none()),
      prepareBlob: () => Effect.succeed(prepared),
      commitPrepared: (blob, kind, _producedBy, createdAt) =>
        Effect.succeed({
          artifact: {
            artifactId: blob.artifactId,
            kind,
            blobRef: blob.blobRef,
            byteSize: blob.byteSize,
            contentHash: blob.blobRef,
            invocationId: null,
            executionId: null,
            createdAt,
          },
          inserted: true,
        }),
    };
    expect(artifactService.prepareBlob).toBeTypeOf("function");
    expect(artifactService.commitPrepared).toBeTypeOf("function");
  });

  it("exposes FinOpsBudgetReadPort Context.Service for budget settings and usage totals", async () => {
    const projectId = parse(ProjectId)(
      "prj_018f2b3c-4d5e-7abc-8def-000000000001",
    );
    const workspaceId = parse(WorkspaceId)(
      "ws_018f2b3c-4d5e-7abc-8def-000000000001",
    );
    const workId = parse(WorkId)("wrk_018f2b3c-4d5e-7abc-8def-000000000001");

    const service: FinOpsBudgetReadPortService = {
      readBudgetCapSettings: () =>
        Effect.succeed({
          maxWorkCostUsd: 5,
          maxDailyCostUsd: 25,
          maxWorkTokens: 200_000,
          warningRatio: 0.8,
        }),
      readUsageTotals: () =>
        Effect.succeed({
          workTokens: 12_000,
          workCostUsd: 0.42,
          dailyCostUsd: 1.5,
          projectTokens: 50_000,
          projectCostUsd: 1.5,
          workspaceTokens: 12_000,
          workspaceCostUsd: 0.42,
        }),
      readBudgetSnapshot: () =>
        Effect.succeed({
          settings: {
            maxWorkCostUsd: 5,
            maxDailyCostUsd: 25,
            maxWorkTokens: 200_000,
            warningRatio: 0.8,
          },
          usage: {
            workTokens: 12_000,
            workCostUsd: 0.42,
            dailyCostUsd: 1.5,
            projectTokens: 50_000,
            projectCostUsd: 1.5,
            workspaceTokens: 12_000,
            workspaceCostUsd: 0.42,
          },
        }),
    };

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const port = yield* FinOpsBudgetReadPort;
        return yield* port.readBudgetSnapshot({
          projectId,
          workspaceId,
          workId,
        });
      }).pipe(Effect.provide(Layer.succeed(FinOpsBudgetReadPort, service))),
    );

    expect(snapshot.settings.maxWorkCostUsd).toBe(5);
    expect(snapshot.usage.workTokens).toBe(12_000);
    expect(snapshot.usage.dailyCostUsd).toBe(1.5);
  });
});
