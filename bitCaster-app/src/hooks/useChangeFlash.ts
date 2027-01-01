import { useEffect, useRef } from "react";
import { play } from "@/lib/motion";

/**
 * The element of a live number. It flashes green when the number rises and red when it
 * falls. The first number does not flash, and a missing number counts as no number.
 */
export function useChangeFlash<T extends HTMLElement>(value: number | null | undefined) {
  const element = useRef<T>(null);
  const last = useRef(value);
  useEffect(() => {
    const before = last.current;
    last.current = value;
    if (value == null || before == null || value === before) return;
    play(element.current, value > before ? "up" : "down");
  }, [value]);
  return element;
}
