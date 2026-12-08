import { useMemo, useState } from "react";
import { useI18n } from "../i18n/I18nProvider.js";
import { Icon } from "./Icon.js";

interface ParsedMermaidEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
}

const parseSimpleMermaidFlow = (
  source: string,
): {
  readonly nodes: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
  readonly edges: ReadonlyArray<ParsedMermaidEdge>;
} => {
  const nodeMap = new Map<string, string>();
  const edges: ParsedMermaidEdge[] = [];
  const register = (raw: string): string => {
    const bracket = /^([A-Za-z0-9_-]+)\s*\[["']?([^\]"']+)["']?\]$/u.exec(
      raw.trim(),
    );
    if (bracket !== null) {
      const id = bracket[1] ?? raw.trim();
      nodeMap.set(id, (bracket[2] ?? id).replace(/\\n/gu, " "));
      return id;
    }
    const id = raw.trim().replace(/[^A-Za-z0-9_-]/gu, "");
    if (id.length > 0 && !nodeMap.has(id)) nodeMap.set(id, id);
    return id;
  };

  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (
      line.length === 0 ||
      line.startsWith("%%") ||
      /^(?:flowchart|graph)\s+/iu.test(line)
    ) {
      continue;
    }
    const arrow = /^(.+?)\s*--(?:>|\s+([^->]+?)\s*-->)\s*(.+)$/u.exec(line);
    if (arrow !== null) {
      const from = register(arrow[1] ?? "");
      const to = register(arrow[3] ?? "");
      const label = arrow[2]?.trim();
      if (from.length > 0 && to.length > 0) {
        edges.push({ from, to, ...(label ? { label } : {}) });
      }
    }
  }
  return {
    nodes: [...nodeMap.entries()].map(([id, label]) => ({ id, label })),
    edges,
  };
};

export function RichArtifactPreview({
  language,
  code,
}: {
  readonly language: "mermaid" | "html" | "svg" | "math";
  readonly code: string;
}) {
  const { t } = useI18n();
  const [override, setOverride] = useState<{
    readonly language: "mermaid" | "html" | "svg" | "math";
    readonly code: string;
    readonly showSource: boolean;
  } | null>(null);
  const showSource =
    override !== null &&
    override.language === language &&
    override.code === code
      ? override.showSource
      : language === "html" || language === "svg";
  const mermaidGraph = useMemo(
    () => (language === "mermaid" ? parseSimpleMermaidFlow(code) : null),
    [language, code],
  );

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-solid border-border/70 bg-card">
      <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-border/65 bg-surface-subtle/70 px-3 py-1.5 font-mono text-caption text-muted-foreground">
        <span>Artifact · {language.toUpperCase()}</span>
        <button
          type="button"
          onClick={() =>
            setOverride({ language, code, showSource: !showSource })
          }
          className="arbor-ui-ease inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-solid border-border/70 bg-card px-2 py-0.5 font-sans text-caption text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        >
          <Icon name={showSource ? "eye" : "code"} size={12} />
          <span>
            {showSource
              ? t("studio.artifactPreview")
              : t("studio.artifactSource")}
          </span>
        </button>
      </div>
      {showSource ? (
        <pre className="m-0 overflow-x-auto p-3 font-mono text-small text-foreground">
          <code>{code}</code>
        </pre>
      ) : language === "html" || language === "svg" ? (
        <iframe
          title={`Sandboxed ${language} preview`}
          sandbox="allow-scripts"
          srcDoc={
            language === "svg"
              ? `<!doctype html><html><body style="margin:8px;display:flex;justify-content:center;">${code}</body></html>`
              : code
          }
          className="h-72 w-full border-0 bg-card"
        />
      ) : language === "math" ? (
        <div className="overflow-x-auto px-4 py-3 text-center font-mono text-body text-foreground">
          {code}
        </div>
      ) : (
        <div className="overflow-x-auto p-3">
          {mermaidGraph !== null && mermaidGraph.nodes.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {mermaidGraph.nodes.map((node) => (
                <span
                  key={node.id}
                  className="rounded-md border border-solid border-primary/50 bg-surface-subtle px-2.5 py-1 text-caption font-medium text-foreground"
                >
                  {node.label}
                </span>
              ))}
              {mermaidGraph.edges.length > 0 ? (
                <div className="mt-1.5 flex w-full flex-col gap-1 border-0 border-t border-solid border-border/60 pt-1.5 font-mono text-caption text-muted-foreground">
                  {mermaidGraph.edges.map((edge) => (
                    <span key={`${edge.from}->${edge.to}-${edge.label ?? ""}`}>
                      {edge.from} → {edge.to}
                      {edge.label ? ` (${edge.label})` : ""}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <pre className="m-0 overflow-x-auto font-mono text-small text-foreground">
              <code>{code}</code>
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
