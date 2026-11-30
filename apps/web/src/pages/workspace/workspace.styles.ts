/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "mx-auto max-w-[76rem] w-full min-w-0 min-h-0 flex flex-1 flex-col gap-ui-3",
  header:
    "flex flex-wrap justify-between gap-ui-3 pb-ui-4 border-b border-solid border-border max-[63.99rem]:p-ui-3",
  headerMain: "flex flex-1 flex-col gap-ui-1.5 min-w-0",
  idLine: "flex flex-wrap items-center gap-ui-2",
  attentionRow: "flex flex-wrap gap-ui-1",
  metaLine: "flex flex-wrap items-center gap-ui-2",
  purpose: "m-0 font-sans text-small text-foreground",
  boundary: "m-0 font-mono text-caption text-muted-foreground wrap-anywhere",
  overviewGrid:
    "grid min-w-0 items-start gap-ui-3 min-[64rem]:grid-cols-[minmax(0,1.15fr)_minmax(18rem,0.85fr)]",
  governance: "flex flex-col items-end gap-ui-1 max-[63.99rem]:items-stretch",
  governanceCaption: "text-caption text-subtle",
  governanceActions: "flex flex-wrap gap-ui-2 max-[63.99rem]:[&>_*]:flex-1",
  tabPanel: "flex min-h-0 min-w-0 flex-1 flex-col gap-ui-3",
  pendingList: "flex flex-col gap-ui-1 m-0 p-0 list-none",
  pendingRow:
    "flex flex-wrap items-baseline gap-ui-2 p-[var(--arbor-space-1)_var(--arbor-space-2)] border-0 rounded-sm bg-rail text-foreground font-sans text-small text-left cursor-pointer transition-colors [&:hover]:border-border-strong [&:hover]:bg-surface-subtle [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]",
} as const;
export default styles;
