import type { SettingsMessages } from "../../types.js";
import { modelServicesEn } from "./modelServices.js";

export const settingsEn: SettingsMessages = {
  eyebrow: "Project Configuration",
  title: "Settings",
  intro: "Manage project, permissions, workbench preferences, and session.",
  permissions: {
    ariaLabel: "Permissions",
    title: "Advanced Permissions",
    disconnected: "Disconnected — connect to manage permissions",
    summary: "Grant extra operations to a user or workspace agent",
    cannotRevokeNote: "Granted permissions cannot currently be revoked here.",
  },
  project: {
    ariaLabel: "Project",
    title: "Project",
    currentProjectNote:
      "Current project: {name}. Switch or create projects from the global Project Center.",
    fetchingName: "Loading project name",
    manageCardTitle: "Project Management",
    nameLabel: "Project Name",
    renameButton: "Rename Project",
    renamingStatus: "Submitting project rename…",
    archiveNote:
      "Archiving preserves history, but stops accepting new work or messages.",
    confirmArchiveTitle: "Confirm archiving this project?",
    confirmArchiveDesc:
      "History stays readable after archiving, but no workspace can receive new work or conversations.",
    archivingStatus: "Submitting project archive…",
    confirmArchiveButton: "Confirm Archive",
    cancelArchiveButton: "Cancel",
    archiveButton: "Archive Project",
  },
  preferences: {
    cardTitle: "Workbench Preferences",
    themeLegend: "Theme",
    themeSystem: "System",
    themeSystemDesc: "Follow your operating system light or dark appearance",
    themeLight: "Paper Light",
    themeLightDesc: "Warm botanical paper with deep forest green accents",
    themeDark: "Deep Forest Dark",
    themeDarkDesc: "Deep pine surfaces with luminous moss layering",
    languageLegend: "Language",
    languageZhCN: "简体中文",
    languageZhCNDesc: "以简体中文显示界面和状态描述",
    languageEn: "English",
    languageEnDesc: "Display interface and status descriptions in English",
    orderLegend: "Pane Order",
    orderWorkspaceFirst: "Workspaces first",
    orderConversationFirst: "Conversation first",
    workspaceWidthLabel: "Workspace pane width (desktop)",
    resetLayout: "Reset default layout",
  },
  session: {
    disconnectedTitle: "Session",
    disconnectedBody: "Disconnected — reconnect using the login card",
    connectedTitle: "Connection",
    connectedBody: "Arbor is connected to the current environment.",
    refreshHint: "Refreshing the page may require reconnecting.",
    disconnectButton: "Disconnect",
  },
  modelServices: modelServicesEn,
};
