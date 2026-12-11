import type { AttentionRow } from "@arbor/api-contracts";
import { useState } from "react";
import { dismissWorkspaceBlocker } from "../api/workspaceBlockers.js";
import {
  BLOCKED_ACTION_DENIAL_MAP,
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { Button } from "./Button.js";

const VALID_BLOCKER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

export const isWorkEpisodeBlockedRow = (
  row: Pick<AttentionRow, "source">,
): boolean => String(row.source) === "WorkEpisodeBlocked";

export const resolveDismissibleBlockerId = (
  row: Pick<
    AttentionRow,
    "source" | "blockerId" | "dedupKey" | "availableActions"
  >,
): string | null => {
  const canDismiss =
    row.availableActions?.includes("DismissBlocker") === true ||
    isWorkEpisodeBlockedRow(row);
  if (!canDismiss) {
    return null;
  }
  if (
    row.availableActions !== undefined &&
    !row.availableActions.includes("DismissBlocker")
  ) {
    return null;
  }
  const candidate =
    typeof row.blockerId === "string" && row.blockerId.trim().length > 0
      ? row.blockerId.trim()
      : row.dedupKey.trim();
  if (VALID_BLOCKER_ID_PATTERN.test(candidate)) {
    return candidate;
  }
  const lastSegment = candidate.split(":").at(-1)?.trim() ?? "";
  return VALID_BLOCKER_ID_PATTERN.test(lastSegment) ? lastSegment : null;
};

export function AttentionDiagnosticDetails({
  row,
}: {
  readonly row: Pick<AttentionRow, "safeDiagnostic" | "failureCode">;
}) {
  const { t } = useI18n();
  const safeDiagnostic = row.safeDiagnostic?.trim() ?? "";
  const failureCode = row.failureCode?.trim() ?? "";
  if (safeDiagnostic.length === 0 && failureCode.length === 0) {
    return null;
  }
  const resolvedFailure =
    failureCode.length > 0
      ? resolveEnumLabel(BLOCKED_ACTION_DENIAL_MAP, failureCode, t)
      : null;
  const resolvedProvider =
    failureCode.length > 0 && resolvedFailure !== null && !resolvedFailure.known
      ? resolveEnumLabel(PROVIDER_FAILURE_CODE_MAP, failureCode, t)
      : null;
  const failureLabel =
    resolvedFailure?.known === true
      ? resolvedFailure.label
      : resolvedProvider?.known === true
        ? resolvedProvider.label
        : failureCode;

  return (
    <details
      className="rounded-md border border-solid border-border/65 bg-surface-subtle/50 px-3 py-2 text-caption"
      data-testid="attention-diagnostic-details"
    >
      <summary className="cursor-pointer font-sans font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring">
        {t("views.attentionPage.diagnosticDetailsToggle")}
      </summary>
      <div className="mt-2 flex flex-col gap-1.5">
        {failureCode.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 text-foreground">
            <span className="font-medium text-muted-foreground">
              {t("views.technicalId.denialCategory")}:
            </span>
            <span>{failureLabel}</span>
            {failureLabel !== failureCode ? (
              <code className="font-mono text-caption text-subtle">
                ({failureCode})
              </code>
            ) : null}
          </div>
        ) : null}
        {safeDiagnostic.length > 0 ? (
          <code className="block break-all rounded-xs border border-solid border-border/60 bg-card px-2 py-1 font-mono text-caption text-foreground">
            {safeDiagnostic}
          </code>
        ) : null}
      </div>
    </details>
  );
}

export function DismissBlockerButton({
  row,
  token,
  onDismissed,
}: {
  readonly row: Pick<
    AttentionRow,
    | "source"
    | "targetWorkspaceId"
    | "blockerId"
    | "dedupKey"
    | "availableActions"
  >;
  readonly token: string | null | undefined;
  readonly onDismissed: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const blockerId = resolveDismissibleBlockerId(row);
  if (blockerId === null) {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="quiet"
        disabled={busy}
        className="min-h-7 h-7 px-2.5 py-0 text-caption"
        onClick={() => {
          if (busy) return;
          setBusy(true);
          setFailed(false);
          void dismissWorkspaceBlocker(row.targetWorkspaceId, blockerId, token)
            .then((result) => {
              if (result.ok) {
                onDismissed();
              } else {
                setFailed(true);
              }
            })
            .catch(() => {
              setFailed(true);
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        {busy
          ? t("views.attentionPage.dismissingBlocker")
          : t("views.attentionPage.dismissBlockerButton")}
      </Button>
      {failed ? (
        <span role="alert" className="text-caption text-danger">
          {t("views.attentionPage.dismissBlockerFailed")}
        </span>
      ) : null}
    </div>
  );
}
