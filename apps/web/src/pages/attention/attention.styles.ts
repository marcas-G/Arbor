/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "w-full min-w-0 flex flex-col gap-ui-4",
  header:
    "flex flex-wrap items-baseline justify-between gap-[var(--arbor-space-2)_var(--arbor-space-3)] border-b border-solid border-border/60 pb-3",
  title:
    "m-0 font-sans text-display font-semibold tracking-[-0.02em] text-foreground",
  caption: "text-caption text-subtle",
  refreshing: "m-0 text-muted-foreground text-small",
  staleProblem:
    "flex flex-col gap-ui-2 [&>_p]:m-0 [&>_p]:text-muted-foreground",
  filterBar:
    "flex flex-wrap items-center gap-1.5 m-0 p-0 border-0 [min-inline-size:0]",
  filterLegend: "sr-only",
  chip: 'arbor-ui-ease inline-flex items-center gap-1.5 px-2.5 py-1 border border-solid border-transparent rounded-md bg-surface-subtle/60 text-muted-foreground font-sans text-caption cursor-pointer whitespace-nowrap [&:hover]:bg-surface-subtle [&:hover]:text-foreground [&[aria-pressed="true"]]:border-border/70 [&[aria-pressed="true"]]:bg-card [&[aria-pressed="true"]]:text-foreground [&[aria-pressed="true"]]:font-medium [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]',
  groups: "flex flex-col gap-ui-3 min-w-0",
  inspectionLayout:
    "grid grid-cols-[minmax(0,_1.1fr)_minmax(20rem,_0.9fr)] items-start gap-ui-4 min-w-0 max-[63.99rem]:grid-cols-1",
  group:
    "flex flex-col border border-solid border-border/65 rounded-lg bg-card min-w-0 overflow-hidden",
  groupTitle:
    "flex items-center gap-ui-2 m-0 px-ui-3 py-ui-2 border-b border-solid border-border/55 bg-rail/40 font-sans text-small font-semibold text-foreground",
  rowList: "flex flex-col divide-y divide-border/55 m-0 p-0 list-none",
  rowButton:
    'arbor-ui-ease flex flex-col items-stretch w-full min-w-0 gap-1 px-ui-3 py-2.5 border-0 border-l-2 border-solid border-l-transparent bg-card text-foreground font-sans text-left cursor-pointer [&:hover]:bg-surface-subtle/70 [&[aria-pressed="true"]]:border-l-primary [&[aria-pressed="true"]]:bg-accent/55 [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]',
  rowMeta: "flex flex-wrap items-center gap-1.5",
  targetPreview: "text-muted-foreground text-caption wrap-anywhere",
  inspectionPanel:
    "sticky top-[54px] min-w-0 min-h-[20rem] p-ui-4 border border-solid border-border/65 rounded-lg bg-card max-[63.99rem]:hidden",
  inspection: "flex flex-col items-start gap-ui-3 min-w-0",
  inspectionHeading:
    "flex items-start justify-between w-full gap-ui-2 border-b border-solid border-border/60 pb-ui-2 [&_h2]:m-0 [&_h2]:text-foreground [&_h2]:text-title [&_h2]:font-semibold [&_h2]:wrap-anywhere",
  inspectionFields:
    "grid grid-cols-1 w-full gap-ui-2 m-0 [&>_div]:grid [&>_div]:grid-cols-[minmax(7rem,_0.7fr)_minmax(0,_1.3fr)] [&>_div]:items-start [&>_div]:gap-ui-2 [&>_div]:pb-ui-2 [&>_div]:border-b [&>_div]:border-solid [&>_div]:border-border/55 [&>_div]:min-w-0 [&_dt]:text-muted-foreground [&_dt]:text-caption [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:wrap-anywhere",
  readOnlyNote: "m-0 text-subtle text-caption",
} as const;
export default styles;
