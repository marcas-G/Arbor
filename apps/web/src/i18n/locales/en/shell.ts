import type { ShellMessages } from "../../types.js";

export const shellEn: ShellMessages = {
  brand: {
    tagline: "Project workbench",
    navAriaLabel: "Primary navigation",
    navCaption: "Project Space",
    mobileNavAriaLabel: "Mobile navigation",
    openProjectCenter: "Open project center",
  },
  nav: {
    workbench: "Workbench",
    workbenchDesc: "Project overview",
    tree: "Structure",
    treeDesc: "Workspace tree",
    queue: "Queue",
    queueDesc: "Pending decisions",
    attention: "Attention",
    attentionDesc: "Risks & blocks",
    usage: "Usage",
    usageDesc: "Resource usage",
    settings: "Settings",
    settingsDesc: "Project settings",
    more: "More",
    refreshData: "Refresh data",
  },
  session: {
    connected: "Connected",
    currentEnv: "Current environment",
    disconnect: "Disconnect",
    loginTitle: "Connect to Arbor",
    loginIntro:
      "Enter the connection credentials from your workspace environment. They stay in memory for this page only.",
    tokenLabel: "Access Token",
    tokenPlaceholder: "Paste access token",
    actorLabel: "User ID",
    actorPlaceholder: "Enter user identifier",
    loginDetailsSummary: "Connection details",
    loginDetailsHelp:
      "Access Token corresponds to token and User ID corresponds to actor. Obtain them from your environment administrator.",
    connect: "Connect",
    relogin: "Sign in again",
  },
  projectSwitcher: {
    currentProject: "Current Project",
    selectProject: "Select project",
    shortcutHint: "Ctrl K",
    projectCenter: "Project Center",
    projectCenterIntro: "Open a long-lived project or create a new one.",
    newProject: "New Project",
    newProjectSubtitle: "Create a new long-lived project",
    backToList: "Back to project list",
    sessionUnavailable: "Current session is unavailable",
  },
  projectDirectory: {
    ariaLabel: "Project list",
    clearFilter: "Clear search",
    actionsFor: "Actions for {name}",
    filterLabel: "Filter projects",
    filterPlaceholder: "Enter project name or path",
    resultsCount: "{count} projects found",
    showArchived: "Show project history",
    loading: "Loading projects…",
    loadError: "Unable to load existing projects. Please retry.",
    reload: "Reload projects",
    emptyFiltered: "No matching projects found. Try another name.",
    emptyActiveOnly:
      "No active projects. Check 'Show project history' to view history.",
    emptyAll: "No projects yet. Create a project to get started.",
    openProject: "Open project",
    viewHistory: "View history",
    noFolder: "No folder bound",
    lifecycleOpen: "Active",
    lifecycleArchived: "Archived · View history",
    updatedAt: "Updated",
    currentBadge: "Current",
    copyPath: "Copy path",
    copiedPath: "Project path copied.",
    copyFailed: "Unable to copy automatically. Select the path above to copy.",
    continueConversation: "Continue chat",
    manageProject: "Manage project",
  },
  topbar: {
    switchLocale: "Switch language",
    localeButtonLabel: "中文",
    fallbackTitle: "Projects",
    breadcrumbWorkspace: "Workspace",
  },
  freshness: {
    fresh: "Live",
    stale: "Stale",
    idle: "Idle",
    offline: "Offline",
  },
  refreshing: {
    updating: "Updating",
  },
  sheet: {
    close: "Close",
  },
  route: {
    selectProject: "Select project",
    backToWorkbench: "Back to Workbench",
    notFound: "Page does not exist or has been removed",
    confirmingProject: "Verifying project",
    directoryUnavailable: "Project directory is unavailable",
    objectNotFound: "Object not found",
    confirmingWorkspace: "Verifying workspace",
    openingPage: "Opening page…",
  },
  errorBoundary: {
    title: "Page temporarily unavailable",
    description:
      "Reloading the page usually restores the view. Unsubmitted input may need to be re-entered.",
    details: "Problem details",
    reload: "Reload page",
  },
  draft: {
    label: "Task draft",
    title: "What are you moving forward today?",
    description:
      "Write the goal, choose a project, and let Arbor start with the right context.",
    placeholder: "What would you like to work on?",
    hint: "Choose a project before sending.",
  },
  disconnectedBanner: {
    title: "Connection lost",
    hint: "Showing cached read-only views. Live updates are paused.",
    reconnect: "Reconnect",
    reconnecting: "Reconnecting...",
  },
  modelSetup: {
    title: "Configure Arbor Model",
    loading: "Reading model configuration…",
    unavailable:
      "Unable to read model configuration. Please confirm the Arbor service is running.",
    reconnect: "Reconnect",
    intro:
      "Choose your provider’s protocol and test the connection before opening a project.",
    endpointLabel: "Endpoint URL",
    endpointPlaceholder: "https://api.example.com/v1",
    modelLabel: "Model Name",
    modelPlaceholder: "Provider model name",
    apiKeyLabel: "API Key",
    hint: "The connection check sends a brief request to the configured endpoint. Credentials are stored privately on this machine.",
    restarting: "Connected and saved. Reconnecting to Arbor…",
    restartTimeout:
      "Configuration saved, but Arbor has not reconnected yet. Refresh the page to check status.",
    submit: "Connect & Save",
    saveFailed:
      "Failed to save configuration. Check your connection and local data directory.",
    saveUnconfirmed:
      "Could not confirm whether configuration was saved. Refresh the page to check status.",
    errors: {
      authenticationFailed:
        "The provider rejected the API Key. Please check and retry.",
      providerRejected:
        "The model service rejected the request. Check endpoint, model name, and quota.",
      connectionFailed:
        "Unable to reach the model service. Check endpoint URL and network.",
      invalidProviderResponse:
        "Endpoint did not return a valid response. Ensure it supports OpenAI Chat Completions.",
      invalidEndpoint:
        "Enter an HTTPS endpoint URL (HTTP is also allowed for local models).",
      invalidInput: "Please provide endpoint URL, model name, and API Key.",
    },
  },
};
