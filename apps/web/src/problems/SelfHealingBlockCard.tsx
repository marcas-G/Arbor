import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useRef, useState } from "react";
import { requestModelSetupDialog } from "../api/modelConfigurationEvents.js";
import { navigate, navigateToStudio } from "../api/router.js";
import { newCommandId } from "../commands/envelope.js";
import { CreateProjectForm } from "../commands/forms/CreateProjectForm.js";
import { FormFeedback } from "../commands/forms/FormFeedback.js";
import { SteerWorkForm } from "../commands/forms/SteerWorkForm.js";
import { useCommandSubmission } from "../commands/useCommandSubmission.js";
import { uuidv7 } from "../commands/uuid7.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Field } from "../components/Field.js";
import { MonoText } from "../components/MonoText.js";
import { Sheet } from "../components/Sheet.js";
import { TechnicalIdChip } from "../components/TechnicalIdChip.js";
import { RadioOption } from "../components/ui/radio-group.js";
import {
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { SessionContext } from "../session/SessionContext.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, TimeText } from "../views/shared.js";
import {
  SandboxMissingBlock,
  SelfHealContainer,
} from "./SandboxMissingBlock.js";
import type {
  SelfHealingScenario,
  SelfHealingWorkBinding,
} from "./selfHealingScenarios.js";
import { useDirectCommandSubmit } from "./useDirectCommandSubmit.js";

export {
  deriveAttentionRowWorkBinding,
  deriveAttentionSelfHealingScenario,
  deriveWorkSelfHealingScenario,
  deriveWorkspaceSelfHealingScenario,
  type SelfHealingScenario,
  type SelfHealingWorkBinding,
} from "./selfHealingScenarios.js";

type ReconcileChoice = "confirmed-done" | "abandon" | "rerun";

export function SelfHealingBlockCard({
  scenario,
  projectId,
  workspaceId,
  rootWorkspaceId,
  workBinding,
  showFailureBadge = true,
  embedded = false,
}: {
  readonly scenario: SelfHealingScenario;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly rootWorkspaceId?: string | undefined;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly showFailureBadge?: boolean | undefined;
  readonly embedded?: boolean | undefined;
}) {
  const { t } = useI18n();
  const session = useContext(SessionContext);
  const queryClient = useContext(QueryClientContext);

  const [reconcileChoice, setReconcileChoice] =
    useState<ReconcileChoice>("confirmed-done");
  const [steerDrawerOpen, setSteerDrawerOpen] = useState(false);
  const [replacementSheetOpen, setReplacementSheetOpen] = useState(false);
  const [rebindFolderSheetOpen, setRebindFolderSheetOpen] = useState(false);
  const [replacementText, setReplacementText] = useState(() =>
    scenario.kind === "sealed-readonly" && scenario.objective !== undefined
      ? t(
          "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.replacementPrefill",
          {
            objective: scenario.objective,
          },
        )
      : "",
  );
  const replacementMsgIdRef = useRef<string | null>(null);

  const reconcileSubmission = useCommandSubmission({
    actor: session?.actor ?? "user:local",
    token: session?.token ?? undefined,
    onSubmitted: () => {
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
    },
  });

  const directResolve = useDirectCommandSubmit({
    token: session?.token,
    reportUnauthenticated: session?.reportUnauthenticated,
    onCommitted: () => {
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
    },
  });

  const replacementSubmission = useCommandSubmission({
    actor: session?.actor ?? "user:local",
    token: session?.token ?? undefined,
    onSubmitted: () => {
      replacementMsgIdRef.current = null;
      setReplacementSheetOpen(false);
      void queryClient?.invalidateQueries({ queryKey: ["view"] });
    },
  });

  if (scenario.kind === "sandbox-missing") {
    return <SandboxMissingBlock embedded={embedded} />;
  }

  if (scenario.kind === "outcome-unknown") {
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
    const isDirectResolve =
      scenario.executionId !== undefined && scenario.actionId !== undefined;
    const effectiveReconcileState = isDirectResolve
      ? directResolve.state
      : reconcileSubmission.state;
    const locked =
      reconcileSubmission.isLocked ||
      directResolve.state.phase === "submitting" ||
      directResolve.state.phase === "retry-locked";

    const submitReconciliation = (): void => {
      if (workBinding === undefined || selectedOption === undefined || locked) {
        return;
      }
      if (
        scenario.executionId !== undefined &&
        scenario.actionId !== undefined
      ) {
        const disposition =
          reconcileChoice === "confirmed-done"
            ? "MarkCompleted"
            : reconcileChoice === "abandon"
              ? "Abandon"
              : "ReExecute";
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
      void reconcileSubmission.submit("SteerWork", projectId, {
        workId: workBinding.workId,
        workspaceId,
        steer: {
          severity: "Normal",
          urgency: "Normal",
          operation: {
            kind: "DirectionGuidance",
            guidance: selectedOption.guidance,
          },
        },
        expectedWorkRevision: workBinding.expectedWorkRevision,
        provenance: { source: "HumanInput" },
      });
    };

    return (
      <SelfHealContainer
        embedded={embedded}
        title={t(
          "governance.permissionsSelfHeal.selfHeal.outcomeUnknown.title",
        )}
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

          {workBinding !== undefined ? (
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
                    name={`arbor-reconcile-${workspaceId}`}
                    value={choice.key}
                    checked={choice.key === reconcileChoice}
                    disabled={locked}
                    label={choice.label}
                    description={choice.desc}
                    onSelect={setReconcileChoice}
                  />
                ))}
              </fieldset>
              <div>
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
              </div>
              <FormFeedback
                state={effectiveReconcileState}
                onRetry={() => {
                  if (isDirectResolve) {
                    directResolve.retryPending();
                    return;
                  }
                  void reconcileSubmission.retryPending();
                }}
                onAbandon={() => {
                  if (isDirectResolve) {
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
            <div>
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

  if (scenario.kind === "provider-blocked") {
    const resolvedFailure =
      !showFailureBadge || scenario.failureCode === undefined
        ? null
        : resolveEnumLabel(PROVIDER_FAILURE_CODE_MAP, scenario.failureCode, t);

    return (
      <SelfHealContainer
        embedded={embedded}
        title={t(
          "governance.permissionsSelfHeal.selfHeal.providerBlocked.title",
        )}
        actions={
          <Badge tone="danger">
            {t("governance.permissionsSelfHeal.selfHeal.providerBlocked.badge")}
          </Badge>
        }
      >
        <div className="flex flex-col gap-3">
          {resolvedFailure !== null ||
          (showFailureBadge && scenario.occurredAt !== undefined) ? (
            <div className="flex flex-wrap items-center gap-2">
              {resolvedFailure === null ? null : (
                <EnumBadge
                  label={resolvedFailure.label}
                  raw={resolvedFailure.raw}
                  known={resolvedFailure.known}
                  tone={
                    resolvedFailure.known
                      ? statusTone(resolvedFailure.raw)
                      : "muted"
                  }
                />
              )}
              {!showFailureBadge || scenario.occurredAt === undefined ? null : (
                <TimeText at={scenario.occurredAt} />
              )}
            </div>
          ) : null}
          <p className="m-0 text-small leading-relaxed text-muted-foreground">
            {t(
              "governance.permissionsSelfHeal.selfHeal.providerBlocked.description",
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="primary"
              onClick={() => requestModelSetupDialog("manual")}
            >
              {t(
                "governance.permissionsSelfHeal.selfHeal.providerBlocked.openModelSettings",
              )}
            </Button>
            {workBinding !== undefined ? (
              <Button
                type="button"
                variant="quiet"
                onClick={() => setSteerDrawerOpen(true)}
              >
                {t(
                  "governance.permissionsSelfHeal.selfHeal.providerBlocked.steerResumeButton",
                )}
              </Button>
            ) : scenario.targetWorkId !== undefined ? (
              <Button
                type="button"
                variant="quiet"
                onClick={() =>
                  navigate({
                    name: "work",
                    projectId,
                    workspaceId,
                    workId: scenario.targetWorkId as string,
                  })
                }
              >
                {t(
                  "governance.permissionsSelfHeal.selfHeal.providerBlocked.openBlockedWork",
                )}
              </Button>
            ) : null}
          </div>

          {workBinding === undefined ? null : (
            <Sheet
              open={steerDrawerOpen}
              title={t(
                "governance.permissionsSelfHeal.selfHeal.providerBlocked.steerSheetTitle",
              )}
              mobileFullscreen
              onClose={() => setSteerDrawerOpen(false)}
            >
              <SteerWorkForm
                actor={session?.actor ?? "user:local"}
                projectId={projectId}
                workId={workBinding.workId}
                workspaceId={workspaceId}
                objective={workBinding.objective}
                expectedWorkRevision={workBinding.expectedWorkRevision}
                token={session?.token ?? undefined}
                onSubmitted={() => {
                  setSteerDrawerOpen(false);
                  void queryClient?.invalidateQueries({ queryKey: ["view"] });
                }}
              />
            </Sheet>
          )}
        </div>
      </SelfHealContainer>
    );
  }

  const isWorkSealed = scenario.targetType === "work";
  const replacementLocked = replacementSubmission.isLocked;
  const sendReplacement = (): void => {
    if (rootWorkspaceId === undefined || replacementText.trim().length === 0) {
      return;
    }
    const messageId = replacementMsgIdRef.current ?? `msg_${uuidv7()}`;
    replacementMsgIdRef.current = messageId;
    void replacementSubmission.submit("SubmitHumanMessage", projectId, {
      messageId,
      targetWorkspaceId: rootWorkspaceId,
      bodyRef: replacementText.trim(),
    });
  };

  return (
    <SelfHealContainer
      embedded={embedded}
      title={
        isWorkSealed
          ? t(
              "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.workTitle",
            )
          : t(
              "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.projectTitle",
            )
      }
      actions={
        <Badge tone="muted">
          {t("governance.permissionsSelfHeal.selfHeal.sealedReadOnly.badge")}
        </Badge>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-small leading-relaxed text-muted-foreground">
          {isWorkSealed
            ? t(
                "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.workDescription",
              )
            : t(
                "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.projectDescription",
              )}
        </p>
        {isWorkSealed && scenario.objective !== undefined ? (
          <div className="flex flex-col gap-1 rounded-sm bg-surface-subtle/60 px-3 py-2.5">
            <span className="text-caption font-semibold text-muted-foreground">
              {t(
                "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.originalObjectiveLabel",
              )}
            </span>
            <span className="text-small text-foreground">
              {scenario.objective}
            </span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {isWorkSealed ? (
            rootWorkspaceId !== undefined ? (
              <Button
                type="button"
                variant="primary"
                onClick={() => setReplacementSheetOpen(true)}
              >
                {t(
                  "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.startReplacementButton",
                )}
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                onClick={() => navigate({ name: "workbench", projectId })}
              >
                {t(
                  "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.openWorkbenchButton",
                )}
              </Button>
            )
          ) : (
            <Button
              type="button"
              variant="primary"
              onClick={() => setRebindFolderSheetOpen(true)}
            >
              {t(
                "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.selectLocalFolderButton",
              )}
            </Button>
          )}
        </div>

        {!isWorkSealed ? (
          <Sheet
            open={rebindFolderSheetOpen}
            title={t(
              "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.selectLocalFolderButton",
            )}
            mobileFullscreen
            onClose={() => setRebindFolderSheetOpen(false)}
          >
            <CreateProjectForm
              embedded
              actor={session?.actor ?? "user:local"}
              token={session?.token ?? undefined}
              onProjectOpened={(openedProjectId) => {
                session?.setProjectId(openedProjectId);
                setRebindFolderSheetOpen(false);
                navigate({ name: "workbench", projectId: openedProjectId });
              }}
              onSubmitted={(receipt) => {
                if (receipt.resolution !== "Committed") return;
                setRebindFolderSheetOpen(false);
                void queryClient?.invalidateQueries({
                  queryKey: ["project-directory"],
                });
                const createdProjectId = (
                  receipt.result as { readonly projectId?: string } | undefined
                )?.projectId;
                if (createdProjectId !== undefined) {
                  session?.setProjectId(createdProjectId);
                  navigate({ name: "workbench", projectId: createdProjectId });
                }
              }}
            />
          </Sheet>
        ) : null}

        {isWorkSealed && rootWorkspaceId !== undefined ? (
          <Sheet
            open={replacementSheetOpen}
            title={t(
              "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.replacementSheetTitle",
            )}
            mobileFullscreen
            onClose={() => setReplacementSheetOpen(false)}
          >
            <div className="flex flex-col gap-3">
              <Field
                control="textarea"
                label={t(
                  "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.replacementPromptLabel",
                )}
                disabled={replacementLocked}
                value={replacementText}
                onChange={setReplacementText}
              />
              <Button
                type="button"
                variant="primary"
                disabled={
                  replacementLocked || replacementText.trim().length === 0
                }
                onClick={sendReplacement}
              >
                {t(
                  "governance.permissionsSelfHeal.selfHeal.sealedReadOnly.replacementSendButton",
                )}
              </Button>
              <FormFeedback
                state={replacementSubmission.state}
                onRetry={() => {
                  void replacementSubmission.retryPending();
                }}
                onAbandon={() => {
                  replacementMsgIdRef.current = null;
                  replacementSubmission.abandonAndUnlock(() => {
                    void queryClient?.invalidateQueries({ queryKey: ["view"] });
                  });
                }}
              />
            </div>
          </Sheet>
        ) : null}
      </div>
    </SelfHealContainer>
  );
}
