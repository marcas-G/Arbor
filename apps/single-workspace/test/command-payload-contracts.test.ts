import type {
  HumanActionableCommandPayloadMap,
  HumanActionableCommandType,
} from "@arbor/api-contracts";
import { decodeExternalCommand } from "@arbor/application";
import { describe, expect, it } from "vitest";

const UUID_V7 = "018f1f62-7b3c-7abc-8def-0123456789ab";
const ISO_NOW = "2026-10-12T08:30:00.000Z";
const ISO_FUTURE = "2099-10-12T08:30:00.000Z";

const SAMPLE_PAYLOADS: {
  readonly [C in HumanActionableCommandType]: HumanActionableCommandPayloadMap[C];
} = {
  CreateProject: {
    name: "Arbor Demo",
    revision: 0,
    projectPolicy: {},
    projectPolicyRevision: 0,
    defaultConfiguration: {},
    environmentRef: "env:local",
    rootWorkspaceId: `ws_${UUID_V7}`,
    primarySession: {
      sessionId: `ses_${UUID_V7}`,
      contextEpoch: 0,
    },
    rootWorkspace: {
      name: "Root Workspace",
      responsibilityDefinition: {
        purpose: "Own project root",
        ownedResponsibilities: ["coordination"],
        obligations: ["verify"],
        includes: ["src/**"],
        excludes: [],
        interfaces: [],
      },
      responsibilityRevision: 0,
      resourceSelection: { _tag: "ConversationOnly" },
      agentBinding: {
        _tag: "ResponsibilityBoundAgentBinding",
        workspaceId: `ws_${UUID_V7}`,
      },
      workspacePolicy: {},
      workspacePolicyRevision: 0,
      revision: 0,
    },
  },
  RenameProject: {
    name: "Renamed Project",
    expectedRevision: 1,
  },
  CloseProject: {
    expectedRevision: 1,
    confirmed: true,
  },
  RecordDecision: {
    proposalId: `fpr_${UUID_V7}`,
    expectedProposalRevision: 1,
    outcome: { _tag: "Approve" },
  },
  ResolveApproval: {
    approvalId: "dap_1",
    expectedRevision: 0,
    decision: "ApproveAndRemember",
    reason: null,
    rememberPatternMode: "Exact",
    rememberExpiresAt: ISO_FUTURE,
  },
  ResolveControlApproval: {
    approvalId: "apr_1",
    expectedRevision: 1,
    decision: "Approve",
    reason: null,
    rememberForWorkspace: true,
  },
  ResolveExecutableApproval: {
    approvalId: "eap_1",
    expectedRevision: 1,
    decision: "Approve",
    reason: null,
    rememberForWorkspace: true,
  },
  SteerWork: {
    workId: `wrk_${UUID_V7}`,
    workspaceId: `ws_${UUID_V7}`,
    steer: {
      severity: "Normal",
      guidance: "Proceed with the approved plan",
    },
    expectedWorkRevision: 1,
    provenance: { source: "HumanInput" },
  },
  CancelWork: {
    workId: `wrk_${UUID_V7}`,
    workspaceId: `ws_${UUID_V7}`,
    expectedWorkRevision: 1,
    reason: "Superseded by new plan",
    provenance: { source: "HumanInput" },
  },
  AcceptWorkOutcome: {
    acceptanceId: `acc_${UUID_V7}`,
    workId: `wrk_${UUID_V7}`,
    targetWorkRevision: 1,
    verificationId: `ver_${UUID_V7}`,
  },
  StopExecution: {
    executionId: `exe_${UUID_V7}`,
  },
  GrantPermission: {
    permissionGrantId: `pgr_${UUID_V7}`,
    issuer: "user:local",
    subject: { _tag: "WorkspaceAgent", workspaceId: `ws_${UUID_V7}` },
    capability: "fs:write",
    target: `ws_${UUID_V7}`,
    expiresAt: ISO_FUTURE,
  },
  DecideSandboxPolicy: {
    projectId: `prj_${UUID_V7}`,
    workspaceId: `ws_${UUID_V7}`,
    executionId: `exe_${UUID_V7}`,
    episodeBinding: {
      _tag: "WorkEpisode",
      workId: `wrk_${UUID_V7}`,
      targetWorkRevision: 1,
    },
    expectedEpisodeRevision: 1,
    expectedPolicyRevision: 0,
    expectedWorkspaceRevision: 0,
    expectedResourceBoundaryRevision: 0,
    expectedSandboxHandleBindingDigest: "a".repeat(64),
    expectedAuthorityBundleRevision: 1,
    expectedAuthorityBundleDigest: "b".repeat(64),
    expectedOperatorConfigRevision: 1,
    expectedOperatorConfigDigest: "c".repeat(64),
    expectedProviderRegistryRevision: 1,
    expectedProviderRegistryDigest: "d".repeat(64),
    profile: "WorkspaceWrite",
    providerId: "linux-bwrap",
    networkPolicy: {
      kind: "OsEnforced",
      policy: {
        version: 1,
        mode: "Disabled",
        destinations: [],
      },
    },
    decisionExpiresAt: ISO_FUTURE,
  },
  AuthorizeWorkspaceSandbox: {
    workspaceId: `ws_${UUID_V7}`,
    expectedAuthorizationRevision: 1,
    expectedResourceBoundaryRevision: 0,
    expectedWorkspacePolicyRevision: 0,
    profile: "WorkspaceWrite",
    providerId: "linux-bwrap",
    networkPolicy: {
      version: 1,
      mode: "Disabled",
      destinations: [],
    },
    expiresAt: null,
    source: { kind: "Human" },
  },
  RevokeWorkspaceSandboxAuthorization: {
    workspaceId: `ws_${UUID_V7}`,
    expectedAuthorizationRevision: 1,
  },
  SetWorkspacePermissionMode: {
    workspaceId: `ws_${UUID_V7}`,
    permissionMode: "Ask",
    reason: "Plan approved by user",
  },
  RevokeWorkspacePermissionRule: {
    workspaceId: `ws_${UUID_V7}`,
    ruleId: "rule_1",
  },
  RevokePermission: {
    permissionGrantId: `pgr_${UUID_V7}`,
  },
  SubmitHumanMessage: {
    messageId: `msg_${UUID_V7}`,
    targetWorkspaceId: `ws_${UUID_V7}`,
    bodyRef: "Hello Arbor",
  },
  ResumeConversationResponse: {
    messageId: `msg_${UUID_V7}`,
    expectedJobRevision: 1,
  },
  CancelConversationResponse: {
    messageId: `msg_${UUID_V7}`,
    expectedJobRevision: 1,
  },
  RetryVerification: {
    workId: `wrk_${UUID_V7}`,
    verificationId: `ver_${UUID_V7}`,
    expectedWorkRevision: 1,
    summaryContent: "Retry after fixing test harness",
    successorVerificationId: `ver_${UUID_V7}`,
    verifierExecutionId: `exe_${UUID_V7}`,
  },
  RetryWorkExecution: {
    workId: `wrk_${UUID_V7}`,
    workspaceId: `ws_${UUID_V7}`,
    expectedWorkRevision: 1,
    reason: "Provider recovered",
  },
  ResolveOutcomeUnknownAction: {
    workId: `wrk_${UUID_V7}`,
    executionId: `exe_${UUID_V7}`,
    actionId: "act_1",
    disposition: "MarkCompleted",
    note: "Verified manually",
  },
};

describe("HumanActionableCommandPayloadMap ↔ decodeExternalCommand parity", () => {
  const commandTypes = Object.keys(
    SAMPLE_PAYLOADS,
  ) as ReadonlyArray<HumanActionableCommandType>;

  it.each(commandTypes)(
    "decodes typed sample payload for %s through decodeExternalCommand",
    (commandType) => {
      const result = decodeExternalCommand({
        commandType,
        commandId: `cmd_${UUID_V7}`,
        projectId: `prj_${UUID_V7}`,
        actor: "user:local",
        issuedAt: ISO_NOW,
        payload: SAMPLE_PAYLOADS[commandType],
      });
      expect(result.ok).toBe(true);
    },
  );
});
