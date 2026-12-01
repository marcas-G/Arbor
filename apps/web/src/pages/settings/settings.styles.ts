/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "mx-auto w-full max-w-[984px] min-w-0 flex flex-col gap-ui-5 sm:pt-4",
  pageHeader:
    "flex items-end justify-between gap-ui-3 pb-ui-3 border-b border-solid border-border",
  eyebrow:
    "m-0 text-caption font-medium tracking-[0.08em] text-muted-foreground uppercase",
  title:
    "m-0 font-sans text-display font-semibold text-foreground tracking-[-0.02em]",
  pageIntro: "m-[var(--arbor-space-1)_0_0] text-muted-foreground text-small",
  settingsGrid:
    "grid grid-cols-[minmax(10rem,256px)_minmax(0,728px)] items-start gap-ui-5 max-[64rem]:grid-cols-1",
  primaryColumn: "flex min-w-0 flex-col gap-8",
  index:
    "sticky top-16 flex min-w-0 flex-col gap-0.5 pr-ui-3 max-[64rem]:top-10 max-[64rem]:z-10 max-[64rem]:-mx-4 max-[64rem]:flex-row max-[64rem]:flex-nowrap max-[64rem]:gap-1 max-[64rem]:overflow-x-auto max-[64rem]:border-b max-[64rem]:border-solid max-[64rem]:border-border max-[64rem]:bg-card/95 max-[64rem]:px-4 max-[64rem]:py-1 max-[64rem]:backdrop-blur-xs",
  indexLink:
    "relative inline-flex items-center gap-ui-2 rounded-sm border-l-2 border-solid border-transparent px-ui-2 py-ui-2 text-small text-muted-foreground no-underline transition-colors hover:bg-accent hover:text-accent-foreground [&_svg]:shrink-0 max-[64rem]:shrink-0 max-[64rem]:border-l-0 max-[64rem]:border-b-2 max-[64rem]:px-2 max-[64rem]:py-1.5",
  indexLinkActive:
    "border-l-primary bg-accent font-medium text-foreground max-[64rem]:border-b-primary max-[64rem]:border-l-transparent",
  section: "flex flex-col gap-ui-3",
  sectionTitle: "m-0 font-sans text-title font-semibold text-foreground",
  stack: "flex flex-col gap-ui-3",
  note: "m-0 text-small text-muted-foreground",
  renameLabel:
    "grid gap-ui-1 text-muted-foreground text-small [&_input]:min-h-[var(--arbor-row-height)] [&_input]:border [&_input]:border-solid [&_input]:border-border [&_input]:rounded-sm [&_input]:p-[0_var(--arbor-space-2)] [&_input]:bg-card [&_input]:text-foreground [&_input]:font-sans",
  confirmPanel:
    "flex flex-col gap-ui-2 p-ui-3 border border-solid border-destructive rounded-sm bg-card text-muted-foreground text-small [&_strong]:text-foreground",
  confirmActions: "flex flex-wrap gap-ui-2",
  preferences:
    "flex flex-wrap items-end gap-ui-4 max-[48rem]:items-stretch max-[48rem]:flex-col max-[48rem]:gap-ui-3",
  preferenceGroup:
    "flex flex-wrap gap-ui-3 min-w-0 m-0 p-0 border-0 max-[48rem]:w-full [&_legend]:mb-ui-2 [&_legend]:text-muted-foreground [&_legend]:text-small [&_label]:inline-flex [&_label]:items-center [&_label]:gap-ui-1 [&_label]:text-foreground",
  rangePreference:
    "grid grid-cols-[minmax(0,_1fr)_auto] items-center gap-ui-2 min-w-[min(100%,_16rem)] text-foreground text-small [&_input]:[grid-column:1_/_-1] [&_input]:w-full [&_input]:accent-primary [&_span]:text-muted-foreground [&_span]:font-mono",
} as const;
export default styles;
