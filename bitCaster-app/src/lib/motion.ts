/**
 * Short movements that answer an action or a new value. Each one can play again while
 * the last one still runs, and none changes the layout. Nothing plays for a user who
 * asked for less motion, or where the browser cannot play it.
 */
const MOVES = {
  /** A value that the user just set. */
  pop: {
    frames: [{ transform: "scale(1)" }, { transform: "scale(1.07)" }, { transform: "scale(1)" }],
    ms: 140,
  },
  /** An icon that the user just switched. */
  beat: {
    frames: [{ transform: "scale(1)" }, { transform: "scale(1.35)" }, { transform: "scale(1)" }],
    ms: 260,
  },
  /** An input that was not taken. */
  shake: {
    frames: [0, -6, 6, -4, 4, 0].map((x) => ({ transform: `translateX(${x}px)` })),
    ms: 240,
  },
  /** A number that rose: green, then its own colour again. */
  up: {
    frames: [{ color: "rgb(16 185 129)" }, { color: "rgb(16 185 129)", offset: 0.4 }, {}],
    ms: 700,
  },
  /** A number that fell: red, then its own colour again. */
  down: {
    frames: [{ color: "rgb(239 68 68)" }, { color: "rgb(239 68 68)", offset: 0.4 }, {}],
    ms: 700,
  },
} satisfies Record<string, { frames: Keyframe[]; ms: number }>;

export type Move = keyof typeof MOVES;

export function play(element: Element | null | undefined, move: Move): void {
  if (!element || typeof element.animate !== "function") return;
  if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const { frames, ms } = MOVES[move];
  element.animate(frames, { duration: ms, easing: "ease-out" });
}
