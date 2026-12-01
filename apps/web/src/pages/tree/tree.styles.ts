/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "w-full min-w-0 flex flex-col gap-ui-4",
  header:
    "flex flex-wrap items-baseline justify-between gap-ui-3 pb-ui-3 border-b border-solid border-border",
  title:
    "m-0 font-sans text-display font-semibold text-foreground tracking-[-0.02em]",
  depthLabel:
    "flex items-center gap-ui-2 text-small text-muted-foreground whitespace-nowrap",
  depthSelect:
    "font-sans text-small text-foreground bg-card border border-solid border-border rounded-sm p-[var(--arbor-space-1)_var(--arbor-space-2)]",
  layout:
    "grid grid-cols-1 gap-ui-4 items-start min-[80rem]:grid-cols-[minmax(0,_1fr)_320px]",
  detail: "min-w-0 min-[80rem]:sticky min-[80rem]:top-ui-3",
  detailBody: "flex flex-col gap-ui-3",
  listSection:
    "min-w-0 overflow-hidden rounded-md border border-solid border-border bg-card",
  list: "flex flex-col divide-y divide-border m-0 p-0 list-none",
  node: "flex flex-col gap-ui-1 w-full text-left py-2.5 pr-ui-3 pl-[calc(var(--arbor-space-3)+(var(--tree-depth,_0)*var(--arbor-space-4)))] bg-transparent border-0 border-l-2 border-solid border-l-transparent cursor-pointer transition-colors [&:hover]:bg-surface-subtle [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]",
  nodeSelected: "aria-pressed:border-l-primary aria-pressed:bg-accent",
  nodeHead: "flex items-center flex-wrap gap-ui-2",
  nodeName: "font-sans text-body font-semibold text-foreground",
  nodeObjective: "text-small text-muted-foreground",
  nodeUsage: "font-mono text-caption text-subtle tabular-nums wrap-anywhere",
} as const;
export default styles;
