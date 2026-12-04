import type { SettingsMessages } from "../../types.js";
import { modelServicesEn } from "./modelServices.js";

export const settingsEn: SettingsMessages = {
  eyebrow: "Project Configuration",
  title: "Settings",
  intro: "Manage models, permissions, appearance, and your local connection.",
  permissions: {
    ariaLabel: "Permissions",
    title: "Permissions",
    disconnected: "Not connected. Sign in to manage permissions.",
    summary: "Grant additional workspace permissions",
    cannotRevokeNote: "Granted permissions cannot be revoked from here yet.",
  },
  project: {
    ariaLabel: "Project",
    title: "Project",
    currentProjectNote:
      "Current project: {name}. Switch or create projects from Project Center.",
    fetchingName: "Loading project name…",
    manageCardTitle: "Project Management",
    nameLabel: "Project Name",
    renameButton: "Rename Project",
    renamingStatus: "Updating project name…",
    archiveNote:
      "Archiving preserves full history while pausing new work and conversations.",
    confirmArchiveTitle: "Confirm archiving this project?",
    confirmArchiveDesc:
      "History stays readable, but workspaces will no longer accept new work or messages.",
    archivingStatus: "Submitting project archive…",
    confirmArchiveButton: "Confirm Archive",
    cancelArchiveButton: "Cancel",
    archiveButton: "Archive Project",
  },
  preferences: {
    cardTitle: "Customize appearance, language, and workbench layout.",
    themeLegend: "Theme",
    themeSystem: "System",
    themeSystemDesc: "Match your operating system appearance automatically",
    themeLight: "Paper Light",
    themeLightDesc: "Warm alabaster paper with pine green accents",
    themeDark: "Deep Forest Dark",
    themeDarkDesc: "Calm inkstone dark surfaces with soft fir accents",
    languageLegend: "Language",
    languageZhCN: "简体中文",
    languageZhCNDesc: "界面与状态说明使用简体中文",
    languageEn: "English",
    languageEnDesc: "Display interface and status copy in English",
    orderLegend: "Pane Order",
    orderWorkspaceFirst: "Workspaces first",
    orderConversationFirst: "Conversation first",
    workspaceWidthLabel: "Workspace pane width",
    resetLayout: "Reset default layout",
  },
  session: {
    disconnectedTitle: "Connection",
    disconnectedBody: "Disconnected. Reconnect from the sign-in card.",
    connectedTitle: "Connection",
    connectedBody: "Connected to your local Arbor environment.",
    refreshHint: "Refreshing the page may prompt you to reconnect.",
    disconnectButton: "Disconnect",
  },
  modelServices: modelServicesEn,
};
