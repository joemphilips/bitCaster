import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
} from "react";
import { ArrowDown } from "lucide-react";
import { useTranslation } from "react-i18next";

/** The height of a row before the browser measures it. */
const ESTIMATED_ROW_PX = 56;
/** Rows outside the visible area that stay rendered, above and below it. */
const OVERSCAN_PX = 600;
/** The viewport height before the first measurement. */
const FALLBACK_VIEWPORT_PX = 600;
/** The reader is at the newest entry within this distance of the bottom. */
const NEWEST_SLACK_PX = 32;

export interface ChatLogWindow {
  /** The first rendered row. */
  start: number;
  /** One past the last rendered row. */
  end: number;
  /** The height of the rows above the rendered rows. */
  before: number;
  /** The height of the rows below the rendered rows. */
  after: number;
}

/** The rows that intersect the visible area, extended by the overscan on each side. */
export function chatLogWindow(
  heights: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): ChatLogWindow {
  const top = Math.max(0, scrollTop - overscan);
  const bottom = scrollTop + viewportHeight + overscan;
  let offset = 0;
  let start = heights.length;
  let before = 0;
  for (let index = 0; index < heights.length; index++) {
    if (offset + heights[index] > top) {
      start = index;
      before = offset;
      break;
    }
    offset += heights[index];
  }
  if (start === heights.length) before = offset;
  let end = start;
  let after = 0;
  offset = before;
  for (let index = start; index < heights.length; index++) {
    if (offset >= bottom) after += heights[index];
    else end = index + 1;
    offset += heights[index];
  }
  return { start, end, before, after };
}

interface ChatLogProps<T> {
  entries: readonly T[];
  entryKey: (entry: T) => string;
  renderEntry: (entry: T) => ReactNode;
  /** Shown when there is no entry. */
  empty?: ReactNode;
  label: string;
}

/**
 * A chat list like a live chat: the newest entry is at the bottom, and the list
 * follows new entries while the reader is at the newest entry. When the reader
 * scrolled up, the list keeps the reading position and a control goes back to
 * the newest entry. Only the rows near the visible area are rendered.
 */
export function ChatLog<T>({ entries, entryKey, renderEntry, empty, label }: ChatLogProps<T>) {
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useRef(new Map<string, HTMLElement>());
  const heights = useRef(new Map<string, number>());
  const [measured, setMeasured] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const atNewestRef = useRef(true);
  const [atNewest, setAtNewest] = useState(true);
  // The first visible row and its distance from the top of the visible area.
  const anchor = useRef<{ key: string; delta: number } | null>(null);
  // The scroll position at the last scroll event or position change of the list.
  const observedTop = useRef(0);
  // True while the list is not in the page: a phone hides the chat under another tab.
  const hidden = useRef(false);

  const keys = entries.map(entryKey);
  const newestKey = keys.at(-1) ?? null;
  // The newest entry that the reader saw at the bottom of the list.
  const [seenKey, setSeenKey] = useState(newestKey);
  if (atNewest && seenKey !== newestKey) setSeenKey(newestKey);
  const seenIndex = seenKey === null ? -1 : keys.lastIndexOf(seenKey);
  const unseen = !atNewest && newestKey !== null && seenIndex !== keys.length - 1;

  const sizes = keys.map((key) => heights.current.get(key) ?? ESTIMATED_ROW_PX);
  const visibleHeight = viewport || FALLBACK_VIEWPORT_PX;
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const range = chatLogWindow(
    sizes,
    atNewest ? Math.max(0, total - visibleHeight) : scrollTop,
    visibleHeight,
    OVERSCAN_PX,
  );

  /** Keep the newest entry at the bottom, or the first visible row in its place. */
  const keepPosition = useCallback(() => {
    const list = scroller.current;
    // A different position means that the reader scrolled and its scroll event
    // has not run yet. That event sets the state, so do not move the list back.
    if (!list || Math.abs(list.scrollTop - observedTop.current) >= 1) return;
    if (atNewestRef.current) {
      list.scrollTop = list.scrollHeight;
    } else {
      const row = anchor.current && rows.current.get(anchor.current.key);
      if (!row || !anchor.current) return;
      const target = row.offsetTop - anchor.current.delta;
      if (Math.abs(list.scrollTop - target) >= 1) list.scrollTop = target;
    }
    observedTop.current = list.scrollTop;
  }, []);

  const captureAnchor = (list: HTMLDivElement) => {
    anchor.current = null;
    for (const key of keys) {
      const row = rows.current.get(key);
      if (row && row.offsetTop + row.offsetHeight > list.scrollTop) {
        anchor.current = { key, delta: row.offsetTop - list.scrollTop };
        return;
      }
    }
  };

  const [observer] = useState(() =>
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((records) => {
          const list = scroller.current;
          // A hidden list has no sizes. It keeps its measures, and it takes its place
          // again when it shows.
          if (list && list.getClientRects().length === 0) {
            hidden.current = true;
            return;
          }
          const shownAgain = hidden.current;
          hidden.current = false;
          let changed = false;
          for (const record of records) {
            const target = record.target as HTMLElement;
            const key = target.dataset.chatLogKey;
            if (key === undefined) {
              setViewport(target.clientHeight);
              continue;
            }
            const height = target.offsetHeight;
            if (heights.current.get(key) !== height) {
              heights.current.set(key, height);
              changed = true;
            }
          }
          // A browser can show the list at its start again. That is no scroll of the reader.
          if (shownAgain && list) observedTop.current = list.scrollTop;
          if (!changed && !shownAgain) return;
          // Correct the position before the browser paints the new row heights.
          keepPosition();
          if (changed) setMeasured((count) => count + 1);
        }),
  );
  useEffect(() => () => observer?.disconnect(), [observer]);
  useEffect(() => {
    const list = scroller.current;
    if (!list || !observer) return;
    observer.observe(list);
    return () => observer.unobserve(list);
  }, [observer]);

  // One stable ref callback for each row, so a render does not observe the row again.
  const rowRefs = useRef(new Map<string, RefCallback<HTMLDivElement>>());
  const measure = (key: string) => {
    let ref = rowRefs.current.get(key);
    if (!ref) {
      ref = (row) => {
        if (!row) return;
        rows.current.set(key, row);
        observer?.observe(row);
        return () => {
          observer?.unobserve(row);
          if (rows.current.get(key) === row) rows.current.delete(key);
        };
      };
      rowRefs.current.set(key, ref);
    }
    return ref;
  };

  // Forget the entries that left the list, so the maps stay bounded.
  useEffect(() => {
    if (heights.current.size <= keys.length && rowRefs.current.size <= keys.length) return;
    const current = new Set(keys);
    for (const map of [heights.current, rowRefs.current])
      for (const key of map.keys()) if (!current.has(key)) map.delete(key);
  });

  // Keep the position after new entries, new row heights, or other rendered rows.
  // A scroll alone does not move the list: the reader can scroll away from the bottom.
  useLayoutEffect(keepPosition, [keepPosition, entries, measured, range.start, range.end]);

  const goToNewest = () => {
    atNewestRef.current = true;
    setAtNewest(true);
    keepPosition();
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        role="log"
        aria-label={label}
        tabIndex={0}
        onScroll={(event) => {
          const list = event.currentTarget;
          observedTop.current = list.scrollTop;
          const newest = list.scrollHeight - list.scrollTop - list.clientHeight < NEWEST_SLACK_PX;
          atNewestRef.current = newest;
          setAtNewest(newest);
          captureAnchor(list);
          setScrollTop(list.scrollTop);
        }}
        // The list keeps the reading position itself; browser scroll anchoring would move it twice.
        className="relative min-h-0 flex-1 overflow-y-auto px-3 py-2 [overflow-anchor:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
      >
        {range.before > 0 && <div aria-hidden="true" style={{ height: range.before }} />}
        {entries.slice(range.start, range.end).map((entry, offset) => {
          const key = keys[range.start + offset];
          return (
            <div key={key} ref={measure(key)} data-chat-log-key={key} className="pb-1">
              {renderEntry(entry)}
            </div>
          );
        })}
        {range.after > 0 && <div aria-hidden="true" style={{ height: range.after }} />}
        {entries.length === 0 && empty}
      </div>
      {!atNewest && (
        <button
          type="button"
          onClick={goToNewest}
          aria-label={unseen ? undefined : t("chat.goToNewest")}
          // A raised neutral surface: a blue pill would look like the Bought badge of a super chat.
          className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 shadow-lg transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
        >
          <ArrowDown aria-hidden="true" className="h-3.5 w-3.5" />
          {unseen && t("chat.newMessages")}
        </button>
      )}
    </div>
  );
}
