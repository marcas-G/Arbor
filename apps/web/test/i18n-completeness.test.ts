import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ATTENTION_SOURCES,
  CANONICAL_ATTENTION_CODES,
} from "@arbor/api-contracts";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_TABS } from "../src/api/router.js";
import { HUMAN_ACTIONABLE_COMMANDS } from "../src/commands/catalog.js";
import { TechnicalIdChip } from "../src/components/TechnicalIdChip.js";
import { TimeText } from "../src/components/TimeText.js";
import {
  ATTENTION_SEVERITY_MAP,
  ATTENTION_SOURCE_MAP,
  ATTENTION_SOURCES_LIST,
  BLOCKED_ACTION_DENIAL_MAP,
  BLOCKED_ACTION_KIND_MAP,
  COMMAND_CAPABILITY_MAP,
  CONVERSATION_RESPONSE_STATE_MAP,
  DEPENDENCY_LIFECYCLE_MAP,
  INBOX_ENTRY_KIND_MAP,
  PROBLEM_CATEGORY_MAP,
  PRODUCER_BINDING_MAP,
  RESOURCE_ADDRESS_TAG_MAP,
  resolveEnumLabel,
  SANDBOX_CANDIDATE_REASON_MAP,
  SANDBOX_NETWORK_BOUNDARY_MAP,
  SANDBOX_NETWORK_MODE_MAP,
  SANDBOX_POLICY_KIND_MAP,
  SANDBOX_POLICY_PROFILE_MAP,
  SANDBOX_POLICY_STATUS_MAP,
  SIDE_EFFECT_SEMANTICS_MAP,
  TERMINAL_PROVIDER_FAILURE_INTEGRITY_MAP,
  TERMINAL_PROVIDER_FAILURE_MAP,
  USAGE_GROUP_BY_MAP,
  USAGE_UNKNOWN_REASON_MAP,
  VERIFICATION_VERDICT_MAP,
  WORK_LIFECYCLE_MAP,
  WORKSPACE_SANDBOX_AUTH_ORIGIN_MAP,
  WORKSPACE_SANDBOX_AUTH_STATE_MAP,
  WORKSPACE_STATUS_MAP,
  WORKSPACE_TAB_MAP,
} from "../src/i18n/enumMaps.js";
import { I18nProvider, useI18n } from "../src/i18n/I18nProvider.js";
import { enMessages } from "../src/i18n/locales/en/index.js";
import { zhCNMessages } from "../src/i18n/locales/zh-CN/index.js";
import { LOCALE_STORAGE_KEY } from "../src/i18n/types.js";
import { EnumBadge } from "../src/views/shared.js";

function collectLeafPaths(
  obj: unknown,
  prefix = "",
  out: Array<{ readonly path: string; readonly value: unknown }> = [],
): ReadonlyArray<{ readonly path: string; readonly value: unknown }> {
  if (typeof obj !== "object" || obj === null) {
    out.push({ path: prefix, value: obj });
    return out;
  }
  for (const [key, value] of Object.entries(obj)) {
    const nextPath = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "object" && value !== null) {
      collectLeafPaths(value, nextPath, out);
    } else {
      out.push({ path: nextPath, value });
    }
  }
  return out;
}

function walkTsFiles(
  dir: string,
  excludeDirs: ReadonlySet<string>,
  out: string[] = [],
): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (excludeDirs.has(entry)) continue;
      walkTsFiles(full, excludeDirs, out);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.lang = "zh";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PR-2 i18n dictionary completeness & terminology", () => {
  it("enforces 1:1 recursive key-set equality across all 5 modules between zh-CN and en", () => {
    const modules = [
      "shell",
      "views",
      "governance",
      "problems",
      "settings",
      "devtoolsOps",
      "studio",
    ] as const;
    expect(Object.keys(zhCNMessages).sort()).toEqual([...modules].sort());
    expect(Object.keys(enMessages).sort()).toEqual([...modules].sort());

    const zhLeaves = collectLeafPaths(zhCNMessages);
    const enLeaves = collectLeafPaths(enMessages);

    expect(zhLeaves.map((entry) => entry.path).sort()).toEqual(
      enLeaves.map((entry) => entry.path).sort(),
    );

    for (const leaf of [...zhLeaves, ...enLeaves]) {
      expect(
        typeof leaf.value === "string" && leaf.value.trim().length > 0,
        `Empty or non-string i18n leaf at ${leaf.path}`,
      ).toBe(true);
    }
  });

  it("contains zero '责任' or noun '分工' in zh-CN dictionary values and Stage-1 apps/web/src UI strings", () => {
    const zhLeaves = collectLeafPaths(zhCNMessages);
    for (const leaf of zhLeaves) {
      const text = String(leaf.value);
      expect(text, `Found '责任' at ${leaf.path}`).not.toContain("责任");
      expect(text, `Found '分工' at ${leaf.path}`).not.toContain("分工");
    }

    const srcRoot = join(process.cwd(), "src");
    const allSrcFiles = walkTsFiles(srcRoot, new Set());
    expect(allSrcFiles.length).toBeGreaterThan(0);

    for (const file of allSrcFiles) {
      const source = readFileSync(file, "utf8");
      const withoutComments = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      expect(
        withoutComments,
        `${file}: unexpected '责任' in source`,
      ).not.toContain("责任");
      expect(
        withoutComments,
        `${file}: unexpected '分工' in source`,
      ).not.toContain("分工");
    }

    const testRoot = join(process.cwd(), "test");
    const allTestFiles = walkTsFiles(testRoot, new Set()).filter(
      (file) => !file.endsWith("i18n-completeness.test.ts"),
    );
    for (const file of allTestFiles) {
      const source = readFileSync(file, "utf8");
      expect(source, `${file}: unexpected '责任' in test`).not.toContain(
        "责任",
      );
      expect(source, `${file}: unexpected '分工' in test`).not.toContain(
        "分工",
      );
    }

    const projectConversationSpec = readFileSync(
      join(
        process.cwd(),
        "../../tests/functional/ui/project-conversation.spec.ts",
      ),
      "utf8",
    );
    expect(projectConversationSpec).not.toContain("责任");
    expect(projectConversationSpec).not.toContain("分工");
  });
});

describe("PR-2 exhaustive @arbor/api-contracts enum maps", () => {
  it("maps every closed enum member to valid zh-CN and en dictionary entries", () => {
    const checks: ReadonlyArray<
      readonly [string, Readonly<Record<string, string>>, ReadonlyArray<string>]
    > = [
      [
        "WorkspaceStatusLabel",
        WORKSPACE_STATUS_MAP,
        [
          "executing",
          "waiting-runnable",
          "waiting-blocked",
          "idle",
          "retired",
          "attention-flagged",
        ],
      ],
      ["WorkLifecycle", WORK_LIFECYCLE_MAP, ["Open", "Completed", "Cancelled"]],
      [
        "VerificationVerdict",
        VERIFICATION_VERDICT_MAP,
        ["Pass", "Fail", "Unknown"],
      ],
      [
        "DependencyLifecycle",
        DEPENDENCY_LIFECYCLE_MAP,
        ["Unsatisfied", "Satisfied", "Withdrawn", "Unfulfillable"],
      ],
      [
        "ProducerBinding",
        PRODUCER_BINDING_MAP,
        ["AnyProducer", "WorkspaceBound", "WorkBound"],
      ],
      [
        "AttentionSeverity",
        ATTENTION_SEVERITY_MAP,
        ["Attention", "ActionRequired"],
      ],
      [
        "AttentionSource",
        ATTENTION_SOURCE_MAP,
        [
          ...new Set([
            ...ATTENTION_SOURCES,
            ...CANONICAL_ATTENTION_CODES,
            "WorkspaceResourceActivationPending",
          ]),
        ],
      ],
      [
        "TerminalProviderFailure",
        TERMINAL_PROVIDER_FAILURE_MAP,
        [
          "AuthenticationFailed",
          "AuthorizationFailed",
          "RateLimited",
          "QuotaExceeded",
          "ProviderUnavailable",
          "TransportFailed",
          "StreamInterrupted",
          "RequestRejected",
          "ContextLimitExceeded",
          "ProtocolViolation",
          "UnknownProviderFailure",
        ],
      ],
      [
        "TerminalProviderFailureIntegrityCode",
        TERMINAL_PROVIDER_FAILURE_INTEGRITY_MAP,
        [
          "ReadmissionTargetMissing",
          "ReadmissionTargetScopeMismatch",
          "ReadmissionTargetRevisionMismatch",
          "SourceExecutionMissing",
          "SourceExecutionNonUnique",
          "SourceEpisodeStateMissing",
          "SourceEpisodeStateNonUnique",
          "EpisodeMalformed",
          "EpisodeVersionUnsupported",
          "SourceFactEventMismatch",
          "SourceEventExecutionMismatch",
          "SourceProjectMismatch",
          "SourceWorkspaceMismatch",
          "WorkMissing",
          "WorkScopeMismatch",
          "FutureWorkRevision",
          "SettlementMalformed",
          "SourceSettlementStepMissing",
          "SourceSettlementStepNonUnique",
          "SourceSettlementMismatch",
          "SourceProviderTurnMissing",
          "SourceProviderTurnNonUnique",
          "SourceProviderTurnMismatch",
          "SourceProviderAttemptMissing",
          "SourceProviderAttemptNonUnique",
          "SourceProviderAttemptMismatch",
          "SourceManifestMissing",
          "SourceManifestMismatch",
          "FailureTaxonomyUnsupported",
          "FailureOccurrenceTimeInvalid",
        ],
      ],
      [
        "SandboxPolicyStatus",
        SANDBOX_POLICY_STATUS_MAP,
        ["Committed", "Unavailable", "NeedsDecision"],
      ],
      [
        "SandboxPolicyKind",
        SANDBOX_POLICY_KIND_MAP,
        ["OsEnforced", "TrustedLocalUnconfinedV1"],
      ],
      [
        "SandboxPolicyProfile",
        SANDBOX_POLICY_PROFILE_MAP,
        ["ReadOnly", "WorkspaceWrite", "FullAccess"],
      ],
      [
        "SandboxNetworkMode",
        SANDBOX_NETWORK_MODE_MAP,
        ["Disabled", "Restricted", "Enabled"],
      ],
      ["SandboxNetworkBoundary", SANDBOX_NETWORK_BOUNDARY_MAP, ["Unconfined"]],
      [
        "SandboxCandidateReason",
        SANDBOX_CANDIDATE_REASON_MAP,
        ["InitialDecision", "RefreshStaleCommittedPolicy"],
      ],
      [
        "WorkspaceSandboxAuthState",
        WORKSPACE_SANDBOX_AUTH_STATE_MAP,
        ["Granted", "Revoked"],
      ],
      [
        "WorkspaceSandboxAuthOrigin",
        WORKSPACE_SANDBOX_AUTH_ORIGIN_MAP,
        ["Human", "SystemInitialization", "Parent"],
      ],
      [
        "BlockedActionDenialCategory",
        BLOCKED_ACTION_DENIAL_MAP,
        [
          "InvocationAuthorityDenied",
          "ApprovalRejected",
          "ApprovalNotFound",
          "ApprovalMismatch",
          "ApprovalExpired",
          "ApprovalConsumedByOtherInvocation",
          "ResourceResolutionDenied",
          "ResourceAdmissionDenied",
          "ApprovalNoLongerAuthorized",
          "ProcessExecutionDisabled",
          "NativeOsTupleUnavailable",
          "HandlerRejected",
        ],
      ],
      [
        "BlockedActionKind",
        BLOCKED_ACTION_KIND_MAP,
        ["Executable", "P4NoEffectDenied"],
      ],
      [
        "SideEffectSemantics",
        SIDE_EFFECT_SEMANTICS_MAP,
        ["ReadOnly", "Idempotent", "Reconcilable", "NonIdempotent"],
      ],
      [
        "InboxEntryKind",
        INBOX_ENTRY_KIND_MAP,
        [
          "Message",
          "WorkBlocked",
          "SpecialistSettled",
          "HumanInput",
          "Governance",
          "HumanConversation",
        ],
      ],
      [
        "ConversationResponseStatus.state",
        CONVERSATION_RESPONSE_STATE_MAP,
        [
          "Queued",
          "Running",
          "RetryScheduled",
          "NeedsAttention",
          "Answered",
          "Cancelled",
        ],
      ],
      ["UsageGroupBy", USAGE_GROUP_BY_MAP, ["workspace", "subtree", "project"]],
      [
        "UsageUnknownReason",
        USAGE_UNKNOWN_REASON_MAP,
        ["PricingUnavailable", "UsageUnavailable", "PartialUsage"],
      ],
      [
        "Problem.category",
        PROBLEM_CATEGORY_MAP,
        [
          "unauthenticated",
          "forbidden",
          "not-found",
          "invalid-request",
          "stale",
          "unavailable",
        ],
      ],
      [
        "ResourceAddress._tag",
        RESOURCE_ADDRESS_TAG_MAP,
        ["FileTree", "GitWorktree", "DatabaseNamespace", "ExternalResource"],
      ],
      [
        "HUMAN_ACTIONABLE_COMMANDS",
        COMMAND_CAPABILITY_MAP,
        [...HUMAN_ACTIONABLE_COMMANDS],
      ],
      ["WORKSPACE_TABS", WORKSPACE_TAB_MAP, [...WORKSPACE_TABS]],
    ];

    const zhPathSet = new Set(
      collectLeafPaths(zhCNMessages).map((leaf) => leaf.path),
    );
    const enPathSet = new Set(
      collectLeafPaths(enMessages).map((leaf) => leaf.path),
    );

    for (const [name, map, expectedKeys] of checks) {
      for (const expectedKey of expectedKeys) {
        expect(
          Object.hasOwn(map, expectedKey),
          `${name}: missing key ${expectedKey}`,
        ).toBe(true);
        const msgKey = map[expectedKey];
        expect(
          msgKey,
          `${name}.${expectedKey} missing message key`,
        ).toBeTruthy();
        expect(
          zhPathSet.has(msgKey as string),
          `${name}.${expectedKey} -> ${msgKey} missing in zhCNMessages`,
        ).toBe(true);
        expect(
          enPathSet.has(msgKey as string),
          `${name}.${expectedKey} -> ${msgKey} missing in enMessages`,
        ).toBe(true);
      }
    }

    expect(ATTENTION_SOURCES_LIST).toHaveLength(22);
  });

  it("falls back safely on unknown future enum values with muted badge and raw value in title", () => {
    const resolved = resolveEnumLabel(
      WORK_LIFECYCLE_MAP,
      "FuturePaused",
      (key) => key,
    );
    expect(resolved).toEqual({
      known: false,
      label: "views.unknownStatus",
      raw: "FuturePaused",
    });

    const { unmount } = render(
      createElement(
        I18nProvider,
        null,
        createElement(EnumBadge, {
          label: "未知状态",
          raw: "FuturePaused",
          known: false,
        }),
      ),
    );
    const badge = screen.getByText("未知状态");
    expect(badge.className).toContain("arbor-badge-muted");
    expect(screen.getByTitle("FuturePaused")).toBeTruthy();
    expect(screen.queryByText("技术详情")).toBeNull();
    unmount();

    localStorage.setItem(LOCALE_STORAGE_KEY, "en");
    render(
      createElement(
        I18nProvider,
        null,
        createElement(EnumBadge, {
          label: "Unknown Status",
          raw: "FuturePaused",
          known: false,
        }),
      ),
    );
    const enBadge = screen.getByText("Unknown Status");
    expect(enBadge.className).toContain("arbor-badge-muted");
    expect(screen.getByTitle("FuturePaused")).toBeTruthy();
    expect(screen.queryByText("Technical Details")).toBeNull();
  });
});

describe("PR-2 I18nProvider & TimeText dynamic switching", () => {
  it("detects navigator.language (zh* -> zh-CN, non-zh -> en), persists arbor.locale.v1, and syncs <html lang>", () => {
    vi.spyOn(window.navigator, "language", "get").mockReturnValue("en-US");
    render(
      createElement(
        I18nProvider,
        null,
        createElement(
          "span",
          { "data-testid": "lang" },
          document.documentElement.lang,
        ),
      ),
    );
    expect(document.documentElement.lang).toBe("en");

    localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
    render(createElement(I18nProvider, null, "ok"));
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("switches TimeText formatting dynamically between zh-CN and en without reload", () => {
    vi.spyOn(window.navigator, "language", "get").mockReturnValue("zh-CN");
    const iso = "2026-09-23T08:00:00Z";
    function Harness() {
      const { locale, setLocale } = useI18n();
      return createElement(
        "div",
        null,
        createElement("span", { "data-testid": "active-locale" }, locale),
        createElement(TimeText, { iso }),
        createElement(
          "button",
          {
            type: "button",
            onClick: () => setLocale(locale === "zh-CN" ? "en" : "zh-CN"),
          },
          "toggle",
        ),
      );
    }

    render(createElement(I18nProvider, null, createElement(Harness)));

    const expectedZh = new Date(iso).toLocaleString("zh-CN", { hour12: false });
    const expectedEn = new Date(iso).toLocaleString("en-US", { hour12: false });
    expect(screen.getByTitle(iso).textContent).toBe(expectedZh);
    expect(document.documentElement.lang).toBe("zh-CN");

    fireEvent.click(screen.getByRole("button", { name: "toggle" }));

    expect(screen.getByTestId("active-locale").textContent).toBe("en");
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(screen.getByTitle(iso).textContent).toBe(expectedEn);
  });
});

describe("PR-2 TechnicalIdChip", () => {
  it("renders compact pill with full id in title and copies full id via clipboard without technical-details expander", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const fullId = "ws_018f6a2e-7b1a-7000-8000-000000000001";
    render(
      createElement(
        I18nProvider,
        null,
        createElement(TechnicalIdChip, {
          id: fullId,
          label: "工作区标识",
          details: [{ label: "修订版本", value: 4 }],
        }),
      ),
    );

    expect(screen.getByTitle(fullId)).toBeTruthy();
    const copyButton = screen.getByRole("button", { name: /复制/ });
    fireEvent.click(copyButton);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(fullId));
    expect(screen.queryByText("技术详情")).toBeNull();
  });
});

describe("resilience, command safety, governance sheets, and markdown i18n keys", () => {
  it("provides non-empty zh-CN and en translations and matching placeholder parameters for all new UI keys", () => {
    const requiredKeys = [
      "shell.disconnectedBanner.title",
      "shell.disconnectedBanner.hint",
      "shell.disconnectedBanner.reconnect",
      "shell.disconnectedBanner.reconnecting",
      "shell.bootstrap.missingActor",
      "problems.commandSafety.retryLockedTitle",
      "problems.commandSafety.retryLockedHint",
      "problems.commandSafety.failedEditableHint",
      "problems.commandSafety.retryOriginal",
      "problems.commandSafety.abandonAndUnlock",
      "problems.commandSafety.abandonedNotice",
      "governance.validation.decisionRequired",
      "governance.validation.customExpiryInvalid",
      "governance.forms.stopQuietTrigger",
      "governance.forms.stopDialogTitle",
      "governance.forms.stopDialogDesc",
      "governance.forms.stopDialogCancel",
      "governance.forms.approvalShortcutHint",
      "governance.forms.duration1h",
      "governance.forms.duration8h",
      "governance.forms.duration24h",
      "governance.forms.duration7d",
      "governance.forms.durationCustom",
      "governance.forms.customExpiryLabel",
      "governance.forms.customExpiryInvalid",
      "views.markdown.copyCode",
      "views.markdown.copiedCode",
      "views.markdown.copyCodeFailed",
      "views.markdown.defaultCodeLanguage",
      "views.sheets.steerWork",
      "views.sheets.acceptOutcome",
      "views.sheets.filePermissions",
      "views.sheets.commandPermissions",
      "views.sheets.workspaceGovernance",
      "views.conversationTab.stageConnectingLive",
      "views.conversationTab.stageDone",
      "views.conversationTab.stageError",
      "views.conversationTab.scrollToBottom",
      "views.conversationTab.childReadOnlyBanner",
      "views.conversationTab.openSteer",
      "views.transcript.roleHuman",
      "views.transcript.roleAssistant",
      "views.transcript.badgeToolCall",
      "views.transcript.badgeToolResult",
      "views.transcript.badgeControlAction",
      "views.transcript.badgeObservation",
      "views.transcript.loadingMore",
      "views.transcript.summaryLabel",
      "views.transcript.entryCount",
      "views.workbench.openAttention",
      "views.workbench.refreshStatus",
      "studio.parentWorkspaceBadge",
      "studio.parentWorkspaceBadgeFallback",
      "studio.workspaceReadyStatus",
      "studio.workspaceExecutingHint",
      "studio.diffCommentsSendToChat",
      "studio.diffCommentsSendingToChat",
      "studio.diffCommentsSentToChat",
      "studio.mergeToParentHeading",
      "studio.mergeToParentAction",
      "studio.mergeToParentMerged",
      "studio.mergeToParentOutOfScope",
      "studio.mergeToParentConfirmOutOfScope",
      "studio.mergeToParentStaged",
      "studio.workspaceVerifyHeading",
      "studio.workspaceVerifyRun",
      "studio.workspaceVerifyChangedFiles",
    ] as const;

    const zhLeaves = new Map(
      collectLeafPaths(zhCNMessages).map((leaf) => [
        leaf.path,
        String(leaf.value),
      ]),
    );
    const enLeaves = new Map(
      collectLeafPaths(enMessages).map((leaf) => [
        leaf.path,
        String(leaf.value),
      ]),
    );

    for (const key of requiredKeys) {
      const zhVal = zhLeaves.get(key);
      const enVal = enLeaves.get(key);
      expect(zhVal, `missing zh-CN key ${key}`).toBeTruthy();
      expect(enVal, `missing en key ${key}`).toBeTruthy();
      const zhParams = [...(zhVal ?? "").matchAll(/\{([A-Za-z0-9_]+)\}/g)]
        .map((m) => m[1])
        .sort();
      const enParams = [...(enVal ?? "").matchAll(/\{([A-Za-z0-9_]+)\}/g)]
        .map((m) => m[1])
        .sort();
      expect(zhParams, `parameter mismatch for ${key}`).toEqual(enParams);
    }
  });
});
