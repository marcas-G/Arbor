import type { AgentLoopQualificationProbe } from "@arbor/agent-runtime";
import type { AssignWorkBindingAttentionQualificationProbe } from "./control-actions/assign-work.js";
import type { DeliverReplayQualificationProbe } from "./control-actions/delivery.js";
import type { SpawnAgentActionDependencies } from "./control-actions/spawn-agent.js";
import type { ClaimCompletionDependencies } from "./control-actions/work-lifecycle.js";

export interface SingleWorkspaceControlActionQualificationProbes {
  readonly bindingAttention?: AssignWorkBindingAttentionQualificationProbe;
  readonly assignWorkAuthorizedBeforeCommand?: AgentLoopQualificationProbe;
  readonly deliverReplay?: DeliverReplayQualificationProbe;
  readonly clarificationDataDir?: string;
  readonly runSubagentExecution?: SpawnAgentActionDependencies["runSubagentExecution"];
  readonly runPreClaimCompletionHook?: ClaimCompletionDependencies["runPreClaimCompletionHook"];
}

export const mapQualificationProbesToDependencies = (
  qualificationProbes: SingleWorkspaceControlActionQualificationProbes,
) => ({
  ...(qualificationProbes.bindingAttention === undefined
    ? {}
    : {
        bindingAttentionQualificationProbe:
          qualificationProbes.bindingAttention,
      }),
  ...(qualificationProbes.assignWorkAuthorizedBeforeCommand === undefined
    ? {}
    : {
        assignWorkAuthorizedBeforeCommandProbe:
          qualificationProbes.assignWorkAuthorizedBeforeCommand,
      }),
  ...(qualificationProbes.deliverReplay === undefined
    ? {}
    : {
        deliverReplayQualificationProbe: qualificationProbes.deliverReplay,
      }),
  ...(qualificationProbes.clarificationDataDir === undefined
    ? {}
    : {
        clarificationDataDir: qualificationProbes.clarificationDataDir,
      }),
  ...(qualificationProbes.runSubagentExecution === undefined
    ? {}
    : {
        runSubagentExecution: qualificationProbes.runSubagentExecution,
      }),
  ...(qualificationProbes.runPreClaimCompletionHook === undefined
    ? {}
    : {
        runPreClaimCompletionHook:
          qualificationProbes.runPreClaimCompletionHook,
      }),
});
