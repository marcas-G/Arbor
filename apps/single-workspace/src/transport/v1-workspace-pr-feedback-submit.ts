import type { GitHubPullRequestFeedbackDto } from "@arbor/api-contracts";
import {
  newUuid7,
  type SubmitHumanMessagePayload,
  type SubmitHumanMessageResult,
  semanticRequestFingerprint,
} from "@arbor/application";
import {
  Actor,
  CommandId,
  Principal,
  ProjectId,
  parse,
  WorkspaceId,
} from "@arbor/domain";
import { Effect } from "effect";
import { LOCAL_PRINCIPAL } from "./auth.js";
import type { V1TransportConfig } from "./v1-transport-common.js";

export const formatPullRequestFeedbackPrompt = (
  feedback: GitHubPullRequestFeedbackDto,
  ownerRepo: { readonly owner: string; readonly repo: string },
  selectedCommentIds?: ReadonlyArray<number>,
  note?: string,
): string => {
  const selectedSet =
    selectedCommentIds !== undefined && selectedCommentIds.length > 0
      ? new Set(selectedCommentIds)
      : undefined;
  const relevantComments =
    selectedSet !== undefined
      ? feedback.comments.filter((c) => selectedSet.has(c.id))
      : feedback.comments;
  const failedChecks = feedback.checks.checks.filter(
    (c) =>
      c.conclusion !== null &&
      c.conclusion !== "success" &&
      c.conclusion !== "neutral" &&
      c.conclusion !== "skipped",
  );

  const lines: string[] = [
    `Please address GitHub Pull Request #${feedback.pullNumber} feedback for ${ownerRepo.owner}/${ownerRepo.repo}.`,
  ];
  if (note !== undefined && note.trim().length > 0) {
    lines.push("", `Additional instructions: ${note.trim()}`);
  }
  if (failedChecks.length > 0) {
    lines.push("", "Failing CI checks:");
    for (const check of failedChecks) {
      lines.push(
        `- ${check.name}: ${check.conclusion ?? check.status}${check.detailsUrl ? ` (${check.detailsUrl})` : ""}`,
      );
    }
  }
  if (relevantComments.length > 0) {
    lines.push("", "Review comments to resolve:");
    for (const comment of relevantComments) {
      const location =
        comment.path !== undefined
          ? ` [${comment.path}${comment.line !== undefined ? `:${comment.line}` : ""}]`
          : "";
      const stateTag = comment.state ? ` (${comment.state})` : "";
      lines.push(
        `- @${comment.author}${stateTag}${location}: ${comment.body.trim()}`,
      );
    }
  }
  lines.push(
    "",
    "Apply the needed fixes cleanly, run the relevant verification checks, and summarize what was changed for each item.",
  );
  return lines.join("\n");
};

export const submitHumanMessageForPr = async (
  config: V1TransportConfig,
  projectIdRaw: string,
  workspaceIdRaw: string,
  principal: Principal,
  messageBody: string,
): Promise<
  | {
      readonly ok: true;
      readonly commandId: string;
      readonly messageId: string;
    }
  | { readonly ok: false; readonly detail: string }
> => {
  if (config.gateway === undefined) {
    return { ok: false, detail: "Command gateway is unavailable" };
  }
  const projectId = parse(ProjectId)(projectIdRaw);
  const targetWorkspaceId = parse(WorkspaceId)(workspaceIdRaw);
  const humanPrincipal = String(principal).startsWith("user:")
    ? principal
    : parse(Principal)(LOCAL_PRINCIPAL);
  const actor = parse(Actor)(String(humanPrincipal));
  const issuedAt = new Date().toISOString();
  const seed = `${workspaceIdRaw}:${issuedAt}:${Math.random()}`;
  const commandId = parse(CommandId)(`cmd_${newUuid7("pr-feedback", seed)}`);
  const messageId = `msg_${newUuid7("pr-feedback-msg", seed)}`;
  const payload: SubmitHumanMessagePayload = {
    messageId,
    targetWorkspaceId,
    bodyRef: messageBody,
  };
  const outcome = await Effect.runPromise(
    config.gateway
      .execute<SubmitHumanMessagePayload, SubmitHumanMessageResult>(
        {
          commandType: "SubmitHumanMessage",
          commandId,
          projectId,
          actor,
          issuedAt,
          payload,
        },
        { _tag: "External", principal: humanPrincipal },
        {
          _tag: "SubmitHumanMessageAuthority",
          principal: humanPrincipal,
          commandId,
          semanticRequestFingerprint: semanticRequestFingerprint({
            commandType: "SubmitHumanMessage",
            projectId,
            actor,
            schemaVersion: "1",
            payload,
          }),
          projectId,
          targetWorkspaceId,
          messageId,
        },
      )
      .pipe(Effect.result),
  );
  if (outcome._tag === "Failure") {
    return { ok: false, detail: String(outcome.failure) };
  }
  if (outcome.success.resolution._tag !== "Committed") {
    return {
      ok: false,
      detail: `Command rejected (${outcome.success.resolution._tag})`,
    };
  }
  await config.triggerVerifySpawn?.().catch(() => undefined);
  return { ok: true, commandId: String(commandId), messageId };
};
