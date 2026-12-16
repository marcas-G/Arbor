export interface ArborLogoProps {
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}

/**
 * Faceted geometric Arbor prism mark: three planes whose negative space forms
 * the upward root-to-children Y-branch. Uses `currentColor` with stepped facet
 * opacity so it adapts cleanly across Classic Light and Classic Dark themes
 * with zero raw color literals (EC-10).
 */
export function ArborLogo({ size = 16, className }: ArborLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="10 8 44 48"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M32 10.5 L41.2 24.4 L32 34 L22.8 24.4 Z"
        fill="currentColor"
        fillOpacity="1"
      />
      <path
        d="M19.8 27.6 L29.1 37.3 V53.8 L13.4 40 Z"
        fill="currentColor"
        fillOpacity="0.76"
      />
      <path
        d="M44.2 27.6 L34.9 37.3 V53.8 L50.6 40 Z"
        fill="currentColor"
        fillOpacity="0.48"
      />
    </svg>
  );
}
