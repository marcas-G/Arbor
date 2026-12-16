import { Card } from "../../components/Card.js";
import { formatMessage, useI18n } from "../../i18n/I18nProvider.js";
import { zhCNMessages } from "../../i18n/locales/zh-CN/index.js";
import type { TranslateFn } from "../../i18n/types.js";
import { cn } from "../../lib/utils.js";
import type { CommandReceiptView } from "../submitCommand.js";
import { useCommandSubmission } from "../useCommandSubmission.js";
import { ApprovalDecisionActions } from "./ApprovalDecisionActions.js";
import { FormFeedback } from "./FormFeedback.js";

function assignmentSummary(summary: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(summary);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return null;
    const record = value as Record<string, unknown>;
    return record.action === "AssignWork" &&
      typeof record.objective === "string"
      ? record
      : null;
  } catch {
    return null;
  }
}

interface MergeChildApprovalPayload {
  readonly action: "MergeChild";
  readonly childWorkspaceId: string;
  readonly allowOutOfScope?: boolean | undefined;
}

function mergeChildSummary(summary: string): MergeChildApprovalPayload | null {
  try {
    const value: unknown = JSON.parse(summary);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return null;
    }
    const record = value as Record<string, unknown>;
    if (
      record.action === "MergeChild" &&
      typeof record.childWorkspaceId === "string" &&
      record.childWorkspaceId.length > 0
    ) {
      return {
        action: "MergeChild",
        childWorkspaceId: record.childWorkspaceId,
        allowOutOfScope: record.allowOutOfScope === true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatControlApprovalDescription(
  summary: string,
  options?: {
    readonly locale?: string | undefined;
    readonly workspaceNames?: ReadonlyMap<string, string> | undefined;
  },
): string {
  const isEn = options?.locale === "en";
  const merge = mergeChildSummary(summary);
  if (merge !== null) {
    const childLabel =
      options?.workspaceNames?.get(merge.childWorkspaceId) ??
      merge.childWorkspaceId;
    if (isEn) {
      const scopeNote = merge.allowOutOfScope
        ? "allowing out-of-scope file changes"
        : "enforcing declared write-scope boundaries";
      return `Merge isolated changes from child workspace "${childLabel}" into the parent workspace (${scopeNote}).`;
    }
    const scopeNote = merge.allowOutOfScope
      ? "允许包含范围外文件改动"
      : "严格校验写入范围边界";
    return `将子工作区“${childLabel}”的隔离改动合并到当前工作区（${scopeNote}）。`;
  }
  const assignment = assignmentSummary(summary);
  if (assignment !== null) {
    const why =
      typeof assignment.why === "string" && assignment.why.trim().length > 0
        ? assignment.why.trim()
        : null;
    return why ?? String(assignment.objective);
  }
  return summary;
}

export function approvalTitle(
  summary: string,
  translate?: TranslateFn,
  options?: {
    readonly locale?: string | undefined;
    readonly workspaceNames?: ReadonlyMap<string, string> | undefined;
  },
): string {
  const merge = mergeChildSummary(summary);
  if (merge !== null) {
    const childLabel = options?.workspaceNames?.get(merge.childWorkspaceId);
    const isEn = options?.locale === "en";
    if (isEn) {
      return childLabel
        ? `Merge Child Workspace · ${childLabel}`
        : "Merge Child Workspace";
    }
    return childLabel ? `合并子工作区改动 · ${childLabel}` : "合并子工作区改动";
  }
  const assignment = assignmentSummary(summary);
  if (assignment === null) return summary;
  const t: TranslateFn =
    translate ?? ((key, params) => formatMessage(zhCNMessages, key, params));
  return t("governance.forms.controlAssignTitle", {
    objective: assignment.objective as string,
  });
}

function ApprovalSummary({
  summary,
  workspaceId,
  workspaceNames,
}: {
  readonly summary: string;
  readonly workspaceId?: string | undefined;
  readonly workspaceNames?: ReadonlyMap<string, string> | undefined;
}) {
  const { locale, t } = useI18n();
  const merge = mergeChildSummary(summary);
  if (merge !== null) {
    return (
      <p className="m-0 text-small leading-relaxed text-foreground">
        {formatControlApprovalDescription(summary, { locale, workspaceNames })}
      </p>
    );
  }
  const assignment = assignmentSummary(summary);
  if (assignment === null) return <p>{summary}</p>;
  const target = assignment.targetWorkspaceId;
  const targetName =
    typeof target === "string"
      ? workspaceNames?.get(target === "current" ? (workspaceId ?? "") : target)
      : undefined;
  const mission = assignment.verificationMission;
  const missionRecord =
    typeof mission === "object" && mission !== null && !Array.isArray(mission)
      ? (mission as Record<string, unknown>)
      : null;
  const fields = [
    [t("governance.forms.controlObjective"), assignment.objective],
    [t("governance.forms.controlReason"), assignment.why],
    [t("governance.forms.controlConstraints"), assignment.constraints],
    [t("governance.forms.controlCriteria"), assignment.completionExpectation],
  ] as const;
  return (
    <>
      <p>
        {t("governance.forms.controlTarget")}
        {targetName ?? t("governance.forms.controlTargetUnknown")}
      </p>
      <dl>
        {fields
          .filter(([, value]) => value !== undefined && value !== null)
          .map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {Array.isArray(value) &&
                value.every((entry) => typeof entry === "string") ? (
                  value.length === 0 ? (
                    t("governance.common.none")
                  ) : (
                    <ul className="pl-5 list-disc">
                      {value.map((entry) => (
                        <li key={entry}>{entry}</li>
                      ))}
                    </ul>
                  )
                ) : typeof value === "string" ? (
                  value
                ) : (
                  JSON.stringify(value)
                )}
              </dd>
            </div>
          ))}
      </dl>
      {missionRecord !== null && typeof missionRecord.goal === "string" ? (
        <section aria-label={t("governance.forms.controlVerification")}>
          <h3>{t("governance.forms.controlVerification")}</h3>
          <p>{missionRecord.goal}</p>
          {Array.isArray(missionRecord.criteria) ? (
            <ul className="pl-5 list-disc">
              {missionRecord.criteria.map((criterion: unknown) => {
                if (
                  typeof criterion !== "object" ||
                  criterion === null ||
                  !("requirement" in criterion) ||
                  typeof criterion.requirement !== "string"
                )
                  return null;
                return (
                  <li
                    key={
                      "criterionId" in criterion &&
                      typeof criterion.criterionId === "string"
                        ? criterion.criterionId
                        : criterion.requirement
                    }
                  >
                    {criterion.requirement}
                    {"required" in criterion && criterion.required === true
                      ? t("governance.forms.controlRequiredMark")
                      : ""}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {Array.isArray(missionRecord.riskRequirements) &&
          missionRecord.riskRequirements.every(
            (risk) => typeof risk === "string",
          ) &&
          missionRecord.riskRequirements.length > 0 ? (
            <>
              <p>{t("governance.forms.controlRisk")}</p>
              <ul className="pl-5 list-disc">
                {missionRecord.riskRequirements.map((risk: string) => (
                  <li key={risk}>{risk}</li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : mission == null ? null : (
        <p>
          {t("governance.forms.controlVerification")}：{JSON.stringify(mission)}
        </p>
      )}
      <details>
        <summary>{t("governance.forms.controlFullDetails")}</summary>
        <pre>{summary}</pre>
      </details>
    </>
  );
}

export function ResolveControlApprovalForm({
  actor,
  projectId,
  approvalId,
  approvalRevision,
  summary,
  workspaceId,
  workspaceNames,
  token,
  onSubmitted,
  onAbandonRefetch,
}: {
  readonly actor: string;
  readonly projectId: string;
  readonly approvalId: string;
  readonly approvalRevision: number;
  readonly summary: string;
  readonly workspaceId?: string | undefined;
  readonly workspaceNames?: ReadonlyMap<string, string> | undefined;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onAbandonRefetch?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { state, isLocked, submit, retryPending, abandonAndUnlock } =
    useCommandSubmission({
      actor,
      token,
      onSubmitted,
      onAbandonRefetch,
    });
  const submitDecision = (
    decision: "Approve" | "Reject",
    reason: string | null,
  ): void => {
    void submit("ResolveControlApproval", projectId, {
      approvalId,
      expectedRevision: approvalRevision,
      decision,
      reason,
    });
  };
  return (
    <Card title={t("governance.forms.controlTitle")}>
      <div className={cn("arbor-command-form", "flex flex-col gap-ui-3")}>
        <ApprovalSummary
          summary={summary}
          workspaceId={workspaceId}
          workspaceNames={workspaceNames}
        />
        <ApprovalDecisionActions
          isLocked={isLocked}
          onApprove={() => submitDecision("Approve", null)}
          onRedoWithCorrection={(correction) =>
            submitDecision("Reject", correction)
          }
          onDirectReject={() => submitDecision("Reject", null)}
        />
        <FormFeedback
          state={state}
          onRetry={() => void retryPending()}
          onAbandon={() => abandonAndUnlock(onAbandonRefetch)}
        />
      </div>
    </Card>
  );
}
