import type { DomainApprovalInboxTarget, Problem } from "@arbor/api-contracts";
import { useRef, useState } from "react";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { submitCommand } from "../commands/submitCommand.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { MonoText } from "../components/MonoText.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { CommandInlineError } from "../problems/CommandInlineError.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import { TimeText } from "../views/shared.js";

export interface PendingDomainApprovalItem {
  readonly kind: "domain";
  readonly entryKey: string;
  readonly summary: string;
  readonly target: DomainApprovalInboxTarget;
}

type RememberDuration = "forever" | "1h" | "8h" | "24h";

const DURATION_MS: Record<Exclude<RememberDuration, "forever">, number> = {
  "1h": 3_600_000,
  "8h": 8 * 3_600_000,
  "24h": 24 * 3_600_000,
};

const computeRememberExpiresAt = (duration: RememberDuration): string | null =>
  duration === "forever"
    ? null
    : new Date(Date.now() + DURATION_MS[duration]).toISOString();

export function DomainApprovalItemCard({
  item,
  projectId,
  actor,
  token,
  onUnauthenticated,
  onSettled,
}: {
  readonly item: PendingDomainApprovalItem;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onSettled: () => void;
}) {
  const { t } = useI18n();
  const [duration, setDuration] = useState<RememberDuration>("forever");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string | null>(null);

  const pendingCommandRef = useRef<{
    readonly decision:
      | "ApproveOnce"
      | "ApproveAndRemember"
      | "RejectWithFeedback";
    readonly commandId: string;
    readonly reason: string | null;
    readonly rememberExpiresAt: string | null;
  } | null>(null);

  const expired = Date.parse(item.target.expiresAt) <= Date.now();
  const initiatorLabel =
    item.target.initiator === "fetch"
      ? t("governance.forms.domainInitiatorFetch")
      : t("governance.forms.domainInitiatorProxy");

  const runDecision = async (
    decision: "ApproveOnce" | "ApproveAndRemember" | "RejectWithFeedback",
    reasonInput?: string,
  ) => {
    setSubmitting(true);
    setProblem(null);
    setRejectionCode(null);
    setRejectionReason(null);

    const trimmedReason = reasonInput?.trim() ?? "";
    const reason = trimmedReason.length > 0 ? trimmedReason : null;
    const rememberExpiresAt =
      decision === "ApproveAndRemember"
        ? computeRememberExpiresAt(duration)
        : null;

    if (
      pendingCommandRef.current === null ||
      pendingCommandRef.current.decision !== decision
    ) {
      pendingCommandRef.current = {
        decision,
        commandId: newCommandId(),
        reason,
        rememberExpiresAt,
      };
    }

    const active = pendingCommandRef.current;
    const envelope = buildEnvelope({
      commandType: "ResolveApproval",
      commandId: active.commandId,
      projectId,
      actor,
      payload: {
        approvalId: item.target.approvalId,
        expectedRevision: item.target.revision,
        decision: active.decision,
        reason: active.reason,
        ...(active.decision === "ApproveAndRemember"
          ? {
              rememberPatternMode: "Exact" as const,
              rememberExpiresAt: active.rememberExpiresAt,
            }
          : {}),
      },
    });

    const res = await submitCommand(envelope, token);
    setSubmitting(false);

    if (!res.ok) {
      if (res.problem.category === "unauthenticated") {
        pendingCommandRef.current = null;
        onUnauthenticated?.(res.problem);
        return;
      }
      if (res.problem.retryDisposition !== "retryable") {
        pendingCommandRef.current = null;
      }
      setProblem(res.problem);
      return;
    }

    pendingCommandRef.current = null;
    if (res.body.resolution !== "Committed") {
      setRejectionCode(res.body.rejection ?? "TerminalRejected");
      setRejectionReason(res.body.rejectionReason ?? null);
      return;
    }

    setRejectOpen(false);
    setFeedback("");
    onSettled();
  };

  return (
    <section
      aria-label={t("governance.forms.domainTitle")}
      className="my-1.5 flex flex-col gap-2 rounded-lg border border-solid border-attention/35 bg-card p-3 shadow-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="attention">{t("governance.forms.domainTitle")}</Badge>
          <strong className="font-sans text-small font-semibold text-foreground">
            <MonoText>
              {item.target.targetDomain}:{item.target.port}
            </MonoText>
          </strong>
        </div>
        <span className="text-caption text-muted-foreground">
          <TimeText iso={item.target.expiresAt} />
        </span>
      </header>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-caption">
        <dt className="text-muted-foreground">
          {t("governance.forms.domainTargetLabel")}
        </dt>
        <dd className="text-foreground">
          <MonoText>{item.target.targetDomain}</MonoText>
        </dd>
        <dt className="text-muted-foreground">
          {t("governance.forms.domainInitiatorLabel")}
        </dt>
        <dd className="text-foreground">{initiatorLabel}</dd>
      </dl>

      {expired ? (
        <p className="text-caption text-destructive" role="status">
          {t("governance.forms.domainExpired")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-caption text-muted-foreground">
              <span>{t("governance.forms.domainRememberDuration")}</span>
              <select
                aria-label={t("governance.forms.domainRememberDuration")}
                className="rounded-md border border-solid border-border bg-card px-2 py-1 text-caption text-foreground"
                value={duration}
                disabled={submitting}
                onChange={(event) =>
                  setDuration(event.target.value as RememberDuration)
                }
              >
                <option value="forever">
                  {t("governance.common.durationForever")}
                </option>
                <option value="1h">{t("governance.common.duration1h")}</option>
                <option value="8h">{t("governance.common.duration8h")}</option>
                <option value="24h">
                  {t("governance.common.duration24h")}
                </option>
              </select>
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                disabled={submitting}
                onClick={() => void runDecision("ApproveOnce")}
              >
                {t("governance.forms.domainApproveOnce")}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={submitting}
                onClick={() => void runDecision("ApproveAndRemember")}
              >
                {t("governance.forms.domainApproveRemember")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={submitting}
                onClick={() => setRejectOpen((open) => !open)}
              >
                {t("governance.forms.domainReject")}
              </Button>
            </div>
          </div>

          {rejectOpen ? (
            <div className="flex flex-col gap-2 rounded-md border border-solid border-border bg-card p-3">
              <Field
                control="input"
                label={t("governance.common.optionalReason")}
                value={feedback}
                disabled={submitting}
                onChange={setFeedback}
              />
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="danger"
                  disabled={submitting}
                  onClick={() =>
                    void runDecision("RejectWithFeedback", feedback)
                  }
                >
                  {t("governance.forms.approvalDirectReject")}
                </Button>
                <Button
                  type="button"
                  variant="quiet"
                  disabled={submitting}
                  onClick={() => {
                    setRejectOpen(false);
                    setFeedback("");
                  }}
                >
                  {t("governance.common.cancel")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {problem !== null ? <ProblemCard problem={problem} /> : null}
      {rejectionCode !== null ? (
        <CommandInlineError
          rejection={rejectionCode}
          rejectionReason={rejectionReason}
        />
      ) : null}
    </section>
  );
}
