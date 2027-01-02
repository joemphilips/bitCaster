import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useContext, type ComponentProps, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarketDetail } from "../MarketDetail";
import { ChatShown } from "../chatShown";
import type { MarketDetail as MarketDetailType, SellHoldingsState } from "@/types/market-detail";

vi.mock("../MarketHeader", () => ({
  MarketHeader: () => <div data-testid="market-header-mock" />,
}));
const { tradingPanelMock } = vi.hoisted(() => ({
  tradingPanelMock: vi.fn(
    (props: {
      tradeTab?: string;
      onTradeTabChange?: (tab: string) => void;
      disabled?: boolean;
      sheet?: boolean;
      sheetIcon?: ReactNode;
      sheetExtra?: (spendSats: number) => ReactNode;
      initialSpend?: number;
    }) => <div data-testid="trading-panel-mock" data-trade-tab={props.tradeTab} />,
  ),
}));
// The bar of a phone counts the shares that the wallet can sell with the true rule.
vi.mock("../TradingPanel", async (original) => ({
  ...(await original<typeof import("../TradingPanel")>()),
  TradingPanel: tradingPanelMock,
}));
vi.mock("../MarketFacts", () => ({
  MarketFacts: () => <div data-testid="market-facts-mock" />,
}));
vi.mock("../PriceChart", () => ({
  PriceChart: ({
    currentDisplay,
    emptyDisplay,
    outcomes,
    historyStatus,
    priceRefreshUnavailable,
    divisibility,
  }: {
    currentDisplay?: string;
    emptyDisplay?: string;
    historyStatus?: string;
    priceRefreshUnavailable?: boolean;
    divisibility?: number;
    outcomes?: Array<{ label: string; color?: string }>;
  }) => (
    <div
      data-testid="price-chart-mock"
      data-history-status={historyStatus}
      data-refresh-unavailable={priceRefreshUnavailable}
      data-divisibility={divisibility}
      data-outcome-colors={outcomes
        ?.map(({ label, color }) => `${label}:${color ?? "automatic"}`)
        .join("|")}
    >
      <div data-testid="chart-current-display">{currentDisplay}</div>
      <div data-testid="chart-empty-display">{emptyDisplay}</div>
    </div>
  ),
}));
const { orderBookSectionMock } = vi.hoisted(() => ({
  orderBookSectionMock: vi.fn(({ title }: { title?: string }) => (
    <div data-testid="order-book-panel">{title ?? "Order Book"}</div>
  )),
}));
vi.mock("../OrderBookSection", () => ({
  OrderBookSection: orderBookSectionMock,
}));
vi.mock("../ResolutionInfo", () => ({
  ResolutionInfo: ({ outcomes }: { outcomes?: Array<{ label: string; color?: string }> }) => (
    <div
      data-testid="resolution-info-mock"
      data-outcome-colors={outcomes
        ?.map(({ label, color }) => `${label}:${color ?? "automatic"}`)
        .join("|")}
    />
  ),
}));
vi.mock("../RelatedMarkets", () => ({
  RelatedMarkets: () => <div data-testid="related-markets-mock" />,
}));
vi.mock("../CommentSection", () => ({
  CommentSection: () => <div data-testid="comment-section-mock" />,
}));

function makeMarket(overrides: Partial<MarketDetailType> = {}): MarketDetailType {
  return {
    id: "condition-1",
    title: "Will it happen?",
    type: "yesno",
    imageUrl: "",
    categoryTags: [],
    volume: 0,
    liquidity: 0,
    liquiditySubunits: 0,
    ammBotBudgetSubunits: 0,
    volumeLifetimeSubunits: 0,
    closingDate: "2030-01-01T00:00:00Z",
    createdDate: "2026-01-01T00:00:00Z",
    activeSince: "2026-01-01T00:00:00Z",
    state: "open",
    baseAsset: "sat",
    divisibility: 1_000,
    baseUnit: "sats",
    creator: {
      id: "creator",
      name: "Creator",
      totalMarketsCreated: 0,
      feePercent: 0,
    },
    resolution: {
      criteria: "Will it happen?",
      source: "oracle",
      resolutionDate: "2030-01-01T00:00:00Z",
    },
    priceHistory: { data: [], timeframe: "7d" },
    orderBook: { bids: [], asks: [], spread: 0 },
    recentTrades: [],
    comments: [],
    relatedMarkets: [],
    currentOdds: { yes: 50, no: 50 },
    outcomes: [
      { id: "Yes", label: "Yes", odds: 50 },
      { id: "No", label: "No", odds: 50 },
    ],
    outcomeOrderBooks: {
      Yes: {
        bids: [{ price: 48, amount: 500, total: 500 }],
        asks: [{ price: 52, amount: 500, total: 500 }],
        spread: 4,
      },
      No: {
        bids: [{ price: 48, amount: 999, total: 999 }],
        asks: [{ price: 52, amount: 999, total: 999 }],
        spread: 4,
      },
    },
    ...overrides,
  } as MarketDetailType;
}

function makeNumericMarket(overrides: Record<string, unknown> = {}): MarketDetailType {
  return {
    ...makeMarket({ divisibility: 1_000_000 }),
    type: "numeric" as const,
    facts: { feed: "usd1", slot: "n10", unit: "msats/USD", precision: 0 },
    loBound: 900_000,
    hiBound: 1_100_000,
    stepsPerSat: 1_000,
    index: 1_050_000,
    quote: { hi: 500_000, lo: 250_000 },
    end: null,
    result: null,
    outcomes: ["HI", "LO"].map((label) => ({ id: label, label, odds: null })),
    ...overrides,
  } as unknown as MarketDetailType;
}

function page(props: Partial<ComponentProps<typeof MarketDetail>> = {}) {
  return (
    <MarketDetail
      market={makeMarket()}
      chartTimeframe="7d"
      tradeSelection={null}
      tradeAmount={0}
      tradePreview={null}
      tradeSide="Buy"
      {...props}
    />
  );
}

/** The subunits that the wallet can sell and the reserved subunits of each outcome set. */
function holdings(
  sets: Record<string, { selectableSubunits?: number; reservedSubunits?: number }>,
): SellHoldingsState {
  return {
    status: "ready",
    byOutcomeSetId: new Map(
      Object.entries(sets).map(([id, { selectableSubunits = 0, reservedSubunits = 0 }]) => [
        id,
        { selectableSubunits, reservedSubunits },
      ]),
    ),
  } as SellHoldingsState;
}

/** The test window matches no query, which is a phone. This one is as wide as a desktop. */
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

const lastPanel = () => tradingPanelMock.mock.calls.at(-1)![0];
const chatPanel = <section aria-label="Chat" data-testid="chat-panel-mock" />;
/** The order form of a phone is always in the page. These classes keep a closed one out of view. */
const CLOSED_SHEET = ["max-lg:invisible", "max-lg:translate-y-full"];
const sheet = () => screen.getByTestId("trading-panel-responsive");
const expectSheetOpen = () => {
  expect(sheet()).not.toHaveClass(...CLOSED_SHEET);
  expect(screen.getByTestId("trade-sheet-backdrop")).toBeInTheDocument();
  expect(screen.queryByTestId("market-actions")).not.toBeInTheDocument();
};
const expectSheetClosed = () => {
  expect(sheet()).toHaveClass(...CLOSED_SHEET);
  expect(screen.queryByTestId("trade-sheet-backdrop")).not.toBeInTheDocument();
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MarketDetail", () => {
  it("mounts exactly one responsive trading panel", () => {
    tradingPanelMock.mockClear();
    render(
      <MarketDetail
        market={makeMarket()}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(tradingPanelMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("trading-panel-mock")).toBeInTheDocument();
  });

  it("puts the chat directly under Trade in a wide window and Top traders' comments before the order book", () => {
    wideWindow();
    const { container } = render(page({ chatPanel }));

    // The chat follows the trade region in the same column, which is the
    // sticky right column on desktop.
    const trade = screen.getByRole("region", { name: "Trade" });
    expect(trade).toContainElement(screen.getByTestId("trading-panel-mock"));
    expect(trade.nextElementSibling).toBe(screen.getByTestId("chat-panel-mock"));
    expect(screen.getAllByTestId("chat-panel-mock")).toHaveLength(1);
    // The column shows the chat, so the page has no tab for it, and the form is no sheet.
    expect(screen.queryByTestId("market-tab-chat")).not.toBeInTheDocument();
    expect(lastPanel().sheet).toBe(false);
    // A selector list returns its matches in document order.
    const sourceOrder = [
      "market-header-mock",
      "price-chart-mock",
      "comment-section-mock",
      "order-book-section",
      "resolution-info-mock",
      "market-facts-mock",
      "related-markets-mock",
      "trading-panel-mock",
      "chat-panel-mock",
    ];
    const sections = container.querySelectorAll(
      sourceOrder.map((testId) => `[data-testid="${testId}"]`).join(", "),
    );
    expect(Array.from(sections, (section) => section.getAttribute("data-testid"))).toEqual(
      sourceOrder,
    );
  });

  it("does not expose sticky confirm for an empty selected route or LIQUIDITY", () => {
    const emptyMarket = makeMarket({
      orderBook: { bids: [], asks: [], spread: 0 },
      outcomeOrderBooks: {
        Yes: { bids: [], asks: [], spread: 0 },
        No: { bids: [], asks: [], spread: 0 },
      },
    });
    const { rerender } = render(
      <MarketDetail
        market={emptyMarket}
        chartTimeframe="7d"
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.queryByText("market.confirm")).not.toBeInTheDocument();
    rerender(
      <MarketDetail
        market={emptyMarket}
        chartTimeframe="7d"
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradePreview={null}
        tradeSide="Buy"
        tradeTab="Liquidity"
      />,
    );
    expect(screen.queryByText("market.confirm")).not.toBeInTheDocument();
  });

  it("resets a local LIQUIDITY tab when the market route changes", () => {
    const view = render(
      <MarketDetail
        market={makeMarket({ id: "market-a" })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );
    act(() => {
      tradingPanelMock.mock.calls.at(-1)?.[0].onTradeTabChange?.("Liquidity");
    });
    expect(tradingPanelMock.mock.calls.at(-1)?.[0].tradeTab).toBe("Liquidity");

    act(() => {
      view.rerender(
        <MarketDetail
          market={makeMarket({ id: "market-b" })}
          chartTimeframe="7d"
          tradeSelection={null}
          tradeAmount={0}
          tradePreview={null}
          tradeSide="Buy"
        />,
      );
    });
    expect(tradingPanelMock.mock.calls.at(-1)?.[0].tradeTab).toBe("Buy");
  });

  it.each(["yesno", "categorical"] as const)(
    "renders the confirmed empty %s state without a zero or midpoint fallback",
    (type) => {
      render(
        <MarketDetail
          market={makeMarket({
            type,
            outcomes: [{ id: "Yes", label: "Yes", odds: null }],
            currentOdds: { yes: null, no: null },
            latestConfirmedTrades: [],
            latestConfirmedTradesValid: true,
            priceHistoryStatus: "ready",
          })}
          chartTimeframe="7d"
          tradeSelection={null}
          tradeAmount={0}
          tradePreview={null}
          tradeSide="Buy"
        />,
      );

      expect(screen.getByTestId("chart-current-display")).toHaveTextContent("No trades yet");
      expect(screen.queryByText("0.00%")).not.toBeInTheDocument();
    },
  );

  it.each(["yesno", "categorical"] as const)(
    "keeps the %s heading neutral until an empty trade state is confirmed",
    (type) => {
      const states: Array<Partial<MarketDetailType>> = [
        { priceHistoryStatus: "loading" },
        { priceHistoryStatus: "refreshing" },
        { priceHistoryStatus: "ready" },
        { priceHistoryStatus: "loading", latestConfirmedTradesValid: true },
        { priceHistoryStatus: "refreshing", latestConfirmedTradesValid: true },
        {
          priceHistoryStatus: "ready",
          latestConfirmedTradesValid: true,
          latestConfirmedTrades: undefined,
        },
      ];
      const { rerender } = render(<div />);
      for (const state of states) {
        rerender(
          <MarketDetail
            market={makeMarket({
              type,
              currentOdds: { yes: null, no: null },
              outcomes: [
                { id: "Yes", label: "Yes", odds: null },
                { id: "No", label: "No", odds: null },
              ],
              latestConfirmedTrades: [],
              ...state,
            })}
            chartTimeframe="7d"
            tradeSelection={null}
            tradeAmount={0}
            tradePreview={null}
            tradeSide="Buy"
          />,
        );
        expect(screen.getByTestId("chart-current-display")).toBeEmptyDOMElement();
      }
    },
  );

  it.each(["yesno", "categorical"] as const)(
    "keeps unavailable %s price authority explicit while history loads",
    (type) => {
      render(
        <MarketDetail
          market={makeMarket({
            type,
            currentOdds: { yes: null, no: null },
            outcomes: [{ id: "Yes", label: "Yes", odds: null }],
            latestConfirmedTradesValid: false,
            priceHistoryStatus: "loading",
          })}
          chartTimeframe="7d"
          tradeSelection={null}
          tradeAmount={0}
          tradePreview={null}
          tradeSide="Buy"
        />,
      );
      expect(screen.getByTestId("chart-current-display")).toHaveTextContent("Price unavailable");
    },
  );

  it("keeps the latest confirmed trade as the chart price when the book midpoint differs", () => {
    const yesBook = {
      bids: [{ price: 400, amount: 1_000, total: 1_000 }],
      asks: [{ price: 600, amount: 1_000, total: 1_000 }],
      spread: 200,
    };
    render(
      <MarketDetail
        market={makeMarket({
          currentOdds: { yes: 420, no: 580 },
          latestConfirmedTradesValid: true,
          latestConfirmedTrades: [
            {
              primitiveOutcomeId: "Yes",
              fillId: "00000000-0000-0000-0000-000000000010",
              executedAt: "2030-01-01T00:00:00Z",
              eventOrder: "0001",
              priceTick: 420,
              divisibility: 1_000,
              faceAmountSubunits: 1_000,
            },
          ],
          orderBook: yesBook,
          outcomeOrderBooks: {
            Yes: yesBook,
            No: {
              bids: [{ price: 400, amount: 1_000, total: 1_000 }],
              asks: [{ price: 600, amount: 1_000, total: 1_000 }],
              spread: 200,
            },
          },
        })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getByTestId("price-chart-mock")).toHaveTextContent("42.0%");
    expect(screen.getByTestId("price-chart-mock")).not.toHaveTextContent("50.0%");
  });

  it.each([
    [
      "valid empty authority",
      { latestConfirmedTradesValid: true, latestConfirmedTrades: [] },
      true,
    ],
    [
      "categorical empty authority",
      {
        type: "categorical",
        latestConfirmedTradesValid: true,
        latestConfirmedTrades: [],
      },
      true,
    ],
    ["invalid authority", { latestConfirmedTradesValid: false, latestConfirmedTrades: [] }, false],
    ["missing authority", {}, false],
    ["missing records", { latestConfirmedTradesValid: true }, false],
    [
      "traded with empty history",
      {
        latestConfirmedTradesValid: true,
        latestConfirmedTrades: [
          {
            primitiveOutcomeId: "Yes",
            fillId: "00000000-0000-0000-0000-000000000010",
            executedAt: "2030-01-01T00:00:00Z",
            eventOrder: "0001",
            priceTick: 500,
            divisibility: 1_000,
            faceAmountSubunits: 100,
          },
        ],
      },
      false,
    ],
  ] as const)("sets the chart empty message from %s", (_name, authority, noTrades) => {
    render(
      <MarketDetail
        market={makeMarket({
          ...authority,
          latestConfirmedTrades:
            "latestConfirmedTrades" in authority ? [...authority.latestConfirmedTrades] : undefined,
        })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getByTestId("chart-empty-display").textContent).toBe(
      noTrades ? "No trades yet" : "",
    );
  });

  it.each([
    ["without an outcome", undefined, "5.0%"],
    ["with a known outcome", "Yes", "Resolved: YES"],
  ])(
    "shows a closed market %s as resolved only when the outcome is known",
    (_case, finalOutcome, display) => {
      render(
        <MarketDetail
          market={makeMarket({
            state: "closed",
            closingDate: "2026-01-01T00:00:00Z",
            resolution: { ...makeMarket().resolution, finalOutcome },
          })}
          chartTimeframe="7d"
          tradeSelection={null}
          tradeAmount={0}
          tradePreview={null}
          tradeSide="Buy"
        />,
      );

      expect(screen.getByTestId("chart-current-display").textContent).toBe(display);
      // A known outcome moves the resolution section above the chart.
      const resolution = screen.getByTestId("resolution-info-mock");
      const chart = screen.getByTestId("price-chart-mock");
      const resolutionFirst = !!(
        resolution.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING
      );
      expect(resolutionFirst).toBe(finalOutcome !== undefined);
    },
  );

  it.each([
    ["the live index", { index: 1_012_400, result: null }, "1,012.40 sats"],
    ["a silent price stream", { index: null, result: null }, "Price unavailable"],
    ["a result of zero", { index: 0, result: 0 }, "Resolved: 0.00 sats"],
  ])("shows %s of a numeric market", (_case, values, display) => {
    const numericMarket = {
      ...makeMarket({ divisibility: 1_000_000 }),
      type: "numeric" as const,
      facts: { feed: "usd1", slot: "n10", unit: "msats/USD", precision: 0 },
      loBound: 900_000,
      hiBound: 1_100_000,
      stepsPerSat: 1_000,
      quote: { hi: null, lo: null },
      end: null,
      ...values,
    } as unknown as MarketDetailType;
    render(
      <MarketDetail
        market={numericMarket}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getByTestId("chart-current-display").textContent).toBe(display);
    expect(screen.queryByTestId("order-book-panel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("comment-section-mock")).not.toBeInTheDocument();
  });

  it("renders one order book for a yes/no market", () => {
    orderBookSectionMock.mockClear();
    render(
      <MarketDetail
        market={makeMarket()}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByTestId("order-book-panel")).toHaveLength(1);
    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBook: expect.objectContaining({
          bids: [{ price: 48, amount: 500, total: 500 }],
          asks: [{ price: 52, amount: 500, total: 500 }],
          spread: 4,
        }),
      }),
      undefined,
    );
  });

  it("does not synthesize yes/no complement depth on non-default divisibility", () => {
    orderBookSectionMock.mockClear();
    render(
      <MarketDetail
        market={makeMarket({
          divisibility: 1_000,
          outcomeOrderBooks: {
            Yes: {
              bids: [],
              asks: [{ price: 982, amount: 1000, total: 1000 }],
              spread: 0,
            },
            No: {
              bids: [{ price: 18, amount: 1000, total: 1000 }],
              asks: [{ price: 22, amount: 1000, total: 1000 }],
              spread: 4,
            },
          },
        })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByTestId("order-book-panel")).toHaveLength(1);
    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBook: expect.objectContaining({
          bids: [],
          asks: [{ price: 982, amount: 1000, total: 1000 }],
          spread: 0,
        }),
      }),
      undefined,
    );
  });

  it("recomputes cumulative totals for the selected public book only", () => {
    orderBookSectionMock.mockClear();
    render(
      <MarketDetail
        market={makeMarket({
          outcomeOrderBooks: {
            Yes: {
              bids: [
                { price: 60, amount: 100, total: 1 },
                { price: 50, amount: 200, total: 1 },
              ],
              asks: [{ price: 70, amount: 300, total: 1 }],
              spread: 0,
            },
            No: {
              bids: [
                { price: 30, amount: 700, total: 1 },
                { price: 20, amount: 600, total: 1 },
              ],
              asks: [
                { price: 35, amount: 500, total: 1 },
                { price: 45, amount: 400, total: 1 },
              ],
              spread: 0,
            },
          },
        })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBook: expect.objectContaining({
          bids: [
            { price: 60, amount: 100, total: 100 },
            { price: 50, amount: 200, total: 300 },
          ],
          asks: [{ price: 70, amount: 300, total: 300 }],
          spread: 10,
        }),
      }),
      undefined,
    );
  });

  it("renders public books for a two-outcome categorical market", () => {
    orderBookSectionMock.mockClear();
    render(
      <MarketDetail
        market={makeMarket({
          type: "categorical",
          outcomes: [
            { id: "outcome-0", label: "Alpha", odds: 70, color: "#1A2B3C" },
            { id: "outcome-1", label: "Beta", odds: 30 },
          ],
          outcomePriceHistories: {
            Alpha: { data: [], timeframe: "7d" },
            Beta: { data: [], timeframe: "7d" },
          },
          outcomeOrderBooks: {
            Alpha: {
              bids: [{ price: 68, amount: 400, total: 400 }],
              asks: [{ price: 72, amount: 400, total: 400 }],
              spread: 4,
            },
            Beta: {
              bids: [{ price: 28, amount: 400, total: 400 }],
              asks: [{ price: 32, amount: 400, total: 400 }],
              spread: 4,
            },
          },
        })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByTestId("order-book-panel")).toHaveLength(2);
    expect(screen.getByTestId("price-chart-mock")).toHaveAttribute(
      "data-outcome-colors",
      "Alpha:#1A2B3C|Beta:automatic",
    );
    expect(screen.getByTestId("resolution-info-mock")).toHaveAttribute(
      "data-outcome-colors",
      "Alpha:#1A2B3C|Beta:automatic",
    );
    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Alpha",
        outcome: { id: "outcome-0", label: "Alpha", odds: 70, color: "#1A2B3C" },
        orderBook: expect.objectContaining({
          bids: [{ price: 68, amount: 400, total: 400 }],
          asks: [{ price: 72, amount: 400, total: 400 }],
          spread: 4,
        }),
      }),
      undefined,
    );
    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Beta",
        orderBook: expect.objectContaining({
          bids: [{ price: 28, amount: 400, total: 400 }],
          asks: [{ price: 32, amount: 400, total: 400 }],
          spread: 4,
        }),
      }),
      undefined,
    );
  });

  it("renders direct books for three-outcome categorical markets", () => {
    orderBookSectionMock.mockClear();
    render(
      <MarketDetail
        market={makeMarket({
          type: "categorical",
          outcomes: [
            { id: "outcome-0", label: "Alpha", odds: 34 },
            { id: "outcome-1", label: "Beta", odds: 33 },
            { id: "outcome-2", label: "Gamma", odds: 33 },
          ],
          outcomePriceHistories: {
            Alpha: { data: [], timeframe: "7d" },
            Beta: { data: [], timeframe: "7d" },
            Gamma: { data: [], timeframe: "7d" },
          },
          outcomeOrderBooks: {
            Alpha: {
              bids: [
                { price: 31, amount: 100, total: 1 },
                { price: 30, amount: 50, total: 1 },
              ],
              asks: [],
              spread: 0,
            },
            Beta: {
              bids: [{ price: 32, amount: 200, total: 1 }],
              asks: [],
              spread: 0,
            },
            Gamma: {
              bids: [{ price: 33, amount: 300, total: 1 }],
              asks: [],
              spread: 0,
            },
          },
        })}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByTestId("order-book-panel")).toHaveLength(3);
    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Alpha",
        orderBook: expect.objectContaining({
          bids: [
            { price: 31, amount: 100, total: 100 },
            { price: 30, amount: 50, total: 150 },
          ],
        }),
      }),
      undefined,
    );
    expect(orderBookSectionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Gamma",
        orderBook: expect.objectContaining({
          bids: [{ price: 33, amount: 300, total: 300 }],
        }),
      }),
      undefined,
    );
  });
});

describe("MarketDetail on a phone: the parts of the page", () => {
  const tabs = () =>
    within(screen.getByRole("tablist", { name: "Parts of this page" }))
      .getAllByRole("tab")
      .map((tab) => [
        tab.getAttribute("data-testid"),
        tab.textContent,
        tab.getAttribute("aria-selected"),
      ]);
  /** Each part with a tab, and whether the phone layout shows it. */
  const shown = () => ({
    overview: !screen.getByTestId("market-facts-mock").parentElement!.matches(".max-lg\\:hidden"),
    comments: !screen
      .getByTestId("comment-section-mock")
      .parentElement!.matches(".max-lg\\:hidden"),
    book: !screen.getByTestId("order-book-section").matches(".max-lg\\:hidden"),
    // The chat stays in the page under another tab, with the hidden attribute.
    chat: screen.queryByTestId("chat-panel-mock")?.closest("[hidden]") === null,
  });

  it("starts on the overview and names one tab for each part", () => {
    render(page({ chatPanel }));

    expect(tabs()).toEqual([
      ["market-tab-overview", "Overview", "true"],
      ["market-tab-chat", "Chat", "false"],
      ["market-tab-comments", "Comments", "false"],
      ["market-tab-book", "Order Book", "false"],
    ]);
    expect(shown()).toEqual({ overview: true, comments: false, book: false, chat: false });
    // The overview holds the resolution rules, the facts and the related markets.
    const overview = screen.getByTestId("market-facts-mock").parentElement!;
    expect(overview).toContainElement(screen.getByTestId("resolution-info-mock"));
    expect(overview).toContainElement(screen.getByTestId("related-markets-mock"));
    // The form is a sheet on a phone.
    expect(lastPanel().sheet).toBe(true);
  });

  it.each([
    ["comments", { overview: false, comments: true, book: false, chat: false }],
    ["book", { overview: false, comments: false, book: true, chat: false }],
    ["chat", { overview: false, comments: false, book: false, chat: true }],
  ] as const)("shows only the part of the %s tab after a tap", (name, parts) => {
    render(page({ chatPanel }));

    fireEvent.click(screen.getByTestId(`market-tab-${name}`));

    expect(shown()).toEqual(parts);
    expect(
      tabs()
        .filter(([, , selected]) => selected === "true")
        .map(([testId]) => testId),
    ).toEqual([`market-tab-${name}`]);

    fireEvent.click(screen.getByTestId("market-tab-overview"));
    expect(shown()).toEqual({ overview: true, comments: false, book: false, chat: false });
  });

  it("mounts the chat as a part of the page, not under the order form", () => {
    render(page({ chatPanel }));
    fireEvent.click(screen.getByTestId("market-tab-chat"));

    const chat = screen.getByTestId("chat-panel-mock");
    expect(sheet()).not.toContainElement(chat);
    expect(screen.getByRole("region", { name: "Trade" }).nextElementSibling).toBeNull();
    // The chat stands above the other parts.
    expect(
      chat.compareDocumentPosition(screen.getByTestId("comment-section-mock")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps the text of the chat while another part shows", () => {
    const Chat = () => (
      <input
        aria-label="Message"
        data-testid="chat-draft"
        data-shown={String(useContext(ChatShown))}
      />
    );
    render(page({ chatPanel: <Chat /> }));
    // The chat waits in the page before its tab opens, and it knows that it is hidden.
    const draft = screen.getByTestId("chat-draft");
    expect(draft).not.toBeVisible();
    expect(draft).toHaveAttribute("data-shown", "false");

    fireEvent.click(screen.getByTestId("market-tab-chat"));
    expect(draft).toBeVisible();
    expect(draft).toHaveAttribute("data-shown", "true");
    fireEvent.change(draft, { target: { value: "I think it will rain" } });

    fireEvent.click(screen.getByTestId("market-tab-overview"));
    expect(draft).not.toBeVisible();
    expect(draft).toHaveAttribute("data-shown", "false");
    // The other parts keep their place: a hidden chat takes no space between them.
    expect(draft.parentElement).toHaveAttribute("hidden");

    fireEvent.click(screen.getByTestId("market-tab-chat"));
    expect(screen.getByTestId("chat-draft")).toBe(draft);
    expect(draft).toBeVisible();
    expect(draft).toHaveValue("I think it will rain");
  });

  it("has no chat tab without a chat", () => {
    render(page());

    expect(tabs().map(([testId]) => testId)).toEqual([
      "market-tab-overview",
      "market-tab-comments",
      "market-tab-book",
    ]);
  });

  it("returns to the overview when the part of the selected tab goes away", () => {
    const view = render(page({ chatPanel }));
    fireEvent.click(screen.getByTestId("market-tab-chat"));
    expect(shown().chat).toBe(true);

    view.rerender(page());

    expect(shown()).toEqual({ overview: true, comments: false, book: false, chat: false });
    expect(screen.getByTestId("market-tab-overview")).toHaveAttribute("aria-selected", "true");
  });

  it("shows the books of a categorical market in the order book tab", () => {
    render(
      page({
        market: makeMarket({
          type: "categorical",
          outcomes: [
            { id: "outcome-0", label: "Alpha", odds: 50 },
            { id: "outcome-1", label: "Beta", odds: 50 },
          ],
        }),
      }),
    );
    const books = screen.getByTestId("categorical-order-books");
    expect(books).toHaveClass("max-lg:hidden");

    fireEvent.click(screen.getByTestId("market-tab-book"));

    expect(books).not.toHaveClass("max-lg:hidden");
    expect(screen.getByTestId("comment-section-mock").parentElement).toHaveClass("max-lg:hidden");
  });

  it("has no tab bar in a numeric market without a chat: the overview is the only part", () => {
    render(page({ market: makeNumericMarket() }));

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-tab-overview")).not.toBeInTheDocument();
    expect(screen.getByTestId("market-facts-mock").parentElement).not.toHaveClass("max-lg:hidden");
  });

  it("has the overview and the chat in a numeric market with a chat", () => {
    render(page({ market: makeNumericMarket(), chatPanel }));

    expect(tabs().map(([testId]) => testId)).toEqual(["market-tab-overview", "market-tab-chat"]);
    fireEvent.click(screen.getByTestId("market-tab-chat"));
    expect(screen.getByTestId("chat-panel-mock")).toBeInTheDocument();
    expect(screen.getByTestId("market-facts-mock").parentElement).toHaveClass("max-lg:hidden");
  });
});

describe("MarketDetail on a phone: the actions and the order sheet", () => {
  it("keeps the order form out of view until an action opens it", () => {
    render(page());

    expectSheetClosed();
    expect(sheet()).toContainElement(screen.getByTestId("trading-panel-mock"));
    expect(screen.getByTestId("market-actions")).toBeInTheDocument();
    expect(lastPanel().initialSpend).toBeUndefined();
  });

  it("offers YES and NO with the last confirmed prices", () => {
    render(
      page({
        market: makeMarket({
          currentOdds: { yes: 420, no: 580 },
          latestConfirmedTradesValid: true,
        }),
      }),
    );

    const actions = within(screen.getByTestId("market-actions"));
    expect(actions.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "YES42.0%",
      "NO58.0%",
    ]);
    expect(actions.queryByTestId("market-action-trade")).not.toBeInTheDocument();
  });

  it("offers YES and NO without a price that the engine did not confirm", () => {
    render(page({ market: makeMarket({ latestConfirmedTradesValid: false }) }));

    expect(screen.getByTestId("market-action-yes")).toHaveTextContent(/^YES$/);
    expect(screen.getByTestId("market-action-no")).toHaveTextContent(/^NO$/);
  });

  it.each([
    ["yes", "Buy"],
    ["no", "Buy"],
    ["yes", "Sell"],
    ["no", "Sell"],
  ] as const)(
    "opens the sheet on the Buy tab with %s selected when the form was on %s",
    (side, tradeSide) => {
      const onTradeSelect = vi.fn();
      const onTradeSideChange = vi.fn();
      const onTradeTabChange = vi.fn();
      render(page({ tradeSide, onTradeSelect, onTradeSideChange, onTradeTabChange }));
      expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", tradeSide);

      fireEvent.click(screen.getByTestId(`market-action-${side}`));

      expectSheetOpen();
      expect(onTradeSelect.mock.calls).toEqual([[{ side }]]);
      expect(onTradeTabChange.mock.calls).toEqual([["Buy"]]);
      // The owner of the side hears only a change.
      expect(onTradeSideChange.mock.calls).toEqual(tradeSide === "Buy" ? [] : [["Buy"]]);
      expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Buy");
    },
  );

  it("leaves the Liquidity tab when an action opens the sheet", () => {
    render(page());
    act(() => {
      lastPanel().onTradeTabChange?.("Liquidity");
    });
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Liquidity");

    fireEvent.click(screen.getByTestId("market-action-yes"));

    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Buy");
  });

  it("offers one Trade button in a categorical market and selects no outcome", () => {
    const onTradeSelect = vi.fn();
    render(
      page({
        market: makeMarket({
          type: "categorical",
          outcomes: [
            { id: "outcome-0", label: "Alpha", odds: 50 },
            { id: "outcome-1", label: "Beta", odds: 50 },
          ],
        }),
        tradeSide: "Sell",
        onTradeSelect,
      }),
    );
    const actions = within(screen.getByTestId("market-actions"));
    expect(actions.getAllByRole("button").map((button) => button.textContent)).toEqual(["Trade"]);

    fireEvent.click(screen.getByTestId("market-action-trade"));

    expectSheetOpen();
    expect(onTradeSelect).not.toHaveBeenCalled();
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Buy");
  });

  it("offers Long and Short with the leverage of each price in a numeric market", () => {
    const onTradeSelect = vi.fn();
    // 1% of the index of 1,050 is 5.25% of the range of 200.
    render(page({ market: makeNumericMarket(), onTradeSelect }));

    const actions = within(screen.getByTestId("market-actions"));
    expect(actions.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Long10.5x",
      "Short21.0x",
    ]);

    fireEvent.click(screen.getByTestId("market-action-lo"));

    expectSheetOpen();
    expect(onTradeSelect.mock.calls).toEqual([[{ side: "lo" }]]);
  });

  it.each([
    ["a price", { quote: { hi: null, lo: null } }],
    ["an index", { index: null }],
  ])("offers Long and Short without a leverage while the market has no %s", (_case, values) => {
    render(page({ market: makeNumericMarket(values) }));

    expect(screen.getByTestId("market-action-hi")).toHaveTextContent(/^Long$/);
    expect(screen.getByTestId("market-action-lo")).toHaveTextContent(/^Short$/);
  });

  it.each([
    ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
    ["a tap on the backdrop", () => fireEvent.click(screen.getByTestId("trade-sheet-backdrop"))],
    [
      "the handle at its top",
      () => fireEvent.click(within(sheet()).getByRole("button", { name: "Close" })),
    ],
  ])("closes the sheet with %s and shows the actions again", (_way, close) => {
    render(page());
    fireEvent.click(screen.getByTestId("market-action-yes"));
    expectSheetOpen();

    close();

    expectSheetClosed();
    expect(screen.getByTestId("market-actions")).toBeInTheDocument();
    // The form keeps its place in the page: a closed sheet loses no input.
    expect(sheet()).toContainElement(screen.getByTestId("trading-panel-mock"));
  });

  it("keeps the sheet open on another key, and ignores Escape while it is closed", () => {
    render(page());
    fireEvent.keyDown(document, { key: "Escape" });
    expectSheetClosed();
    expect(screen.getByTestId("market-actions")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("market-action-yes"));
    fireEvent.keyDown(document, { key: "Enter" });
    fireEvent.keyDown(document, { key: "a" });

    expectSheetOpen();
  });

  it.each([
    ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
    ["a tap on the backdrop", () => fireEvent.click(screen.getByTestId("trade-sheet-backdrop"))],
    [
      "the handle at its top",
      () => fireEvent.click(within(sheet()).getByRole("button", { name: "Close" })),
    ],
  ])("keeps the sheet open against %s while an order is sent", (_way, close) => {
    const view = render(page());
    fireEvent.click(screen.getByTestId("market-action-yes"));
    view.rerender(page({ isTradeSubmitting: true }));

    close();

    // The form shows the progress of the order and its stop.
    expectSheetOpen();

    view.rerender(page());
    close();
    expectSheetClosed();
  });

  it("closes the sheet when the engine accepts the order, and only then", () => {
    const view = render(page());
    fireEvent.click(screen.getByTestId("market-action-yes"));
    view.rerender(page({ isTradeSubmitting: true }));
    expectSheetOpen();

    // An order that the engine refused, or that ended without a trade, keeps the form.
    view.rerender(page());
    expectSheetOpen();

    view.rerender(page({ isTradeSubmitting: true }));
    view.rerender(page({ acceptedOrderId: "order-1" }));
    expectSheetClosed();
    expect(screen.getByTestId("market-actions")).toBeInTheDocument();

    // The same order closes no later sheet.
    fireEvent.click(screen.getByTestId("market-action-no"));
    view.rerender(page({ acceptedOrderId: "order-1" }));
    expectSheetOpen();
  });

  it("shows the purchase actions again after an accepted sale", () => {
    const onTradeSideChange = vi.fn();
    const view = render(page({ tradeSide: "Sell", onTradeSideChange }));
    fireEvent.click(screen.getByTestId("market-action-yes"));
    onTradeSideChange.mockClear();

    view.rerender(
      page({ tradeSide: "Sell", tradeTab: "Sell", onTradeSideChange, acceptedOrderId: "order-2" }),
    );

    expectSheetClosed();
    expect(onTradeSideChange).toHaveBeenCalledWith("Buy");
  });

  it("keeps the Sell tab of a wide window when the engine accepts a sale", () => {
    wideWindow();
    const onTradeSideChange = vi.fn();
    const sale = { tradeSide: "Sell", tradeTab: "Sell", onTradeSideChange } as const;
    const view = render(page(sale));

    view.rerender(page({ ...sale, acceptedOrderId: "order-3" }));

    // No sheet is shown there, so nothing closes and the form keeps its tab.
    expect(onTradeSideChange).not.toHaveBeenCalled();
  });

  it("opens the sheet for an order that another part of the app asks for", () => {
    const onTradeTabRequestApplied = vi.fn();
    const view = render(page());
    expectSheetClosed();

    // A repeated order, or a side pressed on a market card.
    const request = { side: "Buy" } as const;
    view.rerender(page({ tradeTabRequest: request, onTradeTabRequestApplied }));

    expectSheetOpen();
    expect(onTradeTabRequestApplied).toHaveBeenCalledWith(request);
  });

  it("closes the sheet when the market ends, and shows the end on the page", () => {
    const view = render(page({ market: makeNumericMarket() }));
    fireEvent.click(screen.getByTestId("market-action-hi"));
    expectSheetOpen();

    view.rerender(page({ market: makeNumericMarket({ state: "closed" }) }));

    expectSheetClosed();
    expect(screen.queryByTestId("trade-sheet-backdrop")).not.toBeInTheDocument();
    expect(screen.getByTestId("market-closed-banner")).toBeInTheDocument();
  });

  it("starts a purchase without the shares of a sale, and a sale without the shares of a purchase", () => {
    const onAmountChange = vi.fn();
    render(
      page({
        tradeAmount: 4,
        onAmountChange,
        sellHoldings: holdings({ Yes: { selectableSubunits: 9_000 } }),
      }),
    );

    // The same direction keeps the shares.
    fireEvent.click(screen.getByTestId("market-action-yes"));
    expect(onAmountChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onAmountChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("market-position-yes"));
    expect(onAmountChange.mock.calls).toEqual([[0]]);
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Sell");
  });

  it("returns to a purchase when the sheet of a sale closes", () => {
    const onAmountChange = vi.fn();
    const onTradeTabChange = vi.fn();
    render(
      page({
        onAmountChange,
        onTradeTabChange,
        sellHoldings: holdings({ Yes: { selectableSubunits: 9_000 } }),
      }),
    );
    fireEvent.click(screen.getByTestId("market-position-yes"));
    onAmountChange.mockClear();

    fireEvent.keyDown(document, { key: "Escape" });

    // The buttons of the page show the prices of a purchase again.
    expectSheetClosed();
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Buy");
    expect(onTradeTabChange).toHaveBeenLastCalledWith("Buy");
    expect(onAmountChange.mock.calls).toEqual([[0]]);
  });

  it("starts open with the sats of another market's form", () => {
    render(page({ market: makeNumericMarket(), orderStart: { sats: 2_500 } }));

    expectSheetOpen();
    expect(lastPanel().initialSpend).toBe(2_500);

    fireEvent.keyDown(document, { key: "Escape" });
    expectSheetClosed();
    expect(screen.getByTestId("market-actions")).toBeInTheDocument();
  });

  it("gives the sheet the mark of the header and the extra choices of the page", () => {
    const icon = <span data-testid="asset-icon" />;
    const orderExtra = vi.fn(() => null);
    render(page({ market: makeNumericMarket(), headerIcon: icon, orderExtra }));

    expect(lastPanel().sheetIcon).toBe(icon);
    expect(lastPanel().sheetExtra).toBe(orderExtra);
    expect(lastPanel().disabled).toBe(false);
  });

  it.each([
    ["closed and waits for its result", {}],
    ["resolved", { resolution: { ...makeMarket().resolution, finalOutcome: "Yes" } }],
  ])("has no action bar when the market is %s", (_case, overrides) => {
    render(
      page({
        market: makeMarket({ state: "closed", closingDate: "2026-01-01T00:00:00Z", ...overrides }),
        sellHoldings: holdings({ Yes: { selectableSubunits: 3_000 } }),
      }),
    );

    expect(screen.queryByTestId("market-actions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-action-yes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-position-yes")).not.toBeInTheDocument();
    expectSheetClosed();
    expect(lastPanel().disabled).toBe(true);
  });

  it("has no action bar in an ended numeric market", () => {
    render(page({ market: makeNumericMarket({ state: "closed" }) }));

    expect(screen.queryByTestId("market-actions")).not.toBeInTheDocument();
    expect(screen.getByTestId("market-closed-banner")).toBeInTheDocument();
  });

  it("removes the action bar when an open market closes", () => {
    const view = render(page());
    expect(screen.getByTestId("market-actions")).toBeInTheDocument();

    view.rerender(page({ market: makeMarket({ state: "closed" }) }));

    expect(screen.queryByTestId("market-actions")).not.toBeInTheDocument();
  });
});

describe("MarketDetail on a phone: the position above the actions", () => {
  it("shows the shares that the wallet can sell and opens the Sell tab with that side", () => {
    const onTradeSelect = vi.fn();
    const onTradeSideChange = vi.fn();
    const onTradeTabChange = vi.fn();
    render(
      page({
        sellHoldings: holdings({ Yes: { selectableSubunits: 3_999 } }),
        onTradeSelect,
        onTradeSideChange,
        onTradeTabChange,
      }),
    );

    const actions = within(screen.getByTestId("market-actions"));
    expect(actions.getByText("Position")).toBeInTheDocument();
    // 3,999 subunits of shares of 1,000 subunits: three whole shares.
    const position = screen.getByTestId("market-position-yes");
    expect(position.textContent).toBe("YES3 sharesSell");
    expect(screen.queryByTestId("market-position-no")).not.toBeInTheDocument();
    // The two ways to buy stay.
    expect(screen.getByTestId("market-action-yes")).toBeInTheDocument();
    expect(screen.getByTestId("market-action-no")).toBeInTheDocument();

    fireEvent.click(position);

    expectSheetOpen();
    expect(onTradeSelect.mock.calls).toEqual([[{ side: "yes" }]]);
    expect(onTradeTabChange.mock.calls).toEqual([["Sell"]]);
    expect(onTradeSideChange.mock.calls).toEqual([["Sell"]]);
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Sell");
  });

  it("does not tell the owner of the side a change when the form is on Sell already", () => {
    const onTradeSideChange = vi.fn();
    render(
      page({
        tradeSide: "Sell",
        sellHoldings: holdings({ No: { selectableSubunits: 1_000 } }),
        onTradeSideChange,
      }),
    );
    const position = screen.getByTestId("market-position-no");
    expect(position.textContent).toBe("NO1 shareSell");

    fireEvent.click(position);

    expect(onTradeSideChange).not.toHaveBeenCalled();
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Sell");
  });

  it("shows both sides when the wallet holds both", () => {
    render(
      page({
        sellHoldings: holdings({
          Yes: { selectableSubunits: 1_234_000 },
          No: { selectableSubunits: 2_000 },
        }),
      }),
    );

    expect(screen.getByTestId("market-position-yes").textContent).toBe("YES1,234 sharesSell");
    expect(screen.getByTestId("market-position-no").textContent).toBe("NO2 sharesSell");
  });

  it("states a Futures position as its value at the present index", () => {
    const onTradeSelect = vi.fn();
    // The index stands at three quarters of the range: one Long share of
    // 1,000 sats is worth 750 sats and one Short share 250 sats.
    render(
      page({
        market: makeNumericMarket(),
        sellHoldings: holdings({
          HI: { selectableSubunits: 3_000_000 },
          LO: { selectableSubunits: 2_000_000 },
        }),
        onTradeSelect,
      }),
    );

    expect(screen.getByTestId("market-position-hi").textContent).toBe("Long2,250 satsSell");
    expect(screen.getByTestId("market-position-lo").textContent).toBe("Short500 satsSell");

    fireEvent.click(screen.getByTestId("market-position-lo"));

    expectSheetOpen();
    expect(onTradeSelect.mock.calls).toEqual([[{ side: "lo" }]]);
    expect(screen.getByTestId("trading-panel-mock")).toHaveAttribute("data-trade-tab", "Sell");
  });

  it("rounds the value of a Futures position down to whole sats", () => {
    render(
      page({
        // 33,333 of 200,000 steps above the lower bound.
        market: makeNumericMarket({ index: 933_333 }),
        sellHoldings: holdings({
          HI: { selectableSubunits: 1_000_000 },
          LO: { selectableSubunits: 1_000_000 },
        }),
      }),
    );

    expect(screen.getByTestId("market-position-hi")).toHaveTextContent("166 sats");
    expect(screen.getByTestId("market-position-lo")).toHaveTextContent("833 sats");
  });

  it("values a Futures position at the bound when the index is outside the range", () => {
    render(
      page({
        market: makeNumericMarket({ index: 1_200_000 }),
        sellHoldings: holdings({
          HI: { selectableSubunits: 2_000_000 },
          LO: { selectableSubunits: 2_000_000 },
        }),
      }),
    );

    expect(screen.getByTestId("market-position-hi")).toHaveTextContent("2,000 sats");
    expect(screen.getByTestId("market-position-lo")).toHaveTextContent("0 sats");
  });

  it("names a Futures position by its shares while no index values it", () => {
    render(
      page({
        market: makeNumericMarket({ index: null }),
        sellHoldings: holdings({ HI: { selectableSubunits: 3_000_000 } }),
      }),
    );

    // The person can still sell it.
    expect(screen.getByTestId("market-position-hi")).toHaveTextContent("Long3 sharesSell");
  });

  it.each<[string, SellHoldingsState | undefined]>([
    ["not given", undefined],
    ["loading", { status: "loading" }],
    ["unavailable", { status: "unavailable" }],
    ["empty", holdings({})],
    ["less than one share", holdings({ Yes: { selectableSubunits: 999 } })],
    ["reserved by an open order", holdings({ Yes: { reservedSubunits: 5_000 } })],
  ])("shows no position while the holdings are %s", (_case, sellHoldings) => {
    render(page({ sellHoldings }));

    const actions = within(screen.getByTestId("market-actions"));
    expect(actions.queryByText("Position")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-position-yes")).not.toBeInTheDocument();
    expect(screen.queryByTestId("market-position-no")).not.toBeInTheDocument();
    expect(actions.getAllByRole("button")).toHaveLength(2);
  });
});

it.each(["loading", "refreshing", "unavailable"] as const)(
  "retains a confirmed headline during %s",
  (historyStatus) => {
    render(
      <MarketDetail
        market={makeMarket({
          currentOdds: { yes: 420, no: null },
          latestConfirmedTradesValid: true,
          priceHistoryStatus: historyStatus,
          priceRefreshUnavailable: true,
        })}
        chartTimeframe="1h"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );
    const chart = screen.getByTestId("price-chart-mock");
    expect(chart).toHaveTextContent("42.0%");
    expect(chart).toHaveAttribute("data-history-status", historyStatus);
    expect(chart).toHaveAttribute("data-refresh-unavailable", "true");
    expect(chart).toHaveAttribute("data-divisibility", "1000");
  },
);
