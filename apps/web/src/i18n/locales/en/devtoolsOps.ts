import type { DevtoolsOpsMessages } from "../../devtoolsOpsTypes.js";

export const devtoolsOpsEn: DevtoolsOpsMessages = {
  preview: {
    cardTitle: "Sandbox Web Service Local Preview",
    workspaceBadgePrefix: "Workspace",
    syncButton: "Refresh Preview Status",
    syncingButton: "Reading preview status…",
    emptyPorts:
      "No sandbox internal web service port is registered for this workspace yet. Once a service starts and registers a port, you can toggle isolated local preview here.",
    endpointUnavailableNote:
      "The running daemon does not expose the local preview control route yet; showing projected workspace port metadata only.",
    internalPortLabel: "Internal Sandbox Port",
    statusActive: "Isolated Preview Active",
    statusInactive: "Mapping Off",
    stoppedWithExecution: "Preview closed automatically when execution stopped",
    stoppedWithExecutionDetail:
      "No execution is currently active in this workspace; the local 127.0.0.1 preview tunnel has been closed automatically.",
    enableButton: "Enable Isolated Preview",
    disableButton: "Disable Isolated Preview",
    togglingButton: "Toggling…",
    openIsolatedLink: "Open Isolated Preview",
    hmrSupportedNote:
      "Forwarded one-way to an isolated 127.0.0.1 origin on this host (HTTP + HMR WebSocket supported; never exposed to LAN).",
    loopbackOnlyNote:
      "Accessible strictly via an isolated 127.0.0.1 loopback origin separated from the control plane.",
    unsafeOriginBlocked:
      "Blocked non-loopback preview URL from rendering as an external link.",
    toggleError: "Unable to toggle local preview mapping. Please try again.",
  },
  diffReview: {
    sectionTitle: "Code Changes & Independent Verification Review",
    changedFilesNavAria: "Changed Files",
    changedFilesHeading: "Changed Files",
    filesSummary: "{count} files (+{added} / -{removed})",
    noProjectedDiff:
      "No projected file diff snapshot is attached to this work revision yet; review the Independent Verifier summary alongside the work criteria.",
    modeUnified: "Unified",
    modeSplit: "Split",
    modeGroupAria: "Diff view mode",
    statusAdded: "Added",
    statusModified: "Modified",
    statusDeleted: "Deleted",
    statusRenamed: "Renamed",
    renamedFrom: "Renamed from {oldPath}",
    noLineChanges: "No text line changes in this file.",
    colOldLine: "Old",
    colNewLine: "New",
    colCode: "Code",
    colBefore: "Before",
    colAfter: "After",
    verifierCardTitle: "Independent Verifier Summary",
    verifierNoData: "No Independent Verification record yet.",
    executedCommandsLabel: "Executed Test Commands",
    noExecutedCommands:
      "Command-level verifier execution details are not attached to this view.",
    exitCodeBadge: "Exit {code}",
    exitCodeUnknown: "Exit unrecorded",
    durationMs: "{ms} ms",
    workingDirLabel: "Working directory: {cwd}",
    logExcerptSummary: "Expand verifier log excerpt",
  },
  backup: {
    sectionAriaLabel: "Data Backup & Restore",
    sectionTitle: "Data Backup & Restore",
    cardTitle: "SQLite + .blobs Consistent Backups",
    retentionNote:
      "Arbor creates consistent snapshots of SQLite and .blobs before upgrades or migrations (retaining the latest 5 automatic copies within 30 days; manual backups are kept until removed).",
    createNowButton: "Create Backup Now",
    creatingButton: "Creating consistent backup…",
    createdBanner: "Created consistent backup: {path}",
    refreshButton: "Refresh Backups",
    loadingBackups: "Loading local backup inventory…",
    endpointNotMounted:
      "The running daemon has not mounted /host-maintenance/backups yet; you can still run offline backup and restore commands from your terminal.",
    emptyBackups: "No automatic or manual backup snapshots recorded yet.",
    kindAutomatic: "Automatic",
    kindManual: "Manual",
    createdAtLabel: "Created",
    sizeLabel: "Size",
    pathLabel: "Snapshot Path",
    restoreCliLabel: "Offline Restore Command (stop daemon first)",
    copyRestoreCommand: "Copy Restore Command",
    copiedCommand: "Copied",
    copyFailed: "Copy failed",
    missingBlobsTitle: "Missing .blobs Content Blocks Detected",
    missingBlobsIntro:
      "Unresolved .blobs content references were detected. Select a backup snapshot below to restore only the missing blobs without rolling back the database.",
    missingBlobRefLabel: "Referenced by: {ref}",
    wizardSelectBackupLabel: "Select source backup for targeted .blobs restore",
    wizardNoBackupOption:
      "No online snapshot listed (use offline CLI with archive path)",
    wizardRestoreButton: "Restore Missing Blobs from Backup",
    wizardRestoringButton: "Restoring missing blobs…",
    wizardOfflineCliHint: "Offline targeted restore command:",
    wizardRestoredSuccess:
      "Targeted missing-blob restore completed ({count} blobs restored).",
    actionFailed:
      "Backup or restore operation did not complete. Check local storage and retry.",
  },
  versionCheck: {
    sectionAriaLabel: "Version & Update Check",
    cardTitle: "Version & Manual Update Check",
    zeroPollingNote:
      "Zero background telemetry or silent polling: queries release metadata only when you click Check for Updates.",
    currentVersionLabel: "Current Version",
    commitShaLabel: "Build Commit",
    sandboxQualificationLabel: "Sandbox Qualification",
    pendingHostRead: "Click Check for Updates below to read from local host",
    checkButton: "Check for Updates",
    checkingButton: "Checking for updates…",
    updateAvailableBadge: "Update Available",
    upToDateBadge: "Up to Date",
    upToDateNote: "You are already on the latest version ({version}).",
    latestVersionLabel: "Latest Version",
    releaseSummaryLabel: "Release Summary",
    packageSha256Label: "Package SHA-256",
    upgradeCommandLabel: "CLI Upgrade Command",
    upgradeBackupHint:
      "Running arbor upgrade stops the daemon cleanly and backs up SQLite + .blobs before upgrading.",
    copyUpgradeCommand: "Copy Upgrade Command",
    copySha256: "Copy SHA-256",
    endpointNotMounted:
      "The running daemon does not expose the version-check route yet; run arbor upgrade in your terminal to check and upgrade.",
    checkFailed: "Version check could not complete. Please try again later.",
  },
};
