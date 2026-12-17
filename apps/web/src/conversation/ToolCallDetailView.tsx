import type {
  InlineToolEventSummary,
  ToolProposalDetails,
} from "@arbor/api-contracts";
import { Badge } from "../components/Badge.js";
import { Button } from "../components/Button.js";
import { Icon } from "../components/Icon.js";
import { MarkdownContent } from "../components/MarkdownContent.js";
import { useI18n } from "../i18n/I18nProvider.js";
import type { TranslateFn } from "../i18n/types.js";
import {
  isSemanticCpuToolName,
  SemanticCpuToolCard,
} from "./SemanticCpuToolCard.js";

const FILE_TOOLS = new Set([
  "write",
  "edit",
  "multi_edit",
  "patch",
  "read",
  "list",
  "delete",
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
]);

const PROPOSAL_TOOLS = new Set([
  "propose_workspace",
  "arbor_propose_child_workspace",
]);

function safeParseJsonRecord(
  raw: string | undefined,
): Record<string, unknown> | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readStringField(
  obj: Record<string, unknown> | null,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (obj === null) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function readTargetPath(
  obj: Record<string, unknown> | null,
): string | undefined {
  if (obj === null) return undefined;
  const direct = readStringField(obj, [
    "filePath",
    "file_path",
    "path",
    "target_file",
    "Path",
  ]);
  if (direct !== undefined) return direct;
  const target = obj.target;
  if (typeof target === "object" && target !== null && !Array.isArray(target)) {
    return readStringField(target as Record<string, unknown>, ["path"]);
  }
  return undefined;
}

function formatLineRangeSuffix(obj: Record<string, unknown> | null): string {
  if (obj === null) return "";
  const start =
    typeof obj.startLine === "number"
      ? obj.startLine
      : typeof obj.StartLine === "number"
        ? obj.StartLine
        : undefined;
  const end =
    typeof obj.endLine === "number"
      ? obj.endLine
      : typeof obj.EndLine === "number"
        ? obj.EndLine
        : undefined;
  if (start !== undefined && end !== undefined) {
    return `:${String(start)}-${String(end)}`;
  }
  if (start !== undefined) {
    return `:${String(start)}+`;
  }
  return "";
}

export function resolveToolHeaderSummary(
  event: InlineToolEventSummary,
): string | undefined {
  if (FILE_TOOLS.has(event.toolName)) {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const rangeSuffix =
      event.toolName === "read" || event.toolName === "read_file"
        ? formatLineRangeSuffix(parsed)
        : "";
    if (event.filePath !== undefined && event.filePath.trim().length > 0) {
      return `${event.filePath.trim()}${rangeSuffix}`;
    }
    const parsedPath = readTargetPath(parsed);
    if (parsedPath !== undefined) return `${parsedPath}${rangeSuffix}`;
    if (
      event.summary !== undefined &&
      !/^\s*(?:content|oldString|newString|patch)\s*:/iu.test(event.summary)
    ) {
      return event.summary;
    }
    return undefined;
  }

  if (event.toolName === "move") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const srcObj =
      typeof parsed?.source === "object" &&
      parsed.source !== null &&
      !Array.isArray(parsed.source)
        ? (parsed.source as Record<string, unknown>)
        : null;
    const src = readStringField(srcObj, ["path"]);
    const dst = readTargetPath(parsed);
    if (src !== undefined && dst !== undefined) return `${src} → ${dst}`;
    if (dst !== undefined) return dst;
  }

  if (event.toolName === "glob") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const pattern = readStringField(parsed, ["pattern"]);
    const base = readTargetPath(parsed);
    if (pattern !== undefined) {
      return base !== undefined && base !== "."
        ? `${base}/${pattern}`
        : pattern;
    }
  }

  if (event.toolName === "grep") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const query = readStringField(parsed, ["query", "pattern"]);
    const base = readTargetPath(parsed);
    if (query !== undefined) {
      return base !== undefined && base !== "." ? `${query} · ${base}` : query;
    }
  }

  if (event.toolName === "fetch") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const url = readStringField(parsed, ["url"]);
    if (url !== undefined) return url;
  }

  if (event.toolName === "websearch" || event.toolName === "search_web") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const query = readStringField(parsed, ["query"]);
    if (query !== undefined) return query;
  }

  if (event.toolName === "code_intelligence") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const detail = readStringField(parsed, [
      "symbol",
      "path",
      "query",
      "action",
    ]);
    if (detail !== undefined) return detail;
  }

  if (event.toolName === "load_skill") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const skillId = readStringField(parsed, ["skillId"]);
    if (skillId !== undefined) return skillId;
  }

  if (event.toolName === "background_process") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const detail = readStringField(parsed, ["command", "processId", "action"]);
    if (detail !== undefined) return detail;
  }

  if (event.toolName === "memory_read" || event.toolName === "memory_write") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const detail = readStringField(parsed, [
      "title",
      "query",
      "category",
      "id",
      "action",
    ]);
    if (detail !== undefined) return detail;
  }

  if (PROPOSAL_TOOLS.has(event.toolName)) {
    if (event.proposalDetails?.workspaceName) {
      return event.proposalDetails.workspaceName;
    }
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const parsedName = readStringField(parsed, ["name", "workspaceName"]);
    if (parsedName !== undefined) return parsedName;
  }

  if (event.toolName === "shell") {
    if (event.summary !== undefined && event.summary.trim().length > 0) {
      return event.summary.trim();
    }
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const cmd = readStringField(parsed, ["command", "cmd", "CommandLine"]);
    if (cmd !== undefined) return cmd;
  }

  if (event.toolName === "dispatch_executor") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const goal = readStringField(parsed, ["goal"]);
    if (goal !== undefined) return goal;
  }

  if (event.toolName === "mem") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const action = readStringField(parsed, ["action"]);
    const key = readStringField(parsed, ["key"]);
    if (action !== undefined && key !== undefined) return `${action} ${key}`;
    if (key !== undefined) return key;
  }

  if (event.toolName === "workspace_memory_read") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const slug = readStringField(parsed, ["slug"]);
    if (slug !== undefined) return `${slug}.md`;
  }

  if (event.toolName === "wait_external") {
    const parsed = safeParseJsonRecord(event.argumentsPreview);
    const reason = readStringField(parsed, ["reason"]);
    if (reason !== undefined) return reason;
  }

  return event.summary;
}

export function resolveProposalDetailsFromTool(
  event: InlineToolEventSummary,
): ToolProposalDetails | undefined {
  if (event.proposalDetails !== undefined) return event.proposalDetails;
  if (!PROPOSAL_TOOLS.has(event.toolName)) return undefined;
  const parsed = safeParseJsonRecord(event.argumentsPreview);
  if (parsed === null) return undefined;
  const draft =
    typeof parsed.responsibilityDraft === "object" &&
    parsed.responsibilityDraft !== null
      ? (parsed.responsibilityDraft as Record<string, unknown>)
      : null;
  const toStringList = (val: unknown): ReadonlyArray<string> | undefined =>
    Array.isArray(val)
      ? val.filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        )
      : undefined;
  const workspaceName = readStringField(parsed, ["name", "workspaceName"]);
  const purpose =
    readStringField(draft, ["purpose"]) ?? readStringField(parsed, ["purpose"]);
  const ownedResponsibilities =
    toStringList(draft?.ownedResponsibilities) ??
    toStringList(parsed.ownedResponsibilities);
  const includes =
    toStringList(draft?.includes) ?? toStringList(parsed.includes);
  const excludes =
    toStringList(draft?.excludes) ?? toStringList(parsed.excludes);
  const rationale = readStringField(parsed, ["rationale"]);
  const initialPrompt = readStringField(parsed, ["initialPrompt"]);
  const rawDepthHint = parsed.formationDepthHint;
  const formationDepthHint: "Single" | "Recursive" | undefined =
    rawDepthHint === "Single" || rawDepthHint === "Recursive"
      ? rawDepthHint
      : undefined;
  const plannedSubdivisions = toStringList(parsed.plannedSubdivisions);
  const parsedResult = safeParseJsonRecord(event.resultPreview);
  const createdWorkspaceId = readStringField(parsedResult, [
    "createdWorkspaceId",
  ]);
  if (
    workspaceName === undefined &&
    purpose === undefined &&
    ownedResponsibilities === undefined &&
    includes === undefined &&
    rationale === undefined &&
    initialPrompt === undefined &&
    formationDepthHint === undefined &&
    plannedSubdivisions === undefined &&
    createdWorkspaceId === undefined
  ) {
    return undefined;
  }
  return {
    ...(workspaceName !== undefined ? { workspaceName } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    ...(ownedResponsibilities !== undefined ? { ownedResponsibilities } : {}),
    ...(includes !== undefined ? { includes } : {}),
    ...(excludes !== undefined ? { excludes } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
    ...(initialPrompt !== undefined ? { initialPrompt } : {}),
    ...(formationDepthHint !== undefined ? { formationDepthHint } : {}),
    ...(plannedSubdivisions !== undefined ? { plannedSubdivisions } : {}),
    ...(createdWorkspaceId !== undefined ? { createdWorkspaceId } : {}),
  };
}

function proposalStateBadgeMeta(
  state: string | undefined,
  t: TranslateFn,
): {
  readonly label: string;
  readonly tone: "attention" | "leaf" | "danger" | "muted";
} | null {
  if (state === undefined || state.trim().length === 0) return null;
  const normalized = state.toLowerCase();
  if (normalized === "pending") {
    return { label: t("studio.toolProposalStatePending"), tone: "attention" };
  }
  if (normalized === "approved" || normalized === "fulfilled") {
    return { label: t("studio.toolProposalStateApproved"), tone: "leaf" };
  }
  if (normalized === "rejected") {
    return { label: t("studio.toolProposalStateRejected"), tone: "danger" };
  }
  return { label: state, tone: "muted" };
}

function formatArgsPreview(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function ProposalDetailsBody({
  details,
  onEnterChildWorkspace,
}: {
  readonly details: ToolProposalDetails;
  readonly onEnterChildWorkspace?: ((workspaceId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const stateMeta = proposalStateBadgeMeta(details.proposalState, t);
  const isAutoCreated =
    details.createdWorkspaceId !== undefined &&
    details.createdWorkspaceId.length > 0;
  const targetChildWorkspaceId = isAutoCreated
    ? details.createdWorkspaceId
    : details.childWorkspaceId !== undefined &&
        details.childWorkspaceId.length > 0
      ? details.childWorkspaceId
      : undefined;

  return (
    <div
      data-testid="structured-proposal-card"
      className="mt-1 mb-0.5 flex flex-col gap-2 rounded-md border border-solid border-border/70 bg-card p-2.5 font-sans text-caption text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <strong className="font-sans text-small font-semibold text-foreground">
            {details.workspaceName ?? t("studio.toolProposalHeading")}
          </strong>
          {isAutoCreated ? (
            <Badge tone="leaf" data-testid="proposal-auto-created-badge">
              {t("studio.toolProposalAutoCreated")}
            </Badge>
          ) : stateMeta !== null ? (
            <Badge tone={stateMeta.tone}>{stateMeta.label}</Badge>
          ) : null}
          {details.formationDepthHint !== undefined ? (
            <Badge
              tone={
                details.formationDepthHint === "Recursive" ? "sky" : "muted"
              }
              data-testid="proposal-depth-hint-badge"
            >
              {details.formationDepthHint === "Recursive"
                ? t("studio.toolProposalDepthRecursive")
                : t("studio.toolProposalDepthSingle")}
            </Badge>
          ) : null}
        </div>
        {targetChildWorkspaceId !== undefined &&
        onEnterChildWorkspace !== undefined ? (
          <Button
            type="button"
            variant="quiet"
            className="min-h-6 h-6 px-2 py-0 text-caption text-primary"
            onClick={() => onEnterChildWorkspace(targetChildWorkspaceId)}
          >
            {t("studio.toolProposalEnterChild")}
          </Button>
        ) : null}
      </div>

      {details.plannedSubdivisions && details.plannedSubdivisions.length > 0 ? (
        <div
          className="flex flex-col gap-1"
          data-testid="proposal-planned-subdivisions"
        >
          <span className="font-medium text-subtle">
            {t("studio.toolProposalPlannedSubdivisions")}
          </span>
          <div className="flex flex-wrap gap-1">
            {details.plannedSubdivisions.map((item) => (
              <span
                key={item}
                className="rounded-xs border border-solid border-border/65 bg-surface-subtle/80 px-1.5 py-0.5 font-sans text-caption text-foreground"
              >
                {item}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {details.purpose ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-subtle">
            {t("studio.toolProposalPurpose")}
          </span>
          <p className="m-0 leading-[1.65] text-foreground">
            {details.purpose}
          </p>
        </div>
      ) : null}

      {details.ownedResponsibilities &&
      details.ownedResponsibilities.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-subtle">
            {t("studio.toolProposalResponsibilities")}
          </span>
          <ul className="m-0 list-disc space-y-0.5 pl-4 text-muted-foreground">
            {details.ownedResponsibilities.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {details.includes && details.includes.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium text-subtle">
            {t("studio.toolProposalIncludes")}
          </span>
          <div className="flex flex-wrap gap-1">
            {details.includes.map((pattern) => (
              <code
                key={pattern}
                className="rounded-xs border border-solid border-border/70 bg-surface-subtle px-1.5 py-0.5 font-mono text-caption text-foreground"
              >
                {pattern}
              </code>
            ))}
          </div>
        </div>
      ) : null}

      {details.excludes && details.excludes.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium text-subtle">
            {t("studio.toolProposalExcludes")}
          </span>
          <div className="flex flex-wrap gap-1">
            {details.excludes.map((pattern) => (
              <code
                key={pattern}
                className="rounded-xs border border-solid border-border/60 bg-surface-subtle/60 px-1.5 py-0.5 font-mono text-caption text-muted-foreground"
              >
                {pattern}
              </code>
            ))}
          </div>
        </div>
      ) : null}

      {details.rationale ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-subtle">
            {t("studio.toolProposalRationale")}
          </span>
          <p className="m-0 leading-[1.65] text-muted-foreground">
            {details.rationale}
          </p>
        </div>
      ) : null}

      {details.initialPrompt ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-subtle">
            {t("studio.toolProposalInitialPrompt")}
          </span>
          <div className="arbor-thin-scroll max-h-56 overflow-y-auto rounded-md border border-solid border-border/60 bg-surface-subtle/60 px-3 py-2">
            <MarkdownContent
              content={details.initialPrompt}
              className="text-caption leading-[1.6]"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function ToolCallDetailBody({
  event,
  onEnterChildWorkspace,
}: {
  readonly event: InlineToolEventSummary;
  readonly onEnterChildWorkspace?: ((workspaceId: string) => void) | undefined;
}) {
  const { t } = useI18n();
  const proposalDetails = resolveProposalDetailsFromTool(event);

  if (proposalDetails !== undefined) {
    return (
      <ProposalDetailsBody
        details={proposalDetails}
        onEnterChildWorkspace={onEnterChildWorkspace}
      />
    );
  }

  if (isSemanticCpuToolName(event.toolName)) {
    return <SemanticCpuToolCard event={event} />;
  }

  if (event.toolName === "shell") {
    const command = resolveToolHeaderSummary(event) ?? event.argumentsPreview;
    return (
      <div className="mt-1 mb-0.5 flex flex-col gap-1.5 rounded-md border border-solid border-border/65 bg-surface-subtle p-2">
        {command ? (
          <div className="flex items-start justify-between gap-2">
            <code className="min-w-0 flex-1 font-mono text-caption break-all text-foreground">
              $ {command}
            </code>
            {event.exitCode !== undefined && event.exitCode !== null ? (
              <Badge tone={event.exitCode === 0 ? "leaf" : "danger"}>
                {t("devtoolsOps.diffReview.exitCodeBadge", {
                  code: event.exitCode,
                })}
              </Badge>
            ) : null}
          </div>
        ) : null}
        {event.resultPreview ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-sans text-caption font-medium text-subtle">
              {t("studio.toolActivityResultSection")}
            </span>
            <pre className="arbor-thin-scroll m-0 max-h-48 overflow-auto rounded-sm border border-solid border-border/60 bg-card px-2 py-1.5 font-mono text-caption leading-snug whitespace-pre-wrap text-muted-foreground">
              {event.resultPreview}
            </pre>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-1 mb-0.5 flex flex-col gap-1.5">
      {event.argumentsPreview ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-sans text-caption font-medium text-subtle">
            {t("studio.toolActivityArgsSection")}
          </span>
          <pre className="arbor-thin-scroll m-0 max-h-40 overflow-auto rounded-md border border-solid border-border/65 bg-surface-subtle px-2.5 py-1.5 font-mono text-caption leading-snug whitespace-pre-wrap text-muted-foreground">
            {formatArgsPreview(event.argumentsPreview)}
          </pre>
        </div>
      ) : null}
      {event.resultPreview ? (
        <div className="flex flex-col gap-0.5">
          <span className="font-sans text-caption font-medium text-subtle">
            {t("studio.toolActivityResultSection")}
          </span>
          <pre className="arbor-thin-scroll m-0 max-h-40 overflow-auto rounded-md border border-solid border-border/65 bg-card px-2.5 py-1.5 font-mono text-caption leading-snug whitespace-pre-wrap text-muted-foreground">
            {event.resultPreview}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export function ToolStatusIcon({
  status,
}: {
  readonly status: InlineToolEventSummary["status"];
}) {
  if (status === "running") {
    return (
      <Icon
        name="loader"
        size={11}
        className="shrink-0 text-accent-foreground motion-safe:animate-spin"
      />
    );
  }
  if (status === "done") {
    return <Icon name="check" size={11} className="shrink-0 text-primary" />;
  }
  return (
    <Icon name="x-circle" size={11} className="shrink-0 text-destructive" />
  );
}
