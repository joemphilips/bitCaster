import "fake-indexeddb/auto";
import "@/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestTradeRetry, useTradeRetryRequest } from "@/stores/tradeRetryRequest";
import {
  numericPreviewRequest,
  numericRegistration,
  pricedNumericPreview,
  refusedNumericPreview,
  NUMERIC_CONDITION_ID as ID,
  NUMERIC_D,
  OTHER_NUMERIC_CONDITION_ID as NEXT_ID,
} from "../../../../bitcaster-client-sdk/test/support/numericMarketFixture";
import { buildNumericTradeTicket } from "@bitcaster/client-sdk/tradeTicket";
import { FuturesSearchResults, useFuturesSearch } from "@/components/futures/FuturesSearchResults";
import { FuturesPage } from "../FuturesPage";
import { FuturesAssetPage } from "../FuturesAssetPage";
import { MarketDetailPage } from "../MarketDetailPage";
import { canonicalSellHoldingsIdentityKey } from "@/lib/canonicalSellHoldings";
import { BrowserCtfRangeOrderError } from "@/lib/browserCtfRangeOrderCoordinator";
import { formatIndexValue } from "@/lib/numericMarket";
import { normalizeUrl } from "@/lib/url";
import { useFuturesStore } from "@/stores/futures";
import { db } from "@/stores/proof-db";
import { useNotificationsStore } from "@/stores/notifications";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { useOrderSettlementObservations } from "@/stores/orderSettlementObservations";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";

const mocks = vi.hoisted(() => ({
  quote: vi.fn(),
  place: vi.fn(),
  fees: vi.fn(),
  score: vi.fn(),
  ready: vi.fn(() => true),
  openLogin: vi.fn(),
  tick: vi.fn(),
  status: vi.fn(),
  join: vi.fn(),
  refresh: vi.fn(),
  registration: vi.fn(),
  holdings: vi.fn(),
  balance: vi.fn(),
  available: vi.fn(() => 100_000_000),
}));
vi.mock("@/lib/markets", async (original) => ({
  ...(await original<object>()),
  fetchNumericMarket: mocks.registration,
  getParticipationScore: async () => ({ enabled: false, balance: 0 }),
}));
vi.mock("@/lib/marketHub", async (original) => ({
  ...(await original<object>()),
  joinMarket: async () => undefined,
  leaveMarket: async () => undefined,
  onNumericMarketTick: (_: string, handler: never) => {
    mocks.tick.mockImplementation(handler);
    return () => undefined;
  },
  onNumericMarketStatusChanged: (_: string, handler: never) => {
    mocks.status.mockImplementation(handler);
    return () => undefined;
  },
  joinNumericMarket: mocks.join,
  refreshMarketSnapshot: mocks.refresh,
  leaveNumericMarket: async () => undefined,
}));
vi.mock("@/lib/browserCtfRangeOrderSubmission", async (original) => ({
  ...(await original<object>()),
  loadCachedMintMetadata: async () => ({ numeric: {} }),
  previewBrowserNumericOrder: (...input: unknown[]) => mocks.quote(...input),
  previewBrowserCtfRangeOrderFees: (...input: unknown[]) => mocks.fees(...input),
  previewBrowserCtfRangeOrderScore: async () => ({ requiredScore: 0, deposit: 100 }),
}));
vi.mock("@bitcaster/client-sdk/ctfNumericCondition", async (original) => ({
  ...(await original<object>()),
  requireNumericRegistrationOfMint: () => undefined,
}));
vi.mock("@/lib/browserWalletProfile", async (original) => ({
  ...(await original<object>()),
  activeBrowserWalletScopeId: () => "scope",
  browserWalletScopeIdFromMnemonic: () => "scope",
  browserWalletIdFromMnemonic: () => "ab".repeat(32),
}));
vi.mock("@/lib/canonicalSellHoldings", async (original) => ({
  ...(await original<object>()),
  readCanonicalMarketSellHoldings: mocks.holdings,
}));
vi.mock("@/hooks/useMarketTradeRecovery", () => ({
  useMarketTradeRecovery: () => ({ stages: [], suppressFundingHint: false, invalidationKey: "" }),
}));
vi.mock("@/stores/loginDialog", async (original) => {
  const { create } = await import("zustand");
  return {
    ...(await original<object>()),
    accountReady: mocks.ready,
    useLoginDialogStore: create(() => ({ isOpen: false, openLogin: mocks.openLogin })),
  };
});
vi.mock("@/stores/wallet", async (original) => ({
  ...(await original<object>()),
  getExactUnitBalance: mocks.balance,
  // The sats of the wallet in the order sheet, in msat.
  useBalance: () => mocks.available(),
}));
vi.mock("@/components/market-detail/PriceChart", () => ({
  PriceChart: ({ currentDisplay }: { currentDisplay: string }) => <p>{currentDisplay}</p>,
}));
vi.mock("@/components/market-detail/TopUpOverlay", () => ({
  TopUpOverlay: ({ deficit, onSuccess }: { deficit: number; onSuccess: () => void }) => (
    <button data-testid="top-up" onClick={onSuccess}>
      {deficit}
    </button>
  ),
}));

const registration = numericRegistration();
const facts = registration.numeric;
const INDEX = 2_200_000;

function entry(id: string, change: object = {}, numeric: object = {}) {
  return {
    ...registration,
    conditionId: id,
    title: facts.oracleEventId,
    description: "technical",
    state: "open",
    createdAt: "2026-12-26T09:00:00Z",
    deadline: facts.endsAt,
    closedAt: null,
    volumeLifetimeSubunits: 0,
    liquiditySubunits: 0,
    ammBotBudgetSubunits: 0,
    fundingRevision: null,
    categoryTags: [],
    latestConfirmedTrades: [],
    numeric: { ...facts, ...numeric },
    numericStatus: {
      end: null,
      resultValue: null,
      currentConditionId: id,
      index: { value: INDEX, readingTime: 1_000 },
    },
    ...change,
  };
}

let open: ReturnType<typeof entry>[];
let all: typeof open;
let history: { time: number; index: number }[];
let listAnswer: () => Response;

function tick(change: object = {}) {
  act(() =>
    mocks.tick({
      conditionId: ID,
      readingNumber: 1,
      readingTime: Date.now(),
      index: INDEX,
      hiBuy: 508_000,
      hiSell: 496_000,
      loBuy: 504_000,
      loSell: 492_000,
      ...change,
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ready.mockReturnValue(true);
  mocks.join.mockResolvedValue(undefined);
  mocks.refresh.mockResolvedValue(undefined);
  mocks.registration.mockImplementation(async (id: string) => ({
    ...registration,
    numeric: [...open, ...all].find(({ conditionId }) => conditionId === id)?.numeric ?? facts,
    id,
    type: "numeric",
    outcomes: ["HI", "LO"].map((label) => ({ id: label, label, odds: null })),
  }));
  mocks.holdings.mockImplementation(async (identity) => ({
    identityKey: canonicalSellHoldingsIdentityKey(identity),
    status: "ready",
    byOutcomeSetId: new Map([["HI", { selectableSubunits: 3 * NUMERIC_D, reservedSubunits: 0 }]]),
  }));
  mocks.balance.mockResolvedValue(100_000_000);
  mocks.available.mockReturnValue(100_000_000);
  mocks.fees.mockResolvedValue({
    settlementInputFeeSubunits: "10",
    sourcePreparationFeeSubunits: "2",
    consolidationFeeSubunits: "0",
    settlementAsset: { kind: "regular", unit: "msat" },
    sourcePreparationAsset: { kind: "regular", unit: "msat" },
    consolidationAsset: { kind: "regular", unit: "msat" },
    sourceMode: "wallet-send",
  });
  mocks.quote.mockImplementation(async (_market, outcome, side, faceAmountSubunits) => {
    const previewRequest = numericPreviewRequest({
      marketId: `${ID}-${outcome}`,
      side,
      faceAmountSubunits,
      price: side === "Buy" ? NUMERIC_D - 1 : 1,
    });
    const preview = pricedNumericPreview(previewRequest, side === "Buy" ? 508_000 : 496_000);
    const ticket = buildNumericTradeTicket({ previewRequest, previewResponse: preview });
    return { preview, ticket, place: mocks.place };
  });
  open = [entry(ID)];
  all = open;
  history = [];
  listAnswer = () => Response.json({ markets: open });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("index-history"))
        return Response.json({ conditionId: ID, feed: "usd1", points: history });
      if (url.includes("numeric=only")) return listAnswer();
      if (url.includes("ids=")) return Response.json({ markets: all });
      return new Response(null, { status: 404 });
    }),
  );
  useFuturesStore.setState({ markets: null, failed: false });
  useWalletStore.setState({ activeMintUrl: DEFAULT_MINT_URL, mnemonic: "m" } as never);
  usePendingTradesStore.setState({ byOrderId: {} });
  useNotificationsStore.setState({ notifications: [] } as never);
  useOrderSettlementObservations.setState({ byOrderId: {} } as never);
});

function Address() {
  const { pathname, search } = useLocation();
  return <output data-testid="address">{pathname + search}</output>;
}

function show(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/futures" element={<FuturesPage />} />
        <Route path="/futures/:asset" element={<FuturesAssetPage />} />
        <Route path="/markets/:id" element={<MarketDetailPage />} />
      </Routes>
      <Address />
    </MemoryRouter>,
  );
}

/**
 * The test window matches no query, so a page has the layout of a phone: the order
 * form is a sheet. This window is as wide as a desktop, with the form in the page.
 */
function wideWindow() {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) =>
      ({
        matches: query === "(min-width: 1024px)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList,
  );
}
const isWide = () => window.matchMedia("(min-width: 1024px)").matches;
afterEach(() => {
  vi.mocked(window.matchMedia).mockRestore?.();
});

/** The buy price of one share in the first tick, in sats. */
const PRICE = { hi: 508, lo: 504 } as const;
/** The Long shares of the wallet. */
const HELD = 3;
const spend = () => screen.getByTestId("trade-spend-input");
const typeSats = (sats: number) => fireEvent.change(spend(), { target: { value: String(sats) } });
const sheet = () => screen.getByTestId("trading-panel-responsive");
const sheetIsOpen = () => !sheet().classList.contains("max-lg:invisible");

/**
 * An order of whole shares at the first tick. A purchase states the sats that pay
 * them at most: the price limit of each share, 5 sats above its price, and one sat
 * for the fees of 12 msat. On a phone an action at the bottom opens the order sheet,
 * and a sale states a part of the position.
 */
async function draft(
  shares: number,
  side: "Buy" | "Sell" = "Buy",
  outcome: "hi" | "lo" = "hi",
  sats = shares * (PRICE[outcome] + 5) + 1,
) {
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  await waitFor(() => expect(mocks.tick.getMockImplementation()).toBeDefined());
  tick();
  if (isWide()) {
    if (side === "Sell") fireEvent.click(screen.getByTestId("trade-tab-sell"));
    await waitFor(() => expect(screen.getByTestId(`trade-outcome-${outcome}`)).toBeEnabled());
    fireEvent.click(screen.getByTestId(`trade-outcome-${outcome}`));
    // A sale states a part of the position in a wide window too: one step for each share.
    if (side === "Sell") {
      const slider = await screen.findByTestId("trade-sell-slider");
      await waitFor(() => expect(slider).toBeEnabled());
      fireEvent.change(slider, { target: { value: String(shares) } });
    } else typeSats(sats);
    return;
  }
  expect(sheetIsOpen()).toBe(false);
  if (side === "Buy") {
    fireEvent.click(await screen.findByTestId(`market-action-${outcome}`));
    typeSats(sats);
  } else {
    // The position above the actions opens the Sell tab on its side.
    fireEvent.click(await screen.findByTestId(`market-position-${outcome}`));
    const slider = await screen.findByTestId("trade-sell-slider");
    await waitFor(() => expect(slider).toBeEnabled());
    // The slider has one place for each share of the position.
    fireEvent.change(slider, { target: { value: String(shares) } });
  }
  expect(sheetIsOpen()).toBe(true);
}
const confirm = () => screen.getByTestId("trade-confirm");

it("lists each asset with its price, its change of one day, and its leverages", async () => {
  const day = 86_400_000;
  const end = Date.now();
  history = [
    { time: end - 3 * day, index: 1_000_000 },
    { time: end - day, index: 2_000_000 },
    { time: end, index: INDEX },
  ];
  open = [
    entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }),
    entry(ID),
    entry("33".repeat(32), {}, { feed: "oil1" }),
  ];
  show("/futures");
  const card = await screen.findByTestId("futures-asset-usd");
  expect(card).toHaveTextContent("US dollar");
  expect(card).toHaveTextContent("1 USD");
  expect(card).toHaveTextContent("2,200.00 sats");
  await waitFor(() => expect(card).toHaveTextContent("▲+10.00%"));
  expect(card).toHaveTextContent("10x1x");
  // A market without a trade has no volume to show.
  expect(card).not.toHaveTextContent("Volume");
  expect(within(card).getByRole("link", { name: "US dollar" })).toHaveAttribute(
    "href",
    "/futures/usd",
  );
  expect(screen.getAllByTestId(/^futures-asset-/)).toHaveLength(1);
});

it("shows a fall of the index and the volume of all markets of the asset", async () => {
  const end = Date.now();
  history = [
    { time: end - 86_400_000, index: 2_750_000 },
    { time: end, index: INDEX },
  ];
  open = [
    entry(NEXT_ID, { volumeLifetimeSubunits: 4_000_000 }, { slot: "w202703261500" }),
    entry(ID, { volumeLifetimeSubunits: 50_000_000 }),
  ];
  show("/futures");
  const row = await screen.findByTestId("futures-asset-usd");
  await waitFor(() => expect(row).toHaveTextContent("▼-20.00%"));
  expect(row).toHaveTextContent("Volume 54,000 sats");
});

it("offers the groups of the assets only when more than one has an open market", async () => {
  show("/futures");
  await screen.findByTestId("futures-asset-usd");
  expect(screen.queryByRole("group", { name: "Category" })).not.toBeInTheDocument();
  cleanup();

  open = [entry(ID), entry(NEXT_ID, {}, { feed: "eth1" })];
  useFuturesStore.setState({ markets: null });
  show("/futures");
  const groups = within(await screen.findByRole("group", { name: "Category" }));
  expect(groups.getAllByRole("button").map((chip) => chip.textContent)).toEqual([
    "All",
    "FX",
    "Crypto",
  ]);
  expect(groups.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getAllByTestId(/^futures-asset-/)).toHaveLength(2);

  fireEvent.click(groups.getByRole("button", { name: "Crypto" }));
  expect(screen.getByTestId("futures-asset-eth")).toHaveTextContent("Ether");
  expect(screen.queryByTestId("futures-asset-usd")).not.toBeInTheDocument();
  fireEvent.click(groups.getByRole("button", { name: "All" }));
  expect(screen.getAllByTestId(/^futures-asset-/)).toHaveLength(2);
});

it("shows the assets that a search names, with a heading for the Predictions below", async () => {
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  await act(() => useFuturesStore.getState().load());
  function Results({ query, predictions }: { query: string; predictions: boolean }) {
    return <FuturesSearchResults found={useFuturesSearch(query)} predictions={predictions} />;
  }
  const results = (query: string, predictions = true) => (
    <MemoryRouter>
      <Results query={query} predictions={predictions} />
    </MemoryRouter>
  );
  const { rerender } = render(results("dollar 10x"));
  const found = within(screen.getByTestId("futures-search-results"));
  expect(found.getByRole("heading", { name: "Futures" })).toBeInTheDocument();
  expect(found.getByRole("link", { name: "US dollar" })).toHaveAttribute("href", "/futures/usd");
  expect(found.getByRole("link", { name: "US dollar 1x" })).toHaveAttribute(
    "href",
    `/futures/usd?market=${NEXT_ID}`,
  );
  expect(screen.getByRole("heading", { name: "Predictions" })).toBeInTheDocument();

  // A search that names another leverage opens its market with the name of the asset.
  rerender(results("dollar 1x"));
  expect(screen.getByRole("link", { name: "US dollar" })).toHaveAttribute(
    "href",
    `/futures/usd?market=${NEXT_ID}`,
  );

  // A search without a Prediction in its results shows no heading for them.
  rerender(results("dollar 10x", false));
  expect(screen.getByTestId("futures-search-results")).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Predictions" })).not.toBeInTheDocument();

  rerender(results("election"));
  expect(screen.queryByTestId("futures-search-results")).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Predictions" })).not.toBeInTheDocument();
});

it("opens the market of the leverage that the user presses in the list", async () => {
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  show("/futures");
  const card = await screen.findByTestId("futures-asset-usd");
  fireEvent.click(within(card).getByRole("link", { name: "US dollar 1x" }));
  const wide = await screen.findByTestId("futures-range-w202703261500");
  expect(wide).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`);
});

it("says when no market is open and when the list did not load", async () => {
  open = [];
  const { unmount } = show("/futures");
  expect(await screen.findByText("No futures are open right now.")).toBeInTheDocument();
  unmount();
  useFuturesStore.setState({ markets: null });
  listAnswer = () => new Response(null, { status: 503 });
  show("/futures");
  const retry = await screen.findByRole("button", { name: "Retry" });
  open = [entry(ID)];
  listAnswer = () => Response.json({ markets: open });
  fireEvent.click(retry);
  expect(await screen.findByTestId("futures-asset-usd")).toBeInTheDocument();
});

it("opens the first range of an asset and changes the range in the address", async () => {
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  show("/futures/usd");
  const ten = await screen.findByTestId("futures-range-n10");
  expect(ten).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${ID}`);
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("US dollar");
  expect(screen.queryByText("technical")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("futures-range-w202703261500"));
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`),
  );
  expect(screen.getByTestId("futures-range-w202703261500")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText(/Early end: when the index reaches 4,000.00 sats/)).toBeInTheDocument();
});

it("leads a market of another asset to its own page", async () => {
  show(`/futures/eth?market=${ID}`);
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${ID}`),
  );
  expect(await screen.findByTestId("trade-outcome-hi")).toBeInTheDocument();
});

it("leads an unknown asset to the list and says when a market does not exist", async () => {
  const { unmount } = show("/futures/oil");
  expect(await screen.findByTestId("futures-asset-usd")).toBeInTheDocument();
  unmount();
  all = [];
  show(`/futures/usd?market=${NEXT_ID}`);
  expect(await screen.findByText("This market does not exist.")).toBeInTheDocument();
});

/** The price stream is silent for longer than a price is valid. */
function silence() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  tick({ readingNumber: 2 });
  act(() => vi.advanceTimersByTime(10_000));
  vi.useRealTimers();
}

it("shows no price and no index when the stream stops", async () => {
  await draft(2);
  const long = screen.getByTestId("trade-outcome-hi");
  expect(long).toHaveTextContent(/\d+\.\d{2}x/);
  expect(screen.getAllByText("2,200.00 sats").length).toBeGreaterThan(0);
  await waitFor(() => expect(confirm()).toBeEnabled());
  silence();
  const quotes = mocks.quote.mock.calls.length;
  // The sheet shows each side with its leverage, which needs a price.
  expect(long).not.toHaveTextContent(/\d+\.\d{2}x/);
  expect(within(long).getByLabelText("Price unavailable")).toBeInTheDocument();
  expect(screen.queryByText("2,200.00 sats")).not.toBeInTheDocument();
  expect(screen.getByTestId("trade-position")).not.toHaveTextContent(/\d+\.\d{2}x/);
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(confirm()).toBeDisabled();
  expect(mocks.quote).toHaveBeenCalledTimes(quotes);
  // The person did not change the stated sats.
  expect(spend()).toHaveValue("1,027");
});

it("keeps the order of the stated sats over a pause of the price stream", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  silence();
  expect(confirm()).toHaveTextContent("Price unavailable");
  tick({ readingNumber: 3 });
  expect(spend()).toHaveValue("1,027");
  await waitFor(() => expect(confirm()).toBeEnabled());
  expect(confirm()).toHaveTextContent("Buy 1,027 sats of Long");
});

it("shows the terms that the mint confirms and not the terms of the list", async () => {
  open = [entry(ID, {}, { upper: 9_000_000 })];
  mocks.registration.mockResolvedValue({ ...registration, id: ID, type: "numeric" });
  show("/futures/usd");
  const line = await screen.findByText(/^Early end:/);
  const upper = formatIndexValue(facts.upper, { stepsPerSat: 1_000 });
  await waitFor(() => expect(line).toHaveTextContent(`or ${upper} sats`));
});

it("shows the live prices of the selected side and no price without a reading", async () => {
  wideWindow();
  await draft(2);
  const long = screen.getByTestId("trade-outcome-hi");
  expect(long).toHaveTextContent("508sats");
  expect(long).toHaveTextContent(/\d+\.\d{2}x/);
  expect(screen.getByTestId("trade-outcome-lo")).toHaveTextContent("504sats");
  fireEvent.click(screen.getByTestId("trade-tab-sell"));
  expect(long).toHaveTextContent("496sats");
  // A sale keeps the leverage of the side, from its sale price.
  expect(long).toHaveTextContent(/\d+\.\d{2}x/);
  tick({ readingNumber: 2, hiBuy: null, hiSell: null, loBuy: null, loSell: null, index: null });
  expect(within(long).getByLabelText(/unavailable/i)).toBeInTheDocument();
});

it("shows the leverage of each side from the live price on a phone, and none without a reading", async () => {
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  await waitFor(() => expect(mocks.tick.getMockImplementation()).toBeDefined());
  // No reading: the actions name the sides only.
  expect(await screen.findByTestId("market-action-hi")).toHaveTextContent(/^Long$/);
  expect(screen.getByTestId("market-action-lo")).toHaveTextContent(/^Short$/);
  tick();
  // The change of a position for a change of the index of one percent.
  const leverage = (priceMsat: number) =>
    (INDEX / (facts.upper - facts.lower)) * (NUMERIC_D / priceMsat);
  expect(screen.getByTestId("market-action-hi")).toHaveTextContent(
    `Long${leverage(508_000).toFixed(1)}x`,
  );
  expect(screen.getByTestId("market-action-lo")).toHaveTextContent(
    `Short${leverage(504_000).toFixed(1)}x`,
  );

  fireEvent.click(screen.getByTestId("market-action-lo"));

  expect(sheetIsOpen()).toBe(true);
  const short = screen.getByTestId("trade-outcome-lo");
  expect(short).toHaveAttribute("aria-pressed", "true");
  expect(short).toHaveTextContent(`Short${leverage(504_000).toFixed(2)}x`);
  expect(screen.getByTestId("trade-outcome-hi")).toHaveTextContent(
    `Long${leverage(508_000).toFixed(2)}x`,
  );
  // The position is worth nothing at the upper bound of the range.
  expect(screen.getByTestId("trade-zero-at")).toHaveTextContent(
    formatIndexValue(facts.upper, { stepsPerSat: 1_000 }),
  );
  tick({ readingNumber: 2, hiBuy: null, hiSell: null, loBuy: null, loSell: null, index: null });
  expect(short).not.toHaveTextContent(/\d+\.\d{2}x/);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByTestId("market-action-hi")).toHaveTextContent(/^Long$/);
});

it("buys with the accepted limit and the shown fees, then waits for the settlement", async () => {
  await draft(2);
  // The bound of two shares is 2 × (508,000 + 5,000) msat.
  await waitFor(() =>
    expect(screen.getByTestId("trade-quote-payment")).toHaveAttribute(
      "data-quote-payment-subunits",
      "1026000",
    ),
  );
  await waitFor(() => expect(confirm()).toBeEnabled());
  // The button names the most that the order pays: its bound and its fees of 12 msat.
  expect(confirm()).toHaveTextContent("Buy 1,027 sats of Long");
  expect(screen.getByTestId("trade-share-price")).toHaveTextContent("508.000 sats");
  // The stated sats are the only text: a numeric order has no comment.
  expect(screen.getAllByRole("textbox")).toEqual([spend()]);
  expect(spend()).toHaveValue("1,027");
  mocks.place.mockResolvedValue({
    preview: pricedNumericPreview(numericPreviewRequest(), 508_000),
    order: { orderId: "order-1", status: "matched" },
  });
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());
  expect(mocks.place.mock.calls[0]![0]).toMatchObject({
    mintUrl: DEFAULT_MINT_URL,
    mnemonic: "m",
    consentedFeeFacts: { settlementInputFeeSubunits: "10" },
    reviewedPurchaseScore: 0,
  });
  await waitFor(() =>
    expect(usePendingTradesStore.getState().byOrderId["order-1"]).toMatchObject({
      marketId: `${ID}-HI`,
      marketTitle: "US dollar 10x",
      side: "Buy",
      priceSubunits: 513_000,
      amountSubunits: 2 * NUMERIC_D,
    }),
  );
  const notice = await screen.findByTestId("trade-submit-status");
  expect(spend()).toHaveValue("");
  expect(confirm()).toHaveTextContent("Enter an amount");
  // The engine accepted the order: the sheet of a phone gives way to the page.
  expect(sheetIsOpen()).toBe(false);
  const settling = notice.textContent;
  act(() =>
    useOrderSettlementObservations.setState({
      byOrderId: {
        "order-1": { walletId: "ab".repeat(32), marketId: `${ID}-HI`, status: "filled" },
      },
    } as never),
  );
  await waitFor(() => expect(notice.textContent).not.toBe(settling));
});

it("sells what the wallet holds and shows the least that the user gets", async () => {
  wideWindow();
  await draft(3, "Sell");
  await waitFor(() =>
    expect(screen.getByTestId("trade-quote-payment")).toHaveAttribute(
      "data-quote-payment-subunits",
      String(3 * 491_000),
    ),
  );
  expect(screen.getByTestId("trade-outcome-lo")).toBeDisabled();
  await waitFor(() => expect(confirm()).toBeEnabled());
  // The wide window states the sale in sats, as the sheet of a phone: no field for shares.
  expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
  expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("100% of your position");
  expect(confirm()).toHaveTextContent("Sell Long for 1,472 sats");
  expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,472$/);
});

it("sells a part of the position from the sheet of a phone", async () => {
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  await waitFor(() => expect(mocks.tick.getMockImplementation()).toBeDefined());
  tick();
  // Three Long shares of 1,000 sats at the present index. The wallet holds no Short share.
  const part = (INDEX - facts.lower) / (facts.upper - facts.lower);
  const position = await screen.findByTestId("market-position-hi");
  expect(position).toHaveTextContent(
    `Long${Math.floor((HELD * NUMERIC_D * part) / 1_000).toLocaleString()} satsSell`,
  );
  expect(screen.queryByTestId("market-position-lo")).not.toBeInTheDocument();

  fireEvent.click(position);

  expect(sheetIsOpen()).toBe(true);
  expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true");
  expect(screen.getByTestId("trade-outcome-hi")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("trade-outcome-lo")).toBeDisabled();
  expect(screen.queryByTestId("number-pad")).not.toBeInTheDocument();
  const slider = await screen.findByTestId("trade-sell-slider");
  await waitFor(() => expect(slider).toBeEnabled());
  expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("0 / 3");

  fireEvent.change(slider, { target: { value: "3" } });

  expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("3 / 3");
  await waitFor(() =>
    expect(screen.getByTestId("trade-quote-payment")).toHaveAttribute(
      "data-quote-payment-subunits",
      String(3 * 491_000),
    ),
  );
  await waitFor(() => expect(confirm()).toBeEnabled());
  // The least that the sale brings: 3 × 491 sats, less the fees of 12 msat.
  expect(confirm()).toHaveTextContent("Sell Long for 1,472 sats");
  expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,472$/);

  fireEvent.change(slider, { target: { value: "2" } });

  await waitFor(() =>
    expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["HI", "Sell", 2 * NUMERIC_D]),
  );
});

it("fills the form again with a failed order", async () => {
  wideWindow();
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  const orderRouteId = `${ID}-LO`;
  act(() =>
    requestTradeRetry({
      conditionId: ID,
      orderRouteId,
      tokenSide: "Outcome",
      side: "Sell",
      amountSubunits: 3 * NUMERIC_D,
    }),
  );
  // The repeated sale keeps its side and its three shares.
  expect(await screen.findByTestId("trade-sell-value")).toBeInTheDocument();
  expect(screen.getByTestId("trade-outcome-lo")).toHaveAttribute("aria-pressed", "true");
  await waitFor(() =>
    expect(mocks.quote.mock.calls.at(-1)?.slice(1, 4)).toEqual(["LO", "Sell", 3 * NUMERIC_D]),
  );
  expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true");
  expect(useTradeRetryRequest.getState().request).toBeNull();
});

it("reads the terms of the market again after a failed read", async () => {
  mocks.registration.mockRejectedValueOnce(new Error("offline"));
  show("/futures/usd");
  // A sale counts shares, so its draft needs no price.
  fireEvent.click(await screen.findByTestId("market-position-hi"));
  const slider = await screen.findByTestId("trade-sell-slider");
  await waitFor(() => expect(slider).toBeEnabled());
  fireEvent.change(slider, { target: { value: "100" } });
  fireEvent.click(await screen.findByTestId("fok-preview-retry"));
  await waitFor(() => expect(mocks.quote).toHaveBeenCalledOnce());
});

it("offers a purchase the new read of the terms too", async () => {
  mocks.registration.mockRejectedValueOnce(new Error("offline"));
  show("/futures/usd");
  fireEvent.click(await screen.findByTestId("market-action-hi"));
  typeSats(2 * PRICE.hi);
  fireEvent.click(await screen.findByTestId("fok-preview-retry", undefined, { timeout: 500 }));
  await waitFor(() => expect(mocks.tick.getMockImplementation()).toBeDefined());
  tick();
  await waitFor(() => expect(mocks.quote).toHaveBeenCalledOnce());
});

it("places nothing when the price moved out of the accepted limit", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  mocks.place.mockResolvedValue({
    preview: pricedNumericPreview(numericPreviewRequest({ price: 513_000 }), 530_000),
    order: null,
  });
  fireEvent.click(confirm());
  expect(await screen.findByTestId("trade-submit-status")).toHaveTextContent("The price moved");
  expect(usePendingTradesStore.getState().byOrderId).toEqual({});
  expect(spend()).toHaveValue("1,027");
  // The next quote starts by itself, for the same two shares.
  await waitFor(() => expect(mocks.quote).toHaveBeenCalledTimes(2));
  expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["HI", "Buy", 2 * NUMERIC_D]);
});

it("asks for a new quote only after a move that the limit does not cover", async () => {
  // 1,100 sats buy two shares at each price of this test, so only the price asks for a quote.
  await draft(2, "Buy", "hi", 1_100);
  await waitFor(() => expect(mocks.quote).toHaveBeenCalledOnce());
  await waitFor(() => expect(confirm()).toBeEnabled());
  tick({ readingNumber: 2, hiBuy: 513_000 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(mocks.quote).toHaveBeenCalledOnce();
  tick({ readingNumber: 3, hiBuy: 513_001 });
  await waitFor(() => expect(mocks.quote).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(confirm()).toBeEnabled());
  // The new quote starts at the new price.
  tick({ readingNumber: 4, hiBuy: 508_001 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(mocks.quote).toHaveBeenCalledTimes(2);
});

it.each([
  // A purchase states sats, so its largest order is in sats: 7 shares at the price
  // limit of 513 sats, which is what the form turns into 7 shares.
  [
    "insufficient_liquidity",
    "numeric-position-limit",
    7 * NUMERIC_D,
    "At most 3,591 sats can be ordered now (beta limit).",
  ],
  ["insufficient_liquidity", "numeric-position-limit", 0, "No new orders on this side"],
  ["insufficient_liquidity", "numeric-flow-limit", 0, "Too many orders right now"],
  [
    "insufficient_liquidity",
    "numeric-flow-limit",
    1 * NUMERIC_D,
    "At most 513 sats can be ordered now (beta limit).",
  ],
  ["market_unavailable", "numeric-near-bound", 0, "close to the end of this range"],
  ["market_unavailable", "numeric-near-bound", 30 * NUMERIC_D, "close to the end of this range"],
  ["market_unavailable", "numeric-market-ended", 0, "Trading in this market has ended."],
  ["temporarily_unavailable", "order-price-unavailable", null, "No price right now"],
])("says why the market refuses an order now (%s, %s, %s)", async (reason, refusal, max, text) => {
  const preview = refusedNumericPreview(reason, refusal);
  preview.numeric.maxFaceAmountSubunits = max;
  mocks.quote.mockResolvedValue({ preview, ticket: null, place: null });
  await draft(20);
  // The sheet of a phone says the reason next to the amount, above the keypad.
  const box = await screen.findByTestId("trade-sheet-refusal");
  expect(box).toHaveTextContent(text);
  expect(
    box.compareDocumentPosition(screen.getByTestId("number-pad")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // The reason is complete, so the general text about a snapshot is not there.
  expect(screen.queryByTestId("fok-preview-nonfillable")).not.toBeInTheDocument();
  expect(screen.queryByText(/snapshot/)).not.toBeInTheDocument();
  expect(box).not.toHaveTextContent(/\d shares?\b/);
  expect(confirm()).toBeDisabled();
  expect(mocks.fees).not.toHaveBeenCalled();
});

it.each([
  ["numeric-position-limit", 2 * NUMERIC_D, "At most 2 shares can be ordered now (beta limit)."],
  ["numeric-flow-limit", 1 * NUMERIC_D, "At most 1 share can be ordered now (beta limit)."],
  ["numeric-position-limit", 0, "No new orders on this side"],
])("states the largest sale in shares (%s, %s)", async (refusal, max, text) => {
  const preview = refusedNumericPreview("insufficient_liquidity", refusal);
  preview.numeric.maxFaceAmountSubunits = max;
  mocks.quote.mockResolvedValue({ preview, ticket: null, place: null });
  await draft(3, "Sell");
  const box = await screen.findByTestId("fok-preview-nonfillable");
  expect(box).toHaveTextContent(text);
  expect(box).not.toHaveTextContent("sats can be ordered");
  expect(confirm()).toBeDisabled();
});

it("asks for the missing sats and checks the cost again after a deposit", async () => {
  mocks.balance.mockResolvedValue(1_000_000);
  await draft(2);
  await waitFor(() => expect(confirm()).toHaveTextContent(/top up/i));
  fireEvent.click(confirm());
  // 1,026,000 for the shares and 12 for the fees, less the balance.
  expect(await screen.findByTestId("top-up")).toHaveTextContent("26012");
  fireEvent.click(screen.getByTestId("top-up"));
  await waitFor(() => expect(screen.queryByTestId("top-up")).not.toBeInTheDocument());
  mocks.balance.mockResolvedValue(100_000_000);
  await act(() =>
    db.custodyProofs.put({
      scopeId: "scope",
      proofId: "deposit",
      normalizedMint: normalizeUrl(DEFAULT_MINT_URL),
      unit: "msat",
      selectability: "selectable",
    } as never),
  );
  await waitFor(() => expect(confirm()).toBeEnabled());
  expect(confirm()).toHaveTextContent("Buy 1,027 sats of Long");
  expect(mocks.place).not.toHaveBeenCalled();
});

it("opens the login for a user without an account", async () => {
  mocks.ready.mockReturnValue(false);
  await draft(1);
  await waitFor(() => expect(confirm()).toBeEnabled());
  fireEvent.click(confirm());
  expect(mocks.openLogin).toHaveBeenCalled();
  expect(mocks.place).not.toHaveBeenCalled();
});

it("keeps an ended market on its page and offers the market that took its place", async () => {
  open = [entry(ID)];
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  await waitFor(() => expect(mocks.status.getMockImplementation()).toBeDefined());
  open = [entry(NEXT_ID)];
  act(() =>
    mocks.status({
      conditionId: ID,
      numericStatus: {
        end: {
          reason: "knock-out",
          endedAt: "2026-12-29T00:00:00Z",
          print: { number: 3, time: 1_000, index: 2_420_000 },
        },
        resultValue: null,
        currentConditionId: NEXT_ID,
        index: null,
      },
    }),
  );
  const banner = await screen.findByTestId("market-closed-banner");
  expect(banner).toHaveTextContent("Early end");
  expect(banner).toHaveTextContent("The index was 2,420.00 sats at");
  await waitFor(() =>
    expect(screen.getByTestId("futures-range-n10")).toHaveAttribute("aria-pressed", "false"),
  );
  expect(screen.getByTestId("address")).toHaveTextContent(ID);
  fireEvent.click(within(banner).getByRole("button", { name: "Go to the current 10x market" }));
  await waitFor(() => expect(screen.getByTestId("address")).toHaveTextContent(NEXT_ID));
  expect(screen.queryByTestId("market-closed-banner")).not.toBeInTheDocument();
});

it("offers only the current market of a range and keeps the page of an older one", async () => {
  const numericStatus = { ...entry(ID).numericStatus, currentConditionId: NEXT_ID };
  open = [entry(ID, { numericStatus }), entry(NEXT_ID)];
  all = [];
  show(`/futures/usd?market=${ID}`);
  expect(await screen.findByTestId("trade-outcome-hi")).toBeInTheDocument();
  const range = screen.getByTestId("futures-range-n10");
  expect(range).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(range);
  await waitFor(() => expect(screen.getByTestId("address")).toHaveTextContent(NEXT_ID));
  expect(await screen.findByTestId("futures-range-n10")).toHaveAttribute("aria-pressed", "true");
});

it("opens the current market when the list of an earlier page names an older one", async () => {
  const { unmount } = show("/futures");
  await screen.findByTestId("futures-asset-usd");
  unmount();
  const numericStatus = { ...entry(ID).numericStatus, currentConditionId: NEXT_ID };
  open = [entry(ID, { numericStatus }), entry(NEXT_ID)];
  show("/futures/usd");
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`),
  );
});

it("selects no market from an earlier list when the new list does not load", async () => {
  const { unmount } = show("/futures");
  await screen.findByTestId("futures-asset-usd");
  unmount();
  listAnswer = () => new Response(null, { status: 503 });
  show("/futures/usd");
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.getByTestId("address")).toHaveTextContent(/^\/futures\/usd$/);
  open = [entry(NEXT_ID)];
  listAnswer = () => Response.json({ markets: open });
  fireEvent.click(retry);
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`),
  );
});

it("asks for the state again when no price arrives, until the market has a result", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    show("/futures/usd");
    await screen.findByTestId("trade-outcome-hi");
    await waitFor(() => expect(mocks.join).toHaveBeenCalledTimes(1));
    tick();
    await act(async () => vi.advanceTimersByTime(2_000));
    tick();
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(mocks.refresh).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1_500));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(61_000));
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    const numericStatus = { end: null, resultValue: 0, currentConditionId: null, index: null };
    act(() => mocks.status({ conditionId: ID, numericStatus }));
    await act(async () => vi.advanceTimersByTime(200_000));
    expect(mocks.refresh.mock.calls).toEqual([[ID], [ID]]);
    // Each join needs its own leave.
    expect(mocks.join).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the next draft when the engine accepts the order before it", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  let accept: (value: object) => void = () => undefined;
  mocks.place.mockReturnValue(new Promise((resolve) => (accept = resolve)));
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByTestId("trade-outcome-lo"));
  await act(async () =>
    accept({
      preview: pricedNumericPreview(numericPreviewRequest(), 508_000),
      order: { orderId: "order-1", status: "matched" },
    }),
  );
  expect(await screen.findByTestId("trade-submit-status")).toBeInTheDocument();
  // The same sats on the other side: two Short shares of 504 sats.
  expect(spend()).toHaveValue("1,027");
  expect(screen.getByTestId("trade-outcome-lo")).toHaveAttribute("aria-pressed", "true");
  await waitFor(() =>
    expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["LO", "Buy", 2 * NUMERIC_D]),
  );
});

it("shows that an order waits for a new price, and stops it on request", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  let refuse: (reason: Error) => void = () => undefined;
  mocks.place.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());
  const { signal, onQuotesRefreshing } = mocks.place.mock.calls[0]![0];
  expect(screen.queryByTestId("trade-quotes-refreshing")).toBeNull();
  act(() => onQuotesRefreshing());
  const waiting = screen.getByTestId("trade-quotes-refreshing");
  expect(waiting).toHaveTextContent("Waiting for a new price");
  expect(signal.aborted).toBe(false);
  fireEvent.click(within(waiting).getByRole("button", { name: "Stop waiting" }));
  expect(signal.aborted).toBe(true);
  expect(waiting).toHaveTextContent("Stopping the wait");
  await act(async () =>
    refuse(
      new BrowserCtfRangeOrderError("order-submission-rejected", "stopped", null, {
        stopCause: "user-cancelled",
      }),
    ),
  );
  expect(screen.queryByTestId("trade-quotes-refreshing")).toBeNull();
  expect(screen.queryByTestId("trade-submit-status")).toBeNull();
});

it("offers a Stop when the last price of an order does not come", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  let refuse: (reason: Error) => void = () => undefined;
  mocks.place.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    fireEvent.click(confirm());
    expect(mocks.place).toHaveBeenCalledOnce();
    const { signal } = mocks.place.mock.calls[0]![0];
    act(() => vi.advanceTimersByTime(1_900));
    expect(screen.queryByTestId("trade-quotes-refreshing")).toBeNull();
    act(() => vi.advanceTimersByTime(100));
    const waiting = screen.getByTestId("trade-quotes-refreshing");
    expect(waiting).toHaveTextContent("Waiting for a new price");
    // No order is on its way, so nothing is said about a retry or a recovery.
    expect(waiting).not.toHaveTextContent("retry");
    // The sheet of a phone stays, with the only way out of the wait.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(sheetIsOpen()).toBe(true);
    fireEvent.click(within(waiting).getByRole("button", { name: "Stop waiting" }));
    expect(signal.aborted).toBe(true);
    await act(async () => refuse(new DOMException("stopped", "AbortError")));
    expect(screen.queryByTestId("trade-quotes-refreshing")).toBeNull();
    expect(screen.queryByTestId("trade-submit-status")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("shows no Stop for a last price that comes in time", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  mocks.place.mockReturnValue(new Promise(() => undefined));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    fireEvent.click(confirm());
    const input = mocks.place.mock.calls[0]![0];
    act(() => vi.advanceTimersByTime(1_000));
    act(() => input.onQuoted());
    act(() => vi.advanceTimersByTime(5_000));
    expect(screen.queryByTestId("trade-quotes-refreshing")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the sheet of a phone open while an order waits for a new price", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  mocks.place.mockReturnValue(new Promise(() => undefined));
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());
  const input = mocks.place.mock.calls[0]![0];
  act(() => {
    input.onQuoted();
    input.onQuotesRefreshing();
  });

  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByTestId("trade-sheet-backdrop"));

  // The sheet shows the wait and its stop, so it stays until the order ends.
  expect(sheetIsOpen()).toBe(true);
  expect(input.signal.aborted).toBe(false);
  fireEvent.click(
    within(screen.getByTestId("trade-quotes-refreshing")).getByRole("button", {
      name: "Stop waiting",
    }),
  );
  expect(input.signal.aborted).toBe(true);
});

it("states the largest purchase in sats after the engine refused the sent order", async () => {
  await draft(20);
  await waitFor(() => expect(confirm()).toBeEnabled());
  const refused = refusedNumericPreview("insufficient_liquidity", "numeric-position-limit");
  refused.numeric.maxFaceAmountSubunits = 7 * NUMERIC_D;
  mocks.place.mockResolvedValue({ preview: refused, order: null });
  fireEvent.click(confirm());
  const notice = await screen.findByTestId("trade-submit-status");
  // Seven shares at the price limit of 513 sats, as the refusal of a preview says it.
  expect(notice).toHaveTextContent("At most 3,591 sats can be ordered now (beta limit).");
});

it("orders a part of the wallet's sats with the slider of the sheet", async () => {
  await draft(2);
  expect(screen.getByTestId("trade-available")).toHaveTextContent("100,000 sats");

  fireEvent.change(screen.getByTestId("trade-spend-slider"), { target: { value: "25" } });

  expect(spend()).toHaveValue("25,000");
  // floor(25,000 / 513) shares.
  await waitFor(() =>
    expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["HI", "Buy", 48 * NUMERIC_D]),
  );
});

it("opens another leverage from the order sheet with the same side and the same sats", async () => {
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  await waitFor(() => expect(mocks.join).toHaveBeenCalledWith(ID));
  tick();
  fireEvent.click(await screen.findByTestId("market-action-lo"));
  typeSats(3_000);
  // floor(3,000 / 509) Short shares of the 10x market.
  await waitFor(() =>
    expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["LO", "Buy", 5 * NUMERIC_D]),
  );
  // The sheet has its own choice of the leverage. The choice of the page stays where it is.
  const choice = screen.getByTestId("order-range-n10");
  expect(sheet()).toContainElement(choice);
  expect(choice).toHaveAttribute("aria-pressed", "true");
  expect(sheet()).not.toContainElement(screen.getByTestId("futures-range-n10"));

  // The other market reviews a Short share at its own price of 250 sats.
  mocks.quote.mockImplementation(async (market, outcome, side, faceAmountSubunits) => {
    const previewRequest = numericPreviewRequest({
      marketId: `${market.id}-${outcome}`,
      side,
      faceAmountSubunits,
      price: NUMERIC_D - 1,
    });
    const preview = pricedNumericPreview(previewRequest, market.id === NEXT_ID ? 250_000 : 509_000);
    const ticket = buildNumericTradeTicket({ previewRequest, previewResponse: preview });
    return { preview, ticket, place: mocks.place };
  });
  fireEvent.click(screen.getByTestId("order-range-w202703261500"));

  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`),
  );
  await waitFor(() =>
    expect(screen.getByTestId("order-range-w202703261500")).toHaveAttribute("aria-pressed", "true"),
  );
  // The form of the other market starts open, on the same side, with the same sats.
  expect(sheetIsOpen()).toBe(true);
  expect(screen.getByTestId("trade-sheet-backdrop")).toBeInTheDocument();
  expect(screen.getByTestId("trade-tab-buy")).toHaveAttribute("aria-selected", "true");
  expect(screen.getByTestId("trade-outcome-lo")).toHaveAttribute("aria-pressed", "true");
  expect(spend()).toHaveValue("3,000");
  // The sats wait for the first price of this market: 250 sats for one Short share.
  const quotes = mocks.quote.mock.calls.length;
  await waitFor(() => expect(mocks.join).toHaveBeenCalledWith(NEXT_ID));
  tick({ conditionId: NEXT_ID, loBuy: 250_000 });
  await waitFor(() => expect(mocks.quote.mock.calls.length).toBeGreaterThan(quotes));
  expect(mocks.quote.mock.calls.at(-1)![0]).toMatchObject({ id: NEXT_ID });
  // floor(3,000 / 255) shares.
  expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["LO", "Buy", 11 * NUMERIC_D]);
  expect(spend()).toHaveValue("3,000");
  // The review of these shares is below the sats, so the order keeps all of them:
  // 11 shares at the price limit of 255 sats, and the fees.
  await waitFor(() => expect(confirm()).toHaveTextContent("Buy 2,806 sats of Short"));
  expect(confirm()).toBeEnabled();
  expect(mocks.quote.mock.calls.at(-1)!.slice(1, 4)).toEqual(["LO", "Buy", 11 * NUMERIC_D]);

  // The form is carried once. The choice of the page opens a market with a closed, empty form.
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByTestId("futures-range-n10"));
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${ID}`),
  );
  await waitFor(() =>
    expect(screen.getByTestId("futures-range-n10")).toHaveAttribute("aria-pressed", "true"),
  );
  expect(sheetIsOpen()).toBe(false);
  expect(screen.queryByTestId("trade-spend-input")).not.toBeInTheDocument();
});

it("keeps the market of an order on its way: no other leverage opens", async () => {
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  mocks.place.mockReturnValue(new Promise(() => undefined));
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());

  // Another market would take the progress of the order away.
  for (const id of ["order-range-w202703261500", "futures-range-w202703261500"]) {
    expect(screen.getByTestId(id)).toBeDisabled();
    fireEvent.click(screen.getByTestId(id));
  }

  expect(screen.getByTestId("address")).not.toHaveTextContent(NEXT_ID);
  expect(sheetIsOpen()).toBe(true);
  expect(screen.getByTestId("order-range-n10")).toHaveAttribute("aria-pressed", "true");
});

it("carries no order when the person presses the leverage of the open market", async () => {
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  await waitFor(() => expect(mocks.join).toHaveBeenCalledWith(ID));
  tick();
  fireEvent.click(await screen.findByTestId("market-action-lo"));
  typeSats(3_000);

  // The market stays, so nothing waits for another market.
  fireEvent.click(screen.getByTestId("order-range-n10"));
  expect(spend()).toHaveValue("3,000");
  fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.click(screen.getByTestId("futures-range-w202703261500"));

  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`),
  );
  await waitFor(() =>
    expect(screen.getByTestId("futures-range-w202703261500")).toHaveAttribute(
      "aria-pressed",
      "true",
    ),
  );
  expect(sheetIsOpen()).toBe(false);
  expect(screen.queryByTestId("trade-spend-input")).not.toBeInTheDocument();
});

it("carries the side alone when the sheet has no amount, and offers no choice for one market", async () => {
  const { unmount } = show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  fireEvent.click(await screen.findByTestId("market-action-hi"));
  // One open market: the sheet has no leverage to choose.
  expect(screen.queryByTestId("order-range-n10")).not.toBeInTheDocument();
  unmount();

  useFuturesStore.setState({ markets: null, failed: false });
  open = [entry(NEXT_ID, {}, { slot: "w202703261500", lower: 0, upper: 4_000_000 }), entry(ID)];
  show("/futures/usd");
  await screen.findByTestId("trade-outcome-hi");
  fireEvent.click(await screen.findByTestId("market-action-hi"));
  fireEvent.click(await screen.findByTestId("order-range-w202703261500"));

  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${NEXT_ID}`),
  );
  await waitFor(() =>
    expect(screen.getByTestId("order-range-w202703261500")).toHaveAttribute("aria-pressed", "true"),
  );
  expect(sheetIsOpen()).toBe(true);
  expect(screen.getByTestId("trade-outcome-hi")).toHaveAttribute("aria-pressed", "true");
  expect(spend()).toHaveValue("");
});

it("shows a refusal of the engine that comes before the stop", async () => {
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  let refuse: (reason: Error) => void = () => undefined;
  mocks.place.mockReturnValue(new Promise((_, reject) => (refuse = reject)));
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());
  act(() => mocks.place.mock.calls[0]![0].onQuotesRefreshing());
  fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
  await act(async () =>
    refuse(new BrowserCtfRangeOrderError("order-submission-rejected", "refused")),
  );
  expect(screen.getByTestId("trade-submit-status")).toBeInTheDocument();
});

it.each([
  ["leaves", "before the last quote", [], true],
  ["leaves", "during the request", ["onQuoted"], false],
  ["leaves", "during the wait", ["onQuoted", "onQuotesRefreshing"], true],
  ["closes the form", "before the last quote", [], true],
  ["closes the form", "during the request", ["onQuoted"], false],
  ["closes the form", "during the wait", ["onQuoted", "onQuotesRefreshing"], true],
] as const)("sends no other order when the user %s %s", async (action, _, steps, stops) => {
  // Only the form of a wide window has the button that clears the order.
  if (action === "closes the form") wideWindow();
  await draft(2);
  await waitFor(() => expect(confirm()).toBeEnabled());
  mocks.place.mockReturnValue(new Promise(() => undefined));
  fireEvent.click(confirm());
  await waitFor(() => expect(mocks.place).toHaveBeenCalledOnce());
  const input = mocks.place.mock.calls[0]![0];
  const { signal } = input;
  act(() => steps.forEach((step) => input[step]()));
  if (action === "leaves") cleanup();
  else fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  // A request on its way can still end.
  expect(signal.aborted).toBe(stops);
  act(() => input.onQuotesRefreshing());
  expect(signal.aborted).toBe(true);
});

it("names the end of a market that has only a result", async () => {
  open = [entry(NEXT_ID)];
  const numericStatus = { end: null, resultValue: 0, currentConditionId: NEXT_ID, index: null };
  all = [entry(ID, { state: "closed", numericStatus })];
  show(`/futures/usd?market=${ID}`);
  const banner = await screen.findByTestId("market-closed-banner");
  expect(banner).toHaveTextContent("Ended");
  expect(within(banner).getByRole("button")).toHaveTextContent("Go to the current 10x market");
  expect(screen.getByText("Resolved: 0.00 sats")).toBeInTheDocument();
  await waitFor(() => expect(mocks.status.getMockImplementation()).toBeDefined());
  act(() =>
    mocks.status({ conditionId: ID, numericStatus: { ...numericStatus, resultValue: null } }),
  );
  expect(screen.getByTestId("market-closed-banner")).toBeInTheDocument();
});

it("shows the result of a market that ended before the visit", async () => {
  open = [entry(NEXT_ID)];
  all = [
    entry(ID, {
      state: "closed",
      closedAt: "2026-12-29T00:00:00Z",
      numericStatus: {
        end: {
          reason: "end-date",
          endedAt: "2026-12-29T00:00:00Z",
          print: { number: 3, time: 1_000, index: 2_210_000 },
        },
        resultValue: 2_210_000,
        currentConditionId: NEXT_ID,
        index: null,
      },
    }),
  ];
  show(`/futures/usd?market=${ID}`);
  const banner = await screen.findByTestId("market-closed-banner");
  expect(banner).toHaveTextContent("Ended");
  expect(screen.getByText("Resolved: 2,210.00 sats")).toBeInTheDocument();
});

it("opens the sale of a position that My page names, after the way to the Futures page", async () => {
  requestTradeRetry({ conditionId: ID, heldOutcomeSetId: "LO", side: "Sell", amountSubunits: 0 });
  show(`/markets/${ID}`);
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${ID}`),
  );
  // A phone shows the sheet with the Sell tab and the held side. The user states the part.
  expect(await screen.findByTestId("trade-sell-slider")).toHaveValue("0");
  expect(sheetIsOpen()).toBe(true);
  expect(screen.getByTestId("trade-tab-sell")).toHaveAttribute("aria-selected", "true");
  expect(screen.getByTestId("trade-outcome-lo")).toHaveAttribute("aria-pressed", "true");
  expect(useTradeRetryRequest.getState().request).toBeNull();
});

it("leads the general page of a numeric market to its own page", async () => {
  show(`/markets/${ID}`);
  await waitFor(() =>
    expect(screen.getByTestId("address")).toHaveTextContent(`/futures/usd?market=${ID}`),
  );
  expect(await screen.findByTestId("trade-outcome-hi")).toBeInTheDocument();
});
