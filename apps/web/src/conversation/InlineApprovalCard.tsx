import type {
  ExecutableApprovalInboxTarget,
  Problem,
  ToolProposalDetails,
  TranscriptRes,
} from "@arbor/api-contracts";
import { type InfiniteData, QueryClientContext } from "@tanstack/react-query";
import { useContext, useMemo, useRef, useState } from "react";
import { useViewQuery } from "../api/useViewQuery.js";
import { buildEnvelope, newCommandId } from "../commands/envelope.js";
import {
  approvalTitle,
  formatControlApprovalDescription,
} from "../commands/forms/ResolveControlApprovalForm.js";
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
  parseControlApprovalEntryKey,
  parseDomainApprovalEntry,
  parseExecutableApprovalEntry,
  parseGovernanceEntryKey,
} from "../queue/governance-target.js";
import { SessionContext } from "../session/SessionContext.js";
import { EnumBadge, TimeText } from "../views/shared.js";

import {
  BatchProposalActionBar,
  type BatchProposalTarget,
} from "./BatchProposalActionBar.js";
import {
  DomainApprovalItemCard,
  type PendingDomainApprovalItem,
} from "./DomainApprovalItemCard.js";
import {
  extractTransparentApprovalDetails,
  maskKnownSecrets,
  type TransparentApprovalDetails,
} from "./inline-approval-details.js";
import {
  extractProposalNameFromSummary,
  type PendingProposalDecisionItem,
  ProposalDecisionItemCard,
} from "./ProposalDecisionItemCard.js";
import { resolveProposalDetailsFromTool } from "./ToolCallDetailView.js";
import { conversationTranscriptQueryKey } from "./useConversation.js";

export {
  extractTransparentApprovalDetails,
  maskKnownSecrets,
  type TransparentApprovalDetails,
};

const PERSISTENT_GRANTABLE_CAPABILITIES = new Set(["fs:write", "shell:exec"]);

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
  | PendingDomainApprovalItem
  | PendingProposalDecisionItem;

function ApprovalItemCard({
  item,
  projectId,
  workspaceId,
  workspaceNames,
  actor,
  token,
  onUnauthenticated,
  onSettled,
}: {
  readonly item: Exclude<
    PendingApprovalItem,
    { readonly kind: "decision" | "domain" }
  >;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workspaceNames?: ReadonlyMap<string, string> | undefined;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onUnauthenticated?: ((problem: Problem) => void) | undefined;
  readonly onSettled: () => void;
}) {
  const { locale, t } = useI18n();
  const listSeparator = locale === "zh-CN" ? "、" : ", ";
  const [rejectOpen, setRejectOpen] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [rejectionCode, setRejectionCode] = useState<string | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string | null>(null);

  const pendingStepRef = useRef<{
    readonly mode: "once" | "always" | "reject";
    readonly grantId: string | null;
    readonly grantCommandId: string | null;
    readonly grantCommitted: boolean;
    readonly resolveCommandId: string;
    readonly feedbackReason: string | null;
  } | null>(null);

  const persistentCapability =
    item.kind === "executable"
      ? item.target.capabilities.find((cap) =>
          PERSISTENT_GRANTABLE_CAPABILITIES.has(cap),
        )
      : undefined;
  const isMcpRememberable =
    item.kind === "executable" && item.target.toolName.startsWith("mcp__");
  const canRememberExecutable =
    persistentCapability !== undefined || isMcpRememberable;

  const runAction = async (
    mode: "once" | "always" | "reject",
  ): Promise<void> => {
    if (submitting) return;
    if (mode === "always" && !canRememberExecutable) return;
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
    setRejectionReason(null);

    if (
      step.mode === "always" &&
      !step.grantCommitted &&
      step.grantId !== null &&
      step.grantCommandId !== null &&
      persistentCapability !== undefined
    ) {
      const capability = persistentCapability;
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
        if (grantRes.problem.category === "unauthenticated") {
          pendingStepRef.current = null;
          onUnauthenticated?.(grantRes.problem);
          return;
        }
        if (grantRes.problem.retryDisposition !== "retryable") {
          pendingStepRef.current = null;
        }
        setProblem(grantRes.problem);
        return;
      }
      if (grantRes.body.resolution !== "Committed") {
        pendingStepRef.current = null;
        setSubmitting(false);
        setRejectionCode(grantRes.body.rejection ?? "TerminalRejected");
        setRejectionReason(grantRes.body.rejectionReason ?? null);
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
    const decision: "Approve" | "Reject" =
      step.mode === "reject" ? "Reject" : "Approve";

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
      if (resolveRes.problem.category === "unauthenticated") {
        pendingStepRef.current = null;
        onUnauthenticated?.(resolveRes.problem);
        return;
      }
      if (resolveRes.problem.retryDisposition !== "retryable") {
        pendingStepRef.current = null;
      }
      setProblem(resolveRes.problem);
      return;
    }
    pendingStepRef.current = null;
    if (resolveRes.body.resolution !== "Committed") {
      setRejectionCode(resolveRes.body.rejection ?? "TerminalRejected");
      setRejectionReason(resolveRes.body.rejectionReason ?? null);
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
  const locked = submitting;

  return (
    <section
      aria-label={
        item.kind === "executable"
          ? t("governance.permissionsSelfHeal.inlineApproval.execHeading")
          : t("governance.permissionsSelfHeal.inlineApproval.controlHeading")
      }
      className="my-1.5 flex flex-col gap-2 rounded-lg border border-solid border-attention/35 bg-card p-3 shadow-card"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-0 border-b border-solid border-border/60 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="attention">
            {t("governance.permissionsSelfHeal.inlineApproval.badgePending")}
          </Badge>
          <strong className="font-sans text-small font-semibold text-foreground">
            {item.kind === "executable"
              ? `${t("governance.permissionsSelfHeal.inlineApproval.execHeading")} · ${item.target.toolName}`
              : approvalTitle(item.summary, t, { locale, workspaceNames })}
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
            <pre className="arbor-thin-scroll m-0 max-h-32 overflow-x-auto overflow-y-auto rounded-md border border-solid border-border bg-card p-2.5 font-mono text-small break-words whitespace-pre-wrap text-foreground">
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
        <p className="m-0 text-small leading-relaxed text-foreground">
          {formatControlApprovalDescription(item.summary, {
            locale,
            workspaceNames,
          })}
        </p>
      )}

      {expired ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="m-0 text-small text-muted-foreground" role="status">
            {t("governance.permissionsSelfHeal.inlineApproval.expiredNotice")}
          </p>
          <Button
            type="button"
            variant="quiet"
            disabled={locked}
            onClick={() => {
              if (!locked) {
                void runAction("reject");
              }
            }}
          >
            {submitting
              ? t(
                  "governance.permissionsSelfHeal.inlineApproval.clearingExpired",
                )
              : t(
                  "governance.permissionsSelfHeal.inlineApproval.clearExpiredButton",
                )}
          </Button>
        </div>
      ) : rejectOpen ? (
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-caption text-muted-foreground">
              {t(
                "governance.permissionsSelfHeal.inlineApproval.feedbackShortcutHint",
              )}
            </span>
            <div className="flex flex-wrap items-center gap-2">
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
          </div>
        </form>
      ) : (
        <div className="sticky bottom-0 z-[1] -mx-3 -mb-3 flex flex-wrap items-center gap-2 rounded-b-lg border-0 border-t border-solid border-border/60 bg-card/95 px-3 py-2.5 backdrop-blur-xs">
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
          {canRememberExecutable ? (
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
          ) : null}
          <Button
            type="button"
            variant="danger"
            disabled={locked}
            onClick={() => setRejectOpen(true)}
          >
            {t(
              "governance.permissionsSelfHeal.inlineApproval.rejectWithFeedback",
            )}
          </Button>
        </div>
      )}

      {rejectionCode === null ? null : (
        <CommandInlineError
          rejection={rejectionCode}
          rejectionReason={rejectionReason}
        />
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
  proposalDetailsByKey,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly enabled?: boolean | undefined;
  readonly proposalDetailsByKey?:
    | ReadonlyMap<string, ToolProposalDetails>
    | undefined;
}) {
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const canQuery = enabled && session !== null && queryClient !== undefined;
  const inbox = useViewQuery(
    "inbox-view",
    canQuery ? { workspaceId: workspaceId as never } : null,
  );
  const tree = useViewQuery(
    "responsibility-tree",
    canQuery ? { projectId: projectId as never } : null,
  );
  const workspaceNames = useMemo(
    () =>
      new Map(
        (Array.isArray(tree.data?.nodes) ? tree.data.nodes : []).map(
          (node) => [node.workspaceId, node.name] as const,
        ),
      ),
    [tree.data],
  );

  const resolvedProposals = useMemo(() => {
    const map = new Map<string, ToolProposalDetails>(proposalDetailsByKey);
    const cachedTranscript = queryClient?.getQueryData<
      InfiniteData<TranscriptRes>
    >(conversationTranscriptQueryKey(workspaceId));
    for (const page of cachedTranscript?.pages ?? []) {
      for (const entry of page.entries) {
        if (entry.kind !== "AssistantConversationTurn" || !("trace" in entry)) {
          continue;
        }
        for (const tool of entry.trace?.toolCalls ?? []) {
          const details = resolveProposalDetailsFromTool(tool);
          if (details === undefined) continue;
          if (details.proposalId && !map.has(details.proposalId)) {
            map.set(details.proposalId, details);
          }
          if (
            details.workspaceName &&
            !map.has(`name:${details.workspaceName}`)
          ) {
            map.set(`name:${details.workspaceName}`, details);
          }
        }
      }
    }
    return map;
  }, [proposalDetailsByKey, queryClient, workspaceId]);

  const pendingItems = useMemo<ReadonlyArray<PendingApprovalItem>>(() => {
    const rawEntries = inbox.data?.unconsumed;
    if (!Array.isArray(rawEntries)) {
      return [];
    }
    const out: PendingApprovalItem[] = [];
    for (const entry of rawEntries) {
      const domainTarget = parseDomainApprovalEntry(
        entry.entryKey,
        entry.kind,
        entry.target,
      );
      if (domainTarget !== null) {
        out.push({
          kind: "domain",
          entryKey: entry.entryKey,
          summary: entry.summary,
          target: domainTarget,
        });
        continue;
      }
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

  const pendingProposalTargets = useMemo<ReadonlyArray<BatchProposalTarget>>(
    () =>
      pendingItems.flatMap((item) =>
        item.kind === "decision"
          ? [
              {
                id: item.entryKey,
                proposalId: item.target.proposalId,
                proposalRevision: item.target.proposalRevision,
                label:
                  resolvedProposals.get(item.target.proposalId)
                    ?.workspaceName ??
                  extractProposalNameFromSummary(item.summary) ??
                  item.target.proposalId,
              },
            ]
          : [],
      ),
    [pendingItems, resolvedProposals],
  );

  if (pendingItems.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      <BatchProposalActionBar
        proposals={pendingProposalTargets}
        projectId={projectId}
        workspaceId={workspaceId}
        actor={session?.actor ?? "user:local"}
        token={session?.token ?? undefined}
        onUnauthenticated={session?.reportUnauthenticated}
        onCompleted={() => {
          void queryClient?.invalidateQueries({
            queryKey: ["view", "inbox-view"],
          });
          void queryClient?.invalidateQueries({
            queryKey: ["view", "responsibility-tree"],
          });
          void queryClient?.invalidateQueries({
            queryKey: ["view", "attention"],
          });
          void queryClient?.invalidateQueries({
            queryKey: ["workspace-permission-mode"],
          });
        }}
      />
      {pendingItems.map((item) =>
        item.kind === "domain" ? (
          <DomainApprovalItemCard
            key={item.entryKey}
            item={item}
            projectId={projectId}
            actor={session?.actor ?? "user:local"}
            token={session?.token ?? undefined}
            onUnauthenticated={session?.reportUnauthenticated}
            onSettled={() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
              void queryClient?.invalidateQueries({
                queryKey: ["workspace-permission-mode"],
              });
            }}
          />
        ) : item.kind === "decision" ? (
          <ProposalDecisionItemCard
            key={item.entryKey}
            item={item}
            projectId={projectId}
            workspaceId={workspaceId}
            proposalDetails={
              resolvedProposals.get(item.target.proposalId) ??
              (() => {
                const name = extractProposalNameFromSummary(item.summary);
                return name !== null
                  ? resolvedProposals.get(`name:${name}`)
                  : undefined;
              })()
            }
            actor={session?.actor ?? "user:local"}
            token={session?.token ?? undefined}
            onUnauthenticated={session?.reportUnauthenticated}
            onSettled={() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
              void queryClient?.invalidateQueries({
                queryKey: ["workspace-permission-mode"],
              });
            }}
          />
        ) : (
          <ApprovalItemCard
            key={item.entryKey}
            item={item}
            projectId={projectId}
            workspaceId={workspaceId}
            workspaceNames={workspaceNames}
            actor={session?.actor ?? "user:local"}
            token={session?.token ?? undefined}
            onUnauthenticated={session?.reportUnauthenticated}
            onSettled={() => {
              void queryClient?.invalidateQueries({ queryKey: ["view"] });
              void queryClient?.invalidateQueries({
                queryKey: ["workspace-permission-mode"],
              });
            }}
          />
        ),
      )}
    </div>
  );
}
