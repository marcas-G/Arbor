/** Tailwind utility recipes for this surface; product state stays with its caller. */
const styles = {
  page: "w-full min-w-0 flex flex-col gap-ui-4",
  header:
    "flex flex-wrap justify-between gap-ui-3 pb-ui-3 border-0 border-b border-solid border-border/60 max-[63.99rem]:flex-col max-[63.99rem]:items-stretch",
  headerMain: "flex flex-1 flex-col items-start gap-ui-1.5 min-w-0",
  idLine:
    "flex flex-wrap items-center gap-ui-2 text-caption text-muted-foreground",
  governance:
    "flex shrink-0 flex-col items-end gap-ui-1 max-[63.99rem]:w-full max-[63.99rem]:items-start",
  governanceCaption: "text-caption text-subtle",
  governanceActions:
    "flex flex-wrap items-center gap-ui-2 [&_button]:whitespace-nowrap",
} as const;
export default styles;
