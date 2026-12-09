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
  const hasSafeDetails = Object.keys(problem.safeDetails ?? {}).length > 0;
  return (
    <details
      className={cn(
        "arbor-problem-details",
        "w-full border-0 border-t border-solid border-border/60 pt-2 text-muted-foreground text-small [&_summary]:cursor-pointer [&_summary]:font-sans [&_summary]:text-caption [&_summary]:focus-visible:outline-2 [&_summary]:focus-visible:outline-offset-1 [&_summary]:focus-visible:outline-ring",
      )}
    >
      <summary>{t("problems.detailsSummary")}</summary>
      <div className={cn("arbor-view-stack", "mt-2 flex flex-col gap-ui-2")}>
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
        {hasSafeDetails ? (
          <pre
            className={cn(
              "arbor-problem-pre",
              "m-0 p-ui-2 overflow-x-auto rounded-sm bg-surface-subtle/70 whitespace-pre-wrap",
            )}
          >
            <Mono>{JSON.stringify(problem.safeDetails, null, 2)}</Mono>
          </pre>
        ) : null}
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
  safetyFooter,
}: {
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-3 border border-solid border-border/70 rounded-md bg-card",
      )}
      role="alert"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h2
          className={cn("arbor-problem-title", "m-0 text-title font-semibold")}
        >
          {t("problems.unauthenticated.title")}
        </h2>
        <Badge tone="danger">{t("problems.unauthenticated.badge")}</Badge>
      </div>
      <p className="m-0 text-small leading-relaxed text-muted-foreground">
        {t("problems.unauthenticated.description")}
      </p>
      {safetyFooter}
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
  const diagnosticReason =
    typeof problem.safeDetails?.reason === "string" &&
    problem.safeDetails.reason.trim().length > 0
      ? problem.safeDetails.reason.trim()
      : typeof problem.safeDetails?.detail === "string" &&
          problem.safeDetails.detail.trim().length > 0
        ? problem.safeDetails.detail.trim()
        : null;
  return (
    <div
      className={cn(
        "arbor-problem arbor-problem-danger",
        "flex flex-col items-start gap-ui-2 p-ui-3 border border-solid border-destructive/80 rounded-md bg-card [&_.arbor-problem-title]:text-destructive",
      )}
      role="alert"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h2
          className={cn("arbor-problem-title", "m-0 text-title font-semibold")}
        >
          {t("problems.forbidden.title")}
        </h2>
        <Badge tone="danger">{t("problems.forbidden.badge")}</Badge>
      </div>
      <p className="m-0 text-small leading-relaxed text-muted-foreground">
        {isLocalConfigRequired
          ? t("settings.modelServices.gate.localConfigurationRequired")
          : t("problems.forbidden.description")}
      </p>
      {!isLocalConfigRequired && diagnosticReason !== null ? (
        <p className="m-0 font-mono text-caption text-foreground">
          {diagnosticReason}
        </p>
      ) : null}
      {safetyFooter}
    </div>
  );
}

function NotFoundTreatment({
  onBack,
  safetyFooter,
}: {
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
  const detailMessage =
    typeof problem.message === "string" && problem.message.trim().length > 0
      ? problem.message.trim()
      : null;
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-3 border border-solid border-border/70 rounded-md bg-card",
      )}
      role="alert"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h2
          className={cn("arbor-problem-title", "m-0 text-title font-semibold")}
        >
          {t("problems.invalidRequest.title")}
        </h2>
        <Badge tone="attention">{t("problems.invalidRequest.badge")}</Badge>
      </div>
      <p className="m-0 text-small leading-relaxed text-muted-foreground">
        {detailMessage !== null &&
        detailMessage !== t("problems.invalidRequest.title")
          ? detailMessage
          : t("problems.invalidRequest.description")}
      </p>
      {safetyFooter}
    </div>
  );
}

function StaleTreatment({
  onRetry,
  hideDefaultRetry = false,
  safetyFooter,
}: {
  readonly onRetry?: (() => void) | undefined;
  readonly hideDefaultRetry?: boolean | undefined;
  readonly safetyFooter?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "arbor-problem",
        "flex flex-col items-start gap-ui-2 p-ui-3 border border-solid border-border/70 rounded-md bg-card",
      )}
      role="alert"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h2
          className={cn("arbor-problem-title", "m-0 text-title font-semibold")}
        >
          {t("problems.stale.title")}
        </h2>
        <Badge tone="attention">{t("problems.stale.badge")}</Badge>
      </div>
      <p className="m-0 text-small leading-relaxed text-muted-foreground">
        {t("problems.stale.description")}
      </p>
      {hideDefaultRetry || onRetry === undefined ? null : (
        <Button variant="quiet" onClick={onRetry}>
          {t("problems.stale.retry")}
        </Button>
      )}
      {safetyFooter}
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
        "flex flex-col items-start gap-ui-2 p-ui-3 border border-solid border-border/70 rounded-md bg-card",
      )}
      role="alert"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h2
          className={cn("arbor-problem-title", "m-0 text-title font-semibold")}
        >
          {sandboxPolicyAuthorityUnavailable
            ? t("problems.unavailable.sandboxAuthorityTitle")
            : t("problems.unavailable.title")}
        </h2>
        <Badge tone={retryable ? "attention" : "muted"}>
          {retryable
            ? t("problems.unavailable.retryableBadge")
            : t("problems.unavailable.nonRetryableBadge")}
        </Badge>
      </div>
      {sandboxPolicyAuthorityUnavailable ? (
        <p className="m-0 text-small leading-relaxed text-muted-foreground">
          {t("problems.unavailable.sandboxAuthorityDescription")}
        </p>
      ) : null}
      {modelConfigurationRequired ? (
        <>
          <p className="m-0 text-small leading-relaxed text-muted-foreground">
            {t("settings.modelServices.gate.configurationRequiredBanner")}
          </p>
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
      <p className="m-0 text-small leading-relaxed text-muted-foreground">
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
        "flex flex-col items-start gap-ui-2 p-ui-3 border border-solid border-border/70 rounded-md bg-card",
      )}
      role="alert"
    >
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <h2
          className={cn("arbor-problem-title", "m-0 text-title font-semibold")}
        >
          {t("problems.unknown.title")}
        </h2>
        <Badge tone="muted">{t("problems.unknown.badge")}</Badge>
      </div>
      {typeof problem.message === "string" &&
      problem.message.trim().length > 0 ? (
        <p className="m-0 text-small leading-relaxed text-muted-foreground">
          {problem.message.trim()}
        </p>
      ) : null}
      <ProblemDetail problem={problem} />
      {safetyFooter}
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
      return <UnauthenticatedTreatment safetyFooter={safetyFooter} />;
    case "forbidden":
      return (
        <ForbiddenTreatment problem={problem} safetyFooter={safetyFooter} />
      );
    case "not-found":
      return <NotFoundTreatment onBack={onBack} safetyFooter={safetyFooter} />;
    case "invalid-request":
    case "validation":
    case "payload-too-large":
      return (
        <InvalidRequestTreatment
          problem={problem}
          safetyFooter={safetyFooter}
        />
      );
    case "stale":
      return (
        <StaleTreatment
          onRetry={onRetry}
          hideDefaultRetry={hideDefaultRetry}
          safetyFooter={safetyFooter}
        />
      );
    case "unavailable":
    case "internal-error":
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
