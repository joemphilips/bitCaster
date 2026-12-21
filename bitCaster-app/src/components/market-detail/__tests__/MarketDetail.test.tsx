import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MarketDetail } from "../MarketDetail";
import type {
  FokOrderPreviewState,
  MarketDetail as MarketDetailType,
  TradeFeeFacts,
} from "@/types/market-detail";

vi.mock("../MarketHeader", () => ({
  MarketHeader: () => <div data-testid="market-header-mock" />,
}));
const { tradingPanelMock } = vi.hoisted(() => ({
  tradingPanelMock: vi.fn(
    (props: { tradeTab?: string; onTradeTabChange?: (tab: string) => void }) => (
      <div data-testid="trading-panel-mock" data-trade-tab={props.tradeTab} />
    ),
  ),
}));
vi.mock("../TradingPanel", () => ({ TradingPanel: tradingPanelMock }));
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

type PreviewResponse = NonNullable<FokOrderPreviewState["response"]>;

function readyPreview(response: Partial<PreviewResponse> = {}): FokOrderPreviewState {
  return {
    status: "ready",
    requestKey: "preview-request",
    response: {
      fullFillAvailable: true,
      reason: "fillable",
      previewRevision: "preview-revision",
      quotePaymentSubunits: 15_000,
      averagePrice: 300,
      worstPrice: 320,
      currentLatestTradePrice: 280,
      projectedFinalPrice: 310,
      priceDenominator: 1_000,
      subsidyMayHelp: false,
      ...response,
    },
    error: null,
    retryAfterSeconds: null,
    refresh: vi.fn(),
  };
}

function nonfillablePreview(): FokOrderPreviewState {
  return readyPreview({
    fullFillAvailable: false,
    reason: "insufficient_liquidity",
    previewRevision: null,
    quotePaymentSubunits: null,
    averagePrice: null,
    worstPrice: null,
    currentLatestTradePrice: null,
    projectedFinalPrice: null,
    priceDenominator: null,
    subsidyMayHelp: false,
  });
}

function feeFacts(): TradeFeeFacts {
  return {
    settlementInputFeeSubunits: "1000",
    sourcePreparationFeeSubunits: "2000",
    consolidationFeeSubunits: "3000",
    settlementAsset: { kind: "regular", unit: "msat" },
    sourcePreparationAsset: { kind: "regular", unit: "msat" },
    consolidationAsset: { kind: "regular", unit: "msat" },
    sourceMode: "wallet-send",
  };
}

describe("MarketDetail", () => {
  it("reserves space for the wallet action only until the wallet is ready", () => {
    const onWalletRequired = vi.fn();
    const props = {
      market: makeMarket(),
      chartTimeframe: "7d" as const,
      tradeSelection: null,
      tradeAmount: 0,
      tradePreview: null,
      tradeSide: "Buy" as const,
      onWalletRequired,
    };
    const { container, rerender } = render(<MarketDetail {...props} walletReady={false} />);
    const bar = screen.getByTestId("mobile-trade-bar");
    fireEvent.click(within(bar).getByRole("button", { name: "Start Trading" }));
    expect(onWalletRequired).toHaveBeenCalledOnce();
    const padding = "pb-[calc(9rem+env(safe-area-inset-bottom))]";
    expect(container.firstChild).toHaveClass(padding);
    rerender(<MarketDetail {...props} walletReady />);
    expect(screen.queryByTestId("mobile-trade-bar")).not.toBeInTheDocument();
    expect(container.firstChild).not.toHaveClass(padding);
  });

  it("keeps mobile wait and Stop through an empty snapshot", () => {
    const stop = vi.fn();
    const props = {
      chartTimeframe: "7d" as const,
      tradeSelection: { side: "yes" as const },
      tradeAmount: 5,
      tradePreview: null,
      tradeSide: "Buy" as const,
      isTradeSubmitting: true,
      quoteRefreshWait: "waiting" as const,
      onCancelQuoteRefresh: stop,
    };
    const { rerender } = render(<MarketDetail {...props} market={makeMarket()} />);
    const bar = screen.getByTestId("mobile-trade-bar");
    rerender(
      <MarketDetail
        {...props}
        market={makeMarket({
          orderBook: { bids: [], asks: [], spread: 0 },
          outcomeOrderBooks: {
            Yes: { bids: [], asks: [], spread: 0 },
            No: { bids: [], asks: [], spread: 0 },
          },
        })}
        isFullyEmptyBook
      />,
    );
    expect(screen.getByTestId("mobile-trade-bar")).toBe(bar);
    expect(bar).toHaveTextContent("Waiting for the order book");
    fireEvent.click(within(bar).getByRole("button", { name: "Stop waiting" }));
    expect(stop).toHaveBeenCalledTimes(1);
    rerender(
      <MarketDetail
        {...props}
        market={makeMarket()}
        isFullyEmptyBook
        quoteRefreshWait="stopping"
      />,
    );
    expect(within(bar).getByRole("button", { name: "Stop waiting" })).toBeDisabled();
  });

  it.each([
    ["a ready wallet", true],
    ["no wallet", false],
  ])("disables mobile Confirm while the trimmed comment is too long with %s", (_, walletReady) => {
    const onTradeConfirm = vi.fn();
    const onWalletRequired = vi.fn();
    const props = {
      market: makeMarket(),
      chartTimeframe: "7d" as const,
      tradeSelection: { side: "yes" as const },
      tradeAmount: 5,
      tradeSide: "Buy" as const,
      tradePreview: readyPreview(),
      tradeFeeFacts: feeFacts(),
      feeConsentCurrent: true,
      walletReady,
      onTradeConfirm,
      onWalletRequired,
    };
    const { rerender } = render(<MarketDetail {...props} tradeComment={` ${"x".repeat(281)} `} />);
    const bar = screen.getByTestId("mobile-trade-bar");
    const confirm = within(bar).getByRole("button", {
      name: walletReady ? "Confirm" : "Start Trading",
    });

    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(onTradeConfirm).not.toHaveBeenCalled();
    expect(onWalletRequired).not.toHaveBeenCalled();

    // Surrounding spaces are not submitted, so they do not count toward the limit.
    rerender(<MarketDetail {...props} tradeComment={` ${"x".repeat(280)} `} />);
    expect(confirm).toBeEnabled();
  });

  it("preserves mobile selected controls but requires a current preview after empty updates", () => {
    const props = {
      market: makeMarket(),
      chartTimeframe: "7d" as const,
      tradeSelection: { side: "yes" as const },
      tradeAmount: 5,
      tradeSide: "Buy" as const,
      tradeFeeFacts: feeFacts(),
      feeConsentCurrent: true,
    };
    const { rerender } = render(<MarketDetail {...props} tradePreview={readyPreview()} />);
    const bar = screen.getByTestId("mobile-trade-bar");
    expect(within(bar).getByRole("button", { name: "Confirm" })).toBeEnabled();
    rerender(<MarketDetail {...props} isFullyEmptyBook tradePreview={null} />);
    expect(screen.getByTestId("mobile-trade-bar")).toBe(bar);
    expect(within(bar).getByRole("button", { name: "Confirm" })).toBeDisabled();
    rerender(
      <MarketDetail {...props} isFullyEmptyBook tradeSelection={null} tradePreview={null} />,
    );
    expect(screen.queryByTestId("mobile-trade-bar")).not.toBeInTheDocument();
  });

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

  it("puts the chat directly under Trade and Top traders' comments before the order book", () => {
    const { container } = render(
      <MarketDetail
        market={makeMarket()}
        chartTimeframe="7d"
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
        chatPanel={<section aria-label="Chat" data-testid="chat-panel-mock" />}
      />,
    );

    // The chat follows the trade region in the same column, which is the
    // sticky right column on desktop.
    const trade = screen.getByRole("region", { name: "Trade" });
    expect(trade).toContainElement(screen.getByTestId("trading-panel-mock"));
    expect(trade.nextElementSibling).toBe(screen.getByTestId("chat-panel-mock"));
    // The source order is the order on a phone. A selector list returns its
    // matches in document order.
    const phoneOrder = [
      "market-header-mock",
      "trading-panel-mock",
      "chat-panel-mock",
      "price-chart-mock",
      "comment-section-mock",
      "order-book-section",
      "resolution-info-mock",
      "related-markets-mock",
    ];
    const sections = container.querySelectorAll(
      phoneOrder.map((testId) => `[data-testid="${testId}"]`).join(", "),
    );
    expect(Array.from(sections, (section) => section.getAttribute("data-testid"))).toEqual(
      phoneOrder,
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
    [
      "disabled numeric empty authority",
      {
        type: "numeric",
        unit: "USD",
        precision: 2,
        loBound: 0,
        hiBound: 100,
        currentPrice: null,
        latestConfirmedTradesValid: true,
        latestConfirmedTrades: [],
      },
      false,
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
    ["with a known outcome", "Yes", "Resolved: Yes"],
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

  it("keeps the disabled numeric current value unavailable", () => {
    const numericMarket = {
      ...makeMarket({ divisibility: 1_000_000 }),
      type: "numeric" as const,
      currentPrice: 75,
      loBound: 0,
      hiBound: 100,
      precision: 2,
      unit: "USD",
      registeredPrimitiveOutcomeIds: ["HI", "LO"],
      latestConfirmedTradesValid: true,
      latestConfirmedTrades: [
        {
          primitiveOutcomeId: "HI",
          fillId: "00000000-0000-0000-0000-000000000010",
          executedAt: "2030-01-01T00:00:00Z",
          eventOrder: "0001",
          priceTick: 750_000,
          divisibility: 1_000_000,
          faceAmountSubunits: 100,
        },
      ],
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

    expect(screen.getByText("Price unavailable")).toBeInTheDocument();
    expect(screen.queryByText("$75.00")).not.toBeInTheDocument();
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

  it("shows the mobile share count while a buy needs a wallet top-up", () => {
    render(
      <MarketDetail
        market={makeMarket()}
        chartTimeframe="7d"
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradeSide="Buy"
        tradePreview={null}
        tradeFeasibility={{ canBack: false, reason: "funds" }}
        onTopUpRequired={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("mobile-trade-bar");
    expect(within(bar).getByRole("button", { name: "Top up wallet" })).toBeEnabled();
    expect(bar).toHaveTextContent("5 shares");
    expect(bar).not.toHaveTextContent("Checking the current market preview");
  });

  it("disables the mobile sticky confirm without executable FOK liquidity", () => {
    render(
      <MarketDetail
        market={makeMarket()}
        chartTimeframe="7d"
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradePreview={nonfillablePreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
      />,
    );

    expect(
      screen.getByText("This order cannot be filled at the requested terms."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
  });

  it.each([
    [1, "1 share"],
    [2, "2 shares"],
  ] as const)(
    "localizes the mobile confirmation share count for %s",
    (tradeAmount, expectedLabel) => {
      render(
        <MarketDetail
          market={makeMarket()}
          chartTimeframe="7d"
          tradeSelection={{ side: "yes" }}
          tradeAmount={tradeAmount}
          tradePreview={readyPreview()}
          tradeFeeFacts={feeFacts()}
          feeConsentCurrent
          tradeSide="Buy"
        />,
      );

      expect(screen.getByText(expectedLabel)).toBeInTheDocument();
    },
  );

  it("keeps the mobile sticky confirm for categorical NO complement liquidity", () => {
    const categoricalMarket = makeMarket({
      type: "categorical",
      outcomes: [
        { id: "outcome-0", label: "Alice", odds: null },
        { id: "outcome-1", label: "Bob", odds: null },
        { id: "outcome-2", label: "Carol", odds: null },
      ],
      outcomePriceHistories: {},
      orderBook: { bids: [], asks: [], spread: 0 },
      outcomeOrderBooks: {
        Alice: {
          bids: [{ price: 300, amount: 1_000, total: 1_000 }],
          asks: [],
          spread: 0,
        },
      },
    } as unknown as Partial<MarketDetailType>);

    render(
      <MarketDetail
        market={categoricalMarket}
        chartTimeframe="7d"
        tradeSelection={{ side: "no", outcomeId: "outcome-0" }}
        tradeAmount={1}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
      />,
    );

    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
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
