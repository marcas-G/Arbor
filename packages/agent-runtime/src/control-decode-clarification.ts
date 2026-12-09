import type { ToolInvocation } from "@arbor/model-context";
import { Effect } from "effect";
import {
  hasOnlyControlFields,
  invalidControlArguments,
  nonEmptyString,
} from "./control-decode-shared.js";
import type {
  AskQuestionItem,
  AskQuestionOption,
  ControlToolDecodeError,
  ControlToolInvocation,
} from "./control-types.js";

const decodeAskQuestionOption = (
  toolName: string,
  raw: unknown,
): Effect.Effect<AskQuestionOption, ControlToolDecodeError> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalidControlArguments(toolName, "option must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (!hasOnlyControlFields(obj, ["label", "description", "recommended"])) {
    return invalidControlArguments(toolName, "option has unsupported fields");
  }
  if (!nonEmptyString(obj.label) || obj.label.length > 160) {
    return invalidControlArguments(
      toolName,
      "option.label must be 1..160 characters",
    );
  }
  if (
    obj.description !== undefined &&
    (typeof obj.description !== "string" || obj.description.length > 300)
  ) {
    return invalidControlArguments(
      toolName,
      "option.description must be a string <= 300 characters",
    );
  }
  if (obj.recommended !== undefined && typeof obj.recommended !== "boolean") {
    return invalidControlArguments(
      toolName,
      "option.recommended must be a boolean",
    );
  }
  return Effect.succeed({
    label: obj.label,
    ...(obj.description === undefined ? {} : { description: obj.description }),
    ...(obj.recommended === undefined ? {} : { recommended: obj.recommended }),
  });
};

const decodeAskQuestionItem = (
  toolName: string,
  raw: unknown,
): Effect.Effect<AskQuestionItem, ControlToolDecodeError> => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalidControlArguments(toolName, "question item must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (
    !hasOnlyControlFields(obj, ["id", "question", "multiSelect", "options"])
  ) {
    return invalidControlArguments(
      toolName,
      "question item has unsupported fields",
    );
  }
  if (!nonEmptyString(obj.id) || obj.id.length > 64) {
    return invalidControlArguments(
      toolName,
      "question.id must be 1..64 characters",
    );
  }
  if (!nonEmptyString(obj.question) || obj.question.length > 500) {
    return invalidControlArguments(
      toolName,
      "question.question must be 1..500 characters",
    );
  }
  if (obj.multiSelect !== undefined && typeof obj.multiSelect !== "boolean") {
    return invalidControlArguments(
      toolName,
      "question.multiSelect must be a boolean",
    );
  }
  if (
    !Array.isArray(obj.options) ||
    obj.options.length < 2 ||
    obj.options.length > 8
  ) {
    return invalidControlArguments(
      toolName,
      "question.options must contain 2..8 items",
    );
  }
  return Effect.all(
    obj.options.map((option) => decodeAskQuestionOption(toolName, option)),
  ).pipe(
    Effect.map((options) => ({
      id: obj.id as string,
      question: obj.question as string,
      ...(obj.multiSelect === undefined
        ? {}
        : { multiSelect: obj.multiSelect as boolean }),
      options,
    })),
  );
};

export const decodeAskQuestionControl = (
  invocation: ToolInvocation,
  object: Record<string, unknown>,
): Effect.Effect<ControlToolInvocation, ControlToolDecodeError> => {
  if (!hasOnlyControlFields(object, ["questions"])) {
    return invalidControlArguments(
      invocation.toolName,
      "ask_question accepts only questions",
    );
  }
  if (
    !Array.isArray(object.questions) ||
    object.questions.length < 1 ||
    object.questions.length > 4
  ) {
    return invalidControlArguments(
      invocation.toolName,
      "questions must be an array of 1..4 items",
    );
  }
  return Effect.all(
    object.questions.map((item) =>
      decodeAskQuestionItem(invocation.toolName, item),
    ),
  ).pipe(
    Effect.map((questions) => ({
      invocation,
      action: { _tag: "AskQuestion" as const, questions },
    })),
  );
};
