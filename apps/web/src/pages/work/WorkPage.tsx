/**
 * W-06 + FT-DG-02 — Work identity and lifecycle come from the exact,
 * read-only work-detail view. Verification remains a separate detail view.
 */
import type {
  CurrentWorkSummary,
  Problem,
  VerificationRes,
  WorkDetailRes,
} from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Route } from "../../api/router.js";
import { navigate } from "../../api/router.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { AcceptWorkOutcomeForm } from "../../commands/forms/AcceptWorkOutcomeForm.js";
import { SteerWorkForm } from "../../commands/forms/SteerWorkForm.js";
import {
  WorkspaceCommandPermissionForm,
  WorkspaceFilePermissionForm,
} from "../../commands/forms/WorkspaceFilePermissionForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { QuickWorkActionButtons } from "../../components/AttentionQuickButtons.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { resolveWorkspacePermissionMode } from "../../components/PermissionModeSwitch.js";
import { Sheet } from "../../components/Sheet.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { InlineApprovalCard } from "../../conversation/InlineApprovalCard.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import { useSession } from "../../session/SessionContext.js";
import { usePassiveCachedView } from "../../shell/usePassiveCachedView.js";
import { WorkDetailView } from "../../views/WorkDetailView.js";
import { WorkDiffReviewPanel } from "../../views/WorkDiffReviewPanel.js";
import { WorkProgressView } from "../../views/WorkProgressView.js";
import styles from "./work.styles.js";

/** transport 层抛出的就是 frozen Problem（useViewQuery queryFn 约定）。 */
const asProblem = (error: unknown): Problem => error as Problem;

type SteerBinding = {
  readonly workId: string;
  readonly objective: string;
  readonly revision: number;
};

type AcceptanceBinding = SteerBinding & {
  readonly verificationId: string;
  readonly targetWorkRevision: number;
};

/**
 * `verification({workId})` is an exact request-scoped view: the request
 * supplies the selected work leg, while its response supplies the frozen
 * verification identity. No work/revision/verification value is guessed.
 */
const bindWorkGovernance = (
  selectedWorkId: string,
  current: CurrentWorkSummary | undefined,
  verification: VerificationRes | undefined,
): {
  readonly steer: SteerBinding | null;
  readonly accept: AcceptanceBinding | null;
} => {
  if (current?.workId !== selectedWorkId) {
    return { steer: null, accept: null };
  }
  const steer: SteerBinding = {
    workId: current.workId,
    objective: current.objective,
    revision: current.revision,
  };
  if (
    verification?.verificationId === undefined ||
    verification.targetWorkRevision === undefined ||
    verification.targetWorkRevision !== current.revision ||
    verification.verdict !== "Pass" ||
    verification.acceptance !== undefined
  ) {
    return { steer, accept: null };
  }
  return {
    steer,
    accept: {
      ...steer,
      verificationId: verification.verificationId,
      targetWorkRevision: verification.targetWorkRevision,
    },
  };
};

export function WorkPage({
  route,
}: {
  readonly route: Extract<Route, { name: "work" }>;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const { projectId, workspaceId, workId } = route;
  const workDetail = useViewQuery("work-detail", {
    projectId: projectId as never,
    workspaceId: workspaceId as never,
    workId: workId as never,
  });
  const hasExactWorkDetail =
    workDetail.data?.projectId === projectId &&
    workDetail.data.workspaceId === workspaceId &&
    workDetail.data.workId === workId;
  const detail = useViewQuery(
    "workspace-detail",
    hasExactWorkDetail ? { workspaceId: workspaceId as never } : null,
  );
  const cachedTree = usePassiveCachedView("responsibility-tree", projectId);
  const isDirectRootWorkspace =
    detail.data?.isolationRoot !== undefined &&
    (typeof detail.data.isolationRoot === "string"
      ? detail.data.isolationRoot === "ProjectRootDirect"
      : detail.data.isolationRoot._tag === "ProjectRootDirect");
  const rootWorkspaceId = Array.isArray(cachedTree?.nodes)
    ? cachedTree.nodes.find((node) => node.parentWorkspaceId === null)
        ?.workspaceId
    : isDirectRootWorkspace
      ? workspaceId
      : undefined;
  const current = detail.data?.currentWork;
  const verification = useViewQuery(
    "verification",
    hasExactWorkDetail ? { workId: workId as never } : null,
  );
  const attention = useViewQuery(
    "attention",
    hasExactWorkDetail ? { projectId: projectId as never } : null,
  );
  const attentionRows = Array.isArray(attention.data?.rows)
    ? attention.data.rows
    : [];
  const verifierOrphanRow = attentionRows.find(
    (row) =>
      row.source === "VerifierOrphan" &&
      row.workId === workId &&
      row.verificationId !== undefined &&
      row.targetWorkRevision !== undefined,
  );
  const invalidateVerificationViews = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["view", "attention"] });
    void queryClient.invalidateQueries({ queryKey: ["view", "verification"] });
    void queryClient.invalidateQueries({ queryKey: ["view", "work-detail"] });
    void queryClient.invalidateQueries({
      queryKey: ["view", "workspace-detail"],
    });
    void queryClient.invalidateQueries({
      queryKey: ["view", "responsibility-tree"],
    });
  };
  const governance = bindWorkGovernance(workId, current, verification.data);
  const mayGovern =
    workDetail.data?.lifecycle === "Open" && current?.workId === workId;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerMain}>
          <Button
            variant="quiet"
            onClick={() => {
              navigate({
                name: "workspace",
                projectId,
                workspaceId,
                tab: "overview",
              });
            }}
          >
            {t("views.work.backToWorkspace")}
          </Button>
          <span className={styles.idLine}>{t("views.work.title")}</span>
          <h1 className="m-0 font-sans text-title font-bold text-foreground">
            {workDetail.data?.objective ?? t("views.work.title")}
          </h1>
          <TechnicalIdChip
            id={workId}
            label={t("views.technicalId.work")}
            details={[
              {
                label: t("views.technicalId.workspace"),
                value: workspaceId,
              },
              ...(workDetail.data?.revision === undefined
                ? []
                : [
                    {
                      label: t("views.attentionPage.fields.workRevision"),
                      value: workDetail.data.revision,
                    },
                  ]),
            ]}
          />
        </div>
        {mayGovern ? (
          <WorkGovernance
            projectId={route.projectId}
            workspaceId={route.workspaceId}
            steer={governance.steer}
            accept={governance.accept}
            blocked={workDetail.data?.blockedEpisode !== undefined}
            activeExecutionId={current?.activeExecution?.executionId}
            work={workDetail.data}
            verification={verification.data}
          />
        ) : null}
      </header>
      {workDetail.isPending ? (
        <Empty>{t("views.loading")}</Empty>
      ) : workDetail.isError ? (
        <ProblemCard problem={asProblem(workDetail.error)} />
      ) : (
        <>
          <InlineApprovalCard
            projectId={projectId}
            workspaceId={workspaceId}
            enabled={hasExactWorkDetail && workDetail.data.lifecycle === "Open"}
          />
          <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] items-start gap-ui-4 max-[64rem]:grid-cols-1">
            <WorkDetailView
              view={workDetail.data}
              rootWorkspaceId={rootWorkspaceId}
              hideObjective
              permissionMode={resolveWorkspacePermissionMode(detail.data)}
              hasActiveExecution={
                current?.workId === workId && current.activeExecution != null
              }
              workBinding={
                governance.steer === null
                  ? undefined
                  : {
                      workId: governance.steer.workId,
                      objective: governance.steer.objective,
                      expectedWorkRevision: governance.steer.revision,
                    }
              }
            />
            <WorkProgressView
              work={workDetail.data}
              current={current}
              verification={verification.data}
              verifierOrphan={verifierOrphanRow}
              retryVerification={{
                projectId,
                actor: session.actor ?? "",
                token: session.token ?? undefined,
                onSubmitted: (receipt) => {
                  if (receipt.resolution === "Committed") {
                    invalidateVerificationViews();
                  }
                },
                onAbandonRefetch: invalidateVerificationViews,
              }}
            />
          </div>
          <WorkDiffReviewPanel
            work={workDetail.data}
            verification={verification.data}
            verificationPending={verification.isPending}
            verificationError={
              verification.isError ? asProblem(verification.error) : null
            }
            onRetryVerification={() => void verification.refetch()}
          />
        </>
      )}
    </div>
  );
}

/** W-08 — Work-context governance only receives source-bound targets. */
function WorkGovernance({
  projectId,
  workspaceId,
  steer,
  accept,
  blocked,
  activeExecutionId,
  work,
  verification,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly steer: SteerBinding | null;
  readonly accept: AcceptanceBinding | null;
  readonly blocked: boolean;
  readonly activeExecutionId?: string | undefined;
  readonly work?: WorkDetailRes | undefined;
  readonly verification?: VerificationRes | undefined;
}) {
  const { t } = useI18n();
  const session = useSession();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<
    "accept" | "steer" | "permission" | "commands" | null
  >(null);
  const invalidateWorkViews = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["view", "work-detail"] });
    void queryClient.invalidateQueries({ queryKey: ["view", "verification"] });
    void queryClient.invalidateQueries({
      queryKey: ["view", "workspace-detail"],
    });
    void queryClient.invalidateQueries({
      queryKey: ["view", "responsibility-tree"],
    });
  };
  const onSubmitted = (_receipt: CommandReceiptView): void => {
    setMode(null);
    invalidateWorkViews();
  };
  const sheetTitle =
    mode === "accept"
      ? t("views.sheets.acceptOutcome")
      : mode === "steer"
        ? t("views.sheets.steerWork")
        : mode === "permission"
          ? t("views.sheets.filePermissions")
          : mode === "commands"
            ? t("views.sheets.commandPermissions")
            : "";
  return (
    <div className={styles.governance}>
      <span className={styles.governanceCaption}>
        {t("views.work.workActions")}
      </span>
      <div className={styles.governanceActions}>
        <Button
          variant="primary"
          disabled={accept === null}
          onClick={() => {
            setMode("accept");
          }}
        >
          {t("views.work.acceptOutcome")}
        </Button>
        <Button
          variant="quiet"
          disabled={steer === null}
          onClick={() => setMode("steer")}
        >
          {t("views.work.steerDirection")}
        </Button>
        {blocked && steer !== null ? (
          <>
            <Button variant="quiet" onClick={() => setMode("permission")}>
              {t("views.work.filePermission")}
            </Button>
            <Button variant="quiet" onClick={() => setMode("commands")}>
              {t("views.work.commandPermission")}
            </Button>
          </>
        ) : null}
        {steer !== null || activeExecutionId !== undefined ? (
          <QuickWorkActionButtons
            projectId={projectId}
            workspaceId={workspaceId}
            workBinding={
              steer === null
                ? undefined
                : {
                    workId: steer.workId,
                    objective: steer.objective,
                    expectedWorkRevision: steer.revision,
                  }
            }
            executionId={activeExecutionId}
            showStop={activeExecutionId !== undefined}
            showCancel={steer !== null}
            stopLabel={t("views.work.stopExecution")}
            cancelLabel={t("views.work.cancelWork")}
            actor={session.actor ?? ""}
            token={session.token ?? undefined}
            onResolved={invalidateWorkViews}
          />
        ) : null}
      </div>
      <Sheet
        open={mode !== null}
        title={sheetTitle}
        mobileFullscreen
        onClose={() => setMode(null)}
      >
        {mode === "permission" && blocked && steer !== null ? (
          <WorkspaceFilePermissionForm
            actor={session.actor ?? ""}
            projectId={projectId}
            workspaceId={workspaceId}
            objective={steer.objective}
            token={session.token ?? undefined}
            onAbandonRefetch={invalidateWorkViews}
            onSubmitted={() => {
              invalidateWorkViews();
            }}
          />
        ) : null}
        {mode === "commands" && blocked && steer !== null ? (
          <WorkspaceCommandPermissionForm
            actor={session.actor ?? ""}
            projectId={projectId}
            workspaceId={workspaceId}
            objective={steer.objective}
            token={session.token ?? undefined}
            onAbandonRefetch={invalidateWorkViews}
            onSubmitted={() => {
              invalidateWorkViews();
            }}
          />
        ) : null}
        {mode === "accept" && accept !== null ? (
          <AcceptWorkOutcomeForm
            actor={session.actor ?? ""}
            projectId={projectId}
            workId={accept.workId}
            targetWorkRevision={accept.targetWorkRevision}
            verificationId={accept.verificationId}
            token={session.token ?? undefined}
            work={work}
            verification={verification}
            onAbandonRefetch={invalidateWorkViews}
            onSubmitted={onSubmitted}
          />
        ) : null}
        {mode === "steer" && steer !== null ? (
          <SteerWorkForm
            actor={session.actor ?? ""}
            projectId={projectId}
            workId={steer.workId}
            workspaceId={workspaceId}
            objective={steer.objective}
            expectedWorkRevision={steer.revision}
            token={session.token ?? undefined}
            onAbandonRefetch={invalidateWorkViews}
            onSubmitted={onSubmitted}
          />
        ) : null}
      </Sheet>
    </div>
  );
}
