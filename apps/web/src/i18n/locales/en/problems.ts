import type { ProblemsMessages } from "../../types.js";

export const problemsEn: ProblemsMessages = {
  detailsSummary: "Details",
  codePrefix: "Error code: {code}",
  correlationPrefix: "Correlation ID: {id}",
  unavailableMessage: "Action channel is temporarily unavailable",
  forbiddenCommand: "This action isn't supported here: {commandType}",
  categories: {
    unauthenticated: "Unauthenticated",
    forbidden: "Forbidden",
    notFound: "Not Found",
    invalidRequest: "Invalid Request",
    stale: "Stale",
    unavailable: "Unavailable",
  },
  unauthenticated: {
    title: "Session Expired",
    badge: "Re-authentication Required",
    description: "Please reconnect to Arbor to continue.",
  },
  forbidden: {
    title: "Permission Denied",
    badge: "Not Authorized",
    description:
      "The current session does not have permission for this action.",
  },
  notFound: {
    description: "Object not found",
    back: "Back",
  },
  invalidRequest: {
    title: "Invalid Input",
    badge: "Check Input",
    description: "Please review your input and try again.",
  },
  stale: {
    title: "Data Stale",
    badge: "Syncing",
    description: "Recent changes are still syncing. Please retry shortly.",
    retry: "Retry",
  },
  unavailable: {
    title: "Service Unavailable",
    sandboxAuthorityTitle: "Sandbox Policy Unavailable",
    sandboxAuthorityDescription:
      "Couldn't verify available sandbox policies. Restore policy configuration and retry. Arbor won't fall back to unconfined execution.",
    retryableBadge: "Retryable",
    nonRetryableBadge: "Temporarily Unrecoverable",
    retryableDescription: "Connection temporarily interrupted. Please retry.",
    nonRetryableDescription:
      "The current request cannot be completed right now.",
    retry: "Retry",
  },
  unknown: {
    title: "Unknown Problem",
    badge: "Temporarily Unavailable",
  },
  inlineError: {
    revisionConflict: "Revision Conflict",
    authorityDenied: "Permission Denied",
    actionNotCompleted: "Action Not Completed",
    guidance: "Check the current details or permissions, edit, and resubmit.",
  },
  directoryErrors: {
    invalidPath: "Enter a full directory path on the host machine.",
    notFound:
      "Directory does not exist. Check 'Create this folder' if you want to create it.",
    notDirectory: "That path points to a file. Please select a folder.",
    permissionDenied:
      "Arbor cannot access this directory. Check permissions or choose another folder.",
    parentNotFound:
      "Parent directory does not exist. Choose an existing location first.",
    registryUnavailable:
      "Unable to save directory selection. Check write permissions for Arbor's data directory.",
    forbidden:
      "Current user is not authorized to select project directories on this service.",
    unauthenticated: "Session expired. Please reconnect to Arbor.",
    connectFailed: "Unable to connect to Arbor. Check connection and retry.",
    genericFailed: "Unable to read or select project directory. Please retry.",
    incompleteResponse:
      "Arbor returned incomplete directory details. Please retry.",
  },
  commandSafety: {
    retryLockedTitle: "Outcome unconfirmed: form locked",
    retryLockedHint:
      "Retry the original request, or unlock and refresh before editing.",
    failedEditableHint:
      "Request was not applied. Edit the fields and submit again.",
    retryOriginal: "Retry original request",
    abandonAndUnlock: "Abandon & unlock",
    abandonedNotice:
      "Form unlocked. Check the latest state to confirm whether the previous request applied.",
  },
};
