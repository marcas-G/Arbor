import type {
  ExecutableApprovalInboxTarget,
  Problem,
} from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useMemo, useRef, useState } from "react";
import { useViewQuery } from "../api/useViewQuery.js";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import { approvalTitle } from "../commands/forms/ResolveControlApprovalForm.js";
import { submitCommand } from "../commands/submitCommand.js";
import { uuidv7 } from "../commands/uuid7.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { MonoText } from "../components/MonoText.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import {
  resolveEnumLabel,
  SIDE_EFFECT_SEMANTICS_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { CommandInlineError } from "../problems/CommandInlineError.js";
import { ProblemCard } from "../problems/ProblemCard.js";
import {
  type ControlApprovalTarget,
  type GovernanceTarget,
  parseControlApprovalEntryKey,
  parseExecutableApprovalEntry,
  parseGovernanceEntryKey,
} from "../queue/governance-target.js";
import { SessionContext } from "../session/SessionContext.js";
import { EnumBadge, TimeText } from "../views/shared.js";

export interface TransparentApprovalDetails {
  readonly command: string;
  readonly cwd: string | null;
  readonly targets: ReadonlyArray<string>;
  readonly maskedSecret: boolean;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[^\s"'`]+/gi, "$1***"],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-***"],
  [/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, "gh_***"],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, "github_pat_***"],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "AIza***"],
  [/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1$2:***@"],
  [
    /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY)[A-Z0-9_]*\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'&;]+)/gi,
    "$1***",
  ],
];

export function maskKnownSecrets(raw: string): string {
  let current = raw;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    current = current.replace(pattern, replacement);
  }
  return current;
}

export function extractTransparentApprovalDetails(
  target: ExecutableApprovalInboxTarget,
): TransparentApprovalDetails {
  const extraCommand: unknown = Reflect.get(target, "command");
  const extraCwd: unknown = Reflect.get(target, "cwd");
  const extraExternalTargets: unknown = Reflect.get(target, "externalTargets");
  let rawCommand =
    typeof extraCommand === "string" && extraCommand.length > 0
      ? extraCommand
      : null;
  let rawCwd =
    typeof extraCwd === "string" && extraCwd.length > 0 ? extraCwd : null;
  const collectedTargets = new Set<string>();

  for (const spaceId of target.targetResourceSpaceIds) {
    const normalized = spaceId.startsWith("network:")
      ? spaceId.slice("network:".length)
      : spaceId;
    if (normalized.length > 0) {
      collectedTargets.add(maskKnownSecrets(normalized));
    }
  }
  if (Array.isArray(extraExternalTargets)) {
    for (const entry of extraExternalTargets) {
      if (typeof entry === "string" && entry.length > 0) {
        collectedTargets.add(maskKnownSecrets(entry));
      }
    }
  }

  try {
    const parsed: unknown = JSON.parse(target.validatedArgumentsPreview);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const args = parsed as Record<string, unknown>;
      if (rawCommand === null) {
        const candidateCmd =
          args.command ?? args.cmd ?? args.script ?? args.path ?? args.url;
        if (typeof candidateCmd === "string" && candidateCmd.length > 0) {
          rawCommand = candidateCmd;
        } else if (Array.isArray(args.argv)) {
          rawCommand = args.argv.map(String).join(" ");
        }
      }
      if (rawCwd === null) {
        const candidateCwd = args.cwd ?? args.workdir ?? args.workingDirectory;
        if (typeof candidateCwd === "string" && candidateCwd.length > 0) {
          rawCwd = candidateCwd;
        }
      }
      for (const field of ["destination", "url", "endpoint", "host"]) {
        const val = args[field];
        if (typeof val === "string" && val.length > 0) {
          collectedTargets.add(maskKnownSecrets(val));
        }
      }
    }
  } catch {
    // Non-JSON preview strings are rendered directly after secret masking.
  }

  const unmaskedCommand = rawCommand ?? target.validatedArgumentsPreview;
  const maskedCommand = maskKnownSecrets(unmaskedCommand);
  const maskedCwd = rawCwd === null ? null : maskKnownSecrets(rawCwd);

  return {
    command: maskedCommand,
    cwd: maskedCwd,
    targets: [...collectedTargets],
    maskedSecret:
      maskedCommand !== unmaskedCommand ||
      (rawCwd !== null && maskedCwd !== rawCwd),
  };
}

type PendingApprovalItem =
  | {
      readonly kind: "executable";
      readonly entryKey: string;
      readonly summary: string;
      readonly target: ExecutableApprovalInboxTarget;
    }
  | {
      readonly kind: "control";
      readonly entryKey: string;
      readonly summary: string;
      readonly target: ControlApprovalTarget;
    }
  | {
      readonly kind: "decision";
      readonly entryKey: string;
      readonly summary: string;
      readonly target: GovernanceTarget;
    };

function formatProposalSummary(
  summary: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const match =
    /^formation proposal "(.+)" revision \d+ awaiting human decision$/.exec(
      summary,
    );
  return match?.[1] === undefined
    ? summary
    : t("views.queuePage.decisionSummaryFormat", { name: match[1] });
}

function ProposalDecisionItemCard({
  item,
  projectId,
  actor,
  token,
  onSettled,
}: {
  readonly item: Extract<PendingApprovalItem, { readonly kind: "decision" }>;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSettled: () => void;
}) {
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);
  const pendingStepRef = useRef<{
    readonly outcome: "Approve" | "Reject";
    readonly commandId: string;
  } | null>(null);

  const runDecision = async (outcome: "Approve" | "Reject"): Promise<void> => {
    if (submitting) return;
    const existing =
      pendingStepRef.current?.outcome === outcome
        ? pendingStepRef.current
        : null;
    const step = existing ?? { outcome, commandId: newCommandId() };
    pendingStepRef.current = step;
    setSubmitting(true);
    setProblem(null);
    setRejectionCode(null);

    const res = await submitCommand(
      buildEnvelope({
        commandType: "RecordDecision",
        commandId: step.commandId,
        projectId,
        actor,
        payload: {
          proposalId: item.target.proposalId,
          expectedProposalRevision: item.target.proposalRevision,
          outcome: { _tag: outcome },
        },
      }),
      token,
    );
    setSubmitting(false);
    if (!res.ok) {
      setProblem(res.problem);
      return;
    }
    if (res.body.resolution !== "Committed") {
      pendingStepRef.current = null;
      setRejectionCode(res.body.rejection ?? "TerminalRejected");
      return;
    }
    pendingStepRef.current = null;
    onSettled();
  };

  return (
    <section
      className="my-2 flex flex-col gap-2.5 rounded-lg border border-solid border-attention/40 bg-card px-3.5 py-3 shadow-card"
      data-testid="inline-proposal-decision-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge tone="attention">{t("studio.inlineProposalBadge")}</Badge>
          <span className="font-sans text-small font-medium text-foreground">
            {formatProposalSummary(item.summary, t)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="primary"
            disabled={submitting}
            className="min-h-7 h-7 px-3 py-0 text-caption"
            onClick={() => {
              void runDecision("Approve");
            }}
          >
            {t("studio.inlineProposalApprove")}
          </Button>
          <Button
            type="button"
            variant="quiet"
            disabled={submitting}
            className="min-h-7 h-7 px-2.5 py-0 text-caption text-danger"
            onClick={() => {
              void runDecision("Reject");
            }}
          >
            {t("studio.inlineProposalReject")}
          </Button>
        </div>
      </div>
      {rejectionCode === null ? null : (
        <CommandInlineError rejection={rejectionCode} />
      )}
      {problem === null ? null : (
        <ProblemCard
          problem={problem}
          onRetry={() => {
            const pending = pendingStepRef.current;
            if (pending !== null) {
              void runDecision(pending.outcome);
            }
          }}
        />
      )}
    </section>
  );
}

function ApprovalItemCard({
  item,
  projectId,
  workspaceId,
  actor,
  token,
  onSettled,
}: {
  readonly item: Exclude<PendingApprovalItem, { readonly kind: "decision" }>;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSettled: () => void;
}) {
  const { locale, t } = useI18n();
  const listSeparator = locale === "zh-CN" ? "、" : ", ";
  const [rejectOpen, setRejectOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);

  const pendingStepRef = useRef<{
    readonly mode: "once" | "always" | "reject";
    readonly grantId: string | null;
    readonly grantCommandId: string | null;
    readonly grantCommitted: boolean;
    readonly resolveCommandId: string;
    readonly feedbackReason: string | null;
  } | null>(null);

  const runAction = async (
    mode: "once" | "always" | "reject",
  ): Promise<void> => {
    if (submitting) return;
    const existing =
      pendingStepRef.current?.mode === mode ? pendingStepRef.current : null;
    const step = existing ?? {
      mode,
      grantId: mode === "always" ? `pgr_${uuidv7()}` : null,
      grantCommandId: mode === "always" ? newCommandId() : null,
      grantCommitted: false,
      resolveCommandId: newCommandId(),
      feedbackReason:
        mode === "reject" && feedback.trim().length > 0
          ? feedback.trim()
          : null,
    };
    pendingStepRef.current = step;
    setSubmitting(true);
    setProblem(null);
    setRejectionCode(null);

    if (
      step.mode === "always" &&
      !step.grantCommitted &&
      step.grantId !== null &&
      step.grantCommandId !== null
    ) {
      const capability =
        item.kind === "executable"
          ? (item.target.capabilities[0] ?? item.target.toolName)
          : "ResolveControlApproval";
      const grantRes = await submitCommand(
        buildEnvelope({
          commandType: "GrantPermission",
          commandId: step.grantCommandId,
          projectId,
          actor,
          payload: {
            permissionGrantId: step.grantId,
            issuer: actor,
            subject: { _tag: "WorkspaceAgent", workspaceId },
            capability,
            target: workspaceId,
            expiresAt: null,
          },
        }),
        token,
      );
      if (!grantRes.ok) {
        setSubmitting(false);
        setProblem(grantRes.problem);
        return;
      }
      if (grantRes.body.resolution !== "Committed") {
        pendingStepRef.current = null;
        setSubmitting(false);
        setRejectionCode(grantRes.body.rejection ?? "TerminalRejected");
        return;
      }
      pendingStepRef.current = { ...step, grantCommitted: true };
    }

    const resolveType =
      item.kind === "executable"
        ? "ResolveExecutableApproval"
        : "ResolveControlApproval";
    const approvalId = item.target.approvalId;
    const expectedRevision =
      item.kind === "executable"
        ? item.target.revision
        : item.target.approvalRevision;
    const decision = step.mode === "reject" ? "Reject" : "Approve";

    const resolvePayload =
      item.kind === "executable" && step.mode === "always"
        ? {
            approvalId,
            expectedRevision,
            decision,
            reason: step.feedbackReason,
            rememberForWorkspace: true,
          }
        : {
            approvalId,
            expectedRevision,
            decision,
            reason: step.feedbackReason,
          };

    const resolveRes = await submitCommand(
      buildEnvelope({
        commandType: resolveType,
        commandId: step.resolveCommandId,
        projectId,
        actor,
        payload: resolvePayload,
      }),
      token,
    );
    setSubmitting(false);
    if (!resolveRes.ok) {
      setProblem(resolveRes.problem);
      return;
    }
    pendingStepRef.current = null;
    if (resolveRes.body.resolution !== "Committed") {
      setRejectionCode(resolveRes.body.rejection ?? "TerminalRejected");
      return;
    }
    setRejectOpen(false);
    setFeedback("");
    onSettled();
  };

  const expired =
    item.kind === "executable" &&
    Date.parse(item.target.expiresAt) <= Date.now();
  const transparent =
    item.kind === "executable"
      ? extractTransparentApprovalDetails(item.target)
      : null;
  const sideEffectResolved =
    item.kind === "executable"
      ? resolveEnumLabel(
          SIDE_EFFECT_SEMANTICS_MAP,
          item.target.sideEffectSemantics,
          t,
        )
      : null;
  const locked = submitting || problem !== null;

  return (
    <section
      aria-label={
        item.kind === "executable"
          ? t("governance.permissionsSelfHeal.inlineApproval.execHeading")
          : t("governance.permissionsSelfHeal.inlineApproval.controlHeading")
      }
      className="my-2 flex flex-col gap-2.5 rounded-lg border border-solid border-attention/35 bg-card p-3.5 shadow-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="attention">
            {t("governance.permissionsSelfHeal.inlineApproval.badgePending")}
          </Badge>
          <strong className="font-sans text-small font-semibold text-foreground">
            {item.kind === "executable"
              ? `${t("governance.permissionsSelfHeal.inlineApproval.execHeading")} · ${item.target.toolName}`
              : approvalTitle(item.summary, t)}
          </strong>
        </div>
        {item.kind === "executable" ? (
          <TechnicalIdChip
            id={item.target.executionId}
            label={t("views.technicalId.execution")}
            details={[
              {
                label: t("views.technicalId.digest"),
                value: item.target.actionDigest,
              },
            ]}
          />
        ) : (
          <TechnicalIdChip
            id={item.target.approvalId}
            label={t("governance.forms.controlTitle")}
          />
        )}
      </header>

      {item.kind === "executable" && transparent !== null ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <span className="font-sans text-caption font-semibold text-muted-foreground">
              {t("governance.permissionsSelfHeal.inlineApproval.commandLabel")}
            </span>
            <pre className="m-0 overflow-x-auto rounded-md border border-solid border-border bg-card p-3 font-mono text-small whitespace-pre-wrap text-foreground">
              <code>{transparent.command}</code>
            </pre>
          </div>

          <dl className="m-0 grid grid-cols-2 gap-2 text-caption max-[48rem]:grid-cols-1 [&_dt]:font-semibold [&_dt]:text-muted-foreground [&_dd]:m-0 [&_dd]:text-foreground">
            {transparent.cwd === null ? null : (
              <div>
                <dt>
                  {t("governance.permissionsSelfHeal.inlineApproval.cwdLabel")}
                </dt>
                <dd>
                  <MonoText>{transparent.cwd}</MonoText>
                </dd>
              </div>
            )}
            {transparent.targets.length > 0 ? (
              <div>
                <dt>
                  {t(
                    "governance.permissionsSelfHeal.inlineApproval.targetsLabel",
                  )}
                </dt>
                <dd>
                  <MonoText>{transparent.targets.join(listSeparator)}</MonoText>
                </dd>
              </div>
            ) : null}
            <div>
              <dt>
                {t(
                  "governance.permissionsSelfHeal.inlineApproval.capabilitiesLabel",
                )}
              </dt>
              <dd>
                <MonoText>
                  {item.target.capabilities.join(listSeparator) ||
                    t("governance.common.none")}
                </MonoText>
              </dd>
            </div>
            <div>
              <dt>
                {t(
                  "governance.permissionsSelfHeal.inlineApproval.sideEffectLabel",
                )}
              </dt>
              <dd className="inline-flex items-center gap-2">
                {sideEffectResolved === null ? null : (
                  <EnumBadge
                    label={sideEffectResolved.label}
                    raw={sideEffectResolved.raw}
                    known={sideEffectResolved.known}
                    tone="muted"
                  />
                )}
                <span>·</span>
                <TimeText at={item.target.expiresAt} />
              </dd>
            </div>
          </dl>

          {transparent.maskedSecret ? (
            <p className="m-0 text-caption text-muted-foreground">
              {t(
                "governance.permissionsSelfHeal.inlineApproval.secretMaskedNote",
              )}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="m-0 text-small text-foreground">{item.summary}</p>
      )}

      {expired ? (
        <p className="m-0 text-small text-muted-foreground" role="status">
          {t("governance.permissionsSelfHeal.inlineApproval.expiredNotice")}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="primary"
              disabled={locked}
              onClick={() => {
                void runAction("once");
              }}
            >
              {t("governance.permissionsSelfHeal.inlineApproval.approveOnce")}
            </Button>
            <Button
              type="button"
              variant="quiet"
              disabled={locked}
              onClick={() => {
                void runAction("always");
              }}
            >
              {t(
                "governance.permissionsSelfHeal.inlineApproval.alwaysAllowWorkspace",
              )}
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={locked}
              onClick={() => setRejectOpen((prev) => !prev)}
            >
              {t(
                "governance.permissionsSelfHeal.inlineApproval.rejectWithFeedback",
              )}
            </Button>
          </div>

          {rejectOpen ? (
            <form
              className="flex flex-col gap-2 rounded-md border border-solid border-border bg-card p-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!locked) {
                  void runAction("reject");
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !locked) {
                  event.preventDefault();
                  setRejectOpen(false);
                  return;
                }
                if (
                  event.key === "Enter" &&
                  (event.ctrlKey || event.metaKey) &&
                  !locked
                ) {
                  event.preventDefault();
                  void runAction("reject");
                }
              }}
            >
              <Field
                control="textarea"
                label={t(
                  "governance.permissionsSelfHeal.inlineApproval.feedbackLabel",
                )}
                placeholder={t(
                  "governance.permissionsSelfHeal.inlineApproval.feedbackPlaceholder",
                )}
                disabled={locked}
                value={feedback}
                onChange={setFeedback}
              />
              <span className="text-caption text-muted-foreground">
                {t(
                  "governance.permissionsSelfHeal.inlineApproval.feedbackShortcutHint",
                )}
              </span>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="quiet"
                  disabled={locked}
                  onClick={() => {
                    setRejectOpen(false);
                  }}
                >
                  {t(
                    "governance.permissionsSelfHeal.inlineApproval.cancelReject",
                  )}
                </Button>
                <Button type="submit" variant="danger" disabled={locked}>
                  {t(
                    "governance.permissionsSelfHeal.inlineApproval.confirmReject",
                  )}
                </Button>
              </div>
            </form>
          ) : null}
        </>
      )}

      {rejectionCode === null ? null : (
        <CommandInlineError rejection={rejectionCode} />
      )}

      {problem === null ? null : (
        <ProblemCard
          problem={problem}
          onRetry={() => {
            const pending = pendingStepRef.current;
            if (pending !== null) {
              void runAction(pending.mode);
            }
          }}
        />
      )}
    </section>
  );
}

export function InlineApprovalCard({
  projectId,
  workspaceId,
  enabled = true,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly enabled?: boolean | undefined;
}) {
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const canQuery = enabled && session !== null && queryClient !== undefined;
  const inbox = useViewQuery(
    "inbox-view",
    canQuery ? { workspaceId: workspaceId as never } : null,
  );

  const pendingItems = useMemo<ReadonlyArray<PendingApprovalItem>>(() => {
    const rawEntries = inbox.data?.unconsumed;
    if (!Array.isArray(rawEntries)) {
      return [];
    }
    const out: PendingApprovalItem[] = [];
    for (const entry of rawEntries) {
      const execTarget = parseExecutableApprovalEntry(
        entry.entryKey,
        entry.kind,
        entry.target,
      );
      if (execTarget !== null) {
        out.push({
          kind: "executable",
          entryKey: entry.entryKey,
          summary: entry.summary,
          target: execTarget,
        });
        continue;
      }
      const ctrlTarget = parseControlApprovalEntryKey(
        entry.entryKey,
        entry.kind,
      );
      if (ctrlTarget !== null) {
        out.push({
          kind: "control",
          entryKey: entry.entryKey,
          summary: entry.summary,
          target: ctrlTarget,
        });
        continue;
      }
      const decisionTarget = parseGovernanceEntryKey(
        entry.entryKey,
        entry.kind,
      );
      if (decisionTarget !== null) {
        out.push({
          kind: "decision",
          entryKey: entry.entryKey,
          summary: entry.summary,
          target: decisionTarget,
        });
      }
    }
    return out;
  }, [inbox.data]);

  if (pendingItems.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      {pendingItems.map((item) =>
        item.kind === "decision" ? (
          <ProposalDecisionItemCard
            key={item.entryKey}
            item={item}
            projectId={projectId}
            actor={session?.actor ?? "user:local"}
            token={session?.token ?? undefined}
            onSettled={() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
            }}
          />
        ) : (
          <ApprovalItemCard
            key={item.entryKey}
            item={item}
            projectId={projectId}
            workspaceId={workspaceId}
            actor={session?.actor ?? "user:local"}
            token={session?.token ?? undefined}
            onSettled={() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
            }}
          />
        ),
      )}
    </div>
  );
}
