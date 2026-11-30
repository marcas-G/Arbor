/** A branching A, cut as a single-colour printer's mark. */
export function ArborMark({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M4 27 16 4l12 23M9 18l7 4 7-4M12 12l4 3 4-3M16 6v21"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** A quiet wordmark for the empty workbench, using the same mark as the shell. */
export function ArborWordmark() {
  return (
    <span className="inline-flex items-center gap-3 text-foreground/20">
      <ArborMark className="size-12" />
      <span className="font-sans text-[clamp(2.5rem,7vw,4.5rem)] font-semibold leading-none tracking-[-0.08em]">
        Arbor
      </span>
    </span>
  );
}
