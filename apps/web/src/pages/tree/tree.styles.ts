/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "mx-auto max-w-[76rem] w-full min-w-0 flex flex-col gap-ui-4",
  header:
    "flex flex-wrap items-baseline justify-between gap-ui-3 pb-ui-3 border-b border-solid border-border",
  eyebrow:
    "m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase",
  title:
    "m-0 font-sans text-display font-semibold text-foreground tracking-[-0.02em]",
  intro: "m-0 max-w-[36rem] text-small text-muted-foreground",
  depthLabel:
    "flex items-center gap-ui-2 text-small text-muted-foreground whitespace-nowrap",
  depthSelect:
    "font-sans text-small text-foreground bg-card border border-solid border-border rounded-sm p-[var(--arbor-space-1)_var(--arbor-space-2)]",
  layout:
    "grid grid-cols-1 gap-ui-3 items-start min-[80rem]:grid-cols-[minmax(0,_1fr)_19rem]",
  detail: "min-w-0 min-[80rem]:sticky min-[80rem]:top-16",
  detailBody: "flex flex-col gap-ui-3",
  listSection:
    "min-w-0 overflow-hidden rounded-md border border-solid border-border bg-card",
  list: "flex flex-col gap-0.5 m-0 pl-1 list-none",
  node: "flex flex-col gap-ui-1 w-[calc(100%_-_var(--tree-depth,0)*var(--arbor-space-4))] text-left px-ui-3 py-2.5 ms-[calc(var(--tree-depth,_0)_*_var(--arbor-space-4))] bg-transparent border-0 rounded-sm cursor-pointer transition-colors [&:hover]:border-border-strong [&:hover]:bg-surface-subtle [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:1px]",
  nodeSelected: "aria-pressed:bg-accent",
  nodeHead: "flex items-center flex-wrap gap-ui-2",
  nodeName:
    "inline-flex min-w-0 items-center gap-ui-1.5 font-sans text-body font-semibold text-foreground [&_svg]:shrink-0 [&_svg]:text-branch",
  nodeObjective: "text-small text-muted-foreground",
  nodeUsage: "font-mono text-caption text-subtle tabular-nums wrap-anywhere",
} as const;
export default styles;
