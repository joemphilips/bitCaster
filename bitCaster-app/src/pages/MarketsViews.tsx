import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { MARKETS_VIEW_PATHS, MarketsViewSwitch } from "@/components/futures/MarketsViewSwitch";
import type { GetMarketsResult } from "@/lib/markets";
import { useFuturesStore } from "@/stores/futures";
import { FuturesPage } from "./FuturesPage";
import { MarketsPage } from "./MarketsPage";

/** The browser uses a swipe from the edge to go back. */
const EDGE_PX = 24;
/** A shorter movement can still be a press or a scroll. */
const START_PX = 12;
/** A fast swipe opens the other view, also over a short way. */
const FAST_PX_PER_MS = 0.5;
const SLIDE_MS = 200;

/** Predictions and Futures. On a touch screen, a swipe moves from one to the other. */
export function MarketsViews() {
  const navigate = useNavigate();
  const { pathname, key } = useLocation();
  // The results of a search hold both kinds, so the choice of one view is not shown.
  const searching = !!useSearchParams()[0].get("search")?.trim();
  const active =
    !searching && pathname.startsWith(MARKETS_VIEW_PATHS.futures) ? "futures" : "predictions";
  const other = active === "futures" ? "predictions" : "futures";
  const hasFutures = useFuturesStore((s) => !!s.markets?.length);
  const canSwipe = !searching && (hasFutures || active === "futures");
  const list = useRef<GetMarketsResult>(null);
  const track = useRef<HTMLDivElement>(null);
  const touch = useRef<{ x: number; y: number; at: number; moves: boolean } | null>(null);
  const slide = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** The distance of the opened view from the top of the one that it replaces. */
  const openedTop = useRef(0);
  /** The same distance as a style, while the other view is beside this one. */
  const [beside, setBeside] = useState<string | null>(null);
  /** The sign of the movement that brings the other view. */
  const way = other === "futures" ? -1 : 1;

  // After a swipe, the opened view must not move on the screen. Each other
  // navigation ends a swipe that is not complete.
  useLayoutEffect(() => {
    if (openedTop.current) window.scrollBy(0, -openedTop.current);
    openedTop.current = 0;
    place(track.current!, 0);
    setBeside(null);
    return () => clearTimeout(slide.current);
  }, [key]);

  const onPointerDown = (event: PointerEvent) => {
    // A second finger does not change the movement of the first one.
    if (!event.isPrimary) return;
    touch.current = null;
    const { clientX: x, clientY: y, timeStamp: at } = event;
    if (!canSwipe || beside !== null || event.pointerType !== "touch") return;
    if (x < EDGE_PX || x > window.innerWidth - EDGE_PX) return;
    if (!ownsSwipe(event.target as Element, event.currentTarget))
      touch.current = { x, y, at, moves: false };
  };
  const onPointerMove = (event: PointerEvent) => {
    const start = touch.current;
    if (!start || !event.isPrimary) return;
    const x = event.clientX - start.x;
    if (!start.moves) {
      if (Math.abs(x) < START_PX) return;
      if (Math.abs(x) < Math.abs(event.clientY - start.y) || x * way < 0) {
        touch.current = null;
        return;
      }
      start.moves = true;
      const top = track.current!.getBoundingClientRect().top;
      setBeside(`max(0px, calc(var(--shell-header-height) - ${top}px))`);
    }
    place(track.current!, Math.max(0, x * way) * way);
  };
  const end = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const start = touch.current;
    touch.current = null;
    if (!start?.moves) return;
    const width = track.current!.clientWidth;
    const moved = (event.clientX - start.x) * way;
    const fast = moved / (event.timeStamp - start.at) > FAST_PX_PER_MS;
    const opens = event.type === "pointerup" && moved > 0 && (fast || moved > width / 4);
    place(track.current!, opens ? width * way : 0, SLIDE_MS);
    slide.current = setTimeout(() => {
      if (!opens) return setBeside(null);
      openedTop.current = (track.current!.lastElementChild as HTMLElement).offsetTop;
      navigate(MARKETS_VIEW_PATHS[other]);
    }, SLIDE_MS);
  };

  return (
    <div
      data-testid="markets-views"
      className={`min-h-[calc(100dvh-var(--shell-header-height)-var(--shell-nav-space)-1rem)] overflow-x-clip md:min-h-0 ${
        canSwipe ? "touch-pan-y touch-pinch-zoom" : ""
      }`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
    >
      {!searching && <MarketsViewSwitch active={active} />}
      <div ref={track} className="relative motion-reduce:!transition-none">
        {(beside === null ? [active] : [active, other]).map((view) => (
          <div
            key={view}
            inert={view !== active}
            className={
              view === active
                ? undefined
                : `absolute w-full ${view === "futures" ? "left-full" : "right-full"}`
            }
            style={view === active ? undefined : { top: beside! }}
          >
            {view === "futures" ? <FuturesPage /> : <MarketsPage list={list} />}
          </div>
        ))}
      </div>
    </div>
  );
}

function place(track: HTMLElement, x: number, ms = 0) {
  track.style.transition = ms ? `transform ${ms}ms ease-out` : "";
  track.style.transform = x || ms ? `translateX(${x}px)` : "";
}

/** A slider or a row that scrolls to the side keeps the movement. */
function ownsSwipe(target: Element, page: Element): boolean {
  if (target.closest("input, select, textarea")) return true;
  for (let at: Element | null = target; at && at !== page; at = at.parentElement) {
    if (at.scrollWidth > at.clientWidth && /auto|scroll/.test(getComputedStyle(at).overflowX))
      return true;
  }
  return false;
}
