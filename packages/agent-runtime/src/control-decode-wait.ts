import type { W2WEscalationCategory } from "@arbor/domain";
import {
  DecisionId,
  DependencyId,
  parse,
  Revision,
  W2W_ESCALATION_CATEGORIES,
  WorkId,
  WorkspaceId,
} from "@arbor/domain";
import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import {
  hasOnlyControlFields,
  invalidControlArguments,
  nonEmptyString,
  parseControlField,
} from "./control-decode-shared.js";
import type {
  ControlToolDecodeError,
  ControlToolInvocation,
  ModelWaitSpec,
  ModelWakeCondition,
} from "./control-types.js";

const decodeWaitSpec = (
  invocation: ToolInvocation,
  value: unknown,
): Effect.Effect<ModelWaitSpec, ControlToolDecodeError> => {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !hasOnlyControlFields(value as Record<string, unknown>, [
      "mode",
      "conditions",
    ])
  ) {
    return invalidControlArguments(
      invocation.toolName,
      "waitSpec must be a closed object",
    );
  }
  const spec = value as Record<string, unknown>;
  if (
    spec.mode !== "Any" ||
    !Array.isArray(spec.conditions) ||
    spec.conditions.length === 0
  ) {
    return invalidControlArguments(
      invocation.toolName,
      "waitSpec requires mode Any and at least one condition",
    );
  }
  const conditions: ModelWakeCondition[] = [];
  for (const candidate of spec.conditions) {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      return invalidControlArguments(
        invocation.toolName,
        "wake condition must be an object",
      );
    }
    const condition = candidate as Record<string, unknown>;
    switch (condition._tag) {
      case "DependencyChanged": {
        const dependencyId = parseControlField(
          invocation.toolName,
          parse(DependencyId),
          condition.dependencyId,
        );
        const observedRevision = parseControlField(
          invocation.toolName,
          parse(Revision),
          condition.observedRevision,
        );
        if (
          !hasOnlyControlFields(condition, [
            "_tag",
            "dependencyId",
            "observedRevision",
          ]) ||
          dependencyId === null ||
          observedRevision === null
        ) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid DependencyChanged condition",
          );
        }
        conditions.push({
          _tag: "DependencyChanged",
          dependencyId,
          observedRevision,
        });
        break;
      }
      case "DecisionChanged": {
        const decisionId = parseControlField(
          invocation.toolName,
          parse(DecisionId),
          condition.decisionId,
        );
        const observedRevision = parseControlField(
          invocation.toolName,
          parse(Revision),
          condition.observedRevision,
        );
        if (
          !hasOnlyControlFields(condition, [
            "_tag",
            "decisionId",
            "observedRevision",
          ]) ||
          decisionId === null ||
          observedRevision === null
        ) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid DecisionChanged condition",
          );
        }
        conditions.push({
          _tag: "DecisionChanged",
          decisionId,
          observedRevision,
        });
        break;
      }
      case "VerificationChanged": {
        const workId = parseControlField(
          invocation.toolName,
          parse(WorkId),
          condition.workId,
        );
        const targetWorkRevision = parseControlField(
          invocation.toolName,
          parse(Revision),
          condition.targetWorkRevision,
        );
        if (
          !hasOnlyControlFields(condition, [
            "_tag",
            "workId",
            "targetWorkRevision",
          ]) ||
          workId === null ||
          targetWorkRevision === null
        ) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid VerificationChanged condition",
          );
        }
        conditions.push({
          _tag: "VerificationChanged",
          workId,
          targetWorkRevision,
        });
        break;
      }
      case "InboxAdvanced": {
        const workspaceId = parseControlField(
          invocation.toolName,
          parse(WorkspaceId),
          condition.workspaceId,
        );
        const hasObservedSequence = condition.observedSequence !== undefined;
        if (
          !hasOnlyControlFields(condition, [
            "_tag",
            "workspaceId",
            "observedSequence",
          ]) ||
          workspaceId === null ||
          (hasObservedSequence &&
            (!Number.isInteger(condition.observedSequence) ||
              (condition.observedSequence as number) < 0))
        ) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid InboxAdvanced condition",
          );
        }
        conditions.push({
          _tag: "InboxAdvanced",
          workspaceId,
          ...(hasObservedSequence
            ? { observedSequence: condition.observedSequence as number }
            : {}),
        });
        break;
      }
      case "EnvironmentChanged":
        if (
          !hasOnlyControlFields(condition, [
            "_tag",
            "environmentRef",
            "observedRevision",
          ]) ||
          !nonEmptyString(condition.environmentRef) ||
          !nonEmptyString(condition.observedRevision)
        ) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid EnvironmentChanged condition",
          );
        }
        conditions.push({
          _tag: "EnvironmentChanged",
          environmentRef: condition.environmentRef,
          observedRevision: condition.observedRevision,
        });
        break;
      case "TimeReached":
        if (
          !hasOnlyControlFields(condition, ["_tag", "instant"]) ||
          !nonEmptyString(condition.instant) ||
          Number.isNaN(Date.parse(condition.instant))
        ) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid TimeReached condition",
          );
        }
        conditions.push({ _tag: "TimeReached", instant: condition.instant });
        break;
      case "Manual":
        if (!hasOnlyControlFields(condition, ["_tag"])) {
          return invalidControlArguments(
            invocation.toolName,
            "invalid Manual condition",
          );
        }
        conditions.push({ _tag: "Manual" });
        break;
      default:
        return invalidControlArguments(
          invocation.toolName,
          "unknown wake condition",
        );
    }
  }
  return Effect.succeed({ mode: "Any", conditions });
};

export const decodeWaitControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> =>
  Effect.gen(function* () {
    const disposition = object.disposition;
    if (disposition === "Blocked") {
      const allowedFields = [
        "disposition",
        "request",
        "blockerCategory",
        "triedSummary",
      ];
      const keys = Object.keys(object);
      const isCognitive =
        typeof object.blockerCategory === "string" &&
        (W2W_ESCALATION_CATEGORIES as ReadonlyArray<string>).includes(
          object.blockerCategory,
        );
      const validCategory =
        object.blockerCategory === undefined ||
        object.blockerCategory === "AuthorityBlocked" ||
        isCognitive;
      const validTriedSummary =
        object.triedSummary === undefined
          ? !isCognitive
          : typeof object.triedSummary === "string" &&
            object.triedSummary.trim().length > 0 &&
            object.triedSummary.length <= 2000;
      if (
        keys.some((key) => !allowedFields.includes(key)) ||
        typeof object.request !== "string" ||
        object.request.trim().length === 0 ||
        object.request.length > 2000 ||
        !validCategory ||
        !validTriedSummary
      ) {
        return yield* invalidControlArguments(
          invocation.toolName,
          "Blocked Wait requires a bounded non-empty request (and non-empty triedSummary for cognitive escalation categories) and no model-authored wake condition",
        );
      }
      return {
        invocation,
        action: {
          _tag: "Wait",
          disposition: "Blocked",
          request: object.request,
          ...(object.blockerCategory === undefined
            ? {}
            : {
                blockerCategory: object.blockerCategory as
                  | "AuthorityBlocked"
                  | W2WEscalationCategory,
              }),
          ...(typeof object.triedSummary === "string"
            ? { triedSummary: object.triedSummary }
            : {}),
        },
      };
    }
    if (
      (disposition !== undefined && disposition !== "Yielded") ||
      !hasOnlyControlFields(object, ["disposition", "reason", "waitSpec"]) ||
      typeof object.reason !== "string" ||
      object.reason.length === 0 ||
      typeof object.waitSpec !== "object" ||
      object.waitSpec === null ||
      Array.isArray(object.waitSpec)
    ) {
      return yield* invalidControlArguments(
        invocation.toolName,
        "invalid Wait arguments",
      );
    }
    const waitSpec = yield* decodeWaitSpec(invocation, object.waitSpec);
    return {
      invocation,
      action: {
        _tag: "Wait",
        disposition: "Yielded",
        reason: object.reason,
        waitSpec,
      },
    };
  });
