import { ChevronsRight, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const THUMB = 48;
const GAP = 4;

/**
 * The last step of an order on a touch screen. A touch at one place does nothing:
 * the user moves the handle to the end. A keyboard activates the control directly.
 */
export function SlideToConfirm({
  label,
  tone,
  disabled = false,
  busy = false,
  title,
  testId,
  onConfirm,
}: {
  label: string;
  /** The classes of the background while the control is active. */
  tone: string;
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  testId?: string;
  onConfirm: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const drag = useRef<{ pointerId: number; start: number; room: number; label: string } | null>(
    null,
  );
  const end = (confirm: boolean) => {
    drag.current = null;
    setOffset(0);
    if (confirm) onConfirm();
  };
  // The handle goes back when the order is no longer ready.
  useEffect(() => {
    if (disabled) end(false);
  }, [disabled]);
  // The handle and the lighter part behind it follow the finger at once, and go back smoothly.
  const back = drag.current
    ? ""
    : "transition-transform duration-150 ease-out motion-reduce:transition-none";
  return (
    <button
      type="button"
      data-testid={testId}
      data-slide="true"
      disabled={disabled}
      title={title}
      // A pointer reports at least one click. Only a keyboard or an assistive tool reports none.
      onClick={(event) => {
        if (event.detail === 0) onConfirm();
      }}
      onPointerDown={(event) => {
        if (disabled || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          start: event.clientX,
          room: event.currentTarget.clientWidth - THUMB - 2 * GAP,
          label,
        };
      }}
      onPointerMove={(event) => {
        const state = drag.current;
        if (state?.pointerId !== event.pointerId) return;
        setOffset(Math.max(0, Math.min(state.room, event.clientX - state.start)));
      }}
      onPointerUp={(event) => {
        const state = drag.current;
        if (state?.pointerId !== event.pointerId) return;
        // The movement confirms the order that the control named at its start.
        end(
          !disabled &&
            state.label === label &&
            state.room > 0 &&
            event.clientX - state.start >= state.room * 0.9,
        );
      }}
      onPointerCancel={() => end(false)}
      className={`relative h-14 w-full touch-none select-none overflow-hidden rounded-2xl font-semibold text-white disabled:cursor-not-allowed ${
        disabled ? "bg-slate-300 dark:bg-slate-700" : tone
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute inset-y-0 right-full w-full bg-white/20 ${back}`}
        style={{ transform: `translateX(${offset === 0 ? 0 : offset + THUMB + GAP}px)` }}
      />
      <span className="relative flex items-center justify-center gap-2 pl-12 pr-3 text-sm">
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {label}
      </span>
      <span
        aria-hidden="true"
        className={`absolute left-1 top-1 flex h-12 w-12 items-center justify-center rounded-xl bg-white text-slate-900 shadow ${back}`}
        style={{ transform: `translateX(${offset}px)` }}
      >
        <ChevronsRight className="h-5 w-5" />
      </span>
    </button>
  );
}
