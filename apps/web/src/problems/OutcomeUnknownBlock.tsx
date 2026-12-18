import type { AttentionRow } from "@arbor/api-contracts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useState } from "react";
import {
  acknowledgeProjectAttention,
  resolveOutcomeUnknownFallback,
} from "../api/attentionActions.js";
import { navigate, navigateToStudio } from "../api/router.js";
import { newCommandId } from "../commands/envelope.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { MonoText } from "../components/MonoText.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import { RadioOption } from "../components/ui/radio-group.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { SessionContext } from "../session/SessionContext.js";
import { SelfHealContainer } from "./SandboxMissingBlock.js";
import type {
  SelfHealingScenario,
  SelfHealingWorkBinding,
} from "./selfHealingScenarios.js";
import { useDirectCommandSubmit } from "./useDirectCommandSubmit.js";

type ReconcileChoice = "confirmed-done" | "abandon" | "rerun";
type OutcomeUnknownScenario = Extract<
  SelfHealingScenario,
  { readonly kind: "outcome-unknown" }
>;

export function OutcomeUnknownBlock({
  scenario,
  projectId,
  workspaceId,
  workBinding,
  attentionRow,
  onResolved,
  embedded,
}: {
  readonly scenario: OutcomeUnknownScenario;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly attentionRow?: AttentionRow | undefined;
  readonly onResolved?: (() => void) | undefined;
  readonly embedded: boolean;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);
  const [reconcileChoice, setReconcileChoice] =
    useState<ReconcileChoice>("confirmed-done");
  const [fallbackBusy, setFallbackBusy] = useState(false);
  const [fallbackError, setFallbackError] = useState<string | null>(null);

  const reconcileSubmission = useCommandSubmission({
    actor: session?.actor ?? "user:local",
    token: session?.token ?? undefined,
    onSubmitted: (receipt) => {
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
      if (receipt.resolution === "Committed") {
        onResolved?.();
      }
    },
  });

  const directResolve = useDirectCommandSubmit({
    token: session?.token,
    reportUnauthenticated: session?.reportUnauthenticated,
    onCommitted: () => {
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
      onResolved?.();
    },
  });

  const choices: ReadonlyArray<{
    readonly key: ReconcileChoice;
    readonly label: string;
    readonly desc: string;
    readonly guidance: string;
  }> = [
    {
      key: "confirmed-done",
      label: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceConfirmedDone",
      ),
      desc: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceConfirmedDoneDesc",
      ),
      guidance: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceConfirmedDoneGuidance",
      ),
    },
    {
      key: "abandon",
      label: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceAbandon",
      ),
      desc: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceAbandonDesc",
      ),
      guidance: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceAbandonGuidance",
      ),
    },
    {
      key: "rerun",
      label: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceRerun",
      ),
      desc: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceRerunDesc",
      ),
      guidance: t(
        "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceRerunGuidance",
      ),
    },
  ];
  const selectedOption =
    choices.find((c) => c.key === reconcileChoice) ?? choices[0];
  const canCanonical =
    scenario.executionId !== undefined &&
    scenario.actionId !== undefined &&
    workBinding !== undefined &&
    scenario.canUseCanonicalCommand !== false &&
    (scenario.workLifecycle === undefined || scenario.workLifecycle === "Open");
  const canFallback = !canCanonical && scenario.executionId !== undefined;
  const canLegacy =
    !canCanonical &&
    !canFallback &&
    (workBinding !== undefined || attentionRow !== undefined);
  const canReconcileInline = canCanonical || canFallback || canLegacy;
  const effectiveReconcileState = canCanonical
    ? directResolve.state
    : reconcileSubmission.state;
  const locked =
    fallbackBusy ||
    reconcileSubmission.isLocked ||
    directResolve.state.phase === "submitting" ||
    directResolve.state.phase === "retry-locked";

  const submitReconciliation = (): void => {
    if (selectedOption === undefined || locked) return;
    const disposition =
      reconcileChoice === "confirmed-done"
        ? "MarkCompleted"
        : reconcileChoice === "abandon"
          ? "Abandon"
          : "ReExecute";
    if (
      canCanonical &&
      workBinding !== undefined &&
      scenario.executionId !== undefined &&
      scenario.actionId !== undefined
    ) {
      void directResolve.submitEnvelope({
        commandType: "ResolveOutcomeUnknownAction",
        commandId: newCommandId(),
        projectId,
        actor: session?.actor ?? "user:local",
        issuedAt: new Date().toISOString(),
        payload: {
          workId: workBinding.workId,
          executionId: scenario.executionId,
          actionId: scenario.actionId,
          disposition,
          note: selectedOption.guidance,
        },
      });
      return;
    }
    if (canFallback && scenario.executionId !== undefined) {
      setFallbackBusy(true);
      setFallbackError(null);
      void resolveOutcomeUnknownFallback(
        projectId,
        {
          executionId: scenario.executionId,
          ...(scenario.actionId !== undefined
            ? { actionId: scenario.actionId }
            : {}),
          disposition,
          note: selectedOption.guidance,
        },
        session?.token,
      )
        .then((res) => {
          if (res.ok) {
            void queryClient?.invalidateQueries({ queryKey: ["view"] });
            onResolved?.();
          } else {
            setFallbackError(
              res.message ?? t("views.attentionPage.actionFailed"),
            );
          }
        })
        .catch(() => {
          setFallbackError(t("views.attentionPage.actionFailed"));
        })
        .finally(() => {
          setFallbackBusy(false);
        });
      return;
    }
    if (reconcileChoice === "abandon" && workBinding !== undefined) {
      void reconcileSubmission.submit("CancelWork", projectId, {
        workId: workBinding.workId,
        workspaceId,
        expectedWorkRevision: workBinding.expectedWorkRevision,
        reason: selectedOption.guidance,
        provenance: { source: "HumanInput" },
      });
      return;
    }
    if (reconcileChoice === "rerun" && workBinding !== undefined) {
      void reconcileSubmission.submit("RetryWorkExecution", projectId, {
        workId: workBinding.workId,
        workspaceId,
        expectedWorkRevision: workBinding.expectedWorkRevision,
        reason: selectedOption.guidance,
      });
      return;
    }
    if (attentionRow !== undefined) {
      setFallbackBusy(true);
      setFallbackError(null);
      void acknowledgeProjectAttention(
        projectId,
        {
          dedupKey: attentionRow.dedupKey,
          occurredAt: attentionRow.occurredAt,
          workspaceId: attentionRow.targetWorkspaceId,
        },
        session?.token,
      )
        .then((res) => {
          if (res.ok) {
            void queryClient?.invalidateQueries({ queryKey: ["view"] });
            onResolved?.();
          } else {
            setFallbackError(
              res.message ?? t("views.attentionPage.acknowledgeFailed"),
            );
          }
        })
        .catch(() => {
          setFallbackError(t("views.attentionPage.acknowledgeFailed"));
        })
        .finally(() => {
          setFallbackBusy(false);
        });
      return;
    }
    if (workBinding !== undefined) {
      void reconcileSubmission.submit("RetryWorkExecution", projectId, {
        workId: workBinding.workId,
        workspaceId,
        expectedWorkRevision: workBinding.expectedWorkRevision,
        reason: selectedOption.guidance,
      });
    }
  };

  return (
    <SelfHealContainer
      embedded={embedded}
      title={t("governance.permissionsSelfHeal.selfHeal.outcomeUnknown.title")}
      actions={
        <Badge tone="danger">
          {t("governance.permissionsSelfHeal.selfHeal.outcomeUnknown.badge")}
        </Badge>
      }
    >
      <div className="flex flex-col gap-3">
        {scenario.executionId === undefined ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <TechnicalIdChip
              id={scenario.executionId}
              label={t("views.technicalId.execution")}
            />
          </div>
        )}
        <p className="m-0 text-small leading-relaxed text-muted-foreground">
          {t(
            "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.description",
          )}
        </p>
        {canFallback ? (
          <p className="m-0 text-caption leading-relaxed text-muted-foreground">
            {t(
              "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.fallbackNote",
            )}
          </p>
        ) : null}
        {scenario.actionSummary === undefined ? null : (
          <div className="flex flex-col gap-1 rounded-sm bg-surface-subtle/60 px-3 py-2.5">
            <span className="text-caption font-semibold text-muted-foreground">
              {t(
                "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.actionSummaryLabel",
              )}
            </span>
            <MonoText>{scenario.actionSummary}</MonoText>
          </div>
        )}

        {canReconcileInline ? (
          <>
            <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
              <legend className="mb-1 text-caption font-semibold text-muted-foreground">
                {t(
                  "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.choiceLegend",
                )}
              </legend>
              {choices.map((choice) => (
                <RadioOption<ReconcileChoice>
                  key={choice.key}
                  name={`arbor-reconcile-${workspaceId}-${scenario.executionId ?? "legacy"}`}
                  value={choice.key}
                  checked={choice.key === reconcileChoice}
                  disabled={locked}
                  label={choice.label}
                  description={choice.desc}
                  onSelect={setReconcileChoice}
                />
              ))}
            </fieldset>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                disabled={locked}
                onClick={submitReconciliation}
              >
                {t(
                  "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.submitReconciliation",
                )}
              </Button>
              {workBinding === undefined &&
              scenario.targetWorkId !== undefined ? (
                <Button
                  type="button"
                  variant="quiet"
                  onClick={() => {
                    navigate({
                      name: "work",
                      projectId,
                      workspaceId,
                      workId: scenario.targetWorkId as string,
                    });
                  }}
                >
                  {t(
                    "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.openWorkToReconcile",
                  )}
                </Button>
              ) : null}
            </div>
            {fallbackError !== null ? (
              <p role="alert" className="m-0 text-caption text-danger">
                {fallbackError}
              </p>
            ) : null}
            <FormFeedback
              state={effectiveReconcileState}
              onRetry={() => {
                if (canCanonical) {
                  directResolve.retryPending();
                  return;
                }
                void reconcileSubmission.retryPending();
              }}
              onAbandon={() => {
                if (canCanonical) {
                  directResolve.abandon();
                  void queryClient?.invalidateQueries({ queryKey: ["view"] });
                  return;
                }
                reconcileSubmission.abandonAndUnlock(() => {
                  void queryClient?.invalidateQueries({ queryKey: ["view"] });
                });
              }}
            />
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                if (scenario.targetWorkId !== undefined) {
                  navigate({
                    name: "work",
                    projectId,
                    workspaceId,
                    workId: scenario.targetWorkId,
                  });
                  return;
                }
                navigateToStudio(projectId, {
                  stream: workspaceId,
                  inspect: workspaceId,
                  inspector: true,
                });
                if (typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("arbor:inspector-tab", {
                      detail: { workspaceId, tab: "responsibility" },
                    }),
                  );
                }
              }}
            >
              {t(
                "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.openWorkToReconcile",
              )}
            </Button>
          </div>
        )}
      </div>
    </SelfHealContainer>
  );
}
