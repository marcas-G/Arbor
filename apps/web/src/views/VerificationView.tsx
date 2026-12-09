/**
 * verification view: criteriaResults table (required marker + verdict badge),
 * evidenceRefs, acceptance block. Absent verdict/acceptance = blank slot.
 */
import type { VerificationRes } from "@arbor/api-contracts";
import { Badge } from "../components/Badge.js";
import { Empty } from "../components/Empty.js";
import { useCompactLayout } from "../components/useCompactLayout.js";
import {
  resolveEnumLabel,
  VERIFICATION_VERDICT_MAP,
} from "../i18n/enumMaps.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { statusTone } from "../tokens.js";
import { EnumBadge, Mono, TimeText } from "./shared.js";

export function VerificationView({ view }: { readonly view: VerificationRes }) {
  const { t } = useI18n();
  const compact = useCompactLayout();
  const overall =
    view.verdict == null
      ? null
      : resolveEnumLabel(VERIFICATION_VERDICT_MAP, view.verdict, t);

  const renderCriterionVerdict = (verdict: string) => {
    if (verdict === "Unknown") {
      return (
        <EnumBadge
          label={t("views.verification.notIndividuallyRecorded")}
          raw="Unknown"
          known
          tone={statusTone("Unknown")}
        />
      );
    }
    const resolved = resolveEnumLabel(VERIFICATION_VERDICT_MAP, verdict, t);
    return (
      <EnumBadge
        label={resolved.label}
        raw={resolved.raw}
        known={resolved.known}
        tone={resolved.known ? statusTone(resolved.raw) : "muted"}
      />
    );
  };

  return (
    <div className={cn("arbor-view-stack", "flex flex-col gap-ui-3")}>
      <div
        className={cn(
          "arbor-badge-row",
          "flex flex-wrap items-center gap-ui-2",
        )}
      >
        <span>{t("views.verification.overallResult")}</span>
        {overall === null ? (
          <Badge tone="attention">{t("views.verification.noConclusion")}</Badge>
        ) : (
          <EnumBadge
            label={overall.label}
            raw={overall.raw}
            known={overall.known}
            tone={overall.known ? statusTone(overall.raw) : "muted"}
          />
        )}
      </div>
      {typeof view.summary === "string" && view.summary.trim().length > 0 ? (
        <div
          className={cn(
            "flex flex-col gap-ui-1 rounded-md border border-solid p-ui-3 text-small",
            view.verdict === "Fail"
              ? "border-danger/40 bg-danger/5 text-foreground"
              : "border-border bg-card text-foreground",
          )}
        >
          <span className="text-muted-foreground font-sans text-caption font-semibold">
            {t("views.verification.summaryLabel")}
          </span>
          <p className="m-0 whitespace-pre-wrap break-words">{view.summary}</p>
        </div>
      ) : null}
      {view.criteriaResults.length === 0 ? (
        <Empty>{t("views.verification.noCriteria")}</Empty>
      ) : compact ? (
        <ul
          className={cn(
            "arbor-verification-cards",
            "flex flex-col gap-ui-2 m-0 p-0 list-none",
          )}
          aria-label={t("views.verification.criteriaAriaLabel")}
        >
          {view.criteriaResults.map((result) => (
            <li
              key={result.criterionId}
              className={cn(
                "arbor-verification-card",
                "min-w-0 p-ui-3 border border-solid border-border rounded-md bg-card [&_dl]:grid [&_dl]:grid-cols-2 [&_dl]:gap-ui-2 [&_dl]:m-0 [&_dl_>_div]:min-w-0 [&_dt]:text-muted-foreground [&_dt]:text-caption [&_dd]:m-0 [&_dd]:wrap-anywhere max-[24rem]:[&_dl]:grid-cols-1",
              )}
            >
              <dl>
                <div>
                  <dt>{t("views.verification.requirement")}</dt>
                  <dd>{result.requirement}</dd>
                </div>
                <div>
                  <dt>{t("views.verification.required")}</dt>
                  <dd>
                    <Badge tone={result.required ? "branch" : "muted"}>
                      {result.required
                        ? t("views.verification.requiredYes")
                        : t("views.verification.requiredOptional")}
                    </Badge>
                  </dd>
                </div>
                <div>
                  <dt>{t("views.verification.itemResult")}</dt>
                  <dd>{renderCriterionVerdict(result.verdict)}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <div className="w-full overflow-x-auto [overscroll-behavior-inline:contain]">
          <table
            className={cn(
              "arbor-table",
              "w-full border-collapse text-small [&_th]:whitespace-nowrap [&_td]:wrap-anywhere [&_th]:px-ui-3 [&_th]:py-ui-2 [&_th]:border-b [&_th]:border-solid [&_th]:border-border [&_th]:text-muted-foreground [&_th]:font-sans [&_th]:text-caption [&_th]:font-semibold [&_th]:text-left [&_td]:px-ui-3 [&_td]:py-ui-2 [&_td]:border-b [&_td]:border-solid [&_td]:border-border [&_td]:text-left [&_td]:align-top",
            )}
          >
            <thead>
              <tr>
                <th scope="col">{t("views.verification.requirement")}</th>
                <th scope="col">{t("views.verification.required")}</th>
                <th scope="col">{t("views.verification.itemResult")}</th>
              </tr>
            </thead>
            <tbody>
              {view.criteriaResults.map((result) => (
                <tr key={result.criterionId}>
                  <td>{result.requirement}</td>
                  <td>
                    <Badge tone={result.required ? "branch" : "muted"}>
                      {result.required
                        ? t("views.verification.requiredYes")
                        : t("views.verification.requiredOptional")}
                    </Badge>
                  </td>
                  <td>{renderCriterionVerdict(result.verdict)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
        <span
          className={cn(
            "arbor-kv-label",
            "text-muted-foreground font-sans text-caption",
          )}
        >
          {t("views.verification.evidence")}
        </span>
        {view.evidenceRefs.length === 0 ? (
          <Empty>{t("views.verification.noEvidence")}</Empty>
        ) : (
          <details
            className="flex flex-col gap-ui-1"
            open={
              view.verdict === "Fail" && (view.evidenceDetails?.length ?? 0) > 0
            }
          >
            <summary className="min-h-6 cursor-pointer rounded-xs py-1 text-small text-foreground focus-visible:outline-2 focus-visible:outline-ring">
              {t("views.verification.evidenceCount", {
                count: view.evidenceRefs.length,
              })}
            </summary>
            {view.evidenceDetails && view.evidenceDetails.length > 0 ? (
              <ul className="m-0 flex list-none flex-col gap-ui-2 p-0 pt-ui-1">
                {view.evidenceDetails.map((detail) => (
                  <li
                    key={detail.evidenceId}
                    className="flex flex-col gap-ui-1 rounded-md border border-solid border-border bg-card p-ui-2"
                  >
                    <div className="flex flex-wrap items-center gap-ui-2 text-caption">
                      <Badge tone="muted">{detail.criterionId}</Badge>
                      {detail.toolName ? <Mono>{detail.toolName}</Mono> : null}
                      {detail.status ? (
                        <Badge
                          tone={
                            detail.status === "Success"
                              ? "leaf"
                              : detail.status === "Failed"
                                ? "danger"
                                : "muted"
                          }
                        >
                          {detail.status}
                        </Badge>
                      ) : null}
                      <Mono>{detail.evidenceId}</Mono>
                    </div>
                    {detail.commandPreview ? (
                      <code className="overflow-x-auto rounded-xs bg-muted px-1.5 py-0.5 font-mono text-caption text-foreground">
                        {detail.commandPreview}
                      </code>
                    ) : null}
                    {detail.excerpt ? (
                      <pre className="m-0 max-h-56 overflow-auto rounded-xs border border-solid border-border bg-muted/40 p-2 font-mono text-caption whitespace-pre-wrap text-foreground">
                        {detail.excerpt}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-ui-1 p-0 pt-ui-1">
                {view.evidenceRefs.map((ref) => (
                  <li key={ref}>
                    <Mono>{ref}</Mono>
                  </li>
                ))}
              </ul>
            )}
          </details>
        )}
      </div>
      {view.acceptance == null ? null : (
        <div className={cn("arbor-kv", "flex flex-col gap-ui-1")}>
          <span
            className={cn(
              "arbor-kv-label",
              "text-muted-foreground font-sans text-caption",
            )}
          >
            {t("views.verification.acceptance")}
          </span>
          <span>
            {t("views.verification.acceptedAtPrefix")}{" "}
            <TimeText at={view.acceptance.acceptedAt} />
          </span>
        </div>
      )}
    </div>
  );
}
