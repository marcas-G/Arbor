/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "mx-auto max-w-[76rem] w-full min-w-0 flex flex-col gap-ui-3",
  header:
    "flex flex-col items-start gap-1 border-b border-solid border-border pb-ui-2",
  eyebrow:
    "m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase",
  heading:
    "m-0 font-sans text-display font-semibold tracking-tight text-foreground",
  intro: "max-w-[36rem] m-0 text-muted-foreground text-small",
  refreshing: "m-0 text-muted-foreground text-small",
  pendingNote: "m-0 px-ui-3 py-1 text-muted-foreground text-caption",
  sourceProblem:
    "flex flex-col gap-ui-2 [&_h2]:m-0 [&_h2]:text-foreground [&_h2]:text-small",
  masterDetail:
    "grid grid-cols-[minmax(18rem,_0.85fr)_minmax(24rem,_1.15fr)] items-start gap-ui-3 min-w-0 max-[63.99rem]:grid-cols-1",
  listPanel:
    "min-w-0 border border-solid border-border rounded-md bg-card flex flex-col overflow-hidden",
  detailPanel:
    "min-w-0 border border-solid border-border rounded-md bg-card min-h-[16rem] p-ui-4 max-[63.99rem]:hidden",
  listHeader:
    "flex items-center justify-between gap-ui-2 px-ui-3 py-ui-2 border-b border-solid border-border bg-rail [&_h2]:m-0 [&_h2]:text-foreground [&_h2]:text-small [&_h2]:font-semibold",
  list: "flex flex-col divide-y divide-border m-0 p-0 list-none",
  itemButton:
    'flex flex-col items-stretch gap-ui-1 w-full min-w-0 p-ui-3 border-0 border-l-2 border-solid border-l-transparent bg-card text-foreground font-sans text-left cursor-pointer transition-colors [&:hover]:bg-surface-subtle [&[aria-pressed="true"]]:border-l-primary [&[aria-pressed="true"]]:bg-accent [&:focus-visible]:[outline:2px_solid_var(--arbor-focus)] [&:focus-visible]:[outline-offset:-2px]',
  itemMeta: "flex items-center justify-between gap-ui-2 flex-wrap text-caption",
  itemSummary: "text-body font-medium wrap-anywhere",
  itemTarget: "text-muted-foreground font-mono text-caption wrap-anywhere",
  approvalPreview:
    "max-h-[16rem] m-0 p-ui-2 overflow-auto border border-solid border-border rounded-sm bg-surface-subtle text-foreground font-mono text-caption whitespace-pre-wrap wrap-anywhere",
  expiredApproval:
    "m-0 p-ui-2 border-l-2 border-solid border-attention bg-surface-subtle text-muted-foreground text-small",
  detailContent:
    "flex flex-col items-start gap-ui-3 min-w-0 [&_h2]:w-full [&_h2]:m-0 [&_h2]:text-foreground [&_h2]:font-sans [&_h2]:text-title [&_h2]:font-semibold [&_h2]:wrap-anywhere",
  detailTopline: "flex items-center gap-ui-2 flex-wrap",
  detailWorkspace: "text-muted-foreground font-sans text-caption wrap-anywhere",
  receiptCommitted:
    "m-0 p-ui-2 rounded-sm text-small bg-accent text-accent-foreground border border-solid border-primary/30",
  receiptRejected:
    "m-0 p-ui-2 rounded-sm text-small bg-card text-destructive border border-solid border-destructive",
  targetList:
    "grid w-full min-w-0 gap-ui-2 text-small [&_dt]:text-muted-foreground [&_dt]:text-caption [&_dd]:m-0 [&_dd]:wrap-anywhere",
} as const;
export default styles;
