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
// The wallet of a test holds this many shares of each side.
const held = vi.hoisted(() => ({ shares: 0 }));
// A fixed-height stand-in keeps the column taller than a short viewport.
vi.mock("../TradingPanel", async () => {
  const { createElement: h } = await import("react");
  return {
    TradingPanel: () => h("div", { style: { height: "520px" } }, "Trade"),
    // The actions of a phone ask for the shares that the wallet can sell.
    sellOutcomeAvailability: () =>
      held.shares > 0 ? { status: "available", shares: held.shares } : { status: "unavailable" },
  };
});
vi.mock("../MarketHeader", () => ({ MarketHeader: () => null }));
vi.mock("../MarketFacts", () => ({ MarketFacts: () => null }));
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
    // Every fifth message wraps to more lines, so the rows have different heights.
    text:
      n % 5 === 0 ? `message ${n} ${"and more words to wrap ".repeat(6).trim()}` : `message ${n}`,
    acceptedAt: new Date(Date.UTC(2026, 11, 5, 10) + n * 1_000).toISOString(),
    operatorBadge: false,
  };
}

/** The room view with `count` messages, from message `first` on. */
function setRoom(count: number, first = 0) {
  room.view = {
    messages: Array.from({ length: count }, (_, n) => message(first + n)),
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
  held.shares = 0;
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
          walletReady: () => true,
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
    expect(getComputedStyle(area, "::-webkit-scrollbar").width).toBe("6px");
    expect(getComputedStyle(area, "::-webkit-scrollbar-thumb").backgroundColor).toBe(thumb);
  }
});

const rowOf = (log: HTMLElement, n: number) =>
  [...log.querySelectorAll<HTMLElement>("[data-user-content]")].find(
    (text) => text.textContent === `message ${n}` || text.textContent?.startsWith(`message ${n} `),
  );
const atBottom = (log: HTMLElement) => log.scrollHeight - log.scrollTop - log.clientHeight < 2;
const insideLog = (log: HTMLElement, row: HTMLElement | undefined) => {
  if (!row) return false;
  const box = row.getBoundingClientRect();
  const area = log.getBoundingClientRect();
  return box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
};
const jumpControl = () =>
  [...host!.querySelectorAll("button")].find(
    (button) =>
      button.textContent === "New messages" ||
      button.getAttribute("aria-label") === "Go to the newest message",
  );

/** The first message whose top is inside the log, and that top. */
function firstVisibleRow(log: HTMLElement) {
  const area = log.getBoundingClientRect();
  const row = [...log.querySelectorAll<HTMLElement>("[data-user-content]")].find(
    (text) => text.getBoundingClientRect().top >= area.top,
  )!;
  return { label: row.textContent, top: row.getBoundingClientRect().top };
}
const rowTop = (log: HTMLElement, label: string | null) =>
  [...log.querySelectorAll<HTMLElement>("[data-user-content]")]
    .find((text) => text.textContent === label)
    ?.getBoundingClientRect().top;

/** A phone layout: the chat has its own fixed height. */
async function renderChat(messages: number) {
  setRoom(messages);
  await page.viewport(390, 844);
  await i18n.changeLanguage("en");
  host = document.body.appendChild(document.createElement("div"));
  host.className = "p-4";
  root = createRoot(host);
  root.render(
    createElement(
      MemoryRouter,
      null,
      createElement(MarketChatPanel, {
        conditionId: CONDITION,
        superChats: [],
        outcomes: { categorical: false, outcomes: [] },
        walletReady: () => true,
        onWalletRequired: () => {},
      }),
    ),
  );
  await expect.poll(() => host!.querySelector('[role="log"] [data-user-content]')).not.toBeNull();
  const log = host.querySelector<HTMLElement>('[role="log"]')!;
  await expect.poll(() => atBottom(log)).toBe(true);
  return log;
}

/** Scroll like a reader and wait for the list to render the new rows. */
async function scrollLog(log: HTMLElement, top: number) {
  log.scrollTop = top;
  await new Promise<void>((resolve) =>
    log.addEventListener("scroll", () => resolve(), { once: true }),
  );
  await frame();
  await frame();
}

it("keeps the newest message at the bottom and renders only the rows near the visible area", async () => {
  const log = await renderChat(256);

  expect(insideLog(log, rowOf(log, 255))).toBe(true);
  const rendered = log.querySelectorAll("[data-user-content]").length;
  expect(rendered).toBeGreaterThan(0);
  expect(rendered).toBeLessThan(60);
  expect(rowOf(log, 0)).toBeUndefined();
  expect(jumpControl()).toBeUndefined();

  // The oldest messages render when the reader scrolls to them.
  await scrollLog(log, 0);
  await expect.poll(() => insideLog(log, rowOf(log, 0))).toBe(true);
  expect(rowOf(log, 255)).toBeUndefined();
});

it("follows a new message while the reader is at the newest message", async () => {
  const log = await renderChat(50);

  setRoom(51);

  await expect.poll(() => insideLog(log, rowOf(log, 50))).toBe(true);
  expect(atBottom(log)).toBe(true);
  expect(jumpControl()).toBeUndefined();
});

it("keeps the reading position after the reader scrolled up, and New messages goes to the newest", async () => {
  const log = await renderChat(120);

  await scrollLog(log, log.scrollTop - 1_500);
  // Scrolled up with nothing new: the control goes to the newest message, with no text.
  await expect
    .poll(() => jumpControl()?.getAttribute("aria-label"))
    .toBe("Go to the newest message");
  expect(jumpControl()?.textContent).toBe("");
  const { label, top } = firstVisibleRow(log);

  setRoom(121);
  await expect.poll(() => jumpControl()?.textContent).toBe("New messages");
  await frame();

  // The same message stays at the same place, and the list does not jump to the newest message.
  expect(rowTop(log, label)).toBeCloseTo(top, 0);
  expect(atBottom(log)).toBe(false);

  jumpControl()!.click();
  await expect.poll(() => insideLog(log, rowOf(log, 120))).toBe(true);
  expect(atBottom(log)).toBe(true);
  await expect.poll(() => jumpControl()).toBeUndefined();
});

it("keeps the reading position when a new message pushes the oldest message out of a full room", async () => {
  const log = await renderChat(256);
  await scrollLog(log, log.scrollTop - 1_500);
  await expect
    .poll(() => jumpControl()?.getAttribute("aria-label"))
    .toBe("Go to the newest message");
  const { label, top } = firstVisibleRow(log);

  // The room keeps the newest 256 messages: message 256 arrives and message 0 leaves.
  setRoom(256, 1);
  await expect.poll(() => jumpControl()?.textContent).toBe("New messages");
  await frame();

  expect(rowTop(log, label)).toBeCloseTo(top, 0);
  expect(atBottom(log)).toBe(false);
});

const pageTab = (name: string) =>
  host!.querySelector<HTMLElement>(`[data-testid="market-tab-${name}"]`)!;
/** False for a part that the page hides: it has no box. */
const inPage = (element: HTMLElement) => element.getClientRects().length > 0;
const renderedRows = (log: HTMLElement) => log.querySelectorAll("[data-user-content]").length;

it("keeps the reading position and New messages of a phone's chat while another tab shows", async () => {
  setRoom(120);
  const { log } = await renderMarketPage(390, 844);
  // The chat waits in the page under the Overview tab.
  expect(inPage(log)).toBe(false);

  pageTab("chat").click();
  await expect.poll(() => inPage(log) && atBottom(log)).toBe(true);
  await expect.poll(() => insideLog(log, rowOf(log, 119))).toBe(true);
  expect(renderedRows(log)).toBeLessThan(60);

  await scrollLog(log, log.scrollTop - 1_500);
  await expect
    .poll(() => jumpControl()?.getAttribute("aria-label"))
    .toBe("Go to the newest message");
  const { label, top } = firstVisibleRow(log);
  const place = top - log.getBoundingClientRect().top;

  pageTab("overview").click();
  await expect.poll(() => inPage(log)).toBe(false);
  await frame();
  // A message arrives while the chat is hidden. The hidden list renders no other rows.
  setRoom(121);
  await frame();
  await frame();
  expect(renderedRows(log)).toBeLessThan(60);

  pageTab("chat").click();
  await expect.poll(() => inPage(log)).toBe(true);
  await expect.poll(() => jumpControl()?.textContent).toBe("New messages");
  await frame();
  await frame();
  // The same message stands at the same place of the list.
  expect(rowTop(log, label)! - log.getBoundingClientRect().top).toBeCloseTo(place, 0);
  expect(atBottom(log)).toBe(false);
  expect(renderedRows(log)).toBeLessThan(60);

  jumpControl()!.click();
  await expect.poll(() => insideLog(log, rowOf(log, 120))).toBe(true);
  expect(atBottom(log)).toBe(true);
  await expect.poll(() => jumpControl()).toBeUndefined();
});

it("shows the newest message when a phone's chat comes back to a reader at the newest", async () => {
  setRoom(80);
  const { log } = await renderMarketPage(390, 844);
  pageTab("chat").click();
  await expect.poll(() => inPage(log) && atBottom(log)).toBe(true);

  pageTab("overview").click();
  await expect.poll(() => inPage(log)).toBe(false);
  setRoom(83);
  await frame();

  pageTab("chat").click();
  await expect.poll(() => insideLog(log, rowOf(log, 82))).toBe(true);
  expect(atBottom(log)).toBe(true);
  expect(jumpControl()).toBeUndefined();
  expect(renderedRows(log)).toBeLessThan(60);
});

// The product surfaces: white with slate 900 text, or slate 800 with slate 100 text. A blue
// pill would look like the Bought badge of a super chat, and the control is an action.
it.each([
  { theme: "light", background: "rgb(255, 255, 255)", text: "rgb(15, 23, 42)" },
  { theme: "dark", background: "rgb(30, 41, 59)", text: "rgb(241, 245, 249)" },
])(
  "shows the jump control as a raised neutral surface in the $theme theme",
  async ({ theme, background, text }) => {
    const log = await renderChat(120);
    document.documentElement.classList.toggle("dark", theme === "dark");
    await scrollLog(log, log.scrollTop - 1_500);
    setRoom(121);
    await expect.poll(() => jumpControl()?.textContent).toBe("New messages");

    const style = getComputedStyle(jumpControl()!);
    expect(style.backgroundColor).toBe(background);
    expect(style.color).toBe(text);
    expect(style.borderTopWidth).toBe("1px");
    expect(style.boxShadow).not.toBe("none");
  },
);

// A position adds a second row to the bar of the actions.
it.each([
  { size: "a phone", width: 390, height: 844, shares: 0 },
  { size: "a phone", width: 390, height: 844, shares: 3 },
  { size: "a tablet", width: 800, height: 1000, shares: 0 },
  { size: "a tablet", width: 800, height: 1000, shares: 3 },
])(
  "keeps the focused composer of $size above the market actions with $shares shares held",
  async ({ width, height, shares }) => {
    held.shares = shares;
    setRoom(40);
    await renderMarketPage(width, height);
    // The shell keeps the room of its navigation at the end of a phone's page.
    host!.className = "pb-[calc(var(--shell-nav-space)+1rem)] md:pb-0";
    // Content above the page keeps the composer below the first screen.
    host!.style.paddingTop = "900px";
    pageTab("chat").click();
    const composer = host!.querySelector<HTMLInputElement>('input[aria-label="Chat message"]')!;
    await expect.poll(() => inPage(composer)).toBe(true);
    const actions = host!.querySelector<HTMLElement>('[data-testid="market-actions"]')!;
    expect(host!.querySelector('[data-testid="market-position-yes"]') !== null).toBe(shares > 0);
    // The bar has come to rest and has stated its height, less its see-through edge of 16 px.
    await Promise.all(actions.getAnimations().map((animation) => animation.finished));
    await expect
      .poll(() => document.documentElement.style.getPropertyValue("--page-actions-space"))
      .toBe(`${actions.offsetHeight - 16}px`);
    composer.focus({ preventScroll: true });
    // The end of the composer goes as near to the end of the window as its margin allows.
    composer.scrollIntoView({ block: "end", behavior: "instant" });
    await frame();
    expect(composer.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      actions.getBoundingClientRect().top + 16,
    );
  },
);

it("gives the composer of a wide window no scroll margin", async () => {
  setRoom(40);
  await renderMarketPage(1024, 700);
  const composer = host!.querySelector<HTMLInputElement>('input[aria-label="Chat message"]')!;
  expect(getComputedStyle(composer).scrollMarginBottom).toBe("0px");
});
