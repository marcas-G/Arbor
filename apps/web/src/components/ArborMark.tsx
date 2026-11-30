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

/** An asymmetric end-grain engraving. Static geometry keeps SSR and print identical. */
const contour =
  "M-4-84C21-86 37-74 52-62S77-41 80-22 88 9 78 30 64 57 44 70 11 83-11 79-41 73-59 55-78 27-80 6-78-27-65-47-36-80-4-84Z";
const rings = Array.from({ length: 24 }, (_, i) => {
  const radius = (i + 1) / 24;
  return {
    radius,
    transform: `translate(${9 * (1 - radius)} ${-5 * (1 - radius)}) rotate(${11 * (1 - radius)}) scale(${radius})`,
  };
});

export function GrowthPrint({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="-92 -92 184 184"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <g stroke="currentColor">
        {rings.map(({ radius, transform }) => (
          <path
            key={radius}
            d={contour}
            transform={transform}
            vectorEffect="non-scaling-stroke"
            strokeWidth={radius === 1 ? 1.6 : 0.85}
          />
        ))}
        <path
          d="m-63 52 23-17 6-9 9-5m70-88-12 23-5 4-7 16m54 50-20-7-8-8"
          strokeWidth="1.4"
        />
      </g>
    </svg>
  );
}
