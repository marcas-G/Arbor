const styles = {
  page: "w-full min-w-0 flex flex-col gap-ui-4",
  title:
    "m-0 border-b border-solid border-border/60 pb-3 font-sans text-display font-semibold tracking-[-0.02em] text-foreground",
  panel:
    "min-w-0 rounded-lg border border-solid border-border/65 bg-card p-ui-4",
  mobileRows: "flex flex-col gap-ui-2 m-0 p-0 list-none",
  mobileRow:
    "min-w-0 p-ui-3 border border-solid border-border/65 rounded-lg bg-card",
  rowValues:
    "grid grid-cols-2 gap-ui-2 m-0 [&>_div]:min-w-0 [&_dt]:text-muted-foreground [&_dt]:text-caption [&_dd]:m-0 [&_dd]:wrap-anywhere max-[24rem]:grid-cols-1",
} as const;
export default styles;
