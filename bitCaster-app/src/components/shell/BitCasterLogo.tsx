import {
  B_TRANSFORM,
  LOCKUP_VIEW_BOX,
  RING_MAJOR_COLOR,
  RING_MAJOR_D,
  RING_MINOR_COLOR,
  RING_MINOR_D,
  WORDMARK_D,
  WORDMARK_TRANSFORM,
} from "./bitCasterLockup";

/**
 * The Odds mark and the wordmark. The b and the wordmark take the header text
 * color; the ring keeps the brand colors. The class sets the height.
 */
export function BitCasterLogo({
  className,
  ariaLabel = "bitCaster",
}: {
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={LOCKUP_VIEW_BOX}
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* The outlines have no text, so the title gives the logo its text. */}
      <title>{ariaLabel}</title>
      <path d={RING_MAJOR_D} fill="none" stroke={RING_MAJOR_COLOR} strokeWidth="10" />
      <path d={RING_MINOR_D} fill="none" stroke={RING_MINOR_COLOR} strokeWidth="10" />
      <g transform={B_TRANSFORM} fill="none" stroke="currentColor" strokeWidth="9">
        <path d="M38 24 V74" strokeLinecap="round" />
        <circle cx="52" cy="60" r="13.5" />
      </g>
      <path transform={WORDMARK_TRANSFORM} d={WORDMARK_D} fill="currentColor" />
    </svg>
  );
}

/** The Odds mark alone: the ring and the b. The b takes the text color. The class sets the size. */
export function BitCasterMark({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 100"
      className={className}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d={RING_MAJOR_D} fill="none" stroke={RING_MAJOR_COLOR} strokeWidth="10" />
      <path d={RING_MINOR_D} fill="none" stroke={RING_MINOR_COLOR} strokeWidth="10" />
      <g transform={B_TRANSFORM} fill="none" stroke="currentColor" strokeWidth="9">
        <path d="M38 24 V74" strokeLinecap="round" />
        <circle cx="52" cy="60" r="13.5" />
      </g>
    </svg>
  );
}
