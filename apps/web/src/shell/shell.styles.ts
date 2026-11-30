/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  shell:
    "flex min-h-screen bg-background text-foreground max-[47.99rem]:flex-col",
  rail: "sticky top-0 hidden h-dvh w-[224px] flex-none flex-col overflow-y-auto gap-ui-5 bg-rail px-ui-4 py-ui-5 text-rail-ink max-[63.99rem]:w-[188px] min-[48rem]:flex [&_:focus-visible]:outline-growth",
  brandBlock: "flex items-center gap-2.5 px-ui-1 pb-ui-2",
  brandMark:
    "inline-flex size-8 shrink-0 items-center justify-center text-growth",
  brandCopy: "flex min-w-0 items-baseline gap-ui-1",
  brand:
    "font-sans text-display font-semibold leading-none tracking-[-0.07em] text-rail-ink",
  brandTagline: "sr-only",
  projectSwitch:
    "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 rounded-md border border-solid border-rail-line bg-rail-raised px-ui-3 py-2.5 text-left text-rail-ink cursor-pointer hover:border-rail-muted",
  projectGlyph: "inline-flex items-center justify-center text-growth",
  projectCopy: "flex min-w-0 flex-col items-start gap-0.5",
  projectLabel: "text-caption text-rail-muted",
  projectName:
    "overflow-hidden text-small font-medium text-ellipsis whitespace-nowrap",
  projectChevron: "text-rail-muted",
  projectPanel: "grid gap-ui-3",
  projectPanelCreate: "grid gap-ui-3",
  projectPanelCreateButton:
    "flex min-h-[var(--arbor-row-height)] items-center justify-between gap-ui-2 px-ui-3 py-ui-1 border border-solid border-primary rounded-sm bg-primary text-primary-foreground cursor-pointer font-sans text-small font-medium text-left transition-colors [&:hover]:bg-primary-hover [&>_span]:flex [&>_span]:items-center [&>_span]:gap-ui-2 [&_small]:sr-only",
  projectPanelBack:
    "justify-self-start py-ui-1 px-0 border-0 bg-transparent text-accent-foreground cursor-pointer font-sans text-small font-medium [&:hover]:underline",
  navSection: "grid gap-ui-2",
  navCaption: "px-ui-2 font-mono text-caption text-rail-muted",
  navList: "flex flex-col gap-1 [&>a:nth-last-child(2)]:mt-ui-4",
  navItem:
    "flex min-h-10 items-center gap-ui-3 rounded-sm border-0 bg-transparent px-ui-3 text-rail-muted hover:bg-rail-raised hover:text-rail-ink transition-colors",
  navItemActive:
    "aria-[current=page]:bg-growth aria-[current=page]:text-rail aria-[current=page]:font-semibold",
  navItemCopy:
    "flex min-w-0 items-center truncate [&>_span]:truncate [&>_span]:text-small [&_small]:sr-only",
  sessionBlock:
    "grid grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-ui-2 mt-auto pt-ui-2 px-ui-2 pb-ui-1 border-t border-solid border-rail-line",
  avatar: "size-2 rounded-full bg-growth",
  sessionCopy: "flex min-w-0 items-center gap-ui-1",
  sessionLabel: "text-rail-muted text-small truncate",
  sessionActor: "sr-only",
  disconnect:
    "grid w-[28px] h-[28px] place-items-center border-0 rounded-sm bg-transparent text-rail-muted cursor-pointer transition-colors [&:hover]:bg-rail-raised [&:hover]:text-rail-ink",
  main: "flex min-w-0 flex-1 flex-col",
  topbar:
    "sticky top-0 z-[12] flex h-12 min-w-0 items-center justify-between gap-ui-3 border-b border-solid border-border bg-background px-ui-5 max-[63.99rem]:px-ui-3",
  breadcrumb:
    "flex min-w-0 items-center gap-ui-2 overflow-hidden text-small whitespace-nowrap [&_strong]:text-foreground [&_strong]:font-medium [&_strong]:truncate",
  breadcrumbProject:
    "inline-flex items-center gap-ui-1 overflow-hidden px-1.5 py-0.5 border-0 rounded-sm bg-transparent text-muted-foreground cursor-pointer font-sans text-small text-ellipsis transition-colors [&:hover]:bg-surface-subtle [&:hover]:text-foreground",
  breadcrumbSeparator: "text-border-strong select-none",
  topbarStatus:
    "flex flex-none items-center gap-ui-2 max-[47.99rem]:[&>_:first-child]:hidden",
  content:
    "mx-auto flex w-full max-w-[100rem] min-w-0 min-h-0 flex-1 p-ui-5 overflow-x-clip xl:px-ui-6 max-[63.99rem]:p-ui-3 max-[47.99rem]:pb-[calc(var(--arbor-space-3)+3.5rem+env(safe-area-inset-bottom))]",
  contentFlush:
    "flex min-w-0 min-h-0 flex-1 p-0 overflow-x-clip max-[47.99rem]:pb-[calc(3.5rem+env(safe-area-inset-bottom))]",
  tabbar:
    "fixed inset-x-0 bottom-0 z-[20] flex border-t border-solid border-rail-line bg-rail text-rail-ink min-[48rem]:hidden pb-[env(safe-area-inset-bottom)]",
  tabItem:
    "flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 border-0 bg-transparent px-0 py-1.5 text-rail-muted cursor-pointer font-sans text-caption",
  tabItemActive:
    "aria-[current=page]:text-growth text-growth font-semibold [box-shadow:inset_0_2px_0_var(--arbor-growth)]",
} as const;
export default styles;
