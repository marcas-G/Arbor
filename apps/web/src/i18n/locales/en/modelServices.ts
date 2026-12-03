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
    verifiedDesc:
      "Matches the official release L3 qualification matrix with full tool and recovery verification.",
    experimentalBadge: "Experimental",
    experimentalDesc:
      "This model or custom endpoint is outside the official L3 qualification matrix. Only live connectivity is checked; complex tool turns may vary.",
    experimentalAckLabel:
      "I understand this model is Experimental and confirm connecting and saving it",
    experimentalAckRequired:
      "This model is marked Experimental. Please acknowledge above before saving.",
    suggestedModelsLabel: "Suggested Verified models:",
  },
  gate: {
    brandEyebrow: "Arbor First-Run Model Gate",
    checkingConnection:
      "Sending a live connectivity probe using the selected protocol…",
    failClosed404:
      "Unable to verify host model configuration status (endpoint missing or invalid). Arbor stays blocked until a real model is verified.",
    configurationRequiredBanner:
      "The daemon requires a verified real model configuration (model/configuration-required) before starting work.",
    localConfigurationRequired:
      "Rejected by local host security policy (local-configuration-required): model configuration can only be modified on a local loopback listener without external auth override.",
    openModelSetupAction: "Configure Model",
    invalidProtocolResponse:
      "The endpoint did not return a valid model reply for the selected protocol. Check protocol family, endpoint URL, and model name.",
  },
  panel: {
    ariaLabel: "Models & External Services",
    title: "Models & External Services",
    intro:
      "Manage multi-protocol model deployments, rotate API keys without echoing secrets, configure optional websearch credentials, and review outbound data scope.",
    loadingStatus: "Reading host model and external service status…",
    unavailableNotice:
      "Unable to read host model configuration from the daemon. Confirm the local service is running and retry.",
    retryLoad: "Reload Status",
    legacySingleModelBanner:
      "The running daemon only exposes the single-model status endpoint (/model-setup); full hot-switch multi-model management activates when /host-config/models is available.",
    unconfiguredNotice: "No verified model is currently configured.",
    activeBadge: "Active Default",
    keyConfiguredBadge: "Key Stored",
    keyMissingBadge: "No Key",
    checkOkBadge: "Healthy",
    checkFailedBadge: "Check Failed",
    addDeploymentButton: "Add Model Deployment",
    editDeploymentButton: "Update Model & Credentials",
    cancelEditButton: "Cancel",
    setDefaultButton: "Set Default",
    deleteDeploymentButton: "Remove",
    checkConnectionButton: "Run Diagnostic",
    checkingDiagnostic: "Running live connectivity and tool handshake check…",
    checkSuccessBanner: "Connectivity diagnostic passed.",
    checkFailedBanner:
      "Connectivity diagnostic failed. Check endpoint, model name, or rotate the API key.",
    hotSwitchedBanner:
      "Saved and hot-switched for next turn (takes effect on new turns/executions without restarting the daemon).",
    deploymentRemovedBanner: "Model deployment removed.",
    formAddTitle: "Add Model Deployment",
    formEditTitle: "Edit Deployment & Rotate API Key",
    labelField: "Display Label (optional)",
    labelPlaceholder: "e.g. Primary Coding Model",
    apiKeyNewLabel: "API Key",
    apiKeyRotateLabel: "Rotate API Key (leave blank to keep current key)",
    apiKeyRotatePlaceholder:
      "Enter a new key to rotate; existing key is never echoed",
    apiKeyNeverEchoedHint:
      "Existing API keys are never echoed in the browser or written to web storage; secrets remain in private local host files.",
    setAsDefaultCheckbox:
      "Set as active default model immediately (applies to next turn/execution)",
    saveAndHotSwitchButton: "Verify & Hot-Save",
    saveErrorFallback:
      "Failed to save model configuration. Check connection parameters and local permissions.",
  },
  websearch: {
    cardTitle: "Web Search Credentials (websearch · Optional)",
    fetchOnlyNotice:
      "No websearch API key configured: only public read-only fetch is enabled (private/host networks blocked), and websearch is hidden from the model.",
    enabledNotice:
      "websearch provider credentials configured: the model may issue search queries, and result URLs remain independently verified before fetching.",
    legacyHostNotice:
      "The running daemon does not expose /host-config/websearch yet; only built-in public read-only fetch is active.",
    providerLabel: "Search Provider",
    providerTavily: "Tavily Search",
    providerBrave: "Brave Search",
    providerCustom: "Custom HTTPS Search Endpoint",
    customEndpointLabel: "Custom HTTPS Endpoint URL",
    customEndpointPlaceholder: "https://websearch.example.com/v1",
    customEndpointError:
      "Custom search endpoint must use a valid https:// URL.",
    apiKeyLabel: "Search API Key",
    apiKeyRotatePlaceholder: "Enter new API key (stored key is never echoed)",
    apiKeyRequiredError: "Enter a search service API key before saving.",
    saveButton: "Save Search Key",
    clearButton: "Clear Search Key",
    savedBanner:
      "websearch credentials saved and hot-activated for the next turn.",
    clearedBanner:
      "websearch credentials cleared. Reverted to public read-only fetch only.",
    errorFallback:
      "Unable to update websearch credentials. Check local host service status.",
  },
  outbound: {
    cardTitle: "External Services & Outbound Data Scope",
    intro:
      "Transparent summary of active external services and what data each receives. Read-only fetch/websearch access is strictly decoupled from outbound shell side effects.",
    colService: "External Service",
    colTarget: "Target Endpoint / Domain",
    colScope: "Outbound Data Scope",
    colStatus: "Status",
    statusEnabled: "Enabled",
    statusReadOnly: "Public Read-Only",
    statusNotConfigured: "Disabled",
    modelServiceName: "Model Inference Provider",
    modelScopeDesc:
      "Receives workspace conversation prompts, selected code context, and tool observations; host credentials are never forwarded.",
    fetchServiceName: "Public Web Read-Only Fetch (fetch)",
    fetchTargetDesc:
      "Public HTTPS/HTTP targets verified per hop (blocks private & host networks)",
    fetchScopeDesc:
      "Sends unauthenticated read-only GET requests for public content without cookies or host credentials.",
    websearchServiceName: "Web Keyword Search (websearch)",
    websearchDisabledTarget: "Not configured (hidden from model)",
    websearchScopeDesc:
      "Sends search query strings only to the configured search provider; result URLs are verified independently.",
    gitHttpsServiceName: "Scoped Project HTTPS Git Credentials",
    gitHttpsScopeDesc:
      "Injects scoped HTTPS auth only for bound Git domains; never exposes host $HOME or ~/.ssh.",
  },
};
