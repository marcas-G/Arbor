/**
 * Problem presentation (`03` §5): category → explicit UI treatment. code /
 * correlationId / safeDetails remain available in the collapsed diagnostic
 * detail without becoming the primary user-facing explanation.
 * Retry affordances follow `retryDisposition`, never guess it client-side.
 */
import type { Problem } from "@arbor/api-contracts";
import type { ReactNode } from "react";
import { notifyConfigurationRequired } from "../api/modelConfigurationEvents.js";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { Mono } from "../views/shared.js";

export type CommandSafetyMode = "retry-locked" | "failed-editable";

export function ProblemDetail({ problem }: { readonly problem: Problem }) {
  const { t } = useI18n();
  return (
    <details
      className={cn(
        "arbor-problem-details",
        "p-ui-2 [border:1px_dashed_var(--arbor-line)] rounded-sm text-muted-foreground text-small [&_summary]:cursor-pointer [&_summary]:font-sans [&_summary]:text-caption",
      )}
    >
      <summary>{t("problems.detailsSummary")}</summary>
      <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
        <span>
          <Mono>{t("problems.codePrefix", { code: problem.code })}</Mono>
        </span>
        {problem.correlationId === null ? null : (
          <span>
            <Mono>
              {t("problems.correlationPrefix", { id: problem.correlationId })}
            </Mono>
          </span>
        )}
        <pre
          className={cn(
            "arbor-problem-pre",
            "m-0 p-ui-2 overflow-x-auto border border-solid border-border rounded-sm bg-background whitespace-pre-wrap",
          )}
        >
          <Mono>{JSON.stringify(problem.safeDetails, null, 2) ?? "{}"}</Mono>
        </pre>
      </div>
    </details>
  );
}

function CommandSafetySection({
  safetyMode,
  onRetry,
  onAbandon,
}: {
  readonly safetyMode?: CommandSafetyMode | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onAbandon?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  if (safetyMode === "retry-locked") {
    return (
      <div className="flex flex-col items-start gap-ui-2 rounded-sm border border-solid border-attention bg-accent p-ui-2 text-small text-foreground">
        <strong className="font-semibold">
          {t("problems.commandSafety.retryLockedTitle")}
        </strong>
        <p className="m-0 text-muted-foreground">
          {t("problems.commandSafety.retryLockedHint")}
        </p>
        <div className="flex flex-wrap items-center gap-ui-2">
          {onRetry === undefined ? null : (
            <Button variant="primary" onClick={onRetry}>
              {t("problems.commandSafety.retryOriginal")}
            </Button>
          )}
          {onAbandon === undefined ? null : (
            <Button variant="quiet" onClick={onAbandon}>
              {t("problems.commandSafety.abandonAndUnlock")}
            </Button>
          )}
        </div>
      </div>
    );
  }
  if (safetyMode === "failed-editable") {
    return (
      <p className="m-0 text-small text-muted-foreground">
        {t("problems.commandSafety.failedEditableHint")}
      </p>
    );
  }
  return null;
}

function UnauthenticatedTreatment({
  problem,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-4 border border-solid border-border rounded-md bg-card shadow-card",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-problem-title", "m-0 text-title font-semibold")}>
        {t("problems.unauthenticated.title")}
      </h2>
      <Badge tone="danger">{t("problems.unauthenticated.badge")}</Badge>
      <p>{t("problems.unauthenticated.description")}</p>
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

function ForbiddenTreatment({
  problem,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  const isLocalConfigRequired =
    problem.code === "local-configuration-required" ||
    problem.code === "model-setup/local-configuration-required";
  return (
    <div
      className={cn(
        "arbor-problem arbor-problem-danger",
        "flex flex-col items-start gap-ui-2 p-ui-4 border border-solid border-border rounded-md bg-card shadow-card border-destructive [&_.arbor-problem-title]:text-destructive",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-problem-title", "m-0 text-title font-semibold")}>
        {t("problems.forbidden.title")}
      </h2>
      <Badge tone="danger">{t("problems.forbidden.badge")}</Badge>
      <p>
        {isLocalConfigRequired
          ? t("settings.modelServices.gate.localConfigurationRequired")
          : t("problems.forbidden.description")}
      </p>
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

function NotFoundTreatment({
  problem,
  onBack,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly onBack?: (() => void) | undefined;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}
      role={safetyFooter ? "alert" : undefined}
    >
      <Empty
        action={
          onBack === undefined ? undefined : (
            <Button variant="quiet" onClick={onBack}>
              {t("problems.notFound.back")}
            </Button>
          )
        }
      >
        {t("problems.notFound.description")}
      </Empty>
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

function InvalidRequestTreatment({
  problem,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-4 border border-solid border-border rounded-md bg-card shadow-card",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-problem-title", "m-0 text-title font-semibold")}>
        {t("problems.invalidRequest.title")}
      </h2>
      <Badge tone="attention">{t("problems.invalidRequest.badge")}</Badge>
      <p>{t("problems.invalidRequest.description")}</p>
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

function StaleTreatment({
  problem,
  onRetry,
  hideDefaultRetry = false,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly onRetry?: (() => void) | undefined;
  readonly hideDefaultRetry?: boolean | undefined;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-4 border border-solid border-border rounded-md bg-card shadow-card",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-problem-title", "m-0 text-title font-semibold")}>
        {t("problems.stale.title")}
      </h2>
      <Badge tone="attention">{t("problems.stale.badge")}</Badge>
      <p>{t("problems.stale.description")}</p>
      {hideDefaultRetry || onRetry === undefined ? null : (
        <Button variant="quiet" onClick={onRetry}>
          {t("problems.stale.retry")}
        </Button>
      )}
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

function UnavailableTreatment({
  problem,
  onRetry,
  hideDefaultRetry = false,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly onRetry?: (() => void) | undefined;
  readonly hideDefaultRetry?: boolean | undefined;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  const retryable = problem.retryDisposition === "retryable";
  const sandboxPolicyAuthorityUnavailable =
    problem.code === "projection/unavailable" &&
    problem.safeDetails.sourceTag ===
      "SandboxPolicyCandidateAuthorityUnavailable";
  const modelConfigurationRequired =
    problem.code === "model/configuration-required";
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-4 border border-solid border-border rounded-md bg-card shadow-card",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-problem-title", "m-0 text-title font-semibold")}>
        {sandboxPolicyAuthorityUnavailable
          ? t("problems.unavailable.sandboxAuthorityTitle")
          : t("problems.unavailable.title")}
      </h2>
      <Badge tone={retryable ? "attention" : "muted"}>
        {retryable
          ? t("problems.unavailable.retryableBadge")
          : t("problems.unavailable.nonRetryableBadge")}
      </Badge>
      {sandboxPolicyAuthorityUnavailable ? (
        <p>{t("problems.unavailable.sandboxAuthorityDescription")}</p>
      ) : null}
      {modelConfigurationRequired ? (
        <>
          <p>{t("settings.modelServices.gate.configurationRequiredBanner")}</p>
          <Button
            variant="primary"
            onClick={() =>
              notifyConfigurationRequired("model/configuration-required")
            }
          >
            {t("settings.modelServices.gate.openModelSetupAction")}
          </Button>
        </>
      ) : null}
      <p>
        {retryable
          ? t("problems.unavailable.retryableDescription")
          : t("problems.unavailable.nonRetryableDescription")}
      </p>
      {!hideDefaultRetry && retryable && onRetry !== undefined ? (
        <Button variant="quiet" onClick={onRetry}>
          {t("problems.unavailable.retry")}
        </Button>
      ) : null}
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

function UnknownTreatment({
  problem,
  safetyFooter,
}: {
  readonly problem: Problem;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-4 border border-solid border-border rounded-md bg-card shadow-card",
      )}
      role="alert"
    >
      <h2 className={cn("arbor-problem-title", "m-0 text-title font-semibold")}>
        {t("problems.unknown.title")}
      </h2>
      <Badge tone="muted">{t("problems.unknown.badge")}</Badge>
      {safetyFooter}
      <ProblemDetail problem={problem} />
    </div>
  );
}

export function ProblemCard({
  problem,
  onBack,
  onRetry,
  onAbandon,
  safetyMode,
}: {
  readonly problem: Problem;
  readonly onBack?: (() => void) | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onAbandon?: (() => void) | undefined;
  readonly safetyMode?: CommandSafetyMode | undefined;
}) {
  const hideDefaultRetry = safetyMode === "retry-locked";
  const safetyFooter =
    safetyMode !== undefined ? (
      <CommandSafetySection
        safetyMode={safetyMode}
        onRetry={onRetry}
        onAbandon={onAbandon}
      />
    ) : undefined;
  switch (problem.category) {
    case "unauthenticated":
      return (
        <UnauthenticatedTreatment
          problem={problem}
          safetyFooter={safetyFooter}
        />
      );
    case "forbidden":
      return (
        <ForbiddenTreatment problem={problem} safetyFooter={safetyFooter} />
      );
    case "not-found":
      return (
        <NotFoundTreatment
          problem={problem}
          onBack={onBack}
          safetyFooter={safetyFooter}
        />
      );
    case "invalid-request":
      return (
        <InvalidRequestTreatment
          problem={problem}
          safetyFooter={safetyFooter}
        />
      );
    case "stale":
      return (
        <StaleTreatment
          problem={problem}
          onRetry={onRetry}
          hideDefaultRetry={hideDefaultRetry}
          safetyFooter={safetyFooter}
        />
      );
    case "unavailable":
      return (
        <UnavailableTreatment
          problem={problem}
          onRetry={onRetry}
          hideDefaultRetry={hideDefaultRetry}
          safetyFooter={safetyFooter}
        />
      );
    default:
      return <UnknownTreatment problem={problem} safetyFooter={safetyFooter} />;
  }
}
