import type { GovernanceExtraForms } from "../zh-CN/governanceForms.js";

export const governanceFormsEn: GovernanceExtraForms = {
  createCardTitle: "Create Project",
  createDefaultName: "New Project",
  createNameOptional: "Project Name (optional)",
  createName: "Project Name",
  createNamePlaceholderQuick: "Auto-filled from folder, or enter a custom name",
  createNamePlaceholder: "Auto-filled from folder, or enter project name",
  createLocationLegend: "Project Location",
  createUnboundNotice:
    "No folder is bound to this project; file tools will be unavailable.",
  createUnboundCheckbox: "Do not bind a folder",
  createDirFailedFallback: "Directory selection failed. Please retry.",
  createFilesLegend: "Project Files",
  createLoadingProfiles: "Loading available file directories…",
  createProfilesErrorQuick:
    "Default project folder is temporarily unavailable. Please retry.",
  createProfilesError:
    "Unable to read project directories. Project creation is paused until loaded.",
  createProfileAvailable: "Available",
  createProfileUnavailable: "Unavailable",
  createConversationOnly: "Conversation Only",
  createNoProfilesHint:
    'No file directories are available. Conversation-only projects cannot use file tools or complete Work requiring file evidence; select "Conversation Only" if you still want to create.',
  createSelectProfileHint:
    'Select an available file directory, or explicitly choose "Conversation Only".',
  createStaleDirectory:
    "Directory status changed or is used by another project. Reselect and submit; existing projects open directly.",
  createStaleProfile:
    'Selected directory is unavailable or configuration changed. Reload directories and select an available resource, or choose "Conversation Only" and resubmit.',
  createReloadCatalog: "Reload Directories",
  createSubmitQuick: "Get Started",
  createSubmit: "Create Project",
  folderReadFailed: "Unable to read directory.",
  folderLabel: "Project Directory",
  folderPlaceholder: "Enter full path, or click Browse to select a folder",
  folderBrowse: "Browse Folders",
  folderCreateCheckbox: "Create this folder",
  folderHostHint:
    "Path is on the machine running the Arbor service. Existing files are preserved.",
  folderCreateHint:
    "A new folder will be created at that path; its parent directory must already exist.",
  folderDialogLegend: "Select Folder",
  folderHome: "Home",
  folderParent: "Parent",
  folderCollapse: "Collapse",
  folderLoading: "Reading directory…",
  folderUseCurrent: "Use This Folder",
  folderSelectEntry: "Select",
  folderFilterLabel: "Filter subdirectories",
  folderFilterPlaceholder: "Filter subdirectories…",
  folderEmpty: "No subfolders; you can use the current folder.",
  folderTruncated:
    "Too many folders to display all; enter a more specific path directly.",
  sandboxCardTitle: "Choose Execution Sandbox Policy",
  sandboxIntro:
    "Select a candidate. This only submits the policy decision without starting execution or probing providers.",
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
  sandboxDestinationsLabel:
    "Restricted network destinations (one HTTPS origin per line)",
  sandboxEnabledNotice:
    "This candidate enables network access, subject to the bound network boundary policy.",
  sandboxExpiresLabel: "Policy expiration (ISO 8601 with timezone)",
  sandboxStaleNotice:
    "Policy inputs changed; reloading candidates. Please reselect.",
  sandboxSubmit: "Submit Selected Policy",
  sandboxErrSelect: "Select a sandbox policy first",
  sandboxErrInvalid: "Invalid sandbox policy selection",
  sandboxErrTrustedLocal:
    "TrustedLocal has no OS isolation and requires explicit confirmation",
  sandboxErrDestinations:
    "Restricted mode requires at least one destination; other modes accept none",
  sandboxErrNotInRead:
    "Candidate is no longer in the latest read; refresh and reselect",
  authUninitializedTitle: "Workspace Execution Environment",
  authUninitializedDesc:
    "No default Linux isolated execution environment has been initialized for this workspace. Install or repair the environment first; manual authorization cannot bypass qualification.",
  authCardTitle: "Workspace Execution Environment Authorization",
  authScopeDesc:
    "Authorization applies only to this workspace's resource boundary and persists across tasks and restarts. Individual command approvals are handled separately.",
  authGrantedNote:
    "Execution environment authorization is saved. You can revoke it; once revoked, Parent cannot re-grant and only you can restore it.",
  authRevokedNote:
    "You revoked execution environment authorization for this workspace. Only your re-authorization can restore it.",
  authNoneNote: "Execution environment permission has not been granted yet.",
  authNoCandidates:
    "No qualified Linux sandbox candidates are currently available; complete installation or repair first.",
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
  authRevoke: "Revoke Authorization",
  authErrSelect: "Select an available sandbox environment first",
  authErrHttps:
    "Enter valid HTTPS origins (one per line, without paths or credentials)",
  filePermCommandTitle: "Allow Current Workspace to Run Project Commands",
  filePermWriteTitle: "Allow Current Workspace to Modify Project Files",
  filePermCommandDesc:
    "Allows the current workspace handling this work to request running project commands. Actual execution still requires an installed sandbox, policy, and per-command approval; other workspaces and directories are not opened.",
  filePermWriteDesc:
    "Allows the current workspace handling this work to create and modify files within the existing project resource boundary. Other directories, workspaces, and command execution remain restricted.",
  filePermPersistNote:
    "Persistent grants apply to subsequent tasks in this workspace across restarts and can be revoked anytime; sensitive actions still require individual approval.",
  filePermCommandDuration: "Command Permission Duration",
  filePermWriteDuration: "File Permission Duration",
  filePermCommandGranted: "Command permission granted.",
  filePermWriteGranted: "File permission granted.",
  filePermPostGrantHint:
    'Click "Steer Work" to provide instructions to continue; granting permission does not automatically retry denied actions.',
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
