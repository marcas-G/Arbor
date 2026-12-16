import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import { decodeAskQuestionControl } from "./control-decode-clarification.js";
import {
  decodeProposeChildWorkspaceControl,
  decodeSendMessageControl,
} from "./control-decode-coordination.js";
import {
  decodeAcceptResultControl,
  decodeListWorkspacesControl,
  decodeReadWorkspaceControl,
  decodeSpawnAgentControl,
  decodeSpawnSpecialistControl,
} from "./control-decode-delegation.js";
import {
  decodeDispatchExecutorControl,
  decodeMemControl,
  decodeWaitExternalControl,
  decodeWorkspaceMemoryReadControl,
} from "./control-decode-semantic-cpu.js";
import { parseControlObject } from "./control-decode-shared.js";
import {
  decodeConcludeVerificationControl,
  decodeRecordVerificationEvidenceControl,
} from "./control-decode-verification.js";
import {
  decodeCancelChildWorkControl,
  decodeEscalateControl,
  decodeGuideChildControl,
  decodeMergeChildControl,
  decodeReviewDeliveryControl,
} from "./control-decode-w2w.js";
import { decodeWaitControl } from "./control-decode-wait.js";
import {
  decodeAssignWorkControl,
  decodeClaimCompletionControl,
  decodeDeclareDependencyControl,
  decodeDeliverControl,
  decodeProduceDeliverableControl,
  decodeResolveWorkBlockerControl,
  decodeSelectCurrentWorkControl,
  decodeUpdatePlanControl,
} from "./control-decode-work.js";
import { decodeAllocateWorkspaceSandboxControl } from "./control-decode-workspace-authorization.js";
import type {
  ControlToolDecodeError,
  ControlToolInvocation,
} from "./control-types.js";

const CONTROL_TOOL_NAMES = new Map<string, string>([
  ["wait", "wait"],
  ["resolve_work_blocker", "resolve_work_blocker"],
  ["assign_work", "assign_work"],
  ["list_workspaces", "list_workspaces"],
  ["read_workspace", "read_workspace"],
  ["allocate_workspace_sandbox", "allocate_workspace_sandbox"],
  ["accept_result", "accept_result"],
  ["send_message", "send_message"],
  ["claim_completion", "claim_completion"],
  ["update_plan", "update_plan"],
  ["select_current_work", "select_current_work"],
  ["propose_workspace", "propose_workspace"],
  ["spawn_agent", "spawn_agent"],
  ["spawn_specialist", "spawn_specialist"],
  ["declare_dependency", "declare_dependency"],
  ["produce_deliverable", "produce_deliverable"],
  ["deliver", "deliver"],
  ["record_verification_evidence", "record_verification_evidence"],
  ["conclude_verification", "conclude_verification"],
  ["guide_child", "guide_child"],
  ["review_delivery", "review_delivery"],
  ["cancel_child_work", "cancel_child_work"],
  ["merge_child", "merge_child"],
  ["escalate", "escalate"],
  ["ask_question", "ask_question"],
  ["dispatch_executor", "dispatch_executor"],
  ["mem", "mem"],
  ["workspace_memory_read", "workspace_memory_read"],
  ["wait_external", "wait_external"],
  // Existing manifests bind these aliases by version/hash. They are accepted
  // only for replay and are never included in a new model tool surface.
  ["arbor_wait", "wait"],
  ["arbor_send_message", "send_message"],
  ["arbor_claim_completion", "claim_completion"],
  ["arbor_propose_child_workspace", "propose_workspace"],
  ["arbor_spawn_specialist", "spawn_specialist"],
  ["arbor_declare_dependency", "declare_dependency"],
  ["arbor_record_verification_evidence", "record_verification_evidence"],
  ["arbor_conclude_verification", "conclude_verification"],
]);

export const decodeControlInvocation = (
  invocation: ToolInvocation,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    const modelName = CONTROL_TOOL_NAMES.get(invocation.toolName);
    if (modelName === undefined) {
      return yield* Effect.fail<ControlToolDecodeError>({
        _tag: "UnknownControlTool",
        toolName: invocation.toolName,
      });
    }
    const normalized = { ...invocation, toolName: modelName };
    const object = yield* parseControlObject(normalized);
    switch (modelName) {
      case "wait":
        return yield* decodeWaitControl(invocation, object);
      case "resolve_work_blocker":
        return yield* decodeResolveWorkBlockerControl(invocation, object);
      case "assign_work":
        return yield* decodeAssignWorkControl(invocation, object);
      case "list_workspaces":
        return yield* decodeListWorkspacesControl(invocation, object);
      case "read_workspace":
        return yield* decodeReadWorkspaceControl(invocation, object);
      case "allocate_workspace_sandbox":
        return yield* decodeAllocateWorkspaceSandboxControl(invocation, object);
      case "accept_result":
        return yield* decodeAcceptResultControl(invocation, object);
      case "send_message":
        return yield* decodeSendMessageControl(invocation, object);
      case "claim_completion":
        return yield* decodeClaimCompletionControl(invocation, object);
      case "update_plan":
        return yield* decodeUpdatePlanControl(invocation, object);
      case "select_current_work":
        return yield* decodeSelectCurrentWorkControl(invocation, object);
      case "propose_workspace":
        return yield* decodeProposeChildWorkspaceControl(invocation, object);
      case "spawn_agent":
        return yield* decodeSpawnAgentControl(invocation, object);
      case "spawn_specialist":
        return yield* decodeSpawnSpecialistControl(invocation, object);
      case "declare_dependency":
        return yield* decodeDeclareDependencyControl(invocation, object);
      case "produce_deliverable":
        return yield* decodeProduceDeliverableControl(invocation, object);
      case "deliver":
        return yield* decodeDeliverControl(invocation, object);
      case "record_verification_evidence":
        return yield* decodeRecordVerificationEvidenceControl(
          invocation,
          object,
        );
      case "conclude_verification":
        return yield* decodeConcludeVerificationControl(invocation, object);
      case "guide_child":
        return yield* decodeGuideChildControl(invocation, object);
      case "review_delivery":
        return yield* decodeReviewDeliveryControl(invocation, object);
      case "cancel_child_work":
        return yield* decodeCancelChildWorkControl(invocation, object);
      case "merge_child":
        return yield* decodeMergeChildControl(invocation, object);
      case "escalate":
        return yield* decodeEscalateControl(invocation, object);
      case "ask_question":
        return yield* decodeAskQuestionControl(invocation, object);
      case "dispatch_executor":
        return yield* decodeDispatchExecutorControl(invocation, object);
      case "mem":
        return yield* decodeMemControl(invocation, object);
      case "workspace_memory_read":
        return yield* decodeWorkspaceMemoryReadControl(invocation, object);
      case "wait_external":
        return yield* decodeWaitExternalControl(invocation, object);
      default:
        return yield* Effect.fail<ControlToolDecodeError>({
          _tag: "UnknownControlTool",
          toolName: invocation.toolName,
        });
    }
  });
