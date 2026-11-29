/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  shell:
    "flex min-h-screen bg-background text-foreground max-[47.99rem]:flex-col",
  rail: "sticky top-0 hidden w-[216px] h-screen flex-none flex-col gap-ui-3 p-ui-2 border-r border-solid border-rail-line bg-rail text-rail-ink max-[63.99rem]:w-[196px] min-[48rem]:flex",
  brandBlock: "flex h-[32px] items-center gap-ui-2 px-ui-2",
  brandMark:
    "inline-flex w-[20px] h-[20px] flex-none items-center justify-center rounded-sm bg-primary text-primary-foreground",
  brandCopy: "flex min-w-0 items-baseline gap-ui-1",
  brand: "text-body font-semibold tracking-[-0.02em] text-rail-ink",
  brandTagline: "sr-only",
  projectSwitch:
    "grid w-full min-h-[34px] grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-ui-2 px-ui-2 py-ui-1 border border-solid border-rail-line rounded-sm bg-card text-rail-ink cursor-pointer text-left transition-colors [&:hover]:border-border-strong [&:hover]:bg-rail-raised",
  projectGlyph:
    "inline-flex w-[16px] h-[16px] items-center justify-center text-rail-muted",
  projectCopy: "flex min-w-0 items-center",
  projectLabel: "sr-only",
  projectName:
    "overflow-hidden text-small font-medium text-ellipsis whitespace-nowrap",
  projectChevron: "text-rail-muted",
  projectPanel: "grid gap-ui-3",
  projectPanelCreate: "grid gap-ui-3",
  projectPanelCreateButton:
    "flex min-h-[var(--arbor-row-height)] items-center justify-between gap-ui-2 px-ui-3 py-ui-1 border border-solid border-primary rounded-sm bg-primary text-primary-foreground cursor-pointer font-sans text-small font-medium text-left transition-colors [&:hover]:bg-primary-hover [&>_span]:flex [&>_span]:items-center [&>_span]:gap-ui-2 [&_small]:sr-only",
  projectPanelBack:
    "justify-self-start py-ui-1 px-0 border-0 bg-transparent text-accent-foreground cursor-pointer font-sans text-small font-medium [&:hover]:underline",
  navSection: "grid gap-ui-1",
  navCaption: "px-ui-2 py-0.5 text-rail-muted text-caption font-medium",
  navList: "flex flex-col gap-[2px]",
  navItem:
    "flex h-[34px] min-h-[34px] items-center gap-ui-2 px-ui-2 py-0 border border-solid border-transparent rounded-sm bg-transparent text-rail-muted cursor-pointer font-sans text-small text-left transition-colors [&:hover]:bg-rail-raised [&:hover]:text-rail-ink [&:disabled]:cursor-default [&:disabled]:opacity-[0.45]",
  navItemActive:
    "aria-[current=page]:bg-rail-raised aria-[current=page]:text-rail-ink aria-[current=page]:font-medium bg-rail-raised text-rail-ink font-medium [&>svg]:text-accent-foreground",
  navItemCopy:
    "flex min-w-0 items-center truncate [&>_span]:truncate [&>_span]:text-small [&_small]:sr-only",
  sessionBlock:
    "grid grid-cols-[auto_minmax(0,_1fr)_auto] items-center gap-ui-2 mt-auto pt-ui-2 px-ui-2 pb-ui-1 border-t border-solid border-rail-line",
  avatar: "w-[7px] h-[7px] rounded-full bg-accent-foreground",
  sessionCopy: "flex min-w-0 items-center gap-ui-1",
  sessionLabel: "text-rail-muted text-caption font-medium truncate",
  sessionActor: "sr-only",
  disconnect:
    "grid w-[28px] h-[28px] place-items-center border-0 rounded-sm bg-transparent text-rail-muted cursor-pointer transition-colors [&:hover]:bg-rail-raised [&:hover]:text-rail-ink",
  main: "flex min-w-0 flex-1 flex-col",
  topbar:
    "sticky top-0 z-[12] flex min-w-0 h-[42px] min-h-[42px] items-center justify-between gap-ui-3 px-ui-4 border-b border-solid border-border bg-card max-[63.99rem]:px-ui-3",
  breadcrumb:
    "flex min-w-0 items-center gap-ui-2 overflow-hidden text-small whitespace-nowrap [&_strong]:text-foreground [&_strong]:font-medium [&_strong]:truncate",
  breadcrumbProject:
    "inline-flex items-center gap-ui-1 overflow-hidden px-1.5 py-0.5 border-0 rounded-sm bg-transparent text-muted-foreground cursor-pointer font-sans text-small text-ellipsis transition-colors [&:hover]:bg-surface-subtle [&:hover]:text-foreground",
  breadcrumbSeparator: "text-border-strong select-none",
  topbarStatus:
    "flex flex-none items-center gap-ui-2 max-[47.99rem]:[&>_:first-child]:hidden",
  content:
    "flex min-w-0 min-h-0 flex-1 p-ui-4 overflow-x-clip max-[63.99rem]:p-ui-3 max-[47.99rem]:pb-[calc(var(--arbor-space-3)+3.5rem+env(safe-area-inset-bottom))]",
  contentFlush:
    "flex min-w-0 min-h-0 flex-1 p-0 overflow-x-clip max-[47.99rem]:pb-[calc(3.5rem+env(safe-area-inset-bottom))]",
  tabbar:
    "sticky bottom-0 z-[20] flex border-t border-solid border-border bg-card min-[48rem]:hidden pb-[env(safe-area-inset-bottom)]",
  tabItem:
    "flex flex-1 flex-col items-center gap-[2px] py-ui-2 px-0 border-0 bg-transparent text-subtle cursor-pointer font-sans text-caption",
  tabItemActive:
    "aria-[current=page]:text-accent-foreground text-accent-foreground font-semibold [box-shadow:inset_0_2px_0_var(--arbor-leaf)]",
} as const;
export default styles;
