/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "w-full min-w-0 flex flex-col gap-ui-4",
  pageHeader:
    "flex items-end justify-between gap-ui-3 pb-ui-3 border-b border-solid border-border",
  eyebrow: "sr-only",
  title:
    "m-0 font-sans text-display font-semibold text-foreground tracking-[-0.02em]",
  pageIntro: "m-[var(--arbor-space-1)_0_0] text-muted-foreground text-small",
  settingsGrid:
    "grid grid-cols-[188px_minmax(0,_1fr)] items-start gap-ui-5 max-[64rem]:grid-cols-1 max-[64rem]:gap-ui-3",
  categoryNav:
    "sticky top-[54px] flex flex-col gap-0.5 max-[64rem]:static max-[64rem]:flex-row max-[64rem]:flex-wrap max-[64rem]:border-b max-[64rem]:border-solid max-[64rem]:border-border max-[64rem]:pb-ui-2",
  categoryLink:
    "flex min-h-8 items-center rounded-sm px-2.5 py-1 text-small font-medium text-muted-foreground no-underline transition-colors hover:bg-surface-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
  categoryLinkActive:
    "flex min-h-8 items-center rounded-sm bg-accent px-2.5 py-1 text-small font-semibold text-accent-foreground no-underline transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
  primaryColumn: "flex min-w-0 max-w-[52rem] flex-col gap-ui-4",
  section: "flex flex-col gap-ui-3",
  sectionTitle: "m-0 font-sans text-title font-semibold text-foreground",
  stack: "flex flex-col gap-ui-3",
  note: "m-0 text-small text-muted-foreground",
  confirmPanel:
    "flex flex-col gap-ui-2 p-ui-3 border border-solid border-destructive rounded-sm bg-card text-muted-foreground text-small [&_strong]:text-foreground",
  confirmActions: "flex flex-wrap gap-ui-2",
  preferences: "flex flex-col items-start gap-ui-4",
  preferenceGroup:
    "flex flex-wrap gap-2.5 w-full min-w-0 m-0 p-0 border-0 border-b border-solid border-border/65 pb-ui-3 [&_legend]:mb-2 [&_legend]:text-foreground [&_legend]:text-small [&_legend]:font-medium [&_label]:inline-flex [&_label]:items-center [&_label]:gap-ui-1 [&_label]:text-foreground",
  rangePreference:
    "grid grid-cols-[minmax(0,_1fr)_auto] items-center gap-ui-2 w-full max-w-[22rem] text-foreground text-small [&_input]:[grid-column:1_/_-1] [&_input]:w-full [&_input]:accent-primary [&_span]:text-muted-foreground [&_span]:font-mono",
} as const;
export default styles;
