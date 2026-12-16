import { Principal, parse } from "@arbor/domain";
import type { ResolvedModelBinding } from "@arbor/ports";
import { resolveVerificationRuntimeDirectory } from "../settings/runtime-context.js";
import type { SingleWorkspaceConfig } from "./config.js";

export const buildDaemonServiceOptions = (
  config: SingleWorkspaceConfig,
  deploymentBinding: ResolvedModelBinding | undefined,
  deploymentFingerprint: string | undefined,
  modelRef: string,
  primaryDatabaseFilename?: string,
) => {
  const fingerprint =
    deploymentBinding === undefined
      ? `legacy:${modelRef}`
      : (deploymentFingerprint ?? `legacy:${modelRef}`);
  return {
    ...(config.projectId !== undefined ? { projectId: config.projectId } : {}),
    principal: parse(Principal)(config.principalRef ?? "runtime:system"),
    ...(config.startupDiagnosticProbe === undefined
      ? {}
      : { startupDiagnosticProbe: config.startupDiagnosticProbe }),
    bindingFingerprint: fingerprint,
    ...(config.providerHotReload?.getActiveSelection !== undefined
      ? {
          getBindingFingerprint: () =>
            config.providerHotReload?.isUnconfigured?.() === true
              ? "unconfigured"
              : (config.providerHotReload?.getActiveSelection?.()
                  ?.deploymentFingerprint ?? fingerprint),
        }
      : {}),
    configurationRevision: fingerprint,
    ...(config.consumerBatchSize !== undefined
      ? { batchSize: config.consumerBatchSize }
      : {}),
    ...(config.attentionPollPolicy !== undefined
      ? { attentionPollPolicy: config.attentionPollPolicy }
      : {}),
    ...(config.attentionPollQualificationProbe === undefined
      ? {}
      : {
          attentionPollQualificationProbe:
            config.attentionPollQualificationProbe,
        }),
    ...(config.verificationSignalReconciliationQualificationProbe === undefined
      ? {}
      : {
          verificationSignalReconciliationQualificationProbe:
            config.verificationSignalReconciliationQualificationProbe,
        }),
    ...(config.executionSettlementQualificationProbe === undefined
      ? {}
      : {
          executionSettlementQualificationProbe:
            config.executionSettlementQualificationProbe,
        }),
    ...(config.executionLeaseQualificationProbe === undefined
      ? {}
      : {
          executionLeaseQualificationProbe:
            config.executionLeaseQualificationProbe,
        }),
    ...(config.submittedDecisionRecoveryQualificationProbe === undefined
      ? {}
      : {
          submittedDecisionRecoveryQualificationProbe:
            config.submittedDecisionRecoveryQualificationProbe,
        }),
    ...(config.conversationResponseQualificationProbe === undefined
      ? {}
      : {
          conversationResponseQualificationProbe:
            config.conversationResponseQualificationProbe,
        }),
    ...(config.executableApprovalExpiryQualificationProbe === undefined
      ? {}
      : {
          executableApprovalExpiryQualificationProbe:
            config.executableApprovalExpiryQualificationProbe,
        }),
    verificationRuntimeDirectory: resolveVerificationRuntimeDirectory(
      primaryDatabaseFilename ?? config.databaseFile,
    ),
  };
};
