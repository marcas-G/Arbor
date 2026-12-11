export interface PermissionsSelfHealMessages {
  readonly permissionMode: {
    readonly groupAriaLabel: string;
    readonly planLabel: string;
    readonly planShortDesc: string;
    readonly askLabel: string;
    readonly askShortDesc: string;
    readonly bypassLabel: string;
    readonly bypassShortDesc: string;
    readonly ceilingLockedNote: string;
    readonly ceilingLockedBadge: string;
    readonly uninitializedNote: string;
    readonly bypassDialogTitle: string;
    readonly bypassDialogBody: string;
    readonly bypassConfirmButton: string;
    readonly bypassCancelButton: string;
  };
  readonly rememberedRules: {
    readonly cardTitle: string;
    readonly intro: string;
    readonly loading: string;
    readonly empty: string;
    readonly sandboxAuthSection: string;
    readonly rememberedGrantsSection: string;
    readonly profileReadWrite: string;
    readonly profileReadOnly: string;
    readonly networkEnabled: string;
    readonly networkRestricted: string;
    readonly networkDisabled: string;
    readonly originHuman: string;
    readonly originSystem: string;
    readonly originParent: string;
    readonly persistentBadge: string;
    readonly expiresAtPrefix: string;
    readonly capabilityFsWrite: string;
    readonly capabilityShellExec: string;
    readonly subjectUser: string;
    readonly subjectWorkspace: string;
    readonly subjectExecution: string;
    readonly targetLabel: string;
    readonly revokeWorkspaceAuth: string;
    readonly revokeWorkspaceAuthAria: string;
    readonly revokeWorkspaceAuthConfirmTitle: string;
    readonly revokeWorkspaceAuthConfirmDesc: string;
    readonly revokeWorkspaceAuthConfirmButton: string;
    readonly revokeWorkspaceAuthCancelButton: string;
    readonly workspaceModeLabel: string;
    readonly workspaceModeUpdating: string;
    readonly workspaceModeFailed: string;
    readonly revokeRule: string;
    readonly revokeRuleAria: string;
  };
  readonly inlineApproval: {
    readonly badgePending: string;
    readonly execHeading: string;
    readonly controlHeading: string;
    readonly commandLabel: string;
    readonly cwdLabel: string;
    readonly targetsLabel: string;
    readonly capabilitiesLabel: string;
    readonly sideEffectLabel: string;
    readonly expiresAtLabel: string;
    readonly secretMaskedNote: string;
    readonly expiredNotice: string;
    readonly approveOnce: string;
    readonly alwaysAllowWorkspace: string;
    readonly rejectWithFeedback: string;
    readonly feedbackLabel: string;
    readonly feedbackPlaceholder: string;
    readonly feedbackShortcutHint: string;
    readonly confirmReject: string;
    readonly cancelReject: string;
  };
  readonly workProgress: {
    readonly providerBlocked: {
      readonly label: string;
      readonly explanation: string;
      readonly next: string;
    };
    readonly episodeBlocked: {
      readonly label: string;
      readonly explanation: string;
      readonly next: string;
    };
    readonly outcomeUnknown: {
      readonly label: string;
      readonly explanation: string;
      readonly next: string;
    };
    readonly sealedReadOnly: {
      readonly label: string;
      readonly explanation: string;
      readonly next: string;
    };
  };
  readonly selfHeal: {
    readonly sandboxMissing: {
      readonly title: string;
      readonly badge: string;
      readonly description: string;
      readonly checkBwrap: string;
      readonly checkUserns: string;
      readonly checkContext: string;
      readonly commandLabel: string;
      readonly copyCommand: string;
      readonly copiedCommand: string;
      readonly reprobeButton: string;
      readonly reprobing: string;
      readonly reprobeAvailable: string;
      readonly reprobeStillUnavailable: string;
    };
    readonly outcomeUnknown: {
      readonly title: string;
      readonly badge: string;
      readonly description: string;
      readonly actionSummaryLabel: string;
      readonly choiceLegend: string;
      readonly choiceConfirmedDone: string;
      readonly choiceConfirmedDoneDesc: string;
      readonly choiceConfirmedDoneGuidance: string;
      readonly choiceAbandon: string;
      readonly choiceAbandonDesc: string;
      readonly choiceAbandonGuidance: string;
      readonly choiceRerun: string;
      readonly choiceRerunDesc: string;
      readonly choiceRerunGuidance: string;
      readonly submitReconciliation: string;
      readonly openWorkToReconcile: string;
    };
    readonly providerBlocked: {
      readonly title: string;
      readonly badge: string;
      readonly description: string;
      readonly openModelSettings: string;
      readonly steerResumeButton: string;
      readonly steerSheetTitle: string;
      readonly openBlockedWork: string;
    };
    readonly sealedReadOnly: {
      readonly workTitle: string;
      readonly projectTitle: string;
      readonly badge: string;
      readonly workDescription: string;
      readonly projectDescription: string;
      readonly originalObjectiveLabel: string;
      readonly startReplacementButton: string;
      readonly replacementSheetTitle: string;
      readonly replacementPromptLabel: string;
      readonly replacementSendButton: string;
      readonly replacementPrefill: string;
      readonly openWorkbenchButton: string;
      readonly selectLocalFolderButton: string;
    };
  };
}
