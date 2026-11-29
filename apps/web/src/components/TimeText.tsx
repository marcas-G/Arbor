import { cn } from "../lib/utils.js";

/** W-01 TimeText: ISO timestamp → localized text; the raw value stays
 * inspectable via the title attribute (and <time datetime>). Accepts either
 * `iso` or `at` so all page and view surfaces share one implementation. */
export function TimeText(
  props:
    | { readonly iso: string; readonly at?: never; readonly className?: string }
    | {
        readonly at: string;
        readonly iso?: never;
        readonly className?: string;
      },
) {
  const raw = props.iso ?? props.at;
  const parsed = new Date(raw);
  const text = Number.isNaN(parsed.getTime())
    ? raw
    : parsed.toLocaleString("zh-CN", { hour12: false });
  return (
    <time
      className={cn(
        "arbor-time arbor-mono font-mono text-small text-muted-foreground tabular-nums",
        props.className,
      )}
      dateTime={raw}
      title={raw}
    >
      {text}
    </time>
  );
}
