/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "w-full min-w-0 min-h-0 flex flex-1 flex-col gap-ui-3",
  header:
    "flex flex-wrap justify-between gap-ui-3 pb-ui-3 border-0 border-b border-solid border-border/60",
  headerMain: "flex flex-1 flex-col gap-ui-1.5 min-w-0",
  idLine: "flex flex-wrap items-center gap-ui-2",
  attentionRow: "flex flex-wrap gap-ui-1",
  metaLine: "flex flex-wrap items-center gap-ui-2",
  purpose: "m-0 font-sans text-small text-foreground",
  boundary: "m-0 font-mono text-caption text-muted-foreground wrap-anywhere",
  governance:
    "flex shrink-0 flex-col items-end gap-ui-1 max-[63.99rem]:w-full max-[63.99rem]:items-start",
  governanceCaption: "text-caption text-subtle",
  governanceActions:
    "flex flex-wrap items-center gap-ui-2 [&_button]:whitespace-nowrap",
  tabPanel: "flex min-h-0 min-w-0 flex-1 flex-col gap-ui-3",
  pendingList: "flex flex-col gap-ui-1 m-0 p-0 list-none",
  pendingRow:
    "flex flex-wrap items-baseline gap-ui-2 p-[var(--arbor-space-1)_var(--arbor-space-2)] border border-solid border-border/70 rounded-sm bg-card text-foreground font-sans text-small text-left cursor-pointer transition-colors hover:border-border-strong hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
} as const;
export default styles;
