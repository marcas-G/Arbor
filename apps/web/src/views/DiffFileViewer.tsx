/**
 * F3.2 — Syntax-highlighted Unified / Split file diff viewer.
 *
 * Lazy-loads `prism-react-renderer@2.4.1` into a separate chunk and maps all
 * syntax token styles strictly to Arbor CSS custom properties (`var(--arbor-*)`)
 * so both Light and Deep Forest Dark themes satisfy WCAG 2.1 AA with zero
 * hardcoded color/font-size literals.
 */
import type { PrismTheme } from "prism-react-renderer";
import { useEffect, useState } from "react";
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

type PrismRendererModule = typeof import("prism-react-renderer");

let cachedPrismModule: PrismRendererModule | null = null;
let prismModulePromise: Promise<PrismRendererModule> | null = null;

const loadPrismRenderer = (): Promise<PrismRendererModule> => {
  if (cachedPrismModule !== null) {
    return Promise.resolve(cachedPrismModule);
  }
  if (prismModulePromise === null) {
    prismModulePromise = import("prism-react-renderer").then((mod) => {
      cachedPrismModule = mod;
      return mod;
    });
  }
  return prismModulePromise;
};

const ARBOR_PRISM_THEME: PrismTheme = {
  plain: {
    color: "var(--arbor-ink)",
    backgroundColor: "transparent",
  },
  styles: [
    {
      types: ["comment", "prolog", "doctype", "cdata"],
      style: { color: "var(--arbor-muted)", fontStyle: "italic" },
    },
    {
      types: ["punctuation", "operator"],
      style: { color: "var(--arbor-ink-soft)" },
    },
    {
      types: ["keyword", "tag", "boolean", "atrule", "selector"],
      style: { color: "var(--arbor-leaf-bright)", fontWeight: "600" },
    },
    {
      types: ["string", "char", "attr-value", "regex", "inserted"],
      style: { color: "var(--arbor-branch)" },
    },
    {
      types: ["function", "class-name", "method", "property", "attr-name"],
      style: { color: "var(--arbor-sky)" },
    },
    {
      types: ["number", "constant", "symbol", "builtin"],
      style: { color: "var(--arbor-attention)" },
    },
    {
      types: ["deleted", "important"],
      style: { color: "var(--arbor-danger-ink)" },
    },
  ],
};

function CodeLineContent({
  code,
  language,
  kind,
  segments,
  prismMod,
}: {
  readonly code: string;
  readonly language: string;
  readonly kind: "context" | "add" | "del" | "empty";
  readonly segments?: ReadonlyArray<WordSegment> | undefined;
  readonly prismMod: PrismRendererModule | null;
}) {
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

  if (prismMod === null || code.length === 0) {
    return <span className="whitespace-pre">{code || " "}</span>;
  }

  const { Highlight } = prismMod;
  return (
    <Highlight theme={ARBOR_PRISM_THEME} code={code} language={language}>
      {({ tokens, getTokenProps }) => {
        const firstLine = tokens[0] ?? [];
        return (
          <span className="whitespace-pre">
            {firstLine.map((token, tokenIdx) => {
              const tokenProps = getTokenProps({ token });
              return (
                <span
                  key={`${String(tokenIdx)}-${token.types.join("-")}`}
                  style={tokenProps.style}
                  className={tokenProps.className}
                >
                  {tokenProps.children}
                </span>
              );
            })}
          </span>
        );
      }}
    </Highlight>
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
  prismMod,
}: {
  readonly side: SplitDiffSide;
  readonly language: string;
  readonly prismMod: PrismRendererModule | null;
}) {
  return (
    <>
      <td
        className={cn(
          "w-12 select-none border-r border-solid border-border px-ui-2 py-0.5 text-right text-caption tabular-nums text-muted-foreground align-top",
          rowToneClass(side.kind),
        )}
      >
        {side.lineNumber ?? ""}
      </td>
      <td
        className={cn(
          "min-w-0 border-r border-solid border-border px-ui-2 py-0.5 font-mono text-caption align-top",
          rowToneClass(side.kind),
        )}
      >
        <span className="mr-ui-1 select-none text-muted-foreground">
          {prefixSymbol(side.kind)}
        </span>
        <CodeLineContent
          code={side.content}
          language={language}
          kind={side.kind}
          segments={side.segments}
          prismMod={prismMod}
        />
      </td>
    </>
  );
}

export function DiffFileViewer({
  file,
  mode,
}: {
  readonly file: ComputedDiffFile;
  readonly mode: DiffViewMode;
}) {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const [prismMod, setPrismMod] = useState<PrismRendererModule | null>(
    () => cachedPrismModule,
  );

  useEffect(() => {
    let active = true;
    if (prismMod === null) {
      void loadPrismRenderer().then((loaded) => {
        if (active) {
          setPrismMod(loaded);
        }
      });
    }
    return () => {
      active = false;
    };
  }, [prismMod]);

  return (
    <div
      className="flex min-w-0 flex-col rounded-md border border-solid border-border bg-card overflow-hidden"
      data-diff-mode={mode}
      data-syntax-ready={prismMod !== null ? "true" : "false"}
      data-theme-mode={resolvedTheme}
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-solid border-border bg-surface-subtle px-ui-3 py-ui-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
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
        <div className="w-full overflow-x-auto [overscroll-behavior-inline:contain]">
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
                {file.unifiedRows.map((row) =>
                  row.kind === "hunk" ? (
                    <tr
                      key={row.key}
                      className="border-y border-solid border-border bg-surface-subtle text-muted-foreground"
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
                      <td className="w-12 select-none border-r border-solid border-border px-ui-2 py-0.5 text-right tabular-nums text-muted-foreground align-top">
                        {row.oldLine ?? ""}
                      </td>
                      <td className="w-12 select-none border-r border-solid border-border px-ui-2 py-0.5 text-right tabular-nums text-muted-foreground align-top">
                        {row.newLine ?? ""}
                      </td>
                      <td className="px-ui-2 py-0.5 align-top">
                        <span className="mr-ui-1 select-none text-muted-foreground">
                          {prefixSymbol(row.kind)}
                        </span>
                        <CodeLineContent
                          code={row.content}
                          language={file.language}
                          kind={row.kind}
                          segments={row.segments}
                          prismMod={prismMod}
                        />
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full border-collapse font-mono text-caption">
              <thead className="sr-only">
                <tr>
                  <th scope="col">{t("devtoolsOps.diffReview.colOldLine")}</th>
                  <th scope="col">{t("devtoolsOps.diffReview.colBefore")}</th>
                  <th scope="col">{t("devtoolsOps.diffReview.colNewLine")}</th>
                  <th scope="col">{t("devtoolsOps.diffReview.colAfter")}</th>
                </tr>
              </thead>
              <tbody>
                {file.splitRows.map((row) =>
                  row.kind === "hunk" ? (
                    <tr
                      key={row.key}
                      className="border-y border-solid border-border bg-surface-subtle text-muted-foreground"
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
                        prismMod={prismMod}
                      />
                      <SplitCell
                        side={row.right}
                        language={file.language}
                        prismMod={prismMod}
                      />
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
