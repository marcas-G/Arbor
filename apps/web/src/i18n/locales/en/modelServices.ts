import type { ModelServicesMessages } from "../../modelServicesTypes.js";

export const modelServicesEn: ModelServicesMessages = {
  protocols: {
    label: "Protocol Family",
    openaiResponses: "OpenAI Responses",
    openaiResponsesHint:
      "Preferred native Responses API (OpenAI, xAI Grok, Volcengine Ark, Azure AI Foundry, vLLM)",
    anthropicMessages: "Anthropic Messages",
    anthropicMessagesHint:
      "Native Anthropic Messages API (Claude, DeepSeek, Qwen, Zhipu GLM, Kimi, MiniMax, OpenRouter)",
    googleGemini: "Google Gemini",
    googleGeminiHint: "Native Google Gemini generateContent protocol",
  },
  presets: {
    label: "Provider Preset",
    openai: "OpenAI",
    xai: "xAI Grok",
    volcengine: "Volcengine Ark / Doubao",
    azureFoundry: "Azure AI Foundry",
    vllm: "vLLM (Local Loopback)",
    anthropic: "Anthropic Claude",
    deepseek: "DeepSeek",
    qwen: "Qwen (DashScope)",
    zhipu: "Zhipu GLM",
    kimi: "Kimi (Moonshot)",
    minimax: "MiniMax",
    openrouter: "OpenRouter",
    custom: "Custom Endpoint",
  },
  qualification: {
    verifiedBadge: "Verified",
    verifiedDesc: "Verified for full tool use and recovery in this release.",
    experimentalBadge: "Experimental",
    experimentalDesc:
      "Outside the verified list. Only live connectivity is checked, and complex tool turns may vary.",
    experimentalAckLabel:
      "I understand this model is Experimental and confirm saving it",
    experimentalAckRequired:
      "Please acknowledge Experimental support above before saving.",
    suggestedModelsLabel: "Suggested models:",
  },
  gate: {
    brandEyebrow: "Model Setup",
    checkingConnection: "Testing connection…",
    failClosed404:
      "Unable to read local model configuration. Confirm the Arbor service is running and retry.",
    configurationRequiredBanner:
      "Configure and verify a model before starting work.",
    localConfigurationRequired:
      "Blocked by local host policy (local-configuration-required): model settings can only be changed on localhost (127.0.0.1).",
    openModelSetupAction: "Configure Model",
    invalidProtocolResponse:
      "The endpoint did not return a valid reply for this protocol. Check protocol, URL, and model name.",
    firstInstallGuideTitle: "First-Time Setup · Configure a Model",
    firstInstallGuideDesc:
      "Add a model provider to start chatting and working, or explore first and configure when you send a message.",
    setupLaterAction: "Later",
    inlineComposerPrompt:
      "No model is configured yet. Add one to send this message.",
  },
  panel: {
    ariaLabel: "Models & External Services",
    title: "Models & External Services",
    intro:
      "Manage model deployments, rotate API keys, configure optional web search, and review outbound data boundaries.",
    loadingStatus: "Loading model and service status…",
    unavailableNotice:
      "Unable to reach the local service. Confirm Arbor is running and retry.",
    retryLoad: "Reload",
    legacySingleModelBanner:
      "This daemon currently supports single-model setup; multi-model management activates when host settings are available.",
    unconfiguredNotice: "No model configured yet.",
    activeBadge: "Active Default",
    keyConfiguredBadge: "Key Saved",
    keyMissingBadge: "No Key",
    checkOkBadge: "Healthy",
    checkFailedBadge: "Check Failed",
    addDeploymentButton: "Add Model",
    editDeploymentButton: "Edit",
    cancelEditButton: "Cancel",
    setDefaultButton: "Set Default",
    deleteDeploymentButton: "Remove",
    checkConnectionButton: "Test Connection",
    checkingDiagnostic: "Testing connection…",
    checkSuccessBanner: "Connection test passed.",
    checkFailedBanner:
      "Connection test failed. Check the endpoint, model name, or API key.",
    hotSwitchedBanner:
      "Saved and active for the next turn. No restart required.",
    deploymentRemovedBanner: "Model deployment removed.",
    formAddTitle: "Add Model",
    formEditTitle: "Edit Model & Rotate Key",
    labelField: "Display Name (optional)",
    labelPlaceholder: "e.g. Primary Coding Model",
    apiKeyNewLabel: "API Key",
    apiKeyRotateLabel: "New API Key (leave blank to keep current)",
    apiKeyRotatePlaceholder:
      "Enter a new key to replace; current key is never shown",
    apiKeyNeverEchoedHint:
      "Keys are stored only in private local files and never echoed in the browser.",
    setAsDefaultCheckbox: "Set as default model",
    saveAndHotSwitchButton: "Verify & Save",
    saveErrorFallback:
      "Could not save model settings. Check your connection details and try again.",
  },
  websearch: {
    cardTitle: "Web Search (Optional)",
    fetchOnlyNotice:
      "Without a search key, only public read-only fetch is enabled and websearch stays hidden.",
    enabledNotice:
      "Web search is enabled. Result URLs are still verified before fetching.",
    legacyHostNotice:
      "This daemon does not support web search settings yet; only built-in public read-only fetch is active.",
    providerLabel: "Search Provider",
    providerTavily: "Tavily Search",
    providerBrave: "Brave Search",
    providerCustom: "Custom HTTPS Endpoint",
    customEndpointLabel: "Custom HTTPS Endpoint URL",
    customEndpointPlaceholder: "https://websearch.example.com/v1",
    customEndpointError:
      "Custom search endpoint must use a valid https:// URL.",
    apiKeyLabel: "Search API Key",
    apiKeyRotatePlaceholder: "Enter new API key (stored key is never shown)",
    apiKeyRequiredError: "Enter a search API key before saving.",
    saveButton: "Save Search Key",
    clearButton: "Clear Search Key",
    savedBanner:
      "websearch credentials saved and hot-activated for the next turn.",
    clearedBanner:
      "Search key cleared. Reverted to public read-only fetch only.",
    errorFallback:
      "Could not update search credentials. Check local service status.",
  },
  outbound: {
    cardTitle: "External Services & Data Scope",
    intro: "Review active external services and what data each receives.",
    colService: "Service",
    colTarget: "Endpoint / Domain",
    colScope: "Data Scope",
    colStatus: "Status",
    statusEnabled: "Enabled",
    statusReadOnly: "Public Read-Only",
    statusNotConfigured: "Off",
    modelServiceName: "Model Inference Provider",
    modelScopeDesc:
      "Receives prompts, selected code context, and tool output; never host credentials.",
    fetchServiceName: "Public Web Read-Only Fetch (fetch)",
    fetchTargetDesc:
      "Public URLs verified per hop (blocks private & host networks)",
    fetchScopeDesc:
      "Unauthenticated read-only GET requests only; no cookies or local credentials.",
    websearchServiceName: "Web Search (websearch)",
    websearchDisabledTarget: "Not configured",
    websearchScopeDesc:
      "Receives search queries only; result links are verified before fetching.",
    gitHttpsServiceName: "Scoped Git HTTPS Auth",
    gitHttpsScopeDesc:
      "Injects scoped auth only for bound Git hosts; never exposes $HOME or ~/.ssh.",
  },
};
