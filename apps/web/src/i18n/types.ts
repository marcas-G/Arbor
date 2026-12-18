import type { DevtoolsOpsMessages } from "./devtoolsOpsTypes.js";
import type { ModelServicesMessages } from "./modelServicesTypes.js";
import type { PermissionsSelfHealMessages } from "./permissionsSelfHealTypes.js";
import type { SettingsExtMessages } from "./settingsExtTypes.js";
import type { StudioMessages } from "./studioTypes.js";
import type { ViewsMessages } from "./viewsTypes.js";

export type {
  DevtoolsOpsMessages,
  ModelServicesMessages,
  StudioMessages,
  ViewsMessages,
};
export type Locale = "zh-CN" | "en";

export const LOCALE_STORAGE_KEY = "arbor.locale.v1";

export interface ShellMessages {
  readonly brand: {
    readonly tagline: string;
    readonly navAriaLabel: string;
    readonly navCaption: string;
    readonly mobileNavAriaLabel: string;
    readonly openProjectCenter: string;
  };
  readonly nav: {
    readonly workbench: string;
    readonly workbenchDesc: string;
    readonly tree: string;
    readonly treeDesc: string;
    readonly queue: string;
    readonly queueDesc: string;
    readonly attention: string;
    readonly attentionDesc: string;
    readonly usage: string;
    readonly usageDesc: string;
    readonly settings: string;
    readonly settingsDesc: string;
    readonly more: string;
    readonly refreshData: string;
  };
  readonly session: {
    readonly connected: string;
    readonly currentEnv: string;
    readonly disconnect: string;
    readonly loginTitle: string;
    readonly loginIntro: string;
    readonly tokenLabel: string;
    readonly tokenPlaceholder: string;
    readonly actorLabel: string;
    readonly actorPlaceholder: string;
    readonly loginDetailsSummary: string;
    readonly loginDetailsHelp: string;
    readonly connect: string;
    readonly relogin: string;
  };
  readonly projectSwitcher: {
    readonly currentProject: string;
    readonly selectProject: string;
    readonly projectCenter: string;
    readonly newProject: string;
    readonly newProjectSubtitle: string;
    readonly collapseNewProject: string;
    readonly sessionUnavailable: string;
  };
  readonly projectDirectory: {
    readonly ariaLabel: string;
    readonly filterLabel: string;
    readonly filterPlaceholder: string;
    readonly showArchived: string;
    readonly loading: string;
    readonly loadError: string;
    readonly reload: string;
    readonly emptyFiltered: string;
    readonly emptyActiveOnly: string;
    readonly emptyAll: string;
    readonly openProject: string;
    readonly viewHistory: string;
    readonly noFolder: string;
    readonly lifecycleOpen: string;
    readonly lifecycleArchived: string;
    readonly updatedAt: string;
    readonly currentBadge: string;
    readonly copyPath: string;
    readonly copiedPath: string;
    readonly copyFailed: string;
    readonly continueConversation: string;
    readonly manageProject: string;
  };
  readonly topbar: {
    readonly switchLocale: string;
    readonly localeButtonLabel: string;
    readonly fallbackTitle: string;
    readonly breadcrumbWorkspace: string;
  };
  readonly freshness: {
    readonly fresh: string;
    readonly stale: string;
    readonly idle: string;
    readonly offline: string;
  };
  readonly refreshing: { readonly updating: string };
  readonly sheet: { readonly close: string };
  readonly route: {
    readonly selectProject: string;
    readonly backToWorkbench: string;
    readonly notFound: string;
    readonly confirmingProject: string;
    readonly directoryUnavailable: string;
    readonly objectNotFound: string;
    readonly confirmingWorkspace: string;
    readonly openingPage: string;
  };
  readonly errorBoundary: {
    readonly title: string;
    readonly description: string;
    readonly details: string;
    readonly reload: string;
  };
  readonly bootstrap: {
    readonly eyebrow: string;
    readonly title: string;
    readonly description: string;
    readonly existingProjects: string;
    readonly newProject: string;
    readonly missingActor: string;
  };
  readonly disconnectedBanner: {
    readonly title: string;
    readonly hint: string;
    readonly reconnect: string;
    readonly reconnecting: string;
  };
  readonly modelSetup: {
    readonly title: string;
    readonly loading: string;
    readonly unavailable: string;
    readonly reconnect: string;
    readonly intro: string;
    readonly endpointLabel: string;
    readonly endpointPlaceholder: string;
    readonly modelLabel: string;
    readonly modelPlaceholder: string;
    readonly apiKeyLabel: string;
    readonly hint: string;
    readonly restarting: string;
    readonly restartTimeout: string;
    readonly submit: string;
    readonly saveFailed: string;
    readonly saveUnconfirmed: string;
    readonly errors: {
      readonly authenticationFailed: string;
      readonly providerRejected: string;
      readonly connectionFailed: string;
      readonly invalidProviderResponse: string;
      readonly invalidEndpoint: string;
      readonly invalidInput: string;
    };
  };
}

export interface GovernanceMessages {
  readonly permissionsSelfHeal: PermissionsSelfHealMessages;
  readonly capabilities: {
    readonly CreateProject: string;
    readonly RenameProject: string;
    readonly CloseProject: string;
    readonly RecordDecision: string;
    readonly ResolveControlApproval: string;
    readonly ResolveExecutableApproval: string;
    readonly SteerWork: string;
    readonly AcceptWorkOutcome: string;
    readonly StopExecution: string;
    readonly GrantPermission: string;
    readonly DecideSandboxPolicy: string;
    readonly AuthorizeWorkspaceSandbox: string;
    readonly RevokeWorkspaceSandboxAuthorization: string;
    readonly SetWorkspacePermissionMode: string;
    readonly RevokePermission: string;
    readonly SubmitHumanMessage: string;
    readonly ResumeConversationResponse: string;
    readonly CancelConversationResponse: string;
    readonly RetryVerification: string;
    readonly CancelWork: string;
    readonly RetryWorkExecution: string;
    readonly ResolveOutcomeUnknownAction: string;
  };
  readonly validation: {
    readonly wsId: string;
    readonly wrkId: string;
    readonly exeId: string;
    readonly fprId: string;
    readonly verId: string;
    readonly pgrId: string;
    readonly projectNameRequired: string;
    readonly projectNameMax: string;
    readonly steerRequired: string;
    readonly criticalConfirm: string;
    readonly reasonRequired: string;
    readonly stopConfirmRequired: string;
    readonly subjectRequired: string;
    readonly capabilityRequired: string;
    readonly targetRequired: string;
    readonly targetTrim: string;
    readonly expiresRequired: string;
    readonly expiresIso: string;
    readonly expiresFuture: string;
    readonly policyExpiresRequired: string;
    readonly policyExpiresFuture: string;
    readonly tooManyDestinations: string;
    readonly messageRequired: string;
    readonly messageTooLong: string;
    readonly decisionRequired: string;
    readonly customExpiryInvalid: string;
  };
  readonly common: {
    readonly submitted: string;
    readonly checkInput: string;
    readonly optionalReason: string;
    readonly cancel: string;
    readonly retry: string;
    readonly durationForever: string;
    readonly duration1h: string;
    readonly duration8h: string;
    readonly duration24h: string;
    readonly none: string;
  };
  readonly forms: {
    readonly acceptTitle: string;
    readonly acceptConfirm: string;
    readonly acceptSubmit: string;
    readonly steerTitle: string;
    readonly steerField: string;
    readonly steerPlaceholder: string;
    readonly steerUrgency: string;
    readonly steerNormal: string;
    readonly steerUrgent: string;
    readonly steerCriticalConfirm: string;
    readonly steerSubmit: string;
    readonly stopTitle: string;
    readonly stopQuietTrigger: string;
    readonly stopDialogTitle: string;
    readonly stopDialogDesc: string;
    readonly stopDialogCancel: string;
    readonly stopAction: string;
    readonly stopDescDefault: string;
    readonly stopDescWorkspace: string;
    readonly stopConfirmLabel: string;
    readonly stopConfirmButton: string;
    readonly decisionTitle: string;
    readonly decisionField: string;
    readonly decisionApprove: string;
    readonly decisionReject: string;
    readonly decisionSubmit: string;
    readonly decisionApproveCreate: string;
    readonly decisionRejectAction: string;
    readonly decisionManualEditTitle: string;
    readonly decisionManualEditSubmit: string;
    readonly controlAssignTitle: string;
    readonly controlObjective: string;
    readonly controlReason: string;
    readonly controlConstraints: string;
    readonly controlCriteria: string;
    readonly controlTarget: string;
    readonly controlTargetUnknown: string;
    readonly controlVerification: string;
    readonly controlRequiredMark: string;
    readonly controlRisk: string;
    readonly controlFullDetails: string;
    readonly controlTitle: string;
    readonly approvalDecision: string;
    readonly approvalApprove: string;
    readonly approvalReject: string;
    readonly approvalSubmit: string;
    readonly approvalRejectAction: string;
    readonly approvalShortcutHint: string;
    readonly approvalRedoWithFeedback: string;
    readonly approvalDirectReject: string;
    readonly approvalCorrectionLabel: string;
    readonly approvalCorrectionPlaceholder: string;
    readonly approvalCorrectionHint: string;
    readonly approvalCorrectionRequired: string;
    readonly approvalRedoSubmit: string;
    readonly execTitle: string;
    readonly execApprove: string;
    readonly execExpired: string;
    readonly retryVerTitle: string;
    readonly retryVerReason: string;
    readonly retryVerPlaceholder: string;
    readonly retryVerSubmit: string;
    readonly grantTitle: string;
    readonly grantWho: string;
    readonly grantUser: string;
    readonly grantWorkspaceAgent: string;
    readonly grantExecution: string;
    readonly grantUserId: string;
    readonly grantWorkspaceId: string;
    readonly grantExecutionId: string;
    readonly grantEnterSubject: string;
    readonly grantOperations: string;
    readonly grantOtherOperation: string;
    readonly grantOperationName: string;
    readonly grantOperationPlaceholder: string;
    readonly grantScope: string;
    readonly grantScopePlaceholder: string;
    readonly grantExpires: string;
    readonly grantExpiresPlaceholder: string;
    readonly grantSubmit: string;
    readonly revokeTitle: string;
    readonly revokeEmpty: string;
    readonly revokeSelect: string;
    readonly revokeSubmit: string;
    readonly messageLabel: string;
    readonly messagePlaceholder: string;
    readonly messageHint: string;
    readonly messageSubmit: string;
    readonly createCardTitle: string;
    readonly createDefaultName: string;
    readonly createNameOptional: string;
    readonly createName: string;
    readonly createNamePlaceholderQuick: string;
    readonly createNamePlaceholder: string;
    readonly createLocationLegend: string;
    readonly createDirFailedFallback: string;
    readonly createFilesLegend: string;
    readonly createLoadingProfiles: string;
    readonly createProfilesErrorQuick: string;
    readonly createProfilesError: string;
    readonly createProfileAvailable: string;
    readonly createProfileUnavailable: string;
    readonly createNoProfilesHint: string;
    readonly createSelectProfileHint: string;
    readonly createStaleDirectory: string;
    readonly createStaleProfile: string;
    readonly createReloadCatalog: string;
    readonly createSubmitQuick: string;
    readonly createSubmit: string;
    readonly folderReadFailed: string;
    readonly folderLabel: string;
    readonly folderPlaceholder: string;
    readonly folderBrowse: string;
    readonly folderCreateCheckbox: string;
    readonly folderHostHint: string;
    readonly folderCreateHint: string;
    readonly folderDialogLegend: string;
    readonly folderHome: string;
    readonly folderParent: string;
    readonly folderCollapse: string;
    readonly folderLoading: string;
    readonly folderUseCurrent: string;
    readonly folderSelectEntry: string;
    readonly folderFilterLabel: string;
    readonly folderFilterPlaceholder: string;
    readonly folderEmpty: string;
    readonly folderTruncated: string;
    readonly folderShowHidden: string;
    readonly folderHideHidden: string;
    readonly controlMergeChildTitle: string;
    readonly controlMergeChildTitleNamed: string;
    readonly controlMergeChildDescScoped: string;
    readonly controlMergeChildDescOutOfScope: string;
    readonly execReviewFallbackSummary: string;
    readonly sandboxCardTitle: string;
    readonly sandboxIntro: string;
    readonly sandboxLegend: string;
    readonly sandboxProfileReadOnly: string;
    readonly sandboxProfileWorkspaceWrite: string;
    readonly sandboxNetworkDisabled: string;
    readonly sandboxNetworkRestricted: string;
    readonly sandboxNetworkEnabled: string;
    readonly sandboxCapabilityRevision: string;
    readonly sandboxTrustedLocalOption: string;
    readonly sandboxTrustedLocalConfirm: string;
    readonly sandboxDestinationsLabel: string;
    readonly sandboxEnabledNotice: string;
    readonly sandboxExpiresLabel: string;
    readonly sandboxStaleNotice: string;
    readonly sandboxSubmit: string;
    readonly sandboxErrSelect: string;
    readonly sandboxErrInvalid: string;
    readonly sandboxErrTrustedLocal: string;
    readonly sandboxErrDestinations: string;
    readonly sandboxErrNotInRead: string;
    readonly authUninitializedTitle: string;
    readonly authUninitializedDesc: string;
    readonly authCardTitle: string;
    readonly authScopeDesc: string;
    readonly authGrantedNote: string;
    readonly authRevokedNote: string;
    readonly authNoneNote: string;
    readonly authNoCandidates: string;
    readonly authEnvLabel: string;
    readonly authEnvPlaceholder: string;
    readonly authProfileWrite: string;
    readonly authProfileReadOnly: string;
    readonly authNetEnabled: string;
    readonly authNetRestricted: string;
    readonly authNetDisabled: string;
    readonly authDestinationsLabel: string;
    readonly authDurationLabel: string;
    readonly authSubmit: string;
    readonly authRevoke: string;
    readonly authErrSelect: string;
    readonly authErrHttps: string;
    readonly filePermCommandTitle: string;
    readonly filePermWriteTitle: string;
    readonly filePermCommandDesc: string;
    readonly filePermWriteDesc: string;
    readonly filePermPersistNote: string;
    readonly filePermCommandDuration: string;
    readonly filePermWriteDuration: string;
    readonly filePermCommandGranted: string;
    readonly filePermWriteGranted: string;
    readonly filePermPostGrantHint: string;
    readonly filePermCommandSubmit: string;
    readonly filePermWriteSubmit: string;
    readonly duration1h: string;
    readonly duration8h: string;
    readonly duration24h: string;
    readonly duration7d: string;
    readonly durationCustom: string;
    readonly customExpiryLabel: string;
    readonly customExpiryInvalid: string;
  };
}

export interface ProblemsMessages {
  readonly detailsSummary: string;
  readonly codePrefix: string;
  readonly correlationPrefix: string;
  readonly unavailableMessage: string;
  readonly forbiddenCommand: string;
  readonly categories: {
    readonly unauthenticated: string;
    readonly forbidden: string;
    readonly notFound: string;
    readonly invalidRequest: string;
    readonly stale: string;
    readonly unavailable: string;
  };
  readonly unauthenticated: {
    readonly title: string;
    readonly badge: string;
    readonly description: string;
  };
  readonly forbidden: {
    readonly title: string;
    readonly badge: string;
    readonly description: string;
  };
  readonly notFound: { readonly description: string; readonly back: string };
  readonly invalidRequest: {
    readonly title: string;
    readonly badge: string;
    readonly description: string;
  };
  readonly stale: {
    readonly title: string;
    readonly badge: string;
    readonly description: string;
    readonly retry: string;
  };
  readonly unavailable: {
    readonly title: string;
    readonly sandboxAuthorityTitle: string;
    readonly sandboxAuthorityDescription: string;
    readonly retryableBadge: string;
    readonly nonRetryableBadge: string;
    readonly retryableDescription: string;
    readonly nonRetryableDescription: string;
    readonly retry: string;
  };
  readonly unknown: { readonly title: string; readonly badge: string };
  readonly inlineError: {
    readonly revisionConflict: string;
    readonly authorityDenied: string;
    readonly actionNotCompleted: string;
    readonly guidance: string;
  };
  readonly directoryErrors: {
    readonly invalidPath: string;
    readonly notFound: string;
    readonly notDirectory: string;
    readonly permissionDenied: string;
    readonly parentNotFound: string;
    readonly registryUnavailable: string;
    readonly forbidden: string;
    readonly unauthenticated: string;
    readonly connectFailed: string;
    readonly genericFailed: string;
    readonly incompleteResponse: string;
  };
  readonly commandSafety: {
    readonly retryLockedTitle: string;
    readonly retryLockedHint: string;
    readonly failedEditableHint: string;
    readonly retryOriginal: string;
    readonly abandonAndUnlock: string;
    readonly abandonedNotice: string;
  };
}

export interface SettingsMessages {
  readonly eyebrow: string;
  readonly title: string;
  readonly intro: string;
  readonly permissions: {
    readonly ariaLabel: string;
    readonly title: string;
    readonly disconnected: string;
    readonly summary: string;
    readonly cannotRevokeNote: string;
  };
  readonly project: {
    readonly ariaLabel: string;
    readonly title: string;
    readonly currentProjectNote: string;
    readonly fetchingName: string;
    readonly manageCardTitle: string;
    readonly nameLabel: string;
    readonly renameButton: string;
    readonly renamingStatus: string;
    readonly archiveNote: string;
    readonly confirmArchiveTitle: string;
    readonly confirmArchiveDesc: string;
    readonly archivingStatus: string;
    readonly confirmArchiveButton: string;
    readonly cancelArchiveButton: string;
    readonly archiveButton: string;
  };
  readonly preferences: {
    readonly title: string;
    readonly cardTitle: string;
    readonly themeLegend: string;
    readonly themeSystem: string;
    readonly themeSystemDesc: string;
    readonly themeLight: string;
    readonly themeLightDesc: string;
    readonly themeDark: string;
    readonly themeDarkDesc: string;
    readonly languageLegend: string;
    readonly languageZhCN: string;
    readonly languageZhCNDesc: string;
    readonly languageEn: string;
    readonly languageEnDesc: string;
    readonly orderLegend: string;
    readonly orderWorkspaceFirst: string;
    readonly orderConversationFirst: string;
    readonly workspaceWidthLabel: string;
    readonly resetLayout: string;
  };
  readonly agentPreferences: {
    readonly sectionAriaLabel: string;
    readonly responseLanguageTitle: string;
    readonly responseLanguageAriaLabel: string;
    readonly responseLanguageHelper: string;
    readonly modeFollowUi: string;
    readonly modeZhCN: string;
    readonly modeEn: string;
    readonly modeFollowInput: string;
    readonly activeBadge: string;
    readonly effectiveZhCN: string;
    readonly effectiveEn: string;
    readonly effectiveFollowInput: string;
    readonly globalInstructionsTitle: string;
    readonly globalInstructionsPlaceholder: string;
    readonly globalInstructionsHint: string;
    readonly charCount: string;
    readonly charLimitExceeded: string;
    readonly saveButton: string;
    readonly clearButton: string;
    readonly savingStatus: string;
    readonly savedStatus: string;
    readonly clearedStatus: string;
    readonly saveError: string;
  };
  readonly maintenance: {
    readonly scanBlobsButton: string;
    readonly scanningBlobs: string;
    readonly scanCleanResult: string;
    readonly scanFailed: string;
  };
  readonly session: {
    readonly disconnectedTitle: string;
    readonly disconnectedBody: string;
    readonly connectedTitle: string;
    readonly connectedBody: string;
    readonly refreshHint: string;
    readonly disconnectButton: string;
  };
  readonly budget: {
    readonly title: string;
    readonly desc: string;
    readonly configureAction: string;
    readonly collapseAction: string;
    readonly perWorkUsdLabel: string;
    readonly dailyUsdLabel: string;
    readonly perWorkTokensLabel: string;
    readonly unlimitedPlaceholder: string;
    readonly saveAction: string;
    readonly savingAction: string;
    readonly savedNotice: string;
    readonly saveFailedNotice: string;
    readonly invalidPositiveNotice: string;
  };
  readonly notifications: {
    readonly title: string;
    readonly tabBadgeLabel: string;
    readonly browserLabel: string;
    readonly soundLabel: string;
    readonly webhookLabel: string;
    readonly saveAction: string;
    readonly savedNotice: string;
    readonly saveFailedNotice: string;
    readonly invalidWebhookNotice: string;
  };
  readonly extensions: {
    readonly manageAction: string;
    readonly mcpServersHeading: string;
    readonly discoveredToolsCount: string;
    readonly serverIdPlaceholder: string;
    readonly endpointPlaceholder: string;
    readonly transportStreamableHttp: string;
    readonly transportSse: string;
    readonly transportStdio: string;
    readonly addMcpAction: string;
    readonly removeMcpAction: string;
    readonly mcpSavedNotice: string;
    readonly mcpRemovedNotice: string;
    readonly pluginsHeading: string;
    readonly pluginsEmptyHint: string;
    readonly pluginMetaLine: string;
    readonly hooksHeading: string;
    readonly hookMatcherPlaceholder: string;
    readonly hookCommandPlaceholder: string;
    readonly addHookAction: string;
    readonly hookSavedNotice: string;
    readonly hookEvents: {
      readonly UserPromptSubmit: string;
      readonly PreToolUse: string;
      readonly PostToolUse: string;
      readonly PreCompact: string;
      readonly PreClaimCompletion: string;
      readonly OnStop: string;
    };
  };
  readonly automation: {
    readonly manageAction: string;
    readonly memoriesHeading: string;
    readonly importExternalAction: string;
    readonly memoryTitlePlaceholder: string;
    readonly memoryDefaultTitle: string;
    readonly memoryContentPlaceholder: string;
    readonly saveMemoryAction: string;
    readonly importedSummary: string;
    readonly routingHeading: string;
    readonly autoSavedHint: string;
    readonly scanOllamaAction: string;
    readonly ollamaConnected: string;
    readonly ollamaNotFound: string;
    readonly followDefaultPlaceholder: string;
    readonly granularOverridesSummary: string;
    readonly schedulesHeading: string;
    readonly schedulePromptPlaceholder: string;
    readonly addScheduleAction: string;
    readonly roles: {
      readonly Planner: string;
      readonly Executor: string;
      readonly Dreaming: string;
      readonly Planning: string;
      readonly Execution: string;
      readonly Subagent: string;
      readonly Compaction: string;
      readonly IndependentVerifier: string;
    };
  };
  readonly modelServices: ModelServicesMessages;
  readonly ext: SettingsExtMessages;
}

export interface Messages {
  readonly shell: ShellMessages;
  readonly views: ViewsMessages;
  readonly governance: GovernanceMessages;
  readonly problems: ProblemsMessages;
  readonly settings: SettingsMessages;
  readonly devtoolsOps: DevtoolsOpsMessages;
  readonly studio: StudioMessages;
}

type DotPath<T> = T extends string
  ? never
  : {
      [K in Extract<keyof T, string>]: T[K] extends string
        ? K
        : `${K}.${DotPath<T[K]>}`;
    }[Extract<keyof T, string>];

export type MessageKey = DotPath<Messages>;
export type TranslationParams = Readonly<Record<string, string | number>>;
export type TranslateFn = (
  key: MessageKey,
  params?: TranslationParams,
) => string;
