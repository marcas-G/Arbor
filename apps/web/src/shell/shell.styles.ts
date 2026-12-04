/** Tailwind utility recipes for Arbor Studio V3.1 shell; product state stays with its caller. */
const styles = {
  shell:
    "flex min-h-screen bg-background text-foreground max-[47.99rem]:flex-col min-[48rem]:data-[workbench=true]:h-dvh min-[48rem]:data-[workbench=true]:overflow-hidden",
  rail: "sticky top-0 hidden w-[236px] h-screen flex-none flex-col gap-3 px-3 py-3 border-r border-solid border-rail-line/70 bg-rail text-rail-ink max-[63.99rem]:w-[208px] min-[48rem]:flex",
  brandBlock: "flex h-[32px] items-center justify-between gap-2 px-1.5",
  brandMark:
    "inline-flex w-[24px] h-[24px] flex-none items-center justify-center rounded-sm bg-accent text-accent-foreground border border-solid border-primary/20",
  brandCopy: "flex min-w-0 items-baseline gap-ui-1",
  brand:
    "text-title leading-none font-semibold tracking-[-0.025em] text-rail-ink",
  brandTagline: "sr-only",
  projectSwitch:
    "arbor-ui-ease grid w-full min-h-[34px] grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-ui-2 px-2.5 py-1.5 border border-solid border-transparent rounded-md bg-rail-raised/55 text-rail-ink cursor-pointer text-left [&:hover]:border-rail-line/80 [&:hover]:bg-rail-raised",
  projectGlyph:
    "inline-flex w-[16px] h-[16px] items-center justify-center text-accent-foreground",
  projectCopy: "flex min-w-0 items-center",
  projectLabel: "sr-only",
  projectName:
    "overflow-hidden text-small font-medium text-ellipsis whitespace-nowrap",
  projectChevron: "text-rail-muted",
  projectPanel: "grid gap-ui-4",
  projectPanelCreateButton:
    "arbor-ui-ease flex min-h-[42px] w-full items-center justify-between gap-ui-2 px-3.5 py-2.5 border border-solid border-border/70 rounded-md bg-surface-subtle/50 text-foreground cursor-pointer font-sans text-small font-medium text-left [&:hover]:border-primary/35 [&:hover]:bg-accent/50 [&:hover]:text-accent-foreground [&>_span]:flex [&>_span]:items-center [&>_span]:gap-2.5 [&_small]:sr-only",
  navSection: "grid gap-1",
  navCaption: "sr-only",
  navList: "flex flex-col gap-0.5",
  navItem:
    "arbor-ui-ease flex h-[30px] min-h-[30px] items-center gap-2.5 px-2.5 py-0 border border-solid border-transparent rounded-md bg-transparent text-rail-muted cursor-pointer font-sans text-small text-left [&:hover]:bg-rail-raised/70 [&:hover]:text-rail-ink [&:disabled]:cursor-default [&:disabled]:opacity-[0.45]",
  navItemActive:
    "aria-[current=page]:bg-rail-raised aria-[current=page]:text-rail-ink aria-[current=page]:font-medium bg-rail-raised text-rail-ink font-medium [&>svg]:text-accent-foreground",
  navItemCopy:
    "flex min-w-0 items-center truncate [&>_span]:truncate [&>_span]:text-small [&_small]:sr-only",
  sessionBlock:
    "grid grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-2 pt-1.5 px-2 pb-0.5",
  avatar: "w-[7px] h-[7px] shrink-0 rounded-full bg-accent-foreground",
  sessionCopy: "flex min-w-0 items-center gap-1.5",
  sessionLabel: "text-rail-muted text-caption font-medium truncate",
  sessionActor: "sr-only",
  disconnect:
    "arbor-ui-ease grid w-[28px] h-[28px] place-items-center border-0 rounded-md bg-transparent text-rail-muted cursor-pointer [&:hover]:bg-rail-raised/80 [&:hover]:text-rail-ink",
  main: "flex min-w-0 min-h-0 flex-1 flex-col",
  topbar:
    "sticky top-0 z-[12] flex min-w-0 h-[44px] min-h-[44px] shrink-0 items-center justify-between gap-ui-3 px-4 border-b border-solid border-border/65 bg-background/90 backdrop-blur-sm max-[63.99rem]:px-ui-3",
  breadcrumb:
    "flex min-w-0 items-center gap-2 overflow-hidden text-small whitespace-nowrap [&_strong]:text-foreground [&_strong]:font-medium [&_strong]:truncate",
  breadcrumbProject:
    "arbor-ui-ease inline-flex items-center gap-1.5 overflow-hidden px-2 py-1 border-0 rounded-md bg-transparent text-muted-foreground cursor-pointer font-sans text-small font-medium text-ellipsis [&:hover]:bg-surface-subtle/80 [&:hover]:text-foreground",
  breadcrumbSeparator: "text-border-strong/70 select-none",
  topbarStatus: "flex flex-none items-center gap-1",
  content:
    "flex min-w-0 min-h-0 flex-1 flex-col p-ui-4 overflow-x-clip max-[63.99rem]:p-ui-3 max-[47.99rem]:pb-[calc(var(--arbor-space-3)+3.5rem+env(safe-area-inset-bottom))]",
  contentFlush:
    "flex min-w-0 min-h-0 flex-1 flex-col p-0 overflow-x-clip min-[48rem]:overflow-hidden max-[47.99rem]:pb-[calc(3.5rem+env(safe-area-inset-bottom))]",
  tabbar:
    "sticky bottom-0 z-[20] flex border-t border-solid border-border/65 bg-card/95 backdrop-blur-sm min-[48rem]:hidden pb-[env(safe-area-inset-bottom)]",
  tabItem:
    "arbor-ui-ease flex flex-1 flex-col items-center gap-[2px] py-ui-2 px-0 border-0 bg-transparent text-subtle cursor-pointer font-sans text-caption hover:text-foreground",
  tabItemActive:
    "aria-[current=page]:text-accent-foreground text-accent-foreground font-semibold [box-shadow:inset_0_2px_0_var(--arbor-leaf)]",
} as const;
export default styles;
