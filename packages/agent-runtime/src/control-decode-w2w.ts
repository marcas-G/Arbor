import {
  parse,
  W2W_ESCALATION_CATEGORIES,
  type W2WEscalationCategory,
  type W2WGuideMode,
  type W2WReviewDecision,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import {
  hasOnlyControlFields,
  invalidControlArguments,
  parseControlField,
  stringList,
} from "./control-decode-shared.js";
import type {
  AgentAction,
  ControlToolDecodeError,
  ControlToolInvocation,
} from "./control-types.js";

type MissionShape = Extract<
  AgentAction,
  { readonly _tag: "AssignWork" }
>["verificationMission"];

const parseVerificationMission = (raw: unknown): MissionShape | null => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const mission = raw as Record<string, unknown>;
  const riskRequirements = stringList(mission.riskRequirements);
  const rawCriteria = mission.criteria;
  if (
    !hasOnlyControlFields(mission, ["goal", "criteria", "riskRequirements"]) ||
    typeof mission.goal !== "string" ||
    mission.goal.length === 0 ||
    riskRequirements === null ||
    !Array.isArray(rawCriteria) ||
    rawCriteria.length === 0 ||
    rawCriteria.some(
      (criterion) =>
        typeof criterion !== "object" ||
        criterion === null ||
        Array.isArray(criterion) ||
        !hasOnlyControlFields(criterion as Record<string, unknown>, [
          "criterionId",
          "requirement",
          "required",
        ]) ||
        typeof (criterion as Record<string, unknown>).criterionId !==
          "string" ||
        ((criterion as Record<string, unknown>).criterionId as string)
          .length === 0 ||
        typeof (criterion as Record<string, unknown>).requirement !==
          "string" ||
        ((criterion as Record<string, unknown>).requirement as string)
          .length === 0 ||
        typeof (criterion as Record<string, unknown>).required !== "boolean",
    ) ||
    !rawCriteria.some(
      (criterion) => (criterion as Record<string, unknown>).required === true,
    )
  ) {
    return null;
  }
  return mission as unknown as MissionShape;
};

export const decodeGuideChildControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    if (
      !hasOnlyControlFields(object, [
        "targetWorkspaceRef",
        "mode",
        "guidance",
        "workId",
        "objective",
        "why",
        "constraints",
        "completionExpectation",
        "verificationMission",
      ]) ||
      typeof object.targetWorkspaceRef !== "string" ||
      object.targetWorkspaceRef.length === 0 ||
      (object.mode !== "ReplyOrGuidance" &&
        object.mode !== "ContractAmendment") ||
      typeof object.guidance !== "string" ||
      object.guidance.trim().length === 0 ||
      object.guidance.length > 8192
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "guide_child requires targetWorkspaceRef, mode (ReplyOrGuidance | ContractAmendment), and non-empty guidance",
      );
    }
    const workId =
      object.workId === undefined
        ? undefined
        : parseControlField(invocation.toolName, parse(WorkId), object.workId);
    if (object.workId !== undefined && workId === null) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "guide_child workId is malformed",
      );
    }
    const mode = object.mode as W2WGuideMode;
    if (mode === "ReplyOrGuidance") {
      return {
        invocation,
        action: {
          _tag: "GuideChild",
          targetWorkspaceRef: object.targetWorkspaceRef,
          mode,
          guidance: object.guidance,
          ...(workId == null ? {} : { workId }),
        },
      };
    }
    const constraints = stringList(object.constraints);
    const mission = parseVerificationMission(object.verificationMission);
    if (
      typeof object.objective !== "string" ||
      object.objective.length === 0 ||
      typeof object.why !== "string" ||
      object.why.length === 0 ||
      constraints === null ||
      typeof object.completionExpectation !== "string" ||
      object.completionExpectation.length === 0 ||
      mission === null
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "guide_child ContractAmendment requires objective, why, constraints, completionExpectation, and verificationMission",
      );
    }
    return {
      invocation,
      action: {
        _tag: "GuideChild",
        targetWorkspaceRef: object.targetWorkspaceRef,
        mode,
        guidance: object.guidance,
        ...(workId == null ? {} : { workId }),
        objective: object.objective,
        why: object.why,
        constraints,
        completionExpectation: object.completionExpectation,
        verificationMission: mission,
      },
    };
  });

export const decodeReviewDeliveryControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    if (
      !hasOnlyControlFields(object, [
        "resultRef",
        "decision",
        "feedback",
        "allowOutOfScopeIntegration",
      ]) ||
      typeof object.resultRef !== "string" ||
      !object.resultRef.startsWith("rref_") ||
      (object.decision !== "Accept" && object.decision !== "Rework") ||
      (object.allowOutOfScopeIntegration !== undefined &&
        typeof object.allowOutOfScopeIntegration !== "boolean")
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "review_delivery requires scoped rref_ resultRef and decision (Accept | Rework)",
      );
    }
    const decision = object.decision as W2WReviewDecision;
    const feedback =
      typeof object.feedback === "string" && object.feedback.trim().length > 0
        ? object.feedback
        : undefined;
    if (
      object.feedback !== undefined &&
      (typeof object.feedback !== "string" ||
        feedback === undefined ||
        object.feedback.length > 8192)
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "review_delivery feedback must be 1..8192 non-whitespace chars",
      );
    }
    if (decision === "Rework" && feedback === undefined) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "review_delivery Rework requires concrete feedback",
      );
    }
    return {
      invocation,
      action: {
        _tag: "ReviewDelivery",
        resultRef: object.resultRef,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
        ...(object.allowOutOfScopeIntegration === undefined
          ? {}
          : { allowOutOfScopeIntegration: object.allowOutOfScopeIntegration }),
      },
    };
  });

export const decodeCancelChildWorkControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    if (
      !hasOnlyControlFields(object, [
        "targetWorkspaceRef",
        "workId",
        "reason",
        "retireWorkspace",
      ]) ||
      typeof object.targetWorkspaceRef !== "string" ||
      object.targetWorkspaceRef.length === 0 ||
      typeof object.reason !== "string" ||
      object.reason.trim().length === 0 ||
      object.reason.length > 4096 ||
      (object.retireWorkspace !== undefined &&
        typeof object.retireWorkspace !== "boolean")
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "cancel_child_work requires targetWorkspaceRef and non-empty reason",
      );
    }
    const workId =
      object.workId === undefined
        ? undefined
        : parseControlField(invocation.toolName, parse(WorkId), object.workId);
    if (object.workId !== undefined && workId === null) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "cancel_child_work workId is malformed",
      );
    }
    return {
      invocation,
      action: {
        _tag: "CancelChildWork",
        targetWorkspaceRef: object.targetWorkspaceRef,
        reason: object.reason,
        ...(workId == null ? {} : { workId }),
        ...(object.retireWorkspace === undefined
          ? {}
          : { retireWorkspace: object.retireWorkspace }),
      },
    };
  });

export const decodeMergeChildControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    if (
      !hasOnlyControlFields(object, [
        "childWorkspaceRef",
        "childWorkspaceId",
        "allowOutOfScope",
        "requireVerification",
        "overrideUnverified",
      ]) ||
      (object.childWorkspaceRef !== undefined &&
        (typeof object.childWorkspaceRef !== "string" ||
          !object.childWorkspaceRef.startsWith("wref_") ||
          object.childWorkspaceRef.length <= 5)) ||
      (object.childWorkspaceId !== undefined &&
        (typeof object.childWorkspaceId !== "string" ||
          object.childWorkspaceId.length === 0)) ||
      (object.childWorkspaceRef === undefined &&
        object.childWorkspaceId === undefined) ||
      (object.allowOutOfScope !== undefined &&
        typeof object.allowOutOfScope !== "boolean") ||
      (object.requireVerification !== undefined &&
        typeof object.requireVerification !== "boolean") ||
      (object.overrideUnverified !== undefined &&
        typeof object.overrideUnverified !== "boolean")
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "merge_child requires childWorkspaceRef (wref_...) or childWorkspaceId (ws_...) and optional booleans allowOutOfScope, requireVerification, overrideUnverified",
      );
    }
    const childWorkspaceId =
      object.childWorkspaceId === undefined
        ? undefined
        : parseControlField(
            invocation.toolName,
            parse(WorkspaceId),
            object.childWorkspaceId,
          );
    if (object.childWorkspaceId !== undefined && childWorkspaceId === null) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "merge_child childWorkspaceId is malformed",
      );
    }
    return {
      invocation,
      action: {
        _tag: "MergeChild",
        ...(typeof object.childWorkspaceRef === "string"
          ? { childWorkspaceRef: object.childWorkspaceRef }
          : {}),
        ...(childWorkspaceId != null ? { childWorkspaceId } : {}),
        ...(object.allowOutOfScope === undefined
          ? {}
          : { allowOutOfScope: object.allowOutOfScope }),
        ...(object.requireVerification === undefined
          ? {}
          : { requireVerification: object.requireVerification }),
        ...(object.overrideUnverified === undefined
          ? {}
          : { overrideUnverified: object.overrideUnverified }),
      },
    };
  });

export const decodeEscalateControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    const validCategories: ReadonlyArray<string> = W2W_ESCALATION_CATEGORIES;
    const evidenceRefs =
      object.evidenceRefs === undefined
        ? undefined
        : stringList(object.evidenceRefs);
    if (
      !hasOnlyControlFields(object, [
        "category",
        "summary",
        "triedSummary",
        "evidenceRefs",
      ]) ||
      typeof object.category !== "string" ||
      !validCategories.includes(object.category) ||
      typeof object.summary !== "string" ||
      object.summary.trim().length === 0 ||
      object.summary.length > 2000 ||
      typeof object.triedSummary !== "string" ||
      object.triedSummary.trim().length === 0 ||
      object.triedSummary.length > 2000 ||
      (object.evidenceRefs !== undefined && evidenceRefs === null)
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "escalate requires category, bounded summary, and non-empty triedSummary",
      );
    }
    return {
      invocation,
      action: {
        _tag: "Escalate",
        category: object.category as W2WEscalationCategory,
        summary: object.summary,
        triedSummary: object.triedSummary,
        ...(evidenceRefs == null ? {} : { evidenceRefs }),
      },
    };
  });
