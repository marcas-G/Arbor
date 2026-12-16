import { Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  ATTENTION_SOURCES,
  AttentionSourceSchema,
  BackupEntryDtoSchema,
  BlobIntegrityReportSchema,
  CANONICAL_ATTENTION_CODES,
  CANONICAL_ATTENTION_SOURCES,
  CanonicalAttentionCodeSchema,
  CLI_MESSAGE_CATALOG,
  CreateReplacementWorkInputSchema,
  canonicalizeAttentionSource,
  EnvironmentRecheckResponseSchema,
  ExecutableApprovalInspectionDtoSchema,
  ExternalServiceDisclosureDtoSchema,
  formatContractMessage,
  isSafeServiceEndpoint,
  ModelQualificationBadgeSchema,
  normalizeAttentionSource,
  PROBLEM_MESSAGE_CATALOG,
  PreviewSessionDtoSchema,
  ProviderProtocolFamilySchema,
  ProviderReasoningConfigSchema,
  REASONING_EFFORT_LEVELS,
  ReasoningEffortSchema,
  RebindProjectDirectoryInputSchema,
  RecordDecisionInputSchema,
  RecoveryActionDescriptorSchema,
  ResolveOutcomeUnknownActionRequestSchema,
  RetryVerificationInputSchema,
  RetryWorkExecutionInputSchema,
  resolveLocale,
  SealedRecordInfoSchema,
  StartPreviewInputSchema,
  SteerWorkInputSchema,
  StopPreviewInputSchema,
  SubmitHumanMessageInputSchema,
  TestModelDeploymentResponseSchema,
  UpsertGitHttpsCredentialInputSchema,
  UpsertModelDeploymentInputSchema,
  UpsertWebSearchSettingsInputSchema,
  VersionCheckResSchema,
  WorkDiffResSchema,
  WorkspacePermissionModeSchema,
} from "../src/index.js";

const UUID = "00000000-0000-7000-8000-000000000001";
const SHA256 = "a".repeat(64);
const ISO_TS = "2026-11-29T07:00:00.000Z";

const decodeOk = <A>(schema: Schema.Decoder<A>, value: unknown): A => {
  const exit = Schema.decodeUnknownExit(schema)(value);
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    throw new Error(`Expected decode success for ${JSON.stringify(value)}`);
  }
  return exit.value;
};

const decodeFail = <A>(schema: Schema.Decoder<A>, value: unknown): void => {
  const exit = Schema.decodeUnknownExit(schema)(value);
  expect(Exit.isFailure(exit)).toBe(true);
};

describe("@arbor/api-contracts effect/Schema runtime contracts", () => {
  it("validates permission modes, provider protocols, and qualification badges", () => {
    expect(decodeOk(WorkspacePermissionModeSchema, "Plan")).toBe("Plan");
    expect(decodeOk(WorkspacePermissionModeSchema, "Ask")).toBe("Ask");
    expect(decodeOk(WorkspacePermissionModeSchema, "Bypass")).toBe("Bypass");
    decodeFail(WorkspacePermissionModeSchema, "GodMode");

    expect(decodeOk(ProviderProtocolFamilySchema, "openai-responses")).toBe(
      "openai-responses",
    );
    decodeFail(ProviderProtocolFamilySchema, "openai-chat-completions");
    decodeFail(ProviderProtocolFamilySchema, "openai-compatible");
    expect(decodeOk(ProviderProtocolFamilySchema, "anthropic-messages")).toBe(
      "anthropic-messages",
    );
    expect(
      decodeOk(ProviderProtocolFamilySchema, "gemini-generate-content"),
    ).toBe("gemini-generate-content");
    decodeFail(ProviderProtocolFamilySchema, "provider-fake");

    expect(decodeOk(ModelQualificationBadgeSchema, "Verified")).toBe(
      "Verified",
    );
    expect(decodeOk(ModelQualificationBadgeSchema, "Experimental")).toBe(
      "Experimental",
    );
    decodeFail(ModelQualificationBadgeSchema, "Unverified");
  });

  it("validates approval inspection, sealing, recovery, and environment schemas", () => {
    const inspection = decodeOk(ExecutableApprovalInspectionDtoSchema, {
      approvalId: "eap_1",
      revision: 0,
      executionId: `exe_${UUID}`,
      toolName: "shell",
      toolVersion: "2",
      inspectable: true,
      validatedArgumentsPreview: '{"command":"pnpm test"}',
      command: "pnpm test",
      cwd: "workspace:.",
      outboundTargets: [],
      riskTags: ["shell-exec"],
      maskedSummary: "Run pnpm test",
      capabilities: ["shell:exec"],
      sideEffectSemantics: "Reconcilable",
      expiresAt: ISO_TS,
      actionDigest: `sha256:${SHA256}`,
    });
    expect(inspection.inspectable).toBe(true);
    decodeFail(ExecutableApprovalInspectionDtoSchema, {
      approvalId: "eap_1",
      revision: -1,
    });

    const sealed = decodeOk(SealedRecordInfoSchema, {
      kind: "Work",
      sealedReadOnly: true,
      reasonCode: "WorkIntegrityCorrupted",
      sealedAt: ISO_TS,
      replacedSealedWorkId: `wrk_${UUID}`,
      auditSummary: "Sealed due to corrupted binding",
    });
    expect(sealed.sealedReadOnly).toBe(true);
    decodeFail(SealedRecordInfoSchema, {
      kind: "Work",
      sealedReadOnly: true,
      reasonCode: "UnknownReason",
      sealedAt: ISO_TS,
      auditSummary: "bad",
    });

    decodeOk(RecoveryActionDescriptorSchema, {
      actionId: "act-1",
      labelKey: "recovery.createReplacementWork",
      kind: "CreateReplacementWork",
      confirmRequired: true,
      targetIds: [`wrk_${UUID}`],
    });
    decodeFail(RecoveryActionDescriptorSchema, {
      actionId: "",
      labelKey: "x",
      kind: "CreateReplacementWork",
      confirmRequired: true,
      targetIds: [],
    });

    decodeOk(ResolveOutcomeUnknownActionRequestSchema, {
      workId: `wrk_${UUID}`,
      executionId: `exe_${UUID}`,
      actionId: "lac_1",
      disposition: "Abandon",
      note: "Verified manually",
    });
    decodeFail(ResolveOutcomeUnknownActionRequestSchema, {
      workId: "bad",
      executionId: `exe_${UUID}`,
      actionId: "lac_1",
      disposition: "RetrySilently",
    });

    decodeOk(CreateReplacementWorkInputSchema, {
      sealedWorkId: `wrk_${UUID}`,
      objective: "Retry clean work",
      confirmFromSealed: true,
    });
    decodeFail(CreateReplacementWorkInputSchema, {
      sealedWorkId: `wrk_${UUID}`,
      confirmFromSealed: false,
    });

    decodeOk(RebindProjectDirectoryInputSchema, {
      directoryPath: "/home/user/repo",
      expectedRevision: 2,
      confirmRebind: true,
    });
    decodeFail(RebindProjectDirectoryInputSchema, {
      directoryPath: "",
      expectedRevision: -1,
      confirmRebind: true,
    });

    decodeOk(EnvironmentRecheckResponseSchema, {
      processExecutionMode: "NativeOsSupportedOnly",
      sandboxStatus: "Available",
      checkedAt: ISO_TS,
      blockingReasons: [],
    });
    decodeFail(EnvironmentRecheckResponseSchema, {
      processExecutionMode: "TrustedLocal",
      sandboxStatus: "Available",
      checkedAt: ISO_TS,
      blockingReasons: [],
    });
  });

  it("validates settings, preview, diff, backup, blob, and version-check schemas", () => {
    decodeOk(UpsertModelDeploymentInputSchema, {
      protocolFamily: "anthropic-messages",
      modelRef: "claude-sonnet",
      endpoint: "https://api.anthropic.com",
      wireModelName: "claude-sonnet-4-5",
      apiKey: "sk-ant-test-key",
      reasoning: { dialect: "anthropic", enabled: true },
      setAsDefault: true,
    });
    decodeFail(UpsertModelDeploymentInputSchema, {
      protocolFamily: "anthropic-messages",
      modelRef: "claude-sonnet",
      endpoint: "ftp://invalid.example.com",
    });

    decodeOk(TestModelDeploymentResponseSchema, {
      ok: true,
      qualificationBadge: "Verified",
      bindingFingerprint: SHA256,
      checkedAt: ISO_TS,
    });

    decodeOk(UpsertWebSearchSettingsInputSchema, {
      providerKind: "tavily",
      endpoint: "https://api.tavily.com/search",
      apiKey: "tvly-key",
      enabled: true,
    });
    decodeFail(UpsertWebSearchSettingsInputSchema, {
      providerKind: "google-private",
      enabled: true,
    });

    decodeOk(UpsertGitHttpsCredentialInputSchema, {
      projectId: `prj_${UUID}`,
      host: "github.com",
      username: "x-access-token",
      token: "ghp_secret",
    });
    decodeFail(UpsertGitHttpsCredentialInputSchema, {
      projectId: "bad-project",
      host: "github.com",
    });

    decodeOk(ExternalServiceDisclosureDtoSchema, {
      providers: [
        {
          deploymentId: "dep-1",
          protocolFamily: "openai-responses",
          endpoint: "https://api.openai.com/v1",
          qualificationBadge: "Verified",
        },
      ],
      webSearch: null,
      gitCredentials: [
        {
          projectId: `prj_${UUID}`,
          host: "github.com",
          secretConfigured: true,
        },
      ],
    });

    decodeOk(StartPreviewInputSchema, {
      workspaceId: `ws_${UUID}`,
      port: 5173,
    });
    decodeFail(StartPreviewInputSchema, {
      workspaceId: `ws_${UUID}`,
      port: 70000,
    });
    decodeOk(StopPreviewInputSchema, {
      workspaceId: `ws_${UUID}`,
    });
    decodeOk(PreviewSessionDtoSchema, {
      workspaceId: `ws_${UUID}`,
      sandboxPort: 5173,
      previewUrl: "http://127.0.0.1:43210",
      status: "Active",
      startedAt: ISO_TS,
    });

    decodeOk(WorkDiffResSchema, {
      workId: `wrk_${UUID}`,
      baseRevision: 1,
      files: [
        {
          path: "src/index.ts",
          status: "Modified",
          unifiedDiff: "@@ -1 +1 @@\n-a\n+b\n",
          truncated: false,
        },
      ],
      truncated: false,
    });

    decodeOk(BackupEntryDtoSchema, {
      backupId: "auto-20261129-from-v1.0.0",
      kind: "auto",
      createdAt: ISO_TS,
      fromVersion: "1.0.0",
      sha256: SHA256,
      sizeBytes: 4096,
      blobCount: 2,
    });
    decodeFail(BackupEntryDtoSchema, {
      backupId: "b1",
      kind: "auto",
      createdAt: ISO_TS,
      sha256: "not-hex",
      sizeBytes: 10,
      blobCount: 0,
    });

    decodeOk(BlobIntegrityReportSchema, {
      checkedAt: ISO_TS,
      totalReferenced: 4,
      missingBlobRefs: ["blob:missing"],
      recoverable: false,
    });

    decodeOk(VersionCheckResSchema, {
      currentVersion: "1.0.0",
      latestVersion: "1.0.1",
      updateAvailable: true,
      releaseUrl: "https://github.com/example/arbor/releases/tag/v1.0.1",
      checkedAt: ISO_TS,
      manualOnly: true,
    });
    decodeFail(VersionCheckResSchema, {
      currentVersion: "1.0.0",
      latestVersion: "1.0.1",
      updateAvailable: true,
      checkedAt: ISO_TS,
      manualOnly: false,
    });
  });

  it("exposes StandardSchemaV1 validators returning { value } or { issues }", async () => {
    const std = Schema.toStandardSchemaV1(StartPreviewInputSchema);
    const valid = await std["~standard"].validate({
      workspaceId: `ws_${UUID}`,
      port: 3000,
    });
    expect("value" in valid).toBe(true);
    if ("value" in valid) {
      expect(valid.value.port).toBe(3000);
    }

    const invalid = await std["~standard"].validate({
      workspaceId: "bad",
      port: 0,
    });
    expect("issues" in invalid).toBe(true);
    if ("issues" in invalid) {
      expect((invalid.issues ?? []).length).toBeGreaterThan(0);
    }
  });

  it("exposes 21 canonical attention codes/sources without F18 prefix while keeping deprecated ATTENTION_SOURCES UI-compatible", () => {
    expect(CANONICAL_ATTENTION_CODES).toHaveLength(21);
    expect([...CANONICAL_ATTENTION_SOURCES]).toEqual([
      ...CANONICAL_ATTENTION_CODES,
    ]);
    expect(CANONICAL_ATTENTION_CODES).toContain("ConversationNeedsAttention");
    expect(CANONICAL_ATTENTION_CODES).toContain(
      "VerificationSignalReconciliation",
    );
    expect(CANONICAL_ATTENTION_CODES).toContain(
      "SubmittedDecisionBindingFailure",
    );
    expect(CANONICAL_ATTENTION_CODES).toContain("WorkEpisodeBlocked");
    expect(
      CANONICAL_ATTENTION_CODES.includes(
        "F18VerificationSignalReconciliation" as never,
      ),
    ).toBe(false);

    for (const code of CANONICAL_ATTENTION_CODES) {
      expect(decodeOk(CanonicalAttentionCodeSchema, code)).toBe(code);
      expect(decodeOk(AttentionSourceSchema, code)).toBe(code);
    }
    decodeFail(
      CanonicalAttentionCodeSchema,
      "F18VerificationSignalReconciliation",
    );
    decodeFail(AttentionSourceSchema, "F18VerificationSignalReconciliation");
    decodeFail(AttentionSourceSchema, "MysterySource");

    expect(
      canonicalizeAttentionSource("F18VerificationSignalReconciliation"),
    ).toBe("VerificationSignalReconciliation");
    expect(
      canonicalizeAttentionSource("VerificationSignalReconciliation"),
    ).toBe("VerificationSignalReconciliation");
    expect(canonicalizeAttentionSource("ReconciliationEscalated")).toBe(
      "RecoveryEscalation",
    );
    expect(canonicalizeAttentionSource("RecoveryEscalation")).toBe(
      "RecoveryEscalation",
    );
    expect(canonicalizeAttentionSource("WaitingOnVacantProducer")).toBe(
      "VacantProducer",
    );
    expect(canonicalizeAttentionSource("VacantProducer")).toBe(
      "VacantProducer",
    );
    expect(canonicalizeAttentionSource("SubmittedDecisionBindingFailure")).toBe(
      "SubmittedDecisionBindingFailure",
    );
    expect(canonicalizeAttentionSource("WorkEpisodeBlocked")).toBe(
      "WorkEpisodeBlocked",
    );
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(CanonicalAttentionCodeSchema)(
          canonicalizeAttentionSource("toString"),
        ),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(CanonicalAttentionCodeSchema)(
          canonicalizeAttentionSource("UnknownFutureSource"),
        ),
      ),
    ).toBe(true);

    expect(ATTENTION_SOURCES).toContain("F18VerificationSignalReconciliation");
    expect(
      ATTENTION_SOURCES.includes("VerificationSignalReconciliation" as never),
    ).toBe(false);
    expect(
      normalizeAttentionSource("F18VerificationSignalReconciliation"),
    ).toBe("VerificationSignalReconciliation");
    expect(normalizeAttentionSource("VerificationSignalReconciliation")).toBe(
      "VerificationSignalReconciliation",
    );
    expect(normalizeAttentionSource("RecoveryEscalation")).toBe(
      "RecoveryEscalation",
    );
  });

  it("maintains 100% zh-CN/en parity in problem and CLI catalogs with parameter interpolation", () => {
    const problemZh = Object.keys(PROBLEM_MESSAGE_CATALOG["zh-CN"]).sort();
    const problemEn = Object.keys(PROBLEM_MESSAGE_CATALOG.en).sort();
    expect(problemZh).toEqual(problemEn);
    expect(problemEn.length).toBeGreaterThan(0);

    const cliZh = Object.keys(CLI_MESSAGE_CATALOG["zh-CN"]).sort();
    const cliEn = Object.keys(CLI_MESSAGE_CATALOG.en).sort();
    expect(cliZh).toEqual(cliEn);
    expect(cliEn.length).toBeGreaterThan(0);

    expect(resolveLocale("zh_CN.UTF-8")).toBe("zh-CN");
    expect(resolveLocale("zh-Hans")).toBe("zh-CN");
    expect(resolveLocale("en_US.UTF-8")).toBe("en");
    expect(resolveLocale(undefined)).toBe("en");

    const formattedZh = formatContractMessage(
      "transport/invalid-request",
      "zh-CN",
      { detail: "bad port" },
    );
    const formattedEn = formatContractMessage(
      "transport/invalid-request",
      "en",
      { detail: "bad port" },
    );
    expect(formattedZh).toContain("bad port");
    expect(formattedEn).toContain("bad port");
    expect(formattedZh).not.toBe(formattedEn);
  });

  it("validates BE-P1-18 aligned RecordDecision, SteerWork intent/urgency, RetryVerification, RetryWorkExecution, and problem codes", () => {
    expect(
      decodeOk(RecordDecisionInputSchema, {
        proposalId: `fpr_${UUID}`,
        expectedProposalRevision: 0,
        outcome: "Modify",
      }),
    ).toMatchObject({ expectedProposalRevision: 0, outcome: "Modify" });

    expect(
      decodeOk(SteerWorkInputSchema, {
        workId: `wrk_${UUID}`,
        workspaceId: `ws_${UUID}`,
        guidance: "focus on failing test",
        severity: "Normal",
        intent: "DirectionGuidance",
        urgency: "Normal",
        criticalConfirmed: false,
        expectedWorkRevision: 0,
      }),
    ).toMatchObject({ intent: "DirectionGuidance", urgency: "Normal" });

    decodeFail(SteerWorkInputSchema, {
      workId: `wrk_${UUID}`,
      workspaceId: `ws_${UUID}`,
      guidance: "urgent stop",
      severity: "Normal",
      intent: "ContractAmendment",
      urgency: "Critical",
      criticalConfirmed: false,
      expectedWorkRevision: 0,
    });

    expect(
      decodeOk(RetryWorkExecutionInputSchema, {
        workId: `wrk_${UUID}`,
        workspaceId: `ws_${UUID}`,
        expectedWorkRevision: 2,
        reason: "sandbox repaired",
      }),
    ).toMatchObject({ expectedWorkRevision: 2, reason: "sandbox repaired" });

    expect(
      decodeOk(RetryVerificationInputSchema, {
        workId: `wrk_${UUID}`,
        verificationId: `ver_${UUID}`,
        expectedWorkRevision: 1,
        summaryContent: "a".repeat(8192),
        successorVerificationId: `ver_${UUID}`,
        verifierExecutionId: `exe_${UUID}`,
      }).summaryContent.length,
    ).toBe(8192);

    expect(
      formatContractMessage("work/readmission-held", "en", {
        workId: `wrk_${UUID}`,
      }),
    ).toContain(`wrk_${UUID}`);
    expect(
      formatContractMessage("changeset/merge-conflict", "zh-CN"),
    ).toContain("合并冲突");
  });

  it("hardens isSafeServiceEndpoint and formatContractMessage against malformed authority, IPv6, locale, and prototype keys", () => {
    expect(isSafeServiceEndpoint("https://evil.com\\foo/v1")).toBe(false);
    expect(isSafeServiceEndpoint("http://localhost\\foo/v1")).toBe(false);
    expect(isSafeServiceEndpoint("https://[::::]/v1")).toBe(false);
    expect(isSafeServiceEndpoint("https://[2001:db8::1]/v1")).toBe(true);
    expect(isSafeServiceEndpoint("http://[::1]:8080/v1")).toBe(true);

    expect(
      formatContractMessage("auth/unauthenticated", "fr" as never),
    ).toContain("Missing or invalid local access credentials");
    expect(formatContractMessage("toString" as never, "en")).toBe("toString");
  });

  it("validates R3.4 reasoningEffort enum across SubmitHumanMessage, SteerWork, and ProviderReasoningConfig", () => {
    for (const effort of REASONING_EFFORT_LEVELS) {
      expect(decodeOk(ReasoningEffortSchema, effort)).toBe(effort);
      expect(
        decodeOk(SubmitHumanMessageInputSchema, {
          bodyRef: "artifact:msg-1",
          reasoningEffort: effort,
        }),
      ).toEqual({
        bodyRef: "artifact:msg-1",
        reasoningEffort: effort,
      });
      expect(
        decodeOk(SteerWorkInputSchema, {
          workId: `wrk_${UUID}`,
          workspaceId: `ws_${UUID}`,
          guidance: "tighten error handling",
          severity: "Normal",
          criticalConfirmed: false,
          expectedWorkRevision: 1,
          reasoningEffort: effort,
        }).reasoningEffort,
      ).toBe(effort);
    }

    // Backward-compatible omission
    expect(
      decodeOk(SubmitHumanMessageInputSchema, {
        bodyRef: "artifact:msg-plain",
      }),
    ).toEqual({ bodyRef: "artifact:msg-plain" });

    // Long human prompts (> 8,192 chars) are accepted without arbitrary length cap
    const longPrompt = `${"x".repeat(25_000)}END`;
    expect(
      decodeOk(SubmitHumanMessageInputSchema, {
        bodyRef: longPrompt,
      }),
    ).toEqual({ bodyRef: longPrompt });

    // Invalid effort rejected on all boundaries
    decodeFail(ReasoningEffortSchema, "max");
    decodeFail(SubmitHumanMessageInputSchema, {
      bodyRef: "artifact:msg-1",
      reasoningEffort: "turbo",
    });
    decodeFail(SteerWorkInputSchema, {
      workId: `wrk_${UUID}`,
      workspaceId: `ws_${UUID}`,
      guidance: "tighten error handling",
      severity: "Normal",
      criticalConfirmed: false,
      expectedWorkRevision: 1,
      reasoningEffort: "max",
    });
    decodeFail(SteerWorkInputSchema, {
      workId: `wrk_${UUID}`,
      workspaceId: `ws_${UUID}`,
      guidance: "critical without confirm",
      severity: "Critical",
      criticalConfirmed: false,
      expectedWorkRevision: 1,
      reasoningEffort: "high",
    });

    for (const dialect of [
      "openai",
      "deepseek",
      "qwen",
      "anthropic",
      "gemini",
    ] as const) {
      expect(
        decodeOk(ProviderReasoningConfigSchema, {
          dialect,
          effort: "xhigh",
          enabled: true,
        }),
      ).toEqual({ dialect, effort: "xhigh", enabled: true });
    }
    decodeFail(ProviderReasoningConfigSchema, {
      dialect: "openai",
      effort: "invalid",
    });
  });
});
