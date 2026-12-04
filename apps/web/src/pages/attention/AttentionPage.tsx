/**
 * Attention is a read-only monitoring surface. Rows select a frozen DTO for
 * inspection; the only available action navigates to its target workspace.
 */
import type { AttentionRow, Problem } from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { Route } from "../../api/router.js";
import { navigate } from "../../api/router.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import { RetryVerificationForm } from "../../commands/forms/RetryVerificationForm.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { Badge } from "../../components/Badge.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Sheet } from "../../components/Sheet.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { useCompactLayout } from "../../components/useCompactLayout.js";
import {
  ATTENTION_SEVERITY_MAP,
  ATTENTION_SOURCE_MAP,
  ATTENTION_SOURCES_LIST,
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
} from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import {
  deriveAttentionSelfHealingScenario,
  SelfHealingBlockCard,
} from "../../problems/SelfHealingBlockCard.js";
import { useSession } from "../../session/SessionContext.js";
import { statusTone } from "../../tokens.js";
import { EnumBadge, TimeText } from "../../views/shared.js";
import styles from "./attention.styles.js";
import { ConversationAttentionActions } from "./ConversationAttentionActions.js";

const SEVERITY_ORDER: ReadonlyArray<string> = ["ActionRequired", "Attention"];

type SourceFilter =
  | { readonly kind: "all" }
  | { readonly kind: "known"; readonly source: string }
  | { readonly kind: "unknown" };

const rowId = (row: AttentionRow): string => `${row.source}:${row.dedupKey}`;

/** Severity groups retain server order within each known or unknown group. */
function groupRows(
  rows: ReadonlyArray<AttentionRow>,
): ReadonlyArray<[string, ReadonlyArray<AttentionRow>]> {
  const groups = new Map<string, AttentionRow[]>();
  for (const row of rows) {
    const bucket = groups.get(row.severity);
    if (bucket === undefined) {
      groups.set(row.severity, [row]);
    } else {
      bucket.push(row);
    }
  }
  const known = SEVERITY_ORDER.filter((severity) => groups.has(severity));
  const unknown = [...groups.keys()].filter(
    (severity) => !SEVERITY_ORDER.includes(severity),
  );
  return [...known, ...unknown].map(
    (severity) => [severity, groups.get(severity) ?? []] as const,
  );
}

function AttentionInspection({
  row,
  workspaceNames,
  projectId,
  actor,
  token,
  onSubmitted,
}: {
  readonly row: AttentionRow | null;
  readonly workspaceNames: ReadonlyMap<string, string>;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
}) {
  const { t } = useI18n();
  if (row === null) {
    return <Empty>{t("views.attentionPage.selectPrompt")}</Empty>;
  }
  const sourceResolved = resolveEnumLabel(ATTENTION_SOURCE_MAP, row.source, t);
  const severityResolved = resolveEnumLabel(
    ATTENTION_SEVERITY_MAP,
    row.severity,
    t,
  );
  const providerFailureResolved =
    row.terminalProviderFailure === undefined
      ? null
      : resolveEnumLabel(
          PROVIDER_FAILURE_CODE_MAP,
          row.terminalProviderFailure.failureCode,
          t,
        );
  const conversationReasonResolved =
    row.conversationAttention === undefined
      ? null
      : resolveEnumLabel(
          PROVIDER_FAILURE_CODE_MAP,
          row.conversationAttention.attentionReason,
          t,
        );
  const safeDiagnostic =
    row.safeDiagnostic ?? row.conversationAttention?.safeDiagnostic;
  const targetWorkspaceName =
    workspaceNames.get(row.targetWorkspaceId) ??
    t("views.workspace.titleFallback");
  return (
    <div className={styles.inspection}>
      <div className={styles.inspectionHeading}>
        <div>
          <h2>{row.summaryRef}</h2>
        </div>
        <EnumBadge
          label={severityResolved.label}
          raw={severityResolved.raw}
          known={severityResolved.known}
          tone={
            severityResolved.known ? statusTone(severityResolved.raw) : "muted"
          }
        />
      </div>
      <dl className={styles.inspectionFields}>
        <div>
          <dt>{t("views.attentionPage.fields.source")}</dt>
          <dd>
            <EnumBadge
              label={sourceResolved.label}
              raw={sourceResolved.raw}
              known={sourceResolved.known}
              tone={
                sourceResolved.known ? statusTone(sourceResolved.raw) : "muted"
              }
            />
          </dd>
        </div>
        <div>
          <dt>{t("views.attentionPage.fields.severity")}</dt>
          <dd>
            <EnumBadge
              label={severityResolved.label}
              raw={severityResolved.raw}
              known={severityResolved.known}
              tone={
                severityResolved.known
                  ? statusTone(severityResolved.raw)
                  : "muted"
              }
            />
          </dd>
        </div>
        <div>
          <dt>{t("views.attentionPage.fields.summaryRef")}</dt>
          <dd>
            <span>{row.summaryRef}</span>
          </dd>
        </div>
        <div>
          <dt>{t("views.attentionPage.fields.occurredAt")}</dt>
          <dd>
            <TimeText at={row.occurredAt} />
          </dd>
        </div>
        <div>
          <dt>{t("views.attentionPage.fields.targetWorkspace")}</dt>
          <dd className="flex flex-col gap-1">
            <span>{targetWorkspaceName}</span>
            <TechnicalIdChip
              id={row.targetWorkspaceId}
              label={t("views.technicalId.workspace")}
            />
          </dd>
        </div>
        <div>
          <dt>{t("views.attentionPage.fields.dedupKey")}</dt>
          <dd>
            <TechnicalIdChip
              id={row.dedupKey}
              label={t("views.technicalId.dedupKey")}
            />
          </dd>
        </div>
        {row.terminalProviderFailure === undefined ||
        providerFailureResolved === null ? null : (
          <>
            <div>
              <dt>{t("views.attentionPage.fields.providerFailure")}</dt>
              <dd>
                <EnumBadge
                  label={providerFailureResolved.label}
                  raw={providerFailureResolved.raw}
                  known={providerFailureResolved.known}
                  tone={
                    providerFailureResolved.known
                      ? statusTone(providerFailureResolved.raw)
                      : "muted"
                  }
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.attentionPage.fields.workRevision")}</dt>
              <dd>
                {row.terminalProviderFailure.workRevision ??
                  t("views.attentionPage.unprovable")}
              </dd>
            </div>
          </>
        )}
        {row.conversationAttention === undefined ||
        conversationReasonResolved === null ? null : (
          <>
            <div>
              <dt>{t("views.attentionPage.fields.conversationReason")}</dt>
              <dd>
                <EnumBadge
                  label={conversationReasonResolved.label}
                  raw={conversationReasonResolved.raw}
                  known={conversationReasonResolved.known}
                  tone={
                    conversationReasonResolved.known
                      ? statusTone(conversationReasonResolved.raw)
                      : "muted"
                  }
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.attentionPage.fields.messageId")}</dt>
              <dd>
                <TechnicalIdChip
                  id={row.conversationAttention.messageId}
                  label={t("views.attentionPage.fields.messageId")}
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.attentionPage.fields.jobRevision")}</dt>
              <dd>{row.conversationAttention.jobRevision}</dd>
            </div>
          </>
        )}
        {safeDiagnostic === undefined || safeDiagnostic.length === 0 ? null : (
          <div>
            <dt>{t("views.attentionPage.fields.diagnostic")}</dt>
            <dd>
              <code className="block break-all rounded-xs border border-solid border-border/70 bg-surface-subtle/60 px-2 py-1 font-mono text-caption text-foreground">
                {safeDiagnostic}
              </code>
            </dd>
          </div>
        )}
        {row.source === "VerifierOrphan" &&
        row.workId !== undefined &&
        row.verificationId !== undefined &&
        row.targetWorkRevision !== undefined ? (
          <>
            <div>
              <dt>{t("views.attentionPage.fields.work")}</dt>
              <dd>
                <TechnicalIdChip
                  id={row.workId}
                  label={t("views.technicalId.work")}
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.attentionPage.fields.verification")}</dt>
              <dd>
                <TechnicalIdChip
                  id={row.verificationId}
                  label={t("views.technicalId.verification")}
                />
              </dd>
            </div>
            <div>
              <dt>{t("views.attentionPage.fields.targetWorkRevision")}</dt>
              <dd>{row.targetWorkRevision}</dd>
            </div>
          </>
        ) : null}
      </dl>
      <p className={styles.readOnlyNote}>
        {t("views.attentionPage.readOnlyNote")}
      </p>
      <Button
        variant="quiet"
        onClick={() => {
          navigate({
            name: "workspace",
            projectId,
            workspaceId: row.targetWorkspaceId,
            tab:
              row.source === "ConversationNeedsAttention"
                ? "conversation"
                : "overview",
          });
        }}
      >
        {t("views.attentionPage.openTargetWorkspace")}
      </Button>
      {row.source === "ConversationNeedsAttention" &&
      row.conversationAttention !== undefined ? (
        <ConversationAttentionActions
          conversationAttention={row.conversationAttention}
          projectId={projectId}
          actor={actor}
          token={token}
          onSubmitted={onSubmitted}
        />
      ) : null}
      {(() => {
        const selfHealScenario = deriveAttentionSelfHealingScenario(row);
        return selfHealScenario === null ? null : (
          <SelfHealingBlockCard
            scenario={selfHealScenario}
            projectId={projectId}
            workspaceId={row.targetWorkspaceId}
            showFailureBadge={false}
          />
        );
      })()}
      {row.source === "VerifierOrphan" &&
      row.availableActions?.includes("RetryVerification") === true &&
      row.workId !== undefined &&
      row.verificationId !== undefined &&
      row.targetWorkRevision !== undefined ? (
        <RetryVerificationForm
          actor={actor}
          projectId={projectId}
          workId={row.workId}
          verificationId={row.verificationId}
          expectedWorkRevision={row.targetWorkRevision}
          token={token}
          onSubmitted={onSubmitted}
        />
      ) : null}
    </div>
  );
}

export function AttentionPage({
  route,
}: {
  readonly route: Extract<Route, { name: "attention" }>;
}) {
  const { t } = useI18n();
  const compact = useCompactLayout();
  const session = useSession();
  const queryClient = useQueryClient();
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>({
    kind: "all",
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const query = useViewQuery("attention", {
    projectId: route.projectId as never,
  });
  const tree = useViewQuery("responsibility-tree", {
    projectId: route.projectId as never,
  });
  const workspaceNames = useMemo(
    () =>
      new Map(
        Array.isArray(tree.data?.nodes)
          ? tree.data.nodes.map(
              (node) => [node.workspaceId, node.name] as const,
            )
          : [],
      ),
    [tree.data],
  );
  const onSubmitted = (receipt: CommandReceiptView): void => {
    if (receipt.resolution !== "Committed") return;
    void queryClient.invalidateQueries({ queryKey: ["view", "attention"] });
    void queryClient.invalidateQueries({ queryKey: ["view", "verification"] });
    void queryClient.invalidateQueries({ queryKey: ["view", "work-detail"] });
  };
  const rows = query.data?.rows ?? [];
  const resourceActivationPending = rows.some(
    (row) => row.source === "WorkspaceResourceActivationPending",
  );
  const knownSources: ReadonlyArray<string> = ATTENTION_SOURCES_LIST;
  const hasUnknownSources = rows.some(
    (row) => !Object.hasOwn(ATTENTION_SOURCE_MAP, row.source),
  );
  const filtered =
    sourceFilter.kind === "all"
      ? rows
      : sourceFilter.kind === "known"
        ? rows.filter((row) => row.source === sourceFilter.source)
        : rows.filter(
            (row) => !Object.hasOwn(ATTENTION_SOURCE_MAP, row.source),
          );
  const groups = groupRows(filtered);
  const selected =
    filtered.find((row) => rowId(row) === selectedId) ?? filtered[0] ?? null;
  const activeRowId = compact
    ? selectedId
    : selected !== null
      ? rowId(selected)
      : null;
  const mobileSheetOpen =
    compact &&
    selectedId !== null &&
    selected !== null &&
    rowId(selected) === selectedId;

  const selectSource = (nextFilter: SourceFilter): void => {
    setSourceFilter(nextFilter);
    setSelectedId(null);
  };

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>{t("views.attentionPage.title")}</h1>
        </div>
        <span className={styles.caption}>
          {t("views.attentionPage.caption")}
        </span>
      </header>
      {query.isError ? (
        <div className={styles.staleProblem} role="status">
          {t("views.attentionPage.loadActivationWarning")}
        </div>
      ) : resourceActivationPending ? (
        <div className={styles.staleProblem} role="status">
          {t("views.attentionPage.activationPendingBanner")}
        </div>
      ) : null}
      {query.isPending ? (
        <Empty>{t("views.attentionPage.loading")}</Empty>
      ) : query.isError && query.data === undefined ? (
        <ProblemCard
          problem={query.error as unknown as Problem}
          onRetry={() => {
            void query.refetch();
          }}
        />
      ) : (
        <>
          {query.isError ? (
            <div className={styles.staleProblem}>
              <p role="status">
                {t("views.attentionPage.refreshFailedBanner")}
              </p>
              <ProblemCard problem={query.error as unknown as Problem} />
            </div>
          ) : query.isRefetching ? (
            <p className={styles.refreshing} role="status">
              {t("views.attentionPage.refreshing")}
            </p>
          ) : null}
          {rows.length === 0 ? (
            <Empty>{t("views.attentionPage.empty")}</Empty>
          ) : (
            <>
              <fieldset className={styles.filterBar}>
                <legend className={styles.filterLegend}>
                  {t("views.attentionPage.filterLegend")}
                </legend>
                <button
                  type="button"
                  className={styles.chip}
                  aria-pressed={sourceFilter.kind === "all"}
                  onClick={() => selectSource({ kind: "all" })}
                >
                  {t("views.attentionPage.filterAll")}
                </button>
                {knownSources.map((source) => {
                  const sourceResolved = resolveEnumLabel(
                    ATTENTION_SOURCE_MAP,
                    source,
                    t,
                  );
                  return (
                    <button
                      key={source}
                      type="button"
                      className={styles.chip}
                      aria-pressed={
                        sourceFilter.kind === "known" &&
                        sourceFilter.source === source
                      }
                      onClick={() => selectSource({ kind: "known", source })}
                    >
                      <Badge
                        tone={
                          sourceResolved.known ? statusTone(source) : "muted"
                        }
                      >
                        {sourceResolved.label}
                      </Badge>
                    </button>
                  );
                })}
                {hasUnknownSources ? (
                  <button
                    type="button"
                    className={styles.chip}
                    aria-pressed={sourceFilter.kind === "unknown"}
                    onClick={() => selectSource({ kind: "unknown" })}
                  >
                    <Badge tone="muted">
                      {t("views.attentionPage.unknownSource")}
                    </Badge>
                  </button>
                ) : null}
              </fieldset>
              {groups.length === 0 ? (
                <Empty>{t("views.attentionPage.empty")}</Empty>
              ) : (
                <div className={styles.inspectionLayout}>
                  <section
                    className={styles.groups}
                    aria-label={t("views.attentionPage.groupsAriaLabel")}
                  >
                    {groups.map(([severity, severityRows]) => {
                      const severityResolved = resolveEnumLabel(
                        ATTENTION_SEVERITY_MAP,
                        severity,
                        t,
                      );
                      return (
                        <section key={severity} className={styles.group}>
                          <h2 className={styles.groupTitle}>
                            <EnumBadge
                              label={severityResolved.label}
                              raw={severityResolved.raw}
                              known={severityResolved.known}
                              tone={
                                severityResolved.known
                                  ? statusTone(severityResolved.raw)
                                  : "muted"
                              }
                            />
                            <span>
                              {t("views.attentionPage.countSuffix", {
                                count: severityRows.length,
                              })}
                            </span>
                          </h2>
                          <ul className={styles.rowList}>
                            {severityRows.map((row) => {
                              const rowSourceResolved = resolveEnumLabel(
                                ATTENTION_SOURCE_MAP,
                                row.source,
                                t,
                              );
                              const rowSeverityResolved = resolveEnumLabel(
                                ATTENTION_SEVERITY_MAP,
                                row.severity,
                                t,
                              );
                              const rowWorkspaceName =
                                workspaceNames.get(row.targetWorkspaceId) ??
                                t("views.workspace.titleFallback");
                              return (
                                <li key={rowId(row)}>
                                  <button
                                    type="button"
                                    className={styles.rowButton}
                                    aria-pressed={rowId(row) === activeRowId}
                                    onClick={() => setSelectedId(rowId(row))}
                                  >
                                    <span className={styles.rowMeta}>
                                      <EnumBadge
                                        label={rowSourceResolved.label}
                                        raw={rowSourceResolved.raw}
                                        known={rowSourceResolved.known}
                                        tone={
                                          rowSourceResolved.known
                                            ? statusTone(rowSourceResolved.raw)
                                            : "muted"
                                        }
                                      />
                                      <EnumBadge
                                        label={rowSeverityResolved.label}
                                        raw={rowSeverityResolved.raw}
                                        known={rowSeverityResolved.known}
                                        tone={
                                          rowSeverityResolved.known
                                            ? statusTone(
                                                rowSeverityResolved.raw,
                                              )
                                            : "muted"
                                        }
                                      />
                                    </span>
                                    <span>{row.summaryRef}</span>
                                    <TimeText at={row.occurredAt} />
                                    <span className={styles.targetPreview}>
                                      {t(
                                        "views.attentionPage.targetWorkspacePreview",
                                      )}{" "}
                                      · {rowWorkspaceName}
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </section>
                      );
                    })}
                  </section>
                  {!compact ? (
                    <aside
                      className={styles.inspectionPanel}
                      aria-label={t("views.attentionPage.panelAriaLabel")}
                    >
                      <AttentionInspection
                        row={selected}
                        workspaceNames={workspaceNames}
                        projectId={route.projectId}
                        actor={session.actor ?? ""}
                        token={session.token ?? undefined}
                        onSubmitted={onSubmitted}
                      />
                    </aside>
                  ) : null}
                  <Sheet
                    open={mobileSheetOpen}
                    title={t("views.attentionPage.mobileSheetTitle")}
                    onClose={() => setSelectedId(null)}
                  >
                    <AttentionInspection
                      row={selected}
                      workspaceNames={workspaceNames}
                      projectId={route.projectId}
                      actor={session.actor ?? ""}
                      token={session.token ?? undefined}
                      onSubmitted={onSubmitted}
                    />
                  </Sheet>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
