import { useEffect, useState } from "react";
import { AlertCircle, CircleCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { StepBar, type TradeDisplay } from "./TradeSteps";

/** Tells if the user can see the card now, and when it was last in view. */
export function useCardView(card: HTMLElement | null) {
  const [view, setView] = useState(() => ({ inView: true, seenAtMs: Date.now() }));
  useEffect(() => {
    if (card === null || typeof IntersectionObserver === "undefined") return;
    let seen = false;
    const observer = new IntersectionObserver(
      ([entry]) => {
        const inView = entry.isIntersecting;
        // A card that appears out of view was never seen.
        const left = seen && !inView;
        seen = inView;
        setView(({ seenAtMs }) => ({ inView, seenAtMs: left ? Date.now() : seenAtMs }));
      },
      // The header and the bottom navigation cover the edges of the page.
      { rootMargin: "-68px 0px" },
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, [card]);
  return view;
}

/**
 * One line over the page for a trade whose card is out of view. A press shows the card.
 * It stands above the navigation of a phone, or above the actions of a page that
 * states their height as `--page-actions-space`.
 */
export function TradePill({
  side,
  display,
  more,
  onOpen,
}: {
  side: string | null;
  display: TradeDisplay;
  /** The number of other trades in progress. */
  more: number;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-[var(--page-actions-space,var(--shell-nav-space))] z-40 flex animate-enter-rise justify-center md:bottom-[var(--page-actions-space,0.75rem)]">
      <button
        type="button"
        data-testid="trade-pill"
        onClick={onOpen}
        className="group pointer-events-auto flex min-h-11 min-w-0 items-center focus-visible:outline-none"
      >
        <span className="flex h-9 min-w-0 items-center gap-2 whitespace-nowrap rounded-full border border-slate-200 bg-white px-3.5 text-[13px] text-slate-700 shadow-lg group-focus-visible:ring-2 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200">
          {display.kind === "complete" ? (
            <CircleCheck
              size={16}
              aria-hidden
              className="shrink-0 animate-enter-pop text-emerald-500"
            />
          ) : display.kind === "failed" ? (
            <AlertCircle size={16} aria-hidden className="shrink-0 text-rose-500" />
          ) : (
            <StepBar display={display} />
          )}
          {side && <span className="truncate">{side}</span>}
          <span className="font-semibold">
            {display.kind === "progress"
              ? t(`settlementProgress.steps.${display.step}`)
              : t(`settlementProgress.${display.kind === "complete" ? "completed" : "failed"}`)}
          </span>
          {more > 0 && <span className="text-slate-500 dark:text-slate-400">+{more}</span>}
        </span>
      </button>
    </div>
  );
}
