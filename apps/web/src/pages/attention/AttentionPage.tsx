/**
 * Attention is a read-only monitoring surface. Rows select a frozen DTO for
 * inspection; the only available action navigates to its target workspace.
 */
import type { AttentionRow, Problem } from "@arbor/api-contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import type { Route } from "../../api/router.js";
import { navigateToStudio } from "../../api/router.js";
import { useViewQuery } from "../../api/useViewQuery.js";
import type { CommandReceiptView } from "../../commands/submitCommand.js";
import { AttentionResolutionActions } from "../../components/AttentionResolutionActions.js";
import { Button } from "../../components/Button.js";
import { Empty } from "../../components/Empty.js";
import { Sheet } from "../../components/Sheet.js";
import { TechnicalIdChip } from "../../components/TechnicalIdChip.js";
import { useCompactLayout } from "../../components/useCompactLayout.js";
import {
  ATTENTION_SEVERITY_MAP,
  ATTENTION_SOURCE_MAP,
  ATTENTION_SOURCES_LIST,
  CONVERSATION_ATTENTION_REASON_MAP,
  PROVIDER_FAILURE_CODE_MAP,
  resolveEnumLabel,
} from "../../i18n/enumMaps.js";
import { useI18n } from "../../i18n/I18nProvider.js";
import { ProblemCard } from "../../problems/ProblemCard.js";
import {
  deriveAttentionRowWorkBinding,
  type SelfHealingWorkBinding,
} from "../../problems/SelfHealingBlockCard.js";
import { useSession } from "../../session/SessionContext.js";
import {
  BOILERPLATE_ACTIVATION_SUMMARY,
  formatAttentionRowSummary,
} from "../../studio/WorkspaceActivationActionBar.js";
import { statusTone } from "../../tokens.js";
import { EnumBadge, TimeText } from "../../views/shared.js";
import styles from "./attention.styles.js";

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
  childWorkspaceIds,
  rootWorkspaceId,
  workBinding,
  projectId,
  actor,
  token,
  onSubmitted,
  onDismissed,
}: {
  readonly row: AttentionRow | null;
  readonly workspaceNames: ReadonlyMap<string, string>;
  readonly childWorkspaceIds: ReadonlySet<string>;
  readonly rootWorkspaceId?: string | undefined;
  readonly workBinding?: SelfHealingWorkBinding | undefined;
  readonly projectId: string;
  readonly actor: string;
  readonly token?: string | undefined;
  readonly onSubmitted: (receipt: CommandReceiptView) => void;
  readonly onDismissed: () => void;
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
          CONVERSATION_ATTENTION_REASON_MAP,
          row.conversationAttention.attentionReason,
          t,
        );
  const safeDiagnostic =
    row.safeDiagnostic ?? row.conversationAttention?.safeDiagnostic;
  const targetWorkspaceName =
    workspaceNames.get(row.targetWorkspaceId) ??
    t("views.workspace.titleFallback");
  const displaySummary = formatAttentionRowSummary(row, t, {
    workspaceName: targetWorkspaceName,
    isChildWorkspace: childWorkspaceIds.has(row.targetWorkspaceId),
  });
  return (
    <div className={styles.inspection}>
      <div className={styles.inspectionHeading}>
        <div>
          <h2>{displaySummary}</h2>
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
            {sourceResolved.known ? (
              <span>{sourceResolved.label}</span>
            ) : (
              <EnumBadge
                label={sourceResolved.label}
                raw={sourceResolved.raw}
                known={sourceResolved.known}
                tone="muted"
              />
            )}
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
          <dd>
            <span>{targetWorkspaceName}</span>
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
        row.targetWorkRevision !== undefined ? (
          <div>
            <dt>{t("views.attentionPage.fields.targetWorkRevision")}</dt>
            <dd>{row.targetWorkRevision}</dd>
          </div>
        ) : null}
      </dl>
      <div className="flex w-full flex-wrap items-center gap-1.5">
        <TechnicalIdChip
          id={row.targetWorkspaceId}
          label={t("views.technicalId.workspace")}
        />
        <TechnicalIdChip
          id={row.dedupKey}
          label={t("views.technicalId.dedupKey")}
        />
        {row.source === "VerifierOrphan" &&
        row.workId !== undefined &&
        row.verificationId !== undefined ? (
          <>
            <TechnicalIdChip
              id={row.workId}
              label={t("views.technicalId.work")}
            />
            <TechnicalIdChip
              id={row.verificationId}
              label={t("views.technicalId.verification")}
            />
          </>
        ) : null}
      </div>
      <p className={styles.readOnlyNote}>
        {t("views.attentionPage.readOnlyNote")}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="quiet"
          onClick={() => {
            navigateToStudio(projectId, {
              stream: row.targetWorkspaceId,
              inspect: row.targetWorkspaceId,
              inspector: true,
            });
          }}
        >
          {t("views.attentionPage.openTargetWorkspace")}
        </Button>
      </div>
      <AttentionResolutionActions
        projectId={projectId}
        row={row}
        actor={actor}
        token={token}
        rootWorkspaceId={rootWorkspaceId}
        workBinding={workBinding}
        onSubmitted={onSubmitted}
        onResolved={onDismissed}
      />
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
  const workspaceNodesById = useMemo(
    () =>
      new Map(
        Array.isArray(tree.data?.nodes)
          ? tree.data.nodes.map((node) => [node.workspaceId, node] as const)
          : [],
      ),
    [tree.data],
  );
  const rootWorkspaceId = useMemo(
    () =>
      Array.isArray(tree.data?.nodes)
        ? tree.data.nodes.find((node) => node.parentWorkspaceId === null)
            ?.workspaceId
        : undefined,
    [tree.data],
  );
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
  const childWorkspaceIds = useMemo(
    () =>
      new Set(
        Array.isArray(tree.data?.nodes)
          ? tree.data.nodes
              .filter((node) => node.parentWorkspaceId != null)
              .map((node) => node.workspaceId)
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
  const onBlockerDismissed = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["view"] });
  };
  const rows = query.data?.rows ?? [];
  const pendingActivationRows = rows.filter(
    (row) => row.source === "WorkspaceResourceActivationPending",
  );
  const resourceActivationPending = pendingActivationRows.length > 0;
  const firstChildActivationRow = pendingActivationRows.find((row) =>
    childWorkspaceIds.has(row.targetWorkspaceId),
  );
  const onlyChildActivationPending =
    resourceActivationPending &&
    pendingActivationRows.every((row) =>
      childWorkspaceIds.has(row.targetWorkspaceId),
    );
  const sourceCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let unknownCount = 0;
    for (const row of rows) {
      if (Object.hasOwn(ATTENTION_SOURCE_MAP, row.source)) {
        counts.set(row.source, (counts.get(row.source) ?? 0) + 1);
      } else {
        unknownCount += 1;
      }
    }
    return { counts, unknownCount };
  }, [rows]);
  const presentKnownSources: ReadonlyArray<string> =
    ATTENTION_SOURCES_LIST.filter(
      (source) => (sourceCounts.counts.get(source) ?? 0) > 0,
    );
  const hasUnknownSources = sourceCounts.unknownCount > 0;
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
      {!query.isError && resourceActivationPending ? (
        <div className={styles.staleProblem} role="status">
          {onlyChildActivationPending &&
          firstChildActivationRow !== undefined &&
          firstChildActivationRow.summaryRef === BOILERPLATE_ACTIVATION_SUMMARY
            ? t("views.attentionPage.childActivationPendingBanner", {
                name:
                  workspaceNames.get(
                    firstChildActivationRow.targetWorkspaceId,
                  ) ?? t("views.workspace.titleFallback"),
              })
            : t("views.attentionPage.activationPendingBanner")}
        </div>
      ) : null}
      {query.isPending ? (
        <Empty>{t("views.attentionPage.loading")}</Empty>
      ) : query.isError && query.data === undefined ? (
        <div className={styles.staleProblem}>
          <p role="status">{t("views.attentionPage.loadActivationWarning")}</p>
          <ProblemCard
            problem={query.error as unknown as Problem}
            onRetry={() => {
              void query.refetch();
            }}
          />
        </div>
      ) : (
        <>
          {query.isError ? (
            <div className={styles.staleProblem}>
              <p role="status">
                {t("views.attentionPage.loadActivationWarning")}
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
                  aria-label={t("views.attentionPage.filterAll")}
                  aria-pressed={sourceFilter.kind === "all"}
                  onClick={() => selectSource({ kind: "all" })}
                >
                  <span>{t("views.attentionPage.filterAll")}</span>
                  <span
                    aria-hidden="true"
                    className="font-mono text-caption text-subtle tabular-nums"
                  >
                    {rows.length}
                  </span>
                </button>
                {presentKnownSources.map((source) => {
                  const sourceResolved = resolveEnumLabel(
                    ATTENTION_SOURCE_MAP,
                    source,
                    t,
                  );
                  const count = sourceCounts.counts.get(source) ?? 0;
                  return (
                    <button
                      key={source}
                      type="button"
                      className={styles.chip}
                      aria-label={sourceResolved.label}
                      aria-pressed={
                        sourceFilter.kind === "known" &&
                        sourceFilter.source === source
                      }
                      onClick={() => selectSource({ kind: "known", source })}
                    >
                      <span>{sourceResolved.label}</span>
                      <span
                        aria-hidden="true"
                        className="font-mono text-caption text-subtle tabular-nums"
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
                {hasUnknownSources ? (
                  <button
                    type="button"
                    className={styles.chip}
                    aria-label={t("views.attentionPage.unknownSource")}
                    aria-pressed={sourceFilter.kind === "unknown"}
                    onClick={() => selectSource({ kind: "unknown" })}
                  >
                    <span>{t("views.attentionPage.unknownSource")}</span>
                    <span
                      aria-hidden="true"
                      className="font-mono text-caption text-subtle tabular-nums"
                    >
                      {sourceCounts.unknownCount}
                    </span>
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
                              const rowWorkspaceName =
                                workspaceNames.get(row.targetWorkspaceId) ??
                                t("views.workspace.titleFallback");
                              const rowDisplaySummary =
                                formatAttentionRowSummary(row, t, {
                                  workspaceName: rowWorkspaceName,
                                  isChildWorkspace: childWorkspaceIds.has(
                                    row.targetWorkspaceId,
                                  ),
                                });
                              return (
                                <li key={rowId(row)}>
                                  <button
                                    type="button"
                                    className={styles.rowButton}
                                    aria-pressed={rowId(row) === activeRowId}
                                    onClick={() => setSelectedId(rowId(row))}
                                  >
                                    <span className="flex w-full items-baseline justify-between gap-2">
                                      <span className="min-w-0 font-medium text-small text-foreground wrap-anywhere">
                                        {rowDisplaySummary}
                                      </span>
                                      <span className="shrink-0 text-caption text-subtle">
                                        <TimeText at={row.occurredAt} />
                                      </span>
                                    </span>
                                    <span className={styles.rowMeta}>
                                      {rowSourceResolved.known ? (
                                        <span className="text-caption text-muted-foreground">
                                          {rowSourceResolved.label}
                                        </span>
                                      ) : (
                                        <EnumBadge
                                          label={rowSourceResolved.label}
                                          raw={rowSourceResolved.raw}
                                          known={rowSourceResolved.known}
                                          tone="muted"
                                        />
                                      )}
                                      <span
                                        aria-hidden="true"
                                        className="text-border-strong"
                                      >
                                        ·
                                      </span>
                                      <span className={styles.targetPreview}>
                                        {rowWorkspaceName}
                                      </span>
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
                        childWorkspaceIds={childWorkspaceIds}
                        rootWorkspaceId={rootWorkspaceId}
                        workBinding={
                          selected === null
                            ? undefined
                            : deriveAttentionRowWorkBinding(
                                selected,
                                workspaceNodesById.get(
                                  selected.targetWorkspaceId,
                                )?.currentWork,
                              )
                        }
                        projectId={route.projectId}
                        actor={session.actor ?? ""}
                        token={session.token ?? undefined}
                        onSubmitted={onSubmitted}
                        onDismissed={onBlockerDismissed}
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
                      childWorkspaceIds={childWorkspaceIds}
                      rootWorkspaceId={rootWorkspaceId}
                      workBinding={
                        selected === null
                          ? undefined
                          : deriveAttentionRowWorkBinding(
                              selected,
                              workspaceNodesById.get(selected.targetWorkspaceId)
                                ?.currentWork,
                            )
                      }
                      projectId={route.projectId}
                      actor={session.actor ?? ""}
                      token={session.token ?? undefined}
                      onSubmitted={onSubmitted}
                      onDismissed={onBlockerDismissed}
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
