import type { ShellMessages } from "../../types.js";

export const shellEn: ShellMessages = {
  brand: {
    tagline: "Steady progress on complex engineering",
    navAriaLabel: "Primary navigation",
    navCaption: "Project Space",
    mobileNavAriaLabel: "Mobile navigation",
    openProjectCenter: "Switch project",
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
      "Enter your environment credentials. They stay in memory for this session only.",
    tokenLabel: "Access Token",
    tokenPlaceholder: "Paste access token",
    actorLabel: "User ID",
    actorPlaceholder: "Enter user ID",
    loginDetailsSummary: "Connection details",
    loginDetailsHelp:
      "Provided by your Arbor environment. Contact your administrator if you need access.",
    connect: "Connect",
    relogin: "Sign in again",
  },
  projectSwitcher: {
    currentProject: "Current Project",
    selectProject: "Select project",
    projectCenter: "Projects",
    newProject: "New Project",
    newProjectSubtitle: "Choose a local folder to start a project",
    collapseNewProject: "Collapse",
    sessionUnavailable: "Current session is unavailable",
  },
  projectDirectory: {
    ariaLabel: "Project list",
    filterLabel: "Filter projects",
    filterPlaceholder: "Search by name or path…",
    showArchived: "Show archived projects",
    loading: "Loading projects…",
    loadError: "Couldn't load projects. Please retry.",
    reload: "Reload projects",
    emptyFiltered: "No matching projects",
    emptyActiveOnly:
      'No active projects. Enable "Show archived projects" to view history.',
    emptyAll: "No projects yet. Create a project to get started.",
    openProject: "Open project",
    viewHistory: "View history",
    noFolder: "No folder bound",
    lifecycleOpen: "Active",
    lifecycleArchived: "Archived",
    updatedAt: "Updated",
    currentBadge: "Current",
    copyPath: "Copy path",
    copiedPath: "Project path copied.",
    copyFailed: "Couldn't copy automatically. Select the path above to copy.",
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
    notFound: "This page doesn't exist or was removed",
    confirmingProject: "Opening project…",
    directoryUnavailable: "Project directory is unavailable",
    objectNotFound: "Object not found",
    confirmingWorkspace: "Opening workspace…",
    openingPage: "Opening page…",
  },
  errorBoundary: {
    title: "Something went wrong",
    description:
      "Reloading usually fixes this. Any unsaved input may need to be re-entered.",
    details: "Problem details",
    reload: "Reload page",
  },
  bootstrap: {
    eyebrow: "Welcome to Arbor",
    title: "Open a folder and get to work",
    description:
      "Continue an existing project, or open a local folder to start a new one.",
    existingProjects: "Existing Projects",
    newProject: "New Project",
    missingActor:
      "Current session is missing a user ID. Please reconnect before creating a project.",
  },
  disconnectedBanner: {
    title: "Connection lost",
    hint: "Viewing cached data in read-only mode. Live sync is paused.",
    reconnect: "Reconnect",
    reconnecting: "Reconnecting…",
  },
  modelSetup: {
    title: "Configure Arbor Model",
    loading: "Reading model configuration…",
    unavailable:
      "Unable to read model configuration. Please confirm the Arbor service is running.",
    reconnect: "Reconnect",
    intro:
      "Connect a model provider (OpenAI, Anthropic, Gemini, or compatible) to get started.",
    endpointLabel: "Endpoint URL",
    endpointPlaceholder: "https://api.example.com/v1",
    modelLabel: "Model Name",
    modelPlaceholder: "Provider model name",
    apiKeyLabel: "API Key",
    hint: "Runs a quick connection check before saving. Credentials stay private on this machine.",
    restarting: "Verified and saved. Reconnecting to Arbor…",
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
        "Endpoint didn't return a valid response. Check that the provider type matches the URL.",
      invalidEndpoint:
        "Enter an HTTPS endpoint URL (HTTP is also allowed for local models).",
      invalidInput: "Please provide endpoint URL, model name, and API Key.",
    },
  },
};
