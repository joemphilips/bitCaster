import { useEffect, useRef } from "react";
import { play } from "@/lib/motion";

/**
 * The element of a live number. It turns green for a moment when the number rises and red
 * when it falls. Only a change that the person can read counts: `shown` is the text of the
 * number on the screen. The first number does not flash. Neither does the number after a
 * missing one, or the first number of another subject (`of`, for example the id of a market).
 */
export function useChangeFlash<T extends HTMLElement>(
  value: number | null | undefined,
  shown: string,
  of?: string,
) {
  const element = useRef<T>(null);
  const last = useRef({ value, shown, of });
  useEffect(() => {
    const before = last.current;
    last.current = { value, shown, of };
    if (value == null || before.value == null || before.of !== of) return;
    if (shown === before.shown || value === before.value) return;
    play(element.current, value > before.value ? "up" : "down");
  }, [value, shown, of]);
  return element;
}
