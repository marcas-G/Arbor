/**
 * F3.2 / Studio V3.1 — Shiki TextMate syntax-highlighted Unified / Split file diff viewer.
 *
 * Lazy-loads `shiki` with `createCssVariablesTheme` + `createJavaScriptRegexEngine`
 * into an async chunk and maps all syntax token styles strictly to Arbor CSS
 * custom properties (`var(--shiki-*)` -> `var(--arbor-*)` in `studio.css`) so
 * both Warm Alabaster and Warm Inkstone themes satisfy WCAG 2.1 AA with zero
 * hardcoded color/font-size literals.
 */
import { useEffect, useMemo, useState } from "react";
import { Button } from "../components/Button.js";
import { Empty } from "../components/Empty.js";
import { MonoText } from "../components/MonoText.js";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { useTheme } from "../theme/ThemeProvider.js";
import type {
  ComputedDiffFile,
  DiffViewMode,
  SplitDiffSide,
  WordSegment,
} from "./diffModel.js";

interface ShikiSpan {
  readonly content: string;
  readonly color?: string | undefined;
  readonly italic?: boolean | undefined;
  readonly bold?: boolean | undefined;
}

interface ArborShikiHighlighter {
  tokenizeLine(code: string, lang: string): ReadonlyArray<ShikiSpan>;
}

const SHIKI_LANGS = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
  "css",
  "html",
  "markdown",
  "shellscript",
  "sql",
  "yaml",
  "python",
] as const;

type SupportedShikiLang = (typeof SHIKI_LANGS)[number];

const SUPPORTED_SET = new Set<string>(SHIKI_LANGS);

const normalizeShikiLang = (lang: string): SupportedShikiLang | null => {
  const lower = lang.trim().toLowerCase();
  if (SUPPORTED_SET.has(lower)) {
    return lower as SupportedShikiLang;
  }
  if (lower === "ts" || lower === "mts" || lower === "cts") return "typescript";
  if (lower === "js" || lower === "mjs" || lower === "cjs") return "javascript";
  if (
    lower === "markup" ||
    lower === "htm" ||
    lower === "xml" ||
    lower === "svg"
  )
    return "html";
  if (
    lower === "sh" ||
    lower === "bash" ||
    lower === "shell" ||
    lower === "zsh"
  )
    return "shellscript";
  if (lower === "yml") return "yaml";
  if (lower === "md" || lower === "mdx") return "markdown";
  if (lower === "py") return "python";
  return null;
};

export const MAX_SHIKI_LINE_LENGTH = 500;
export const DIFF_ROW_CHUNK_SIZE = 400;
const MAX_TOKEN_CACHE_ENTRIES = 4_000;

let cachedHighlighter: ArborShikiHighlighter | null = null;
let highlighterPromise: Promise<ArborShikiHighlighter | null> | null = null;

const loadShikiHighlighter = (): Promise<ArborShikiHighlighter | null> => {
  if (cachedHighlighter !== null) {
    return Promise.resolve(cachedHighlighter);
  }
  if (highlighterPromise === null) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
    ])
      .then(async ([shikiCore, engine]) => {
        const cssTheme = shikiCore.createCssVariablesTheme({
          name: "arbor-studio",
          variablePrefix: "--shiki-",
        });
        const langLoaders = [
          import("shiki/langs/typescript.mjs"),
          import("shiki/langs/tsx.mjs"),
          import("shiki/langs/javascript.mjs"),
          import("shiki/langs/jsx.mjs"),
          import("shiki/langs/json.mjs"),
          import("shiki/langs/css.mjs"),
          import("shiki/langs/html.mjs"),
          import("shiki/langs/markdown.mjs"),
          import("shiki/langs/shellscript.mjs"),
          import("shiki/langs/sql.mjs"),
          import("shiki/langs/yaml.mjs"),
          import("shiki/langs/python.mjs"),
        ];
        const availableSet = new Set<string>(SHIKI_LANGS);
        const tokenCache = new Map<string, ReadonlyArray<ShikiSpan>>();
        const instance = await shikiCore.createHighlighterCore({
          themes: [cssTheme],
          langs: langLoaders,
          engine: engine.createJavaScriptRegexEngine({ forgiving: true }),
        });
        const wrapper: ArborShikiHighlighter = {
          tokenizeLine(code: string, lang: string): ReadonlyArray<ShikiSpan> {
            const resolved = normalizeShikiLang(lang);
            if (
              resolved === null ||
              !availableSet.has(resolved) ||
              code.length === 0 ||
              code.length > MAX_SHIKI_LINE_LENGTH
            ) {
              return [{ content: code }];
            }
            const cacheKey = `${resolved}\u0000${code}`;
            const cached = tokenCache.get(cacheKey);
            if (cached !== undefined) {
              return cached;
            }
            try {
              const { tokens } = instance.codeToTokens(code, {
                lang: resolved,
                theme: "arbor-studio",
              });
              const first = tokens[0] ?? [];
              const mapped: ReadonlyArray<ShikiSpan> = first.map((tok) => ({
                content: tok.content,
                color: tok.color,
                italic:
                  tok.fontStyle !== undefined && (tok.fontStyle & 1) !== 0,
                bold: tok.fontStyle !== undefined && (tok.fontStyle & 2) !== 0,
              }));
              if (tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
                tokenCache.clear();
              }
              tokenCache.set(cacheKey, mapped);
              return mapped;
            } catch {
              return [{ content: code }];
            }
          },
        };
        cachedHighlighter = wrapper;
        return wrapper;
      })
      .catch(() => {
        highlighterPromise = null;
        return null;
      });
  }
  return highlighterPromise;
};

function CodeLineContent({
  code,
  language,
  kind,
  segments,
  highlighter,
}: {
  readonly code: string;
  readonly language: string;
  readonly kind: "context" | "add" | "del" | "empty";
  readonly segments?: ReadonlyArray<WordSegment> | undefined;
  readonly highlighter: ArborShikiHighlighter | null;
}) {
  const spans = useMemo(
    () =>
      highlighter !== null && code.length > 0
        ? highlighter.tokenizeLine(code, language)
        : null,
    [code, highlighter, language],
  );

  if (kind === "empty") {
    return <span aria-hidden="true">&nbsp;</span>;
  }

  const hasWordDiff = segments?.some((seg) => seg.emphasized) === true;

  if (hasWordDiff && segments !== undefined) {
    return (
      <span className="whitespace-pre">
        {segments.map((seg, idx) =>
          seg.emphasized ? (
            <mark
              key={`${String(idx)}-${seg.value.slice(0, 8)}`}
              className={cn(
                "rounded-xs px-0.5 font-semibold text-foreground",
                kind === "add"
                  ? "bg-primary/20"
                  : "bg-destructive-fill/20 line-through",
              )}
            >
              {seg.value}
            </mark>
          ) : (
            <span key={`${String(idx)}-${seg.value.slice(0, 8)}`}>
              {seg.value}
            </span>
          ),
        )}
      </span>
    );
  }

  if (spans === null || code.length === 0) {
    return <span className="whitespace-pre">{code || " "}</span>;
  }

  return (
    <span className="whitespace-pre">
      {spans.map((span, idx) => (
        <span
          key={`${String(idx)}-${span.content.slice(0, 8)}`}
          style={span.color !== undefined ? { color: span.color } : undefined}
          className={cn(span.italic && "italic", span.bold && "font-semibold")}
        >
          {span.content}
        </span>
      ))}
    </span>
  );
}

const rowToneClass = (kind: "context" | "add" | "del" | "empty"): string => {
  switch (kind) {
    case "add":
      return "bg-accent/70 text-foreground";
    case "del":
      return "bg-destructive-fill/10 text-foreground";
    case "empty":
      return "bg-surface-subtle text-muted-foreground";
    default:
      return "bg-card text-foreground";
  }
};

const prefixSymbol = (kind: "context" | "add" | "del" | "empty"): string => {
  switch (kind) {
    case "add":
      return "+";
    case "del":
      return "-";
    default:
      return " ";
  }
};

function SplitCell({
  side,
  language,
  highlighter,
  filePath,
  onSelectLineForComment,
}: {
  readonly side: SplitDiffSide;
  readonly language: string;
  readonly highlighter: ArborShikiHighlighter | null;
  readonly filePath: string;
  readonly onSelectLineForComment?:
    | ((filePath: string, lineNumber: number) => void)
    | undefined;
}) {
  const { t } = useI18n();
  const clickableLine =
    onSelectLineForComment !== undefined && side.lineNumber !== null
      ? side.lineNumber
      : null;
  return (
    <>
      <td
        className={cn(
          "w-11 select-none border-r border-solid border-border px-ui-2 py-0.5 text-right text-caption tabular-nums text-subtle align-top",
          rowToneClass(side.kind),
        )}
      >
        {clickableLine !== null ? (
          <button
            type="button"
            aria-label={t("studio.diffClickLineToComment", {
              line: clickableLine,
            })}
            title={t("studio.diffClickLineToComment", { line: clickableLine })}
            onClick={() => onSelectLineForComment?.(filePath, clickableLine)}
            className="w-full cursor-pointer border-0 bg-transparent p-0 text-right font-mono text-caption tabular-nums text-subtle hover:font-semibold hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
          >
            {clickableLine}
          </button>
        ) : (
          (side.lineNumber ?? "")
        )}
      </td>
      <td
        className={cn(
          "min-w-[14rem] border-r border-solid border-border px-ui-2 py-0.5 font-mono text-caption align-top",
          rowToneClass(side.kind),
        )}
      >
        <span className="mr-ui-1 select-none text-subtle">
          {prefixSymbol(side.kind)}
        </span>
        <CodeLineContent
          code={side.content}
          language={language}
          kind={side.kind}
          segments={side.segments}
          highlighter={highlighter}
        />
      </td>
    </>
  );
}

export function DiffFileViewer({
  file,
  mode,
  onSelectLineForComment,
}: {
  readonly file: ComputedDiffFile;
  readonly mode: DiffViewMode;
  readonly onSelectLineForComment?:
    | ((filePath: string, lineNumber: number) => void)
    | undefined;
}) {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const [highlighter, setHighlighter] = useState<ArborShikiHighlighter | null>(
    () => cachedHighlighter,
  );
  const windowKey = `${file.path}\u0000${mode}`;
  const [rowWindow, setRowWindow] = useState<{
    readonly key: string;
    readonly limit: number;
  }>({ key: windowKey, limit: DIFF_ROW_CHUNK_SIZE });
  const visibleLimit =
    rowWindow.key === windowKey ? rowWindow.limit : DIFF_ROW_CHUNK_SIZE;

  const visibleUnifiedRows = file.unifiedRows.slice(0, visibleLimit);
  const visibleSplitRows = file.splitRows.slice(0, visibleLimit);
  const totalRows =
    mode === "unified" ? file.unifiedRows.length : file.splitRows.length;
  const remainingRows = Math.max(0, totalRows - visibleLimit);

  useEffect(() => {
    let active = true;
    if (highlighter === null) {
      void loadShikiHighlighter().then((loaded) => {
        if (active && loaded !== null) {
          setHighlighter(loaded);
        }
      });
    }
    return () => {
      active = false;
    };
  }, [highlighter]);

  return (
    <div
      className="flex min-w-0 flex-col overflow-hidden rounded-md border border-solid border-border bg-card shadow-card"
      data-diff-mode={mode}
      data-syntax-ready={highlighter !== null ? "true" : "false"}
      data-theme-mode={resolvedTheme}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-solid border-border bg-rail px-ui-3 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <MonoText>{file.path}</MonoText>
          {file.oldPath !== undefined && file.oldPath !== file.path ? (
            <span className="text-caption text-muted-foreground">
              {t("devtoolsOps.diffReview.renamedFrom", {
                oldPath: file.oldPath,
              })}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 font-mono text-caption tabular-nums">
          <span className="font-semibold text-accent-foreground">
            +{file.addedLines}
          </span>
          <span className="font-semibold text-destructive">
            -{file.removedLines}
          </span>
        </div>
      </header>

      {file.unifiedRows.length === 0 ? (
        <div className="p-ui-3">
          <Empty>{t("devtoolsOps.diffReview.noLineChanges")}</Empty>
        </div>
      ) : (
        <div className="arbor-thin-scroll w-full overflow-x-auto [overscroll-behavior-inline:contain]">
          {mode === "unified" ? (
            <table className="w-full border-collapse font-mono text-caption">
              <thead className="sr-only">
                <tr>
                  <th scope="col">{t("devtoolsOps.diffReview.colOldLine")}</th>
                  <th scope="col">{t("devtoolsOps.diffReview.colNewLine")}</th>
                  <th scope="col">{t("devtoolsOps.diffReview.colCode")}</th>
                </tr>
              </thead>
              <tbody>
                {visibleUnifiedRows.map((row) =>
                  row.kind === "hunk" ? (
                    <tr
                      key={row.key}
                      className="border-y border-solid border-border bg-rail text-subtle"
                    >
                      <td
                        colSpan={3}
                        className="px-ui-3 py-1 font-mono text-caption"
                      >
                        {row.header}
                      </td>
                    </tr>
                  ) : (
                    <tr
                      key={row.key}
                      className={cn(
                        "border-b border-solid border-border/50 last:border-b-0",
                        rowToneClass(row.kind),
                      )}
                    >
                      <td className="w-11 select-none whitespace-nowrap border-r border-solid border-border px-ui-2 py-0.5 text-right tabular-nums text-subtle align-top">
                        {onSelectLineForComment !== undefined &&
                        row.newLine === null &&
                        row.oldLine !== null ? (
                          <button
                            type="button"
                            aria-label={t("studio.diffClickLineToComment", {
                              line: row.oldLine,
                            })}
                            title={t("studio.diffClickLineToComment", {
                              line: row.oldLine,
                            })}
                            onClick={() =>
                              onSelectLineForComment(
                                file.path,
                                row.oldLine as number,
                              )
                            }
                            className="group/line inline-flex w-full cursor-pointer items-center justify-end gap-0.5 border-0 bg-transparent p-0 font-mono text-caption tabular-nums text-subtle hover:font-semibold hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <span
                              aria-hidden="true"
                              className="opacity-0 transition-opacity group-hover/line:opacity-100"
                            >
                              +
                            </span>
                            <span>{row.oldLine}</span>
                          </button>
                        ) : (
                          (row.oldLine ?? "")
                        )}
                      </td>
                      <td className="w-11 select-none whitespace-nowrap border-r border-solid border-border px-ui-2 py-0.5 text-right tabular-nums text-subtle align-top">
                        {onSelectLineForComment !== undefined &&
                        row.newLine !== null ? (
                          <button
                            type="button"
                            aria-label={t("studio.diffClickLineToComment", {
                              line: row.newLine,
                            })}
                            title={t("studio.diffClickLineToComment", {
                              line: row.newLine,
                            })}
                            onClick={() =>
                              onSelectLineForComment(
                                file.path,
                                row.newLine as number,
                              )
                            }
                            className="group/line inline-flex w-full cursor-pointer items-center justify-end gap-0.5 border-0 bg-transparent p-0 font-mono text-caption tabular-nums text-subtle hover:font-semibold hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <span
                              aria-hidden="true"
                              className="opacity-0 transition-opacity group-hover/line:opacity-100"
                            >
                              +
                            </span>
                            <span>{row.newLine}</span>
                          </button>
                        ) : (
                          (row.newLine ?? "")
                        )}
                      </td>
                      <td className="px-ui-2 py-0.5 align-top">
                        <span className="mr-ui-1 select-none text-subtle">
                          {prefixSymbol(row.kind)}
                        </span>
                        <CodeLineContent
                          code={row.content}
                          language={file.language}
                          kind={row.kind}
                          segments={row.segments}
                          highlighter={highlighter}
                        />
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full min-w-[36rem] border-collapse font-mono text-caption">
              <thead className="border-b border-solid border-border bg-rail/80 text-left font-sans text-caption text-subtle">
                <tr>
                  <th
                    scope="col"
                    className="w-11 px-ui-2 py-1 text-right font-medium"
                  >
                    <span className="sr-only">
                      {t("devtoolsOps.diffReview.colOldLine")}
                    </span>
                  </th>
                  <th
                    scope="col"
                    className="border-r border-solid border-border px-ui-2 py-1 font-medium"
                  >
                    {t("devtoolsOps.diffReview.colBefore")}
                  </th>
                  <th
                    scope="col"
                    className="w-11 px-ui-2 py-1 text-right font-medium"
                  >
                    <span className="sr-only">
                      {t("devtoolsOps.diffReview.colNewLine")}
                    </span>
                  </th>
                  <th scope="col" className="px-ui-2 py-1 font-medium">
                    {t("devtoolsOps.diffReview.colAfter")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleSplitRows.map((row) =>
                  row.kind === "hunk" ? (
                    <tr
                      key={row.key}
                      className="border-y border-solid border-border bg-rail text-subtle"
                    >
                      <td
                        colSpan={4}
                        className="px-ui-3 py-1 font-mono text-caption"
                      >
                        {row.header}
                      </td>
                    </tr>
                  ) : (
                    <tr
                      key={row.key}
                      className="border-b border-solid border-border/50 last:border-b-0"
                    >
                      <SplitCell
                        side={row.left}
                        language={file.language}
                        highlighter={highlighter}
                        filePath={file.path}
                        onSelectLineForComment={onSelectLineForComment}
                      />
                      <SplitCell
                        side={row.right}
                        language={file.language}
                        highlighter={highlighter}
                        filePath={file.path}
                        onSelectLineForComment={onSelectLineForComment}
                      />
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          )}
          {remainingRows > 0 ? (
            <div className="flex justify-center border-t border-solid border-border bg-rail/60 px-ui-3 py-2">
              <Button
                type="button"
                variant="quiet"
                className="min-h-7 h-7 px-3 py-0 text-caption"
                onClick={() =>
                  setRowWindow({
                    key: windowKey,
                    limit: visibleLimit + DIFF_ROW_CHUNK_SIZE,
                  })
                }
              >
                {t("devtoolsOps.diffReview.showMoreRows", {
                  count: remainingRows,
                })}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
