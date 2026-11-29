import { Highlight, type PrismTheme } from "prism-react-renderer";
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
import { type ResolvedTheme, useTheme } from "../theme/ThemeProvider.js";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";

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

export function MarkdownCodeBlock({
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

  const copyLabel =
    copyState === "copied"
      ? t("views.markdown.copiedCode")
      : copyState === "failed"
        ? t("views.markdown.copyCodeFailed")
        : t("views.markdown.copyCode");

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

  return (
    <div
      className="my-2 overflow-hidden rounded-md border border-solid border-border bg-surface-subtle"
      data-prism-theme={resolvedTheme}
    >
      <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-border bg-card/70 px-3 py-1.5">
        <span className="font-mono text-caption font-semibold text-muted-foreground">
          {displayLanguage}
        </span>
        <Button
          variant="quiet"
          type="button"
          className="min-h-7 min-w-7 gap-1 px-2 py-0.5 text-caption"
          aria-label={copyLabel}
          onClick={() => {
            void handleCopy();
          }}
        >
          <Icon name={copyState === "copied" ? "check" : "copy"} size={14} />
          <span>{copyLabel}</span>
        </Button>
      </div>
      <Highlight theme={prismTheme} code={code} language={prismLanguage}>
        {({ className, style, tokens, getLineProps, getTokenProps }) => (
          <pre
            className={`${className} m-0 overflow-x-auto p-3 font-mono text-small leading-[1.55]`}
            style={style}
          >
            <code>
              {tokens.map((line, lineIndex) => {
                const lineProps = getLineProps({ line });
                return (
                  <div
                    key={String(lineIndex)}
                    {...lineProps}
                    className={`${lineProps.className} min-h-[1.2em]`}
                  >
                    {line.map((token, tokenIndex) => {
                      const tokenProps = getTokenProps({ token });
                      return <span key={String(tokenIndex)} {...tokenProps} />;
                    })}
                  </div>
                );
              })}
            </code>
          </pre>
        )}
      </Highlight>
    </div>
  );
}

export default MarkdownCodeBlock;
