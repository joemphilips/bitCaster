import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import { TradePill } from "@/components/shell/TradePill";
import { ToastContainer } from "@/components/ui/Toast";
import { useToastStore } from "@/stores/toast";
import type { MarketDetail as MarketDetailType, SellHoldingsState } from "@/types/market-detail";
import { MarketDetail } from "../MarketDetail";
import { makeYesNoMarket } from "./yesNoMarketFixture";

// The actions at the bottom are the real component. The other parts are not the subject.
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

const position: SellHoldingsState = {
  status: "ready",
  byOutcomeSetId: new Map([["HI", { selectableSubunits: 8_000_000, reservedSubunits: 0 }]]),
};
const nothing: SellHoldingsState = { status: "ready", byOutcomeSetId: new Map() };

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const part = (testId: string) => host!.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const box = (testId: string) => part(testId)!.getBoundingClientRect();

afterEach(() => {
  useToastStore.setState({ toasts: [] });
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
});

/** A page with the line of a trade in progress, with or without the page of a market. */
async function show(width: number, height: number, holdings: SellHoldingsState | null) {
  await page.viewport(width, height);
  await i18n.changeLanguage("en");
  host ??= document.body.appendChild(document.createElement("div"));
  root ??= createRoot(host);
  root.render(
    createElement(
      MemoryRouter,
      null,
      holdings &&
        createElement(MarketDetail, {
          market: futures,
          chartTimeframe: "7d",
          tradeSelection: null,
          tradeAmount: 0,
          tradePreview: null,
          tradeSide: "Buy",
          sellHoldings: holdings,
        } as unknown as Parameters<typeof MarketDetail>[0]),
      createElement(TradePill, {
        side: "Long",
        display: { kind: "complete" },
        more: 0,
        onOpen: () => undefined,
      }),
      createElement(ToastContainer),
    ),
  );
  await expect.poll(() => part("trade-pill")).not.toBeNull();
  if (holdings) await expect.poll(() => part("market-action-hi")).not.toBeNull();
  // The bar reports its height after its layout, and the line comes in within 200 ms.
  await frame();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

it.each([
  ["a phone", 390, 844],
  ["a small phone", 360, 640],
  ["a tablet", 800, 1_000],
])(
  "keeps the line of a trade above the actions of a market page on %s",
  async (_, width, height) => {
    await show(width, height, position);
    const pill = box("trade-pill");
    // The wallet holds a position: its row stands over the two buttons.
    const row = box("market-position-hi");
    expect(row.bottom).toBeLessThanOrEqual(box("market-action-hi").top);
    expect(pill.bottom).toBeLessThanOrEqual(row.top);
    expect(pill.top).toBeGreaterThan(height / 2);
    await page.screenshot({
      path: `__screenshots__/market-actions-pill-position-${width}.png`,
    });

    // Without a position the bar is lower, and the line follows it.
    await show(width, height, nothing);
    expect(part("market-position-hi")).toBeNull();
    const lower = box("trade-pill");
    const buttons = box("market-action-hi");
    expect(lower.bottom).toBeLessThanOrEqual(buttons.top);
    expect(buttons.top - lower.bottom).toBeLessThanOrEqual(16);
    expect(lower.top).toBeGreaterThan(pill.top);
    await page.screenshot({
      path: `__screenshots__/market-actions-pill-${width}.png`,
    });
  },
);

it.each([
  ["a phone, over the navigation,", 390, 844, 68],
  ["a tablet", 800, 1_000, 12],
])("puts the line of a trade back on %s after the market page", async (_, width, height, space) => {
  await show(width, height, position);
  const over = box("trade-pill");
  await show(width, height, null);
  const pill = box("trade-pill");
  expect(height - pill.bottom).toBeCloseTo(space, 0);
  expect(pill.top).toBeGreaterThan(over.top);
});

it("puts the line of a trade back under the open order sheet of a phone", async () => {
  await show(390, 844, position);
  expect(document.documentElement.style.getPropertyValue("--page-actions-space")).not.toBe("");

  // The open sheet takes the place of the actions.
  part("market-action-hi")!.click();
  await expect.poll(() => part("market-actions")).toBeNull();
  await frame();
  await new Promise((resolve) => setTimeout(resolve, 300));

  expect(document.documentElement.style.getPropertyValue("--page-actions-space")).toBe("");
  const pill = box("trade-pill");
  expect(844 - pill.bottom).toBeCloseTo(68, 0);
  // The sheet and its shade are a layer over the line.
  const top = document.elementFromPoint(pill.left + pill.width / 2, pill.top + pill.height / 2);
  expect(part("trade-pill")!.contains(top)).toBe(false);
});

it("moves a toast to the top while the order sheet of a phone is open", async () => {
  await show(320, 780, position);
  // An error stays until a person closes it. Two lines at this width.
  useToastStore.getState().addToast({
    type: "error",
    message: "The payment did not arrive. Wait a minute and try again.",
  });
  const toasts = () =>
    document.querySelector<HTMLElement>('[aria-label="Notifications"]')?.getBoundingClientRect();
  await expect.poll(toasts).toBeDefined();
  // On the page the toast stands at the bottom, over the navigation.
  expect(toasts()!.top).toBeGreaterThan(780 / 2);

  part("market-action-hi")!.click();
  await expect.poll(() => part("market-actions")).toBeNull();
  await frame();
  expect(toasts()!.top).toBeLessThan(16);
  // The lower half of the screen, with the end of the order form, is free.
  expect(toasts()!.bottom).toBeLessThan(780 / 2);

  part("trade-sheet-backdrop")!.click();
  await expect.poll(() => part("market-actions")).not.toBeNull();
  expect(toasts()!.top).toBeGreaterThan(780 / 2);
});

it.each([
  // The shell of a phone keeps 84 px for its navigation. The row of a position adds 40 px.
  ["a phone", 390, 844, 40, 0],
  // The shell of a tablet keeps nothing: the page keeps the height of its bar.
  ["a tablet", 800, 1_000, 124, 84],
])(
  "keeps the end of the page clear of the actions on %s",
  async (_, width, height, withPosition, without) => {
    const room = () =>
      parseFloat(
        getComputedStyle(part("market-actions")!.parentElement!.parentElement!).paddingBottom,
      );
    await show(width, height, position);
    expect(part("market-actions")!.offsetHeight).toBe(124);
    expect(room()).toBe(withPosition);
    await show(width, height, nothing);
    expect(part("market-actions")!.offsetHeight).toBe(84);
    expect(room()).toBe(without);
  },
);

it("keeps the line of a trade in its place in a wide window, where the page has no bar", async () => {
  await show(1_280, 900, position);
  expect(getComputedStyle(part("market-actions")!).display).toBe("none");
  expect(900 - box("trade-pill").bottom).toBeCloseTo(12, 0);
});
