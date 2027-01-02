import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import { SortBar } from "../SortBar";
import { ClearFiltersButton, TagBar } from "../TagBar";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(async () => {
  root?.unmount();
  host?.remove();
  await i18n.changeLanguage("en");
});

const categories = ["Politics", "Sports", "Crypto", "Economy", "Science", "Culture", "World"].map(
  (label, index) => ({ id: label.toLowerCase(), label, marketCount: index + 3 }),
);

// The sort, the categories and the filter switch are one line. The chips scroll below the
// switch, and the switch stays whole at the end of the line. "Clear all" stays in view
// before the switch while a filter or a search is active.
it.each([
  { language: "en", width: 390, clearAll: false },
  { language: "ja", width: 390, clearAll: false },
  { language: "en", width: 390, clearAll: true },
  { language: "ja", width: 390, clearAll: true },
  { language: "en", width: 1280, clearAll: false },
  { language: "ja", width: 1280, clearAll: true },
])(
  "keeps the $language discovery bar in one line at $width pixels (clear all: $clearAll)",
  async ({ language, width, clearAll }) => {
    await page.viewport(width, 300);
    await i18n.changeLanguage(language);
    host = document.body.appendChild(document.createElement("div"));
    host.className = "flex items-center gap-2 px-4 py-2";
    root = createRoot(host);
    root.render(
      createElement(TagBar, {
        lead: createElement(SortBar, { active: "trending", onSortChange: () => {} }),
        // As `MarketDiscovery` gives it.
        tail: clearAll && createElement(ClearFiltersButton),
        categoryTags: categories,
        selectedTags: ["sports"],
        filtersVisible: false,
        activeFilterCount: 1,
      }),
    );
    await expect.poll(() => host!.querySelector('[aria-selected="true"]')).not.toBeNull();
    await document.fonts.ready;
    await frame();

    const bar = host.getBoundingClientRect();
    const scroller = host.querySelector<HTMLElement>('[data-testid="market-tag-scroller"]')!;
    const lane = scroller.getBoundingClientRect();
    const filter = host.querySelector('button[title="Show filters"]')!.getBoundingClientRect();
    const chips = [...scroller.querySelectorAll("button")];
    expect(chips.length).toBe(3 + categories.length + 1);

    // One line: 32 pixels of chips and 8 pixels of space above and below.
    expect(bar.height).toBe(48);
    const middle = filter.top + filter.height / 2;
    for (const chip of chips) {
      const box = chip.getBoundingClientRect();
      expect(box.height).toBe(32);
      expect(Math.abs(box.top + box.height / 2 - middle)).toBeLessThanOrEqual(0.5);
    }

    // The switch is whole, beside the lane and inside the padding of the page.
    expect(filter.width).toBe(32);
    expect(filter.left).toBeGreaterThanOrEqual(lane.right);
    const clear = host.querySelector('[data-testid="market-discovery-clear-all"]');
    expect(clear !== null).toBe(clearAll);
    if (clear) {
      const box = clear.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(lane.right);
      expect(box.right).toBeLessThanOrEqual(filter.left);
      expect(Math.abs(box.top + box.height / 2 - middle)).toBeLessThanOrEqual(0.5);
      // A phone shows the cross alone, and the lane keeps the room for its chips.
      if (width === 390) {
        expect(box.width).toBe(32);
        expect(lane.width).toBeGreaterThan(250);
      }
    }
    expect(filter.right).toBeLessThanOrEqual(width - 16);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);

    // The lane clips its chips: the first and the last one are whole at each end of the scroll.
    expect(lane.left).toBeGreaterThanOrEqual(16);
    expect(chips[0].getBoundingClientRect().left).toBeGreaterThanOrEqual(lane.left);
    if (width === 390) expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
    scroller.scrollLeft = scroller.scrollWidth;
    await frame();
    expect(chips.at(-1)!.getBoundingClientRect().right).toBeLessThanOrEqual(lane.right + 0.5);

    const directory = import.meta.env.VITE_UI_REVIEW_DIR;
    if (directory)
      await page.screenshot({
        path: `${directory}/discovery-bar-${language}-${width}${clearAll ? "-clear" : ""}.png`,
      });
  },
);
