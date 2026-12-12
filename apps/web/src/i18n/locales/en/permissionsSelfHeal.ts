import type { PermissionsSelfHealMessages } from "../../permissionsSelfHealTypes.js";

export const permissionsSelfHealEn: PermissionsSelfHealMessages = {
  permissionMode: {
    groupAriaLabel: "Workspace permission mode",
    planLabel: "Plan",
    planShortDesc:
      "Explore code and plan changes without editing files or running commands",
    askLabel: "Ask",
    askShortDesc:
      "Read-only checks run automatically; file writes, mutating commands, and workspace creation/merges ask for confirmation",
    bypassLabel: "Auto",
    bypassShortDesc:
      "Auto-approve routine tools and commands inside the workspace sandbox",
    ceilingLockedNote:
      "Child workspace cannot exceed parent workspace permission ceiling ({ceiling}).",
    ceilingLockedBadge: "Capped by parent ceiling",
    uninitializedNote:
      "Workspace sandbox authorization is not initialized yet; permission mode cannot be switched.",
    bypassDialogTitle: "Enable Full Auto in Sandbox?",
    bypassDialogBody:
      "Routine tools and commands will be auto-approved inside this workspace's Linux OS sandbox; physical directory/network boundaries, independent verification, and final human acceptance remain enforced.",
    bypassConfirmButton: "Enable Full Auto",
    bypassCancelButton: "Cancel",
  },
  rememberedRules: {
    cardTitle: "Workspace Authorizations & Permission Rules",
    intro:
      "Manage workspace sandbox authorizations and saved permission rules. Revoke anytime.",
    loading: "Loading authorization records…",
    empty: "No active authorizations or saved permission rules.",
    sandboxAuthSection: "Workspace Sandbox Authorizations",
    rememberedGrantsSection: "Saved Permission Rules",
    profileReadWrite: "Workspace Read & Write",
    profileReadOnly: "Read-Only Planning",
    networkEnabled: "Public internet allowed (private/LAN isolated)",
    networkRestricted: "Allowlisted HTTPS Outbound Only",
    networkDisabled: "External Network Disabled",
    originHuman: "Granted by you",
    originSystem: "System default baseline",
    originParent: "Allocated by parent workspace",
    persistentBadge: "Persistent",
    expiresAtPrefix: "Expires",
    capabilityFsWrite: "Modify workspace files",
    capabilityShellExec: "Execute workspace commands",
    subjectUser: "User",
    subjectWorkspace: "Workspace Agent",
    subjectExecution: "Single Execution",
    targetLabel: "Scope",
    revokeWorkspaceAuth: "Revoke Workspace Authorization",
    revokeWorkspaceAuthAria: "Revoke workspace authorization: {workspaceName}",
    revokeWorkspaceAuthConfirmTitle:
      "Revoke sandbox authorization for {workspaceName}?",
    revokeWorkspaceAuthConfirmDesc:
      "This workspace will no longer edit files or run commands until you grant authorization again.",
    revokeWorkspaceAuthConfirmButton: "Confirm Revoke",
    revokeWorkspaceAuthCancelButton: "Cancel",
    workspaceModeLabel: "Permission mode for {workspaceName}",
    workspaceModeUpdating: "Updating mode…",
    workspaceModeFailed: "Failed to update workspace permission mode.",
    revokeRule: "Revoke Rule",
    revokeRuleAria: "Revoke rule: {capability}",
  },
  inlineApproval: {
    badgePending: "Approval Needed",
    execHeading: "Action Requires Approval",
    controlHeading: "Work Action Requires Approval",
    commandLabel: "Command / Arguments",
    cwdLabel: "Working Directory",
    targetsLabel: "Targets & Outbound Scope",
    capabilitiesLabel: "Capabilities",
    sideEffectLabel: "Side-Effect Semantics",
    expiresAtLabel: "Expires At",
    secretMaskedNote:
      "Detected secrets are masked automatically; commands and paths are shown as-is.",
    expiredNotice:
      "This approval request has expired and can no longer be approved or rejected.",
    approveOnce: "Approve Once",
    alwaysAllowWorkspace: "Always Allow in Workspace",
    rejectWithFeedback: "Revise / Reject",
    feedbackLabel:
      "Correction feedback (optional — sent back to Agent to adjust and re-propose)",
    feedbackPlaceholder:
      "e.g. Run only packages/domain unit tests instead of full suite; leave blank to reject directly",
    feedbackShortcutHint:
      "Submitting rejects this action and sends your feedback back to the Agent to adjust and re-propose (Ctrl/Cmd + Enter)",
    confirmReject: "Send Feedback & Reject",
    cancelReject: "Cancel",
  },
  workProgress: {
    providerBlocked: {
      label: "Stage: Provider Blocked",
      explanation:
        "The model provider rejected or interrupted this turn. Work is paused and will not auto-retry.",
      next: "Update model provider settings if needed, then steer this work explicitly to resume.",
    },
    episodeBlocked: {
      label: "Stage: Blocked",
      explanation:
        "Execution paused due to an environment, permission, or unresolved action block and will not auto-retry.",
      next: "Resolve the block below and provide fresh guidance to continue.",
    },
    outcomeUnknown: {
      label: "Stage: Awaiting Reconciliation",
      explanation:
        "The previous external action was interrupted before confirmation and will not auto-retry.",
      next: "Reconcile the external outcome below before proceeding.",
    },
    sealedReadOnly: {
      label: "Stage: Read-Only Sealed",
      explanation:
        "This historical record lacks complete provenance or recovery evidence and is sealed read-only; it will not auto-retry.",
      next: "Audit history remains intact; start a replacement task to continue the objective.",
    },
  },
  selfHeal: {
    sandboxMissing: {
      title: "Linux OS Sandbox Environment Unavailable",
      badge: "Environment Blocked",
      description:
        "Arbor requires a qualified Linux OS sandbox for file modifications and command execution, and never silently degrades to unconfined execution. Check the items below:",
      checkBwrap:
        "Verify bubblewrap (bwrap) is installed and unprivileged User / Network / PID namespaces are enabled",
      checkUserns:
        "On Ubuntu 24.04+, ensure the AppArmor unprivileged userns profile is configured via the setup command",
      checkContext:
        "Confirm the daemon runs with a coherent data context (matching XDG_DATA_HOME and ARBOR_DB)",
      commandLabel: "Environment Setup Command",
      copyCommand: "Copy Setup Command",
      copiedCommand: "Copied",
      reprobeButton: "Re-check Sandbox Environment",
      reprobing: "Checking host sandbox qualification…",
      reprobeAvailable:
        "Qualified sandbox environment detected. You may now proceed.",
      reprobeStillUnavailable:
        "No qualified sandbox profile detected yet. Run the setup command above in your terminal and check again.",
    },
    outcomeUnknown: {
      title: "Unresolved External Side Effect",
      badge: "Reconciliation Required",
      description:
        "An action with potential external side effects was interrupted before confirmation. Arbor never replays unconfirmed side effects in the background. Choose how to reconcile:",
      actionSummaryLabel: "Interrupted Action",
      choiceLegend: "Reconciliation Decision",
      choiceConfirmedDone:
        "Confirm Succeeded Externally (continue without re-running)",
      choiceConfirmedDoneDesc:
        "You verified the external change succeeded; instruct Arbor not to repeat it.",
      choiceConfirmedDoneGuidance:
        "Human reconciliation: the interrupted external action already succeeded externally. Do not re-run it; proceed with subsequent steps.",
      choiceAbandon: "Abandon Action & Adjust Plan",
      choiceAbandonDesc:
        "Skip the interrupted external action and switch to a safer alternative.",
      choiceAbandonGuidance:
        "Human reconciliation: abandon the interrupted unconfirmed action and do not retry it; adjust the plan safely.",
      choiceRerun: "Confirm Not Applied & Re-run Safely",
      choiceRerunDesc:
        "You verified no external effect took place; authorize Arbor to re-run the step.",
      choiceRerunGuidance:
        "Human reconciliation: verified that no external side effect occurred during the interrupted action; safe to re-run.",
      submitReconciliation: "Submit Reconciliation",
      openWorkToReconcile: "Open Work to Reconcile",
    },
    providerBlocked: {
      title: "Model Provider Connection or Request Blocked",
      badge: "Provider Blocked",
      description:
        "This work is paused due to authentication failure, quota exhaustion, protocol mismatch, or transport failure. It stays blocked until provider settings are updated and you explicitly resume.",
      openModelSettings: "Open Model & Service Settings",
      steerResumeButton: "Steer & Resume Work",
      steerSheetTitle: "Steer & Resume Work",
      openBlockedWork: "Open Blocked Work to Resume",
    },
    sealedReadOnly: {
      workTitle: "Historical Work Sealed as Read-Only",
      projectTitle: "Legacy Project Protected as Read-Only",
      badge: "Read-Only Sealed",
      workDescription:
        "This historical work lacks complete provenance or recovery evidence and is permanently preserved as a read-only audit record. Start a fresh replacement task to continue the objective.",
      projectDescription:
        "This legacy project lacks original directory provenance and stays read-only without restoring write access automatically. Select a local folder to create a newly bound project.",
      originalObjectiveLabel: "Original Objective",
      startReplacementButton: "Start Replacement Task",
      replacementSheetTitle: "Start Replacement Task",
      replacementPromptLabel:
        "Replacement Task Prompt (editable before sending)",
      replacementSendButton: "Send Replacement Task",
      replacementPrefill:
        "Start a fresh replacement task for the following objective: {objective}",
      openWorkbenchButton: "Open Workbench for Replacement Task",
      selectLocalFolderButton: "Select Local Folder for New Project",
    },
  },
};
