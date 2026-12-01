import type { ViewsMessages } from "../../types.js";

export const viewsConversationEn: Pick<
  ViewsMessages,
  "markdown" | "sheets" | "conversationTab"
> = {
  markdown: {
    copyCode: "Copy code",
    copiedCode: "Copied",
    copyCodeFailed: "Copy failed",
    defaultCodeLanguage: "Code",
  },
  sheets: {
    steerWork: "Steer work",
    acceptOutcome: "Accept outcome",
    filePermissions: "File permissions",
    commandPermissions: "Command permissions",
    workspaceGovernance: "Workspace governance",
  },
  conversationTab: {
    mainLabel: "Main Conversation",
    readOnlyLabel: "Transcript (read-only)",
    startTitle: "What would you like to work on?",
    empty: "No transcript entries",
    loadingOlder: "Loading older messages…",
    contextLabel: "Message context",
    modelLabel: "Model",
    modelLoading: "Loading",
    modelUnavailable: "Model unavailable",
    modelNotConfigured: "Not configured",
    manageModel: "Manage model configuration",
    capabilityLabel: "Execution",
    capabilityLoading: "Loading",
    capabilityUnavailable: "Not initialized",
    capabilityRevoked: "Revoked",
    permissionModeLabel: "Permissions",
    viewProcess: "View process ({count} tools)",
    viewProgress: "View live progress",
    attemptStatus: "Processing (attempt {attempt})",
    stageConnecting: "Connecting to model",
    stageConnectingLive: "Connecting to live progress",
    stageTool: "Running tool",
    stageRetrying: "Retrying model request",
    stageAnswering: "Generating reply",
    stageAnalyzing: "Analyzing request",
    stageDone: "Response ready",
    stageError: "Live progress stream disconnected; content may be partial",
    scrollToBottom: "Scroll to bottom",
    childReadOnlyBanner:
      "Child workspace conversations are read-only here; use Steer work to send guidance.",
    openSteer: "Steer work",
    toolCallPrefix: "Tool call: {toolName}",
    queued: "Queued",
    retryScheduled: "Retry scheduled",
    retryAtPrefix: "Next attempt at",
    resume: "Try again",
    cancel: "Stop response",
    reasons: {
      deterministicFailure: "Model did not return a usable reply",
      deterministicFailureDesc:
        "Automatic retries are paused. You can try again or stop this response.",
      authFailed: "Model authentication failed",
      authFailedDesc: "Check your model credentials and try again.",
      requestRejected: "Model rejected the request",
      requestRejectedDesc:
        "The request is incompatible with the model service. Check model or context configuration.",
      contextBlocked: "Conversation context is not ready",
      contextBlockedDesc:
        "Model calls were paused to avoid using incomplete context.",
      reconciliationRequired: "Previous call outcome unconfirmed",
      reconciliationRequiredDesc:
        "The system needs to reconcile the previous external call before retrying.",
      retryBudgetExhausted: "Model service unavailable",
      retryBudgetExhaustedDesc:
        "Automatic retries stopped. Try again once the service recovers.",
      defaultTitle: "Response incomplete",
      defaultDesc:
        "Automatic retries are paused. You can try again or stop this response.",
    },
    cancelled: {
      humanCancelledTitle: "Stopped by your request",
      humanCancelledDesc: "Arbor will not continue generating this reply.",
      projectClosedTitle: "Project archived; reply stopped",
      projectClosedDesc: "Reopen the project to send new messages.",
      controlledStopTitle: "Response stopped",
      controlledStopDesc: "Arbor safely stopped this response.",
      defaultTitle: "Response stopped",
      defaultDesc: "Generation did not continue.",
    },
  },
};
