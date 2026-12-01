/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  shell: "flex min-h-dvh min-w-0 flex-col bg-rail text-foreground",
  rail: "sticky top-10 hidden h-[calc(100dvh-2.5rem)] w-[232px] flex-none flex-col gap-5 overflow-y-auto bg-rail py-3 pr-2 pl-[11px] text-rail-ink min-[48rem]:flex max-[63.99rem]:w-[180px]",
  brandBlock: "flex items-center gap-2 px-2 pb-1",
  brandMark:
    "inline-flex size-5 items-center justify-center text-rail-ink [&_svg]:size-5",
  brandCopy: "flex min-w-0 items-baseline gap-ui-1",
  brand: "font-sans text-body font-semibold tracking-tight text-rail-ink",
  brandTagline: "sr-only",
  projectSwitch:
    "grid min-h-9 w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2 rounded-sm border-0 bg-transparent px-2 py-1 text-left text-rail-ink cursor-pointer hover:bg-rail-raised",
  projectGlyph:
    "grid size-6 place-items-center rounded-sm border border-border bg-card text-muted-foreground [&_svg]:size-4",
  projectCopy: "grid min-w-0",
  projectLabel: "sr-only",
  projectName: "truncate text-small font-medium",
  projectPath: "truncate font-mono text-caption text-rail-muted",
  projectChevron: "text-rail-muted",
  projectPanel: "grid gap-ui-3",
  projectPanelHeader:
    "flex flex-col gap-ui-2 rounded-md border border-solid border-border bg-surface-subtle p-ui-3",
  projectPanelHeaderCopy: "flex min-w-0 items-start gap-ui-2",
  projectPanelHeaderIcon:
    "grid size-8 shrink-0 place-items-center rounded-sm bg-card text-primary shadow-card",
  projectPanelHeaderTitle: "m-0 text-small font-semibold text-foreground",
  projectPanelHeaderNote: "m-0 mt-0.5 text-caption text-muted-foreground",
  projectPanelCreate: "grid gap-ui-3 p-1",
  projectPanelCreateIntro:
    "flex items-start gap-ui-2 border-b border-solid border-border px-1 pb-ui-3",
  projectPanelCreateIcon:
    "grid size-8 shrink-0 place-items-center rounded-sm bg-accent text-accent-foreground",
  projectPanelCreateTitle: "m-0 text-small font-semibold text-foreground",
  projectPanelCreateNote: "m-0 mt-0.5 text-caption text-muted-foreground",
  projectPanelCreateButton:
    "flex min-h-10 items-center gap-2 rounded-sm border border-solid border-primary/30 bg-accent px-3 text-left font-sans text-small font-medium text-accent-foreground hover:border-primary hover:bg-accent cursor-pointer [&_small]:sr-only",
  projectPanelBack:
    "inline-flex min-h-8 items-center gap-1.5 justify-self-start rounded-sm border-0 bg-transparent px-2 py-1 font-sans text-small text-muted-foreground cursor-pointer hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
  navSection: "grid gap-ui-2",
  navCaption: "px-2 text-caption font-medium text-rail-muted",
  navList: "flex flex-col gap-0.5 [&>a:nth-last-child(2)]:mt-4",
  navItem:
    "flex min-h-8 items-center gap-2 rounded-sm border-0 px-2 text-rail-muted hover:bg-rail-raised hover:text-rail-ink",
  navItemActive:
    "aria-[current=page]:bg-rail-raised aria-[current=page]:text-rail-ink aria-[current=page]:font-medium",
  navItemCopy:
    "flex min-w-0 items-center truncate [&>_span]:truncate [&>_span]:text-small [&_small]:sr-only",
  sessionBlock:
    "grid grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-ui-2 mt-auto pt-ui-2 px-ui-2 pb-ui-1 border-t border-solid border-rail-line",
  avatar: "size-1.5 rounded-full bg-rail-muted",
  sessionCopy: "flex min-w-0 items-center gap-ui-1",
  sessionLabel: "text-rail-muted text-small truncate",
  sessionActor: "sr-only",
  disconnect:
    "grid w-[28px] h-[28px] place-items-center border-0 rounded-sm bg-transparent text-rail-muted cursor-pointer transition-colors [&:hover]:bg-rail-raised [&:hover]:text-rail-ink",
  main: "flex min-w-0 flex-1 flex-col px-px pt-2 pb-2 md:px-2",
  topbar:
    "sticky top-0 z-[12] flex h-10 min-w-0 items-center justify-between gap-3 border-b border-border bg-rail px-3",
  breadcrumb:
    "flex min-w-0 items-center gap-ui-2 overflow-hidden text-small whitespace-nowrap [&_strong]:text-foreground [&_strong]:font-medium [&_strong]:truncate",
  breadcrumbProject:
    "inline-flex items-center gap-ui-1 overflow-hidden px-1.5 py-0.5 border-0 rounded-sm bg-transparent text-muted-foreground cursor-pointer font-sans text-small text-ellipsis transition-colors [&:hover]:bg-surface-subtle [&:hover]:text-foreground",
  breadcrumbSeparator: "text-border-strong select-none",
  topbarStatus:
    "flex flex-none items-center gap-ui-2 max-[47.99rem]:[&>_:first-child]:hidden",
  content:
    "mx-auto flex w-full min-w-0 min-h-0 flex-1 rounded-md bg-card p-4 shadow-card sm:p-6 lg:p-8 max-[47.99rem]:mb-[calc(3rem+env(safe-area-inset-bottom))]",
  draftContent: "flex min-w-0 flex-1 rounded-md bg-card shadow-card",
  contentFlush:
    "flex min-w-0 min-h-0 flex-1 rounded-md bg-card shadow-card max-[47.99rem]:mb-[calc(3rem+env(safe-area-inset-bottom))]",
  tabbar:
    "fixed inset-x-0 bottom-0 z-[20] flex border-t border-solid border-rail-line bg-rail text-rail-ink min-[48rem]:hidden pb-[env(safe-area-inset-bottom)]",
  tabItem:
    "flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 border-0 bg-transparent px-0 py-1.5 text-rail-muted cursor-pointer font-sans text-caption",
  tabItemActive:
    "aria-[current=page]:text-growth text-growth font-semibold [box-shadow:inset_0_2px_0_var(--arbor-growth)]",
} as const;
export default styles;
