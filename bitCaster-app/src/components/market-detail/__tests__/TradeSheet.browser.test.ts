import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import type {
  MarketDetail as MarketDetailType,
  SellHoldingsState,
  TradeSelection,
} from "@/types/market-detail";
import { MarketDetail } from "../MarketDetail";
import { makeYesNoMarket } from "./yesNoMarketFixture";

// The order form is the real component. The other parts of the page are not the subject.
vi.mock("../MarketHeader", () => ({ MarketHeader: () => null }));
vi.mock("../PriceChart", () => ({ PriceChart: () => null }));
vi.mock("../RelatedMarkets", () => ({ RelatedMarkets: () => null }));
vi.mock("../MarketFacts", () => ({ MarketFacts: () => null }));
vi.mock("../ResolutionInfo", () => ({ ResolutionInfo: () => null }));

/** One share pays 1,000 sats. The index stands in the middle of 900 to 1,100. */
const futures = {
  ...makeYesNoMarket(),
  title: "US dollar",
  divisibility: 1_000_000,
  type: "numeric",
  facts: { feed: "usd1", slot: "n10", unit: "msats/USD", precision: 0 },
  loBound: 900_000,
  hiBound: 1_100_000,
  stepsPerSat: 1_000,
  index: 1_000_000,
  quote: { hi: 508_000, lo: 250_000 },
  end: null,
  result: null,
  outcomes: ["HI", "LO"].map((label) => ({ id: label, label, odds: null })),
} as unknown as MarketDetailType;

const holdings: SellHoldingsState = {
  status: "ready",
  byOutcomeSetId: new Map([["HI", { selectableSubunits: 8_000_000, reservedSubunits: 0 }]]),
};

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const part = (testId: string) => host!.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

/** The market page of a phone with its order sheet open. */
async function renderSheet(
  width: number,
  height: number,
  props: {
    tradeSide?: "Buy" | "Sell";
    tradeAmount?: number;
    tradeRefusal?: string;
    tradeSelection?: TradeSelection;
  } = {},
) {
  await page.viewport(width, height);
  await i18n.changeLanguage("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  root.render(
    createElement(
      MemoryRouter,
      null,
      createElement(MarketDetail, {
        market: futures,
        chartTimeframe: "7d",
        tradeSelection: { side: "hi" },
        tradeAmount: 0,
        tradePreview: null,
        tradeSide: "Buy",
        sellHoldings: holdings,
        // The page opens with the order of another leverage: the sheet starts open.
        orderStart: { sats: 2_500 },
        // The row with the choice of the leverage.
        orderExtra: () => createElement("div", { style: { height: "32px", width: "200px" } }),
        ...props,
      } as unknown as Parameters<typeof MarketDetail>[0]),
    ),
  );
  await expect.poll(() => part("trade-confirm")).not.toBeNull();
  await frame();
  // The sheet comes up in 200 ms.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return part("trading-panel-responsive");
}

const box = (testId: string) => part(testId).getBoundingClientRect();

it.each([
  [360, 740],
  [390, 844],
])(
  "shows the amount, the keypad and the confirm control of a purchase without a scroll at %i × %i",
  async (width, height) => {
    const sheet = await renderSheet(width, height);

    const area = sheet.getBoundingClientRect();
    expect(area.bottom).toBeCloseTo(height, 0);
    expect(area.height).toBeLessThanOrEqual(height * 0.94 + 1);
    expect(area.left).toBe(0);
    expect(area.width).toBe(width);
    // Nothing of the form is below its visible part.
    expect(sheet.scrollHeight).toBeLessThanOrEqual(sheet.clientHeight + 1);
    expect(box("trade-spend-input").top).toBeGreaterThan(area.top);
    const confirm = box("trade-confirm");
    expect(confirm.bottom).toBeLessThanOrEqual(height);
    for (const key of ["1", "5", "9", "00", "0", "back"]) {
      const button = box(`number-pad-${key}`);
      expect(button.bottom).toBeLessThanOrEqual(confirm.top + 1);
      // A finger needs 44 px.
      expect(button.height).toBeGreaterThanOrEqual(44);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it("keeps the confirm control in view when a notice makes the form longer than a small phone", async () => {
  const sheet = await renderSheet(360, 640, {
    tradeAmount: 4,
    tradeRefusal: "At most 3,591 sats can be ordered now (beta limit).",
  });

  const confirm = box("trade-confirm");
  expect(confirm.bottom).toBeLessThanOrEqual(640);
  expect(confirm.top).toBeGreaterThan(sheet.getBoundingClientRect().top);
  // The rest of the form scrolls inside the sheet, not the page behind it.
  expect(getComputedStyle(sheet).overflowY).toBe("auto");
  expect(getComputedStyle(sheet).overscrollBehaviorY).toBe("contain");
});

it("fills the track of the sale slider up to its handle, with a mark at each quarter", async () => {
  await renderSheet(390, 844, { tradeSide: "Sell", tradeAmount: 4 });

  const slider = part("trade-sell-slider") as HTMLInputElement;
  // Eight shares: one place for each share, and four of them are chosen.
  expect(slider.max).toBe("8");
  expect(slider.value).toBe("4");
  const track = slider.getBoundingClientRect();
  expect(track.height).toBeGreaterThanOrEqual(36);
  // The chosen part has the colour of the side: Long is green.
  expect(getComputedStyle(slider).backgroundImage).toContain("rgb(16, 185, 129)");
  const marks = [...slider.parentElement!.querySelectorAll<HTMLElement>("span[aria-hidden]")].map(
    (mark) => {
      const { left, width } = mark.getBoundingClientRect();
      return (left + width / 2 - track.left) / track.width;
    },
  );
  expect(marks).toHaveLength(3);
  // The handle is 36 px wide, so the marks stand between its two end places.
  const place = (quarter: number) => (18 + (track.width - 36) * quarter) / track.width;
  marks.forEach((mark, index) => expect(mark).toBeCloseTo(place((index + 1) / 4), 2));
  expect(part("trade-sell-part").textContent).toContain("4 / 8");
});

it("puts the actions of the page at the bottom of a phone while the sheet is closed", async () => {
  await renderSheet(390, 844);

  // The handle at the top of the sheet closes it.
  part("trading-panel-responsive")
    .querySelector<HTMLElement>('button[aria-label="Close"]')!
    .click();
  await expect.poll(() => host!.querySelector('[data-testid="market-actions"]')).not.toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 300));

  const actions = box("market-actions");
  expect(actions.bottom).toBeCloseTo(844, 0);
  expect(getComputedStyle(part("trading-panel-responsive")).visibility).toBe("hidden");
  const long = box("market-action-hi");
  const short = box("market-action-lo");
  expect(long.height).toBeGreaterThanOrEqual(44);
  expect(long.right).toBeLessThanOrEqual(short.left);
  // The position of the wallet stands above the two actions.
  expect(box("market-position-hi").bottom).toBeLessThanOrEqual(long.top);
});
