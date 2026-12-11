import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import type { MarketChatMessage, MarketChatRoomView } from "@bitcaster/client-sdk/marketChat";
import type { MarketDetail as MarketDetailType } from "@/types/market-detail";
import { MarketDetail } from "../MarketDetail";
import { MarketChatPanel } from "../MarketChatPanel";

// The chat room read and profile reads are external I/O. The panel, its list,
// and the market page column are the real components.
const room = vi.hoisted(() => ({ view: null as unknown, listeners: new Set<() => void>() }));
vi.mock("@/lib/marketChatRoom", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useMarketChatRoom: () => ({
      view: useSyncExternalStore(
        (listener) => {
          room.listeners.add(listener);
          return () => room.listeners.delete(listener);
        },
        () => room.view,
      ),
      unavailable: false,
    }),
  };
});
vi.mock("@/lib/usePublicCommentProfiles", () => ({ usePublicCommentProfiles: () => new Map() }));
// A fixed-height stand-in keeps the column taller than a short viewport.
vi.mock("../TradingPanel", async () => {
  const { createElement: h } = await import("react");
  return { TradingPanel: () => h("div", { style: { height: "520px" } }, "Trade") };
});
vi.mock("../MarketHeader", () => ({ MarketHeader: () => null }));
vi.mock("../PriceChart", () => ({ PriceChart: () => null }));
vi.mock("../OrderBookSection", () => ({ OrderBookSection: () => null }));
vi.mock("../RelatedMarkets", () => ({ RelatedMarkets: () => null }));

const CONDITION = "c".repeat(64);
const AUTHOR = "a".repeat(64);

function message(n: number): MarketChatMessage {
  const suffix = String(n).padStart(12, "0");
  return {
    messageId: `00000000-0000-4000-8000-${suffix}`,
    clientMessageId: `11111111-0000-4000-8000-${suffix}`,
    authorSubject: AUTHOR,
    text: `message ${n}`,
    acceptedAt: new Date(Date.UTC(2026, 11, 5, 10) + n * 1_000).toISOString(),
    operatorBadge: false,
  };
}

function setRoom(count: number) {
  room.view = {
    messages: Array.from({ length: count }, (_, n) => message(n)),
    pins: [],
    hiddenMessageIds: new Set(),
    operatorSubjects: [],
  } satisfies MarketChatRoomView;
  room.listeners.forEach((listener) => listener());
}

const market = {
  id: CONDITION,
  title: "Will it rain?",
  type: "yesno",
  state: "open",
  baseAsset: "sat",
  divisibility: 1_000,
  closingDate: "2030-01-01T00:00:00Z",
  resolution: { criteria: "", source: "oracle", resolutionDate: "2030-01-01T00:00:00Z" },
  priceHistory: { data: [], timeframe: "7d" },
  orderBook: { bids: [], asks: [], spread: 0 },
  comments: [],
  relatedMarkets: [],
  currentOdds: { yes: 50, no: 50 },
  outcomes: [
    { id: "Yes", label: "Yes", odds: 50 },
    { id: "No", label: "No", odds: 50 },
  ],
} as unknown as MarketDetailType;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(() => {
  root?.unmount();
  root = undefined;
  host?.remove();
  host = undefined;
  document.documentElement.classList.remove("dark");
});

async function renderMarketPage(width: number, height: number) {
  await page.viewport(width, height);
  await i18n.changeLanguage("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  root.render(
    createElement(
      MemoryRouter,
      null,
      createElement(MarketDetail, {
        market,
        chartTimeframe: "7d",
        tradeSelection: null,
        tradeAmount: 0,
        tradePreview: null,
        tradeSide: "Buy",
        chatPanel: createElement(MarketChatPanel, {
          conditionId: CONDITION,
          superChats: [],
          outcomes: { categorical: false, outcomes: [] },
          walletReady: true,
          onWalletRequired: () => {},
        }),
      } as unknown as Parameters<typeof MarketDetail>[0]),
    ),
  );
  await expect.poll(() => host!.querySelector('[role="log"]')).not.toBeNull();
  await frame();
  return {
    column: host.querySelector<HTMLElement>('[data-testid="market-side-column"]')!,
    log: host.querySelector<HTMLElement>('[role="log"]')!,
  };
}

// The product neutral tokens: slate 300 on light pages and slate 600 on dark pages.
it.each([
  { theme: "light", thumb: "rgb(203, 213, 225)" },
  { theme: "dark", thumb: "rgb(71, 85, 105)" },
])("gives Trade + Chat and the chat one thin $theme app scroll bar", async ({ theme, thumb }) => {
  setRoom(60);
  const { column, log } = await renderMarketPage(1280, 700);
  document.documentElement.classList.toggle("dark", theme === "dark");
  // Both areas scroll at this size, so each shows its scroll bar.
  expect(column.scrollHeight).toBeGreaterThan(column.clientHeight);
  expect(log.scrollHeight).toBeGreaterThan(log.clientHeight);
  for (const area of [column, log]) {
    const style = getComputedStyle(area);
    expect(style.scrollbarWidth).toBe("thin");
    expect(style.scrollbarColor).toBe(`${thumb} rgba(0, 0, 0, 0)`);
  }
});
