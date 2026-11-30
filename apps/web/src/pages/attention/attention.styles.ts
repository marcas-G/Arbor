/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "mx-auto max-w-[76rem] w-full min-w-0 flex flex-col gap-ui-3",
  header:
    "flex flex-wrap items-baseline justify-between gap-[var(--arbor-space-2)_var(--arbor-space-3)] border-b border-solid border-border pb-ui-2",
  eyebrow:
    "m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase",
  title:
    "m-0 font-sans text-display font-semibold tracking-tight text-foreground",
  caption: "text-caption text-subtle",
  refreshing: "m-0 text-muted-foreground text-small",
  staleProblem:
    "flex flex-col gap-ui-2 [&>_p]:m-0 [&>_p]:text-muted-foreground",
  filterBar:
    "flex flex-wrap items-center gap-1.5 m-0 p-0 border-0 [min-inline-size:0]",
  filterLegend: "mb-ui-1 p-0 text-caption text-subtle",
  chip: 'inline-flex items-center gap-ui-1 px-2 py-1 border border-solid border-transparent rounded-sm bg-transparent text-foreground font-sans text-caption cursor-pointer whitespace-nowrap transition-colors [&:hover]:bg-surface-subtle [&[aria-pressed="true"]]:border-primary [&[aria-pressed="true"]]:bg-accent [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]',
  groups: "flex flex-col gap-ui-3 min-w-0",
  inspectionLayout:
    "grid grid-cols-[minmax(0,_1.1fr)_minmax(20rem,_0.9fr)] items-start gap-ui-3 min-w-0 max-[63.99rem]:grid-cols-1",
  group:
    "flex flex-col border border-solid border-border rounded-md bg-card min-w-0 overflow-hidden",
  groupTitle:
    "flex items-center gap-ui-2 m-0 px-ui-3 py-ui-2 border-b border-solid border-border bg-rail font-sans text-small font-semibold text-foreground",
  rowList: "flex flex-col divide-y divide-border m-0 p-0 list-none",
  rowButton:
    'flex w-full min-w-0 flex-col items-stretch gap-ui-1.5 px-ui-3 py-ui-2.5 border-0 border-l-2 border-solid border-l-attention bg-card text-foreground font-sans text-left cursor-pointer transition-colors [&:hover]:bg-surface-subtle [&[aria-pressed="true"]]:border-l-primary [&[aria-pressed="true"]]:bg-accent [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]',
  rowMeta: "flex flex-wrap items-center gap-ui-1",
  rowSummary: "font-sans text-small font-medium leading-snug wrap-anywhere",
  rowFooter:
    "flex min-w-0 flex-wrap items-center justify-between gap-x-ui-3 gap-y-1 text-caption",
  targetPreview: "text-muted-foreground text-caption wrap-anywhere",
  inspectionPanel:
    "sticky top-[54px] min-w-0 min-h-[16rem] p-ui-3 border border-solid border-border rounded-md bg-card max-[63.99rem]:hidden",
  inspection: "flex flex-col items-start gap-ui-3 min-w-0",
  inspectionHeading:
    "flex items-start justify-between w-full gap-ui-2 border-b border-solid border-border pb-ui-2 [&_h2]:m-0 [&_h2]:text-foreground [&_h2]:text-title [&_h2]:font-semibold [&_h2]:wrap-anywhere",
  inspectionFields:
    "grid grid-cols-1 w-full gap-ui-2 m-0 [&>_div]:grid [&>_div]:grid-cols-[minmax(7rem,_0.7fr)_minmax(0,_1.3fr)] [&>_div]:items-start [&>_div]:gap-ui-2 [&>_div]:pb-ui-2 [&>_div]:border-b [&>_div]:border-solid [&>_div]:border-border [&>_div]:min-w-0 [&_dt]:text-muted-foreground [&_dt]:text-caption [&_dd]:m-0 [&_dd]:min-w-0 [&_dd]:wrap-anywhere",
  readOnlyNote: "m-0 text-subtle text-caption",
} as const;
export default styles;
