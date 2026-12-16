import { Highlight, type PrismTheme } from "prism-react-renderer";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
import { cn } from "../lib/utils.js";
import { type ResolvedTheme, useTheme } from "../theme/ThemeProvider.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";

const COLLAPSE_LINE_THRESHOLD = 28;
const PREVIEW_LINE_COUNT = 18;

const EXTENSION_BY_LANGUAGE: Readonly<Record<string, string>> = {
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  javascript: "js",
  js: "js",
  jsx: "jsx",
  python: "py",
  py: "py",
  bash: "sh",
  sh: "sh",
  shell: "sh",
  zsh: "sh",
  json: "json",
  yaml: "yml",
  yml: "yml",
  markdown: "md",
  md: "md",
  sql: "sql",
  css: "css",
  html: "html",
  rust: "rs",
  go: "go",
};

function createArborPrismTheme(resolvedTheme: ResolvedTheme): PrismTheme {
  const surfaceBackground =
    resolvedTheme === "dark" ? "var(--arbor-paper-2)" : "var(--arbor-paper-2)";
  return {
    plain: {
      color: "var(--arbor-ink)",
      backgroundColor: surfaceBackground,
    },
    styles: [
      {
        types: ["comment", "prolog", "doctype", "cdata"],
        style: {
          color: "var(--arbor-muted)",
          fontStyle: "italic",
        },
      },
      {
        types: ["punctuation", "operator"],
        style: {
          color: "var(--arbor-ink-soft)",
        },
      },
      {
        types: ["property", "tag", "boolean", "number", "constant", "symbol"],
        style: {
          color: "var(--arbor-attention)",
        },
      },
      {
        types: [
          "selector",
          "attr-name",
          "string",
          "char",
          "builtin",
          "inserted",
        ],
        style: {
          color: "var(--arbor-leaf-bright)",
        },
      },
      {
        types: ["url", "entity", "variable"],
        style: {
          color: "var(--arbor-sky)",
        },
      },
      {
        types: ["atrule", "attr-value", "keyword", "function", "class-name"],
        style: {
          color: "var(--arbor-branch)",
          fontWeight: "600",
        },
      },
      {
        types: ["regex", "important", "deleted"],
        style: {
          color: "var(--arbor-danger-ink)",
        },
      },
    ],
  };
}

export default function MarkdownCodeBlock({
  code,
  language,
}: {
  readonly code: string;
  readonly language: string;
}) {
  const { t } = useI18n();
  const { resolvedTheme } = useTheme();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const prismTheme = useMemo(
    () => createArborPrismTheme(resolvedTheme),
    [resolvedTheme],
  );
  const normalizedLanguage = language.trim();
  const displayLanguage =
    normalizedLanguage.length > 0
      ? normalizedLanguage
      : t("views.markdown.defaultCodeLanguage");
  const prismLanguage =
    normalizedLanguage.length > 0 ? normalizedLanguage : "text";

  const totalLines = useMemo(() => code.split(/\r?\n/u).length, [code]);
  const isCollapsible = totalLines > COLLAPSE_LINE_THRESHOLD;

  const copyLabel =
    copyState === "copied"
      ? t("views.markdown.copiedCode")
      : copyState === "failed"
        ? t("views.markdown.copyCodeFailed")
        : t("views.markdown.copyCode");

  const wrapLabel = wrapped ? t("studio.codeUnwrap") : t("studio.codeWrap");

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopyState("idle");
    }, 1800);
  };

  const handleDownload = (): void => {
    const ext =
      EXTENSION_BY_LANGUAGE[normalizedLanguage.toLowerCase()] ?? "txt";
    const blob = new Blob([code], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `arbor-snippet.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="my-2.5 overflow-hidden rounded-lg border border-solid border-border/75 bg-surface-subtle"
      data-prism-theme={resolvedTheme}
    >
      <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-border/65 bg-card/75 px-3 py-1">
        <span className="font-mono text-caption font-medium text-muted-foreground">
          {displayLanguage}
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            title={wrapLabel}
            aria-label={wrapLabel}
            aria-pressed={wrapped}
            onClick={() => setWrapped((prev) => !prev)}
            className={cn(
              "inline-flex size-6 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground",
              wrapped ? "bg-accent text-accent-foreground" : "",
            )}
          >
            <Icon name="wrap" size={13} />
          </button>
          <button
            type="button"
            title={t("studio.codeDownload")}
            aria-label={t("studio.codeDownload")}
            onClick={handleDownload}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:bg-surface-subtle hover:text-foreground"
          >
            <Icon name="download" size={13} />
          </button>
          <Button
            variant="quiet"
            type="button"
            className="min-h-7 min-w-7 gap-1 px-2 py-0.5 text-caption"
            aria-label={copyLabel}
            onClick={() => {
              void handleCopy();
            }}
          >
            <Icon name={copyState === "copied" ? "check" : "copy"} size={13} />
            <span>{copyLabel}</span>
          </Button>
        </div>
      </div>
      <Highlight theme={prismTheme} code={code} language={prismLanguage}>
        {({ className, style, tokens, getLineProps, getTokenProps }) => {
          const visibleTokens =
            isCollapsible && !expanded
              ? tokens.slice(0, PREVIEW_LINE_COUNT)
              : tokens;
          return (
            <pre
              className={cn(
                className,
                "m-0 p-3 font-mono text-small leading-[1.55]",
                wrapped ? "whitespace-pre-wrap break-words" : "overflow-x-auto",
              )}
              style={style}
            >
              <code className="font-mono">
                {visibleTokens.map((line, lineIndex) => {
                  const lineProps = getLineProps({ line });
                  return (
                    <div
                      key={String(lineIndex)}
                      {...lineProps}
                      className={cn(lineProps.className, "min-h-[1.2em]")}
                    >
                      {line.map((token, tokenIndex) => {
                        const tokenProps = getTokenProps({ token });
                        return (
                          <span key={String(tokenIndex)} {...tokenProps} />
                        );
                      })}
                    </div>
                  );
                })}
              </code>
            </pre>
          );
        }}
      </Highlight>
      {isCollapsible ? (
        <div className="border-0 border-t border-solid border-border/60 bg-card/65 px-3 py-1">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-sans text-caption font-medium text-muted-foreground hover:text-foreground"
          >
            <Icon
              name={expanded ? "chevron-up" : "chevron-down"}
              size={12}
              className="shrink-0"
            />
            <span>
              {expanded
                ? t("studio.codeCollapseLines")
                : t("studio.codeShowAllLines", { count: totalLines })}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export { MarkdownCodeBlock };
