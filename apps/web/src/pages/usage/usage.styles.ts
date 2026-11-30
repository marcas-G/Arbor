const styles = {
  page: "mx-auto max-w-[76rem] w-full min-w-0 flex flex-col gap-ui-3",
  eyebrow:
    "m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase",
  intro: "m-0 text-small text-muted-foreground",
  mobileRows: "flex flex-col gap-ui-2 m-0 p-0 list-none",
  mobileRow:
    "min-w-0 px-ui-2 py-ui-3 border-b border-solid border-border bg-card",
  rowValues:
    "grid grid-cols-2 gap-ui-2 m-0 [&>_div]:min-w-0 [&_dt]:text-muted-foreground [&_dt]:text-caption [&_dd]:m-0 [&_dd]:wrap-anywhere max-[24rem]:grid-cols-1",
} as const;
export default styles;
