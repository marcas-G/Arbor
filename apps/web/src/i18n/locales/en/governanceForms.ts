import type { GovernanceExtraForms } from "../zh-CN/governanceForms.js";

export const governanceFormsEn: GovernanceExtraForms = {
  createCardTitle: "Create Project",
  createDefaultName: "New Project",
  createNameOptional: "Project Name (optional)",
  createName: "Project Name",
  createNamePlaceholderQuick: "Defaults to folder name, or customize",
  createNamePlaceholder: "Enter project name, e.g. Payment Gateway",
  createLocationLegend: "Project Location",
  createDirFailedFallback: "Directory selection failed. Please retry.",
  createFilesLegend: "Project Files",
  createLoadingProfiles: "Loading available directories…",
  createProfilesErrorQuick:
    "Default project folder is temporarily unavailable. Please retry.",
  createProfilesError:
    "Couldn't load project directories. Retry before creating a project.",
  createProfileAvailable: "Available",
  createProfileUnavailable: "Unavailable",
  createNoProfilesHint:
    "No project directories available. Bind a local folder first.",
  createSelectProfileHint: "Select an available project directory.",
  createStaleDirectory:
    "This folder changed or already belongs to a project. Reselect to continue; existing projects open directly.",
  createStaleProfile:
    "The selected directory is no longer available. Reload and choose another.",
  createReloadCatalog: "Reload Directories",
  createSubmitQuick: "Get Started",
  createSubmit: "Create Project",
  folderReadFailed: "Unable to read directory.",
  folderLabel: "Project Directory",
  folderPlaceholder: "Enter a path, or click Browse",
  folderBrowse: "Browse Folders",
  folderCreateCheckbox: "Create this folder",
  folderHostHint: "Path on the machine running Arbor.",
  folderCreateHint: "Creates a new folder here (parent directory must exist).",
  folderDialogLegend: "Select Folder",
  folderHome: "Home",
  folderParent: "Parent",
  folderCollapse: "Collapse",
  folderLoading: "Reading directory…",
  folderUseCurrent: "Use This Folder",
  folderSelectEntry: "Select",
  folderFilterLabel: "Filter subdirectories",
  folderFilterPlaceholder: "Filter folders…",
  folderEmpty: "No subfolders here. You can use this folder directly.",
  folderTruncated:
    "Showing partial results. Type a more specific path to jump directly.",
  sandboxCardTitle: "Choose Execution Sandbox Policy",
  sandboxIntro:
    "Choose a sandbox policy for this workspace. This saves the policy without starting execution.",
  sandboxLegend: "Available Policies",
  sandboxProfileReadOnly: "Read-only isolation",
  sandboxProfileWorkspaceWrite: "Workspace-write isolation",
  sandboxNetworkDisabled: "Network disabled",
  sandboxNetworkRestricted: "Restricted destinations",
  sandboxNetworkEnabled: "Network enabled (policy constrained)",
  sandboxCapabilityRevision: "Capability rev {revision}",
  sandboxTrustedLocalOption: "TrustedLocal: FullAccess without OS isolation",
  sandboxTrustedLocalConfirm:
    "I understand TrustedLocal provides no OS isolation, runs with FullAccess, and explicitly choose this high-risk policy",
  sandboxDestinationsLabel: "Allowed HTTPS origins (one per line)",
  sandboxEnabledNotice:
    "This policy enables network access within the configured boundary.",
  sandboxExpiresLabel: "Policy expiration (ISO 8601 with timezone)",
  sandboxStaleNotice: "Available policies updated. Please reselect.",
  sandboxSubmit: "Submit Selected Policy",
  sandboxErrSelect: "Please select a sandbox policy first",
  sandboxErrInvalid: "Invalid sandbox policy selection",
  sandboxErrTrustedLocal:
    "TrustedLocal has no OS isolation and requires explicit confirmation",
  sandboxErrDestinations:
    "Restricted mode requires at least one origin; other modes take none",
  sandboxErrNotInRead: "This policy is outdated. Refresh and select again.",
  authUninitializedTitle: "Workspace Execution Environment",
  authUninitializedDesc:
    "No isolated execution environment is ready for this workspace. Install or repair the environment first.",
  authCardTitle: "Workspace Execution Environment Authorization",
  authScopeDesc:
    "Applies only to this workspace and persists across tasks and restarts. Sensitive commands still require approval.",
  authGrantedNote:
    "Execution environment is authorized. You can revoke it anytime; only you can restore it.",
  authRevokedNote: "Authorization revoked. Re-authorize to restore access.",
  authNoneNote: "Execution environment permission has not been granted yet.",
  authNoCandidates:
    "No qualified sandbox environments available. Install or repair first.",
  authEnvLabel: "Sandbox Environment",
  authEnvPlaceholder: "Select sandbox environment",
  authProfileWrite: "Workspace writable",
  authProfileReadOnly: "Workspace read-only",
  authNetEnabled: "Network enabled",
  authNetRestricted: "Restricted destinations",
  authNetDisabled: "Network disabled",
  authDestinationsLabel: "Allowed HTTPS origins (one per line)",
  authDurationLabel: "Authorization Duration",
  authSubmit: "Authorize Workspace",
  authRevoke: "Revoke",
  authErrSelect: "Select an available sandbox environment first",
  authErrHttps:
    "Enter valid HTTPS origins (one per line, without paths or credentials)",
  filePermCommandTitle: "Allow Current Workspace to Run Project Commands",
  filePermWriteTitle: "Allow Current Workspace to Modify Project Files",
  filePermCommandDesc:
    "Allows this workspace to request running project commands inside its sandbox. Sensitive actions still require approval; other workspaces remain isolated.",
  filePermWriteDesc:
    "Allows this workspace to create and edit files within the project folder. Other directories, workspaces, and commands remain restricted.",
  filePermPersistNote:
    "Persists across tasks and restarts, and can be revoked anytime. Sensitive actions still require approval.",
  filePermCommandDuration: "Command Permission Duration",
  filePermWriteDuration: "File Permission Duration",
  filePermCommandGranted: "Command permission granted.",
  filePermWriteGranted: "File permission granted.",
  filePermPostGrantHint:
    'Use "Steer Work" to continue; granting permission doesn\'t auto-retry previously denied actions.',
  filePermCommandSubmit: "Grant Command Permission",
  filePermWriteSubmit: "Grant File Permission",
  duration1h: "1 hour",
  duration8h: "8 hours (default)",
  duration24h: "24 hours",
  duration7d: "7 days",
  durationCustom: "Custom time",
  customExpiryLabel: "Custom expiration time",
  customExpiryInvalid: "Please choose a valid expiration date and time",
};
