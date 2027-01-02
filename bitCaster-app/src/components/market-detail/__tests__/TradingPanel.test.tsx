import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ComponentProps } from "react";
import { TradingPanel } from "../TradingPanel";
import { useOrderUnitStore } from "@/stores/orderUnit";
import type {
  CategoricalMarketDetail,
  FokOrderPreviewState,
  NumericMarketDetail,
  SellHoldingsState,
  TradeFeeFacts,
  YesNoMarketDetail,
} from "@/types/market-detail";
import type { UseFokOrderCapacityPreviewResult } from "@/hooks/useFokOrderCapacityPreview";
import { useState } from "react";

const { depositFundingAction } = vi.hoisted(() => ({
  depositFundingAction: vi.fn(),
}));

vi.mock("@/components/market-creation/DepositStep", () => ({
  DepositStep: ({ conditionId, divisibility }: { conditionId: string; divisibility: number }) => (
    <div data-testid="detail-deposit-step">
      {conditionId}:{divisibility}
      <button type="button" data-testid="detail-deposit-action" onClick={depositFundingAction}>
        Fund
      </button>
    </div>
  ),
}));

function makeMarket(overrides: Partial<YesNoMarketDetail> = {}): YesNoMarketDetail {
  return {
    id: "sat-market",
    title: "Will it happen?",
    type: "yesno",
    categoryTags: [],
    volume: 0,
    liquidity: 0,
    liquiditySubunits: 0,
    ammBotBudgetSubunits: 0,
    volumeLifetimeSubunits: 0,
    closingDate: "2030-01-01T00:00:00Z",
    createdDate: "2026-01-01T00:00:00Z",
    activeSince: "2026-01-01T00:00:00Z",
    baseAsset: "sat",
    divisibility: 1_000,
    baseUnit: "sats",
    creator: {
      id: "creator",
      name: "Creator",
      totalMarketsCreated: 0,
      feePercent: 1,
    },
    resolution: {
      criteria: "Will it happen?",
      source: "oracle",
      resolutionDate: "2030-01-01T00:00:00Z",
    },
    priceHistory: { data: [], timeframe: "7d" },
    orderBook: {
      bids: [{ price: 400, amount: 100, total: 100 }],
      asks: [{ price: 600, amount: 100, total: 100 }],
      spread: 200,
    },
    recentTrades: [],
    comments: [],
    relatedMarkets: [],
    currentOdds: { yes: 50, no: 50 },
    ...overrides,
  };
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
    retryAfterSeconds: null,
    refresh: vi.fn(),
  };
}

function loadingPreview(): FokOrderPreviewState {
  return {
    status: "loading",
    requestKey: "preview-request",
    response: null,
    retryAfterSeconds: null,
    refresh: vi.fn(),
  };
}

function errorPreview(retryAfterSeconds: number | null = null): FokOrderPreviewState {
  return {
    status: "error",
    requestKey: "preview-request",
    response: null,
    retryAfterSeconds,
    refresh: vi.fn(),
  };
}

function readyCapacityPreview(
  overrides: Partial<NonNullable<UseFokOrderCapacityPreviewResult["response"]>> = {},
): UseFokOrderCapacityPreviewResult {
  return {
    status: "ready",
    requestKey: "capacity-request",
    response: {
      status: "ready",
      referencePrice: 400,
      effectiveLimitPrice: 600,
      maxFaceAmountSubunits: 2_000,
      quotePaymentSubunits: 800,
      worstPrice: 400,
      priceDenominator: 1_000,
      previewRevision: "capacity-revision",
      ...overrides,
    },
    retryAfterSeconds: null,
    refresh: vi.fn(),
  };
}

function nonfillablePreview(
  reason: PreviewResponse["reason"] = "insufficient_liquidity",
  subsidyMayHelp = reason === "insufficient_liquidity",
): FokOrderPreviewState {
  return readyPreview({
    fullFillAvailable: false,
    reason,
    quotePaymentSubunits: null,
    averagePrice: null,
    worstPrice: null,
    currentLatestTradePrice: null,
    projectedFinalPrice: null,
    subsidyMayHelp,
  });
}

const regularAsset = { kind: "regular", unit: "msat" } as const;
const conditionalAsset = {
  kind: "conditional",
  unit: "msat",
  conditionId: "condition-1",
  outcomeCollection: "YES",
} as const;

function feeFacts(overrides: Partial<TradeFeeFacts> = {}): TradeFeeFacts {
  return {
    settlementInputFeeSubunits: "10000",
    sourcePreparationFeeSubunits: "2000",
    consolidationFeeSubunits: "3000",
    settlementAsset: regularAsset,
    sourcePreparationAsset: regularAsset,
    consolidationAsset: regularAsset,
    sourceMode: "wallet-send",
    ...overrides,
  };
}

function sellHoldings(
  entries: Record<string, { selectableSubunits: number; reservedSubunits?: number }>,
): SellHoldingsState {
  return {
    status: "ready",
    byOutcomeSetId: new Map(
      Object.entries(entries).map(([outcomeSetId, holding]) => [
        outcomeSetId,
        {
          selectableSubunits: holding.selectableSubunits,
          reservedSubunits: holding.reservedSubunits ?? 0,
        },
      ]),
    ),
  };
}

function getFeeBreakdownRow(testId: string): HTMLElement {
  const row = screen.getByTestId(testId);
  const disclosure = row.closest("details");
  if (disclosure && !disclosure.open) fireEvent.click(disclosure.querySelector("summary")!);
  return row;
}

describe("TradingPanel", () => {
  // The person chose to count shares. The sheet tests cover the purchase in sats.
  beforeEach(() => useOrderUnitStore.setState({ unit: "shares" }));

  it.each(["Buy", "Sell", "Liquidity"] as const)(
    "asks for the mint of the markets instead of a %s form, and says when the switch fails",
    async (tradeTab) => {
      const before = useWalletStore.getState();
      const addMint = vi.fn().mockRejectedValue(new Error("offline"));
      try {
        useWalletStore.setState({
          activeMintUrl: "https://old-mint.example",
          mints: [],
          _addMint: addMint,
        });
        const panel = (closed: boolean) => (
          <TradingPanel
            market={makeMarket()}
            tradeSelection={{ side: "yes" }}
            tradeAmount={1}
            tradePreview={null}
            tradeSide={tradeTab === "Sell" ? "Sell" : "Buy"}
            tradeTab={tradeTab}
            onWalletRequired={vi.fn()}
            walletReady={false}
            disabled={closed}
          />
        );
        const { rerender } = render(panel(true));
        expect(screen.getByTestId("closed-trade-liquidity")).toBeInTheDocument();
        expect(screen.queryByTestId("mint-switch")).toBeNull();
        rerender(panel(false));
        expect(screen.queryByRole("tab")).toBeNull();
        expect(screen.queryByRole("textbox")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: i18n.t("wallet.switchMint") }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
          i18n.t("wallet.switchMintFailed"),
        );
        expect(addMint).toHaveBeenCalledExactlyOnceWith(DEFAULT_MINT_URL);
        act(() => useWalletStore.setState({ activeMintUrl: DEFAULT_MINT_URL }));
        expect(screen.getAllByRole("tab")).toHaveLength(3);
      } finally {
        useWalletStore.setState(before);
      }
    },
  );

  it.each(["Buy", "Sell"] as const)(
    "preserves a selected %s form through empty and restored books with current preview checks",
    (tradeSide) => {
      const confirm = vi.fn();
      const market = makeMarket({ outcomes: makeEmptyBookMarket().outcomes });
      const props = {
        tradeSelection: { side: "yes" as const },
        tradeAmount: 5,
        tradeSide,
        tradeFeeFacts: feeFacts(),
        feeConsentCurrent: true,
        sellHoldings: sellHoldings({ Yes: { selectableSubunits: 10_000 } }),
        onTradeConfirm: confirm,
      };
      const { rerender } = render(
        <TradingPanel {...props} market={market} tradePreview={readyPreview()} />,
      );
      const amount = screen.getByTestId("trade-amount-input");
      const comment = screen.getByRole("textbox");
      fireEvent.change(comment, { target: { value: "Keep this reasoning" } });
      expect(amount).toHaveValue(5);
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
      rerender(
        <TradingPanel
          {...props}
          market={makeEmptyBookMarket()}
          isFullyEmptyBook
          tradePreview={loadingPreview()}
        />,
      );
      expect(screen.getByTestId("trade-amount-input")).toBe(amount);
      expect(amount).toHaveValue(5);
      expect(screen.getByRole("textbox")).toBe(comment);
      expect(comment).toHaveValue("Keep this reasoning");
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
      expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("trade-confirm"));
      expect(confirm).not.toHaveBeenCalled();
      rerender(<TradingPanel {...props} market={market} tradePreview={readyPreview()} />);
      expect(screen.getByTestId("trade-amount-input")).toBe(amount);
      expect(amount).toHaveValue(5);
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
    },
  );

  it.each(["Buy", "Sell"] as const)(
    "keeps the original %s wait and Stop in place when the book becomes empty",
    (tradeSide) => {
      const stop = vi.fn();
      const props = {
        tradeSelection: { side: "yes" as const },
        tradeAmount: 5,
        tradeSide,
        isTradeSubmitting: true,
        tradePreview: null,
        quoteRefreshWait: "waiting" as const,
        onCancelQuoteRefresh: stop,
      };
      const { rerender } = render(<TradingPanel {...props} market={makeMarket()} />);
      const amount = screen.getByTestId("trade-amount-input");
      const waiting = screen.getByTestId("trade-quotes-refreshing");
      rerender(<TradingPanel {...props} market={makeEmptyBookMarket()} isFullyEmptyBook />);
      expect(screen.getByTestId("trade-amount-input")).toBe(amount);
      expect(amount).toHaveValue(5);
      expect(screen.getByTestId("trade-quotes-refreshing")).toBe(waiting);
      expect(waiting).toHaveTextContent("Waiting for a new price");
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      fireEvent.click(within(waiting).getByRole("button", { name: "Stop waiting" }));
      expect(stop).toHaveBeenCalledTimes(1);
      rerender(
        <TradingPanel
          {...props}
          market={makeEmptyBookMarket()}
          isFullyEmptyBook
          quoteRefreshWait="stopping"
        />,
      );
      expect(waiting).toHaveTextContent("Stopping the wait");
      expect(within(waiting).getByRole("button", { name: "Stop waiting" })).toBeDisabled();
    },
  );

  it.each(["wallet-recovery", "result-saved", "refresh"] as const)(
    "does not recommend funding an empty snapshot during %s",
    (state) => {
      const refresh = vi.fn();
      const props = {
        market: makeEmptyBookMarket(),
        tradeSelection: null,
        tradeAmount: 0,
        tradePreview: loadingPreview(),
        tradeSide: "Buy" as const,
        isFullyEmptyBook: true,
        suppressFundingHint: true,
        onTradeMarketRefresh: refresh,
        tradeRecovery: {
          stages: state === "refresh" ? [] : [state],
          suppressFundingHint: true,
          invalidationKey: state,
        },
      };
      render(<TradingPanel {...props} />);
      expect(screen.getByTestId("empty-trade-liquidity")).not.toHaveTextContent("Add liquidity");
      expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
      if (state !== "refresh")
        expect(screen.getByTestId("trade-recovery-status")).toBeInTheDocument();
      expect(screen.getByTestId("empty-book-refresh")).toBeEnabled();
      fireEvent.click(screen.getByTestId("empty-book-refresh"));
      expect(refresh).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId("trade-tab-liquidity"));
      expect(screen.getByTestId("detail-deposit-step")).toBeInTheDocument();
    },
  );

  it.each([
    "order-pending",
    "settlement-pending",
    "wallet-recovery",
    "wallet-updating",
    "result-saved",
    "unavailable",
  ] as const)(
    "suppresses funding advice during %s without blocking an independently funded trade",
    (stage) => {
      const confirm = vi.fn();
      const recovery = { stages: [stage], suppressFundingHint: true, invalidationKey: "recovery" };
      const props = {
        market: makeMarket(),
        tradeSelection: { side: "yes" as const },
        tradeAmount: 5,
        tradeSide: "Buy" as const,
        tradeFeeFacts: feeFacts(),
        feeConsentCurrent: true,
        tradeRecovery: recovery,
        suppressFundingHint: true,
        onTradeConfirm: confirm,
      };
      const { rerender } = render(<TradingPanel {...props} tradePreview={nonfillablePreview()} />);
      expect(screen.getByTestId("trade-recovery-status")).toBeInTheDocument();
      expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
      expect(screen.getByTestId("fok-preview-response-retry")).toBeEnabled();
      if (stage === "wallet-updating") {
        expect(screen.getByTestId("trade-recovery-status")).toHaveTextContent(
          /^Updating your wallet…$/,
        );
      }
      if (stage === "result-saved") {
        expect(screen.getByTestId("trade-recovery-status")).toHaveTextContent("partial result");
        expect(screen.getByTestId("trade-recovery-status")).not.toHaveTextContent(
          /complete|acknowledgement/i,
        );
      }
      rerender(<TradingPanel {...props} tradePreview={readyPreview()} />);
      expect(screen.getByTestId("trade-confirm")).toBeEnabled();
      fireEvent.click(screen.getByTestId("trade-confirm"));
      expect(confirm).toHaveBeenCalledTimes(1);
    },
  );

  it("suppresses a stale funding hint while the active attempt is running", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradeSide="Buy"
        tradePreview={nonfillablePreview()}
        isTradeSubmitting
      />,
    );
    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
  });

  it.each([
    ["wallet", readyPreview, "Checking wallet funds and fees..."],
    ["market", loadingPreview, "Checking the current market preview..."],
  ] as const)("names the pending %s check accurately", (_kind, preview, message) => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={preview()}
        tradeFeeFacts={null}
        feeConsentCurrent={false}
        walletReady
        tradeSide="Buy"
      />,
    );
    expect(screen.getByTestId("trade-confirm")).toHaveTextContent(message);
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
  });

  it("shows the public Nostr setting when the globe is tapped without changing it", async () => {
    const user = userEvent.setup();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeSide="Buy"
      />,
    );
    const comment = screen.getByRole("textbox", { name: "Leave a comment!" });
    expect(comment).toHaveAccessibleDescription("Public Nostr notes on");
    const globe = screen.getByRole("button", { name: "Public Nostr notes on" });
    expect(screen.queryByText("Public Nostr notes on")).not.toBeInTheDocument();
    await user.pointer({ keys: "[TouchA]", target: globe });
    expect(screen.getByText("Public Nostr notes on")).toBeVisible();
    await user.pointer({ keys: "[TouchA]", target: globe });
    expect(screen.queryByText("Public Nostr notes on")).not.toBeInTheDocument();
    act(() => useSettingsStore.getState().setTradeNotesEnabled(false));
    expect(comment).toHaveAccessibleDescription("Public Nostr notes off");
    await user.pointer({
      keys: "[TouchA]",
      target: screen.getByRole("button", { name: "Public Nostr notes off" }),
    });
    expect(screen.getByText("Public Nostr notes off")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByText("Public Nostr notes off")).not.toBeInTheDocument();
    act(() => useSettingsStore.getState().setTradeNotesEnabled(true));
  });

  it("retains the draft at confirmation and passes its comment to the order callback once", () => {
    const confirm = vi.fn();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={confirm}
      />,
    );
    const comment = screen.getByPlaceholderText("Share your reasoning...");
    fireEvent.change(comment, { target: { value: "  My reasoning  " } });
    fireEvent.click(screen.getByTestId("trade-confirm"));
    expect(confirm).toHaveBeenCalledExactlyOnceWith("My reasoning");
    expect(comment).toHaveValue("  My reasoning  ");
  });

  it("keeps a comment above 280 characters and shows the limit only in an error next to it", () => {
    const confirm = vi.fn();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={confirm}
      />,
    );
    const comment = screen.getByRole("textbox", { name: "Leave a comment!" });
    expect(screen.queryByText(/\/280/)).not.toBeInTheDocument();
    expect(comment).toHaveAttribute("aria-invalid", "false");

    fireEvent.change(comment, { target: { value: "x".repeat(281) } });

    const message = "Shorten the comment to 280 characters or less. It has 281 characters.";
    expect(comment).toHaveValue("x".repeat(281));
    expect(comment).toHaveAttribute("aria-invalid", "true");
    expect(comment).toHaveAccessibleDescription(message);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    fireEvent.click(screen.getByTestId("trade-confirm"));
    expect(confirm).not.toHaveBeenCalled();

    // The submitted comment is trimmed, so trailing spaces do not count.
    fireEvent.change(comment, { target: { value: `${"x".repeat(280)}  ` } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(comment).toHaveAttribute("aria-invalid", "false");
    fireEvent.click(screen.getByTestId("trade-confirm"));
    expect(confirm).toHaveBeenCalledExactlyOnceWith("x".repeat(280));
  });

  it.each(["funds", "outcome-tokens", "unavailable"] as const)(
    "ends the fee loading message after a %s refusal",
    (reason) => {
      const props = {
        market: makeMarket(),
        tradeSelection: { side: "yes" as const },
        tradeAmount: 1,
        tradeSide: "Buy" as const,
        tradePreview: readyPreview(),
        tradeFeeFacts: null,
        walletReady: true,
      };
      const { rerender } = render(<TradingPanel {...props} />);
      expect(screen.getByTestId("trade-fees-loading")).toBeInTheDocument();

      rerender(<TradingPanel {...props} tradeFeasibility={{ canBack: false, reason }} />);

      expect(screen.queryByTestId("trade-fees-loading")).not.toBeInTheDocument();
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    },
  );

  it("shows no fee loading message before the identity exists", () => {
    // A wallet created in Settings has no Nostr signer. The cost check needs one,
    // so the panel offers the identity setup instead of a check that never runs.
    const onWalletRequired = vi.fn();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradeSide="Buy"
        tradePreview={readyPreview()}
        tradeFeeFacts={null}
        walletReady={false}
        onWalletRequired={onWalletRequired}
      />,
    );

    expect(screen.queryByTestId("trade-fees-loading")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-feasibility-status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("trade-confirm"));
    expect(onWalletRequired).toHaveBeenCalledOnce();
  });

  const emptyBook = {
    bids: [],
    asks: [],
    spread: 0,
  };

  function makeEmptyBookMarket(divisibility: 1_000 | 1_000_000 = 1_000): YesNoMarketDetail {
    return makeMarket({
      divisibility,
      orderBook: emptyBook,
      outcomes: [
        { id: "Yes", label: "Yes", odds: null },
        { id: "No", label: "No", odds: null },
      ],
      outcomeOrderBooks: {
        Yes: emptyBook,
        No: emptyBook,
      },
    });
  }

  function renderSellPanel(overrides: Partial<ComponentProps<typeof TradingPanel>> = {}) {
    return render(
      <TradingPanel
        market={makeEmptyBookMarket()}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Sell"
        {...overrides}
      />,
    );
  }

  it("renders selectable BUY, SELL, and LIQUIDITY tabs", async () => {
    const user = userEvent.setup();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByRole("tab")).toHaveLength(3);
    await user.click(screen.getByTestId("trade-tab-liquidity"));
    expect(screen.getByTestId("detail-deposit-step")).toHaveTextContent("sat-market:1000");
  });

  it.each(["Buy", "Sell"] as const)(
    "shows the accepted %s trade value without a separate protection control",
    (side) => {
      render(
        <TradingPanel
          market={makeMarket()}
          tradeSelection={{ side: "yes" }}
          tradeAmount={1}
          tradePreview={readyPreview({ quotePaymentSubunits: 400, worstPrice: 500 })}
          tradeFeeFacts={feeFacts()}
          tradeSide={side}
          sellHoldings={sellHoldings({ Yes: { selectableSubunits: 5_000 } })}
        />,
      );
      expect(screen.queryByTestId("trade-price-protection")).not.toBeInTheDocument();
      expect(screen.queryByTestId("limit-price-input")).not.toBeInTheDocument();
      expect(
        screen.getByText(side === "Buy" ? "Maximum trade payment" : "Minimum trade proceeds"),
      ).toBeInTheDocument();
      expect(screen.getByTestId("trade-quote-payment")).toHaveAttribute(
        "data-quote-payment-subunits",
        "400",
      );
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        "500",
      );
      expect(getFeeBreakdownRow("trade-mint-fee")).toBeInTheDocument();
    },
  );

  it("does not block trading controls when the local book is empty", async () => {
    const user = userEvent.setup();
    const onTradeConfirm = vi.fn();
    render(
      <TradingPanel
        market={makeEmptyBookMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={loadingPreview()}
        tradeSide="Buy"
        onTradeConfirm={onTradeConfirm}
      />,
    );

    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-amount-input")).toBeInTheDocument();
    expect(screen.getByTestId("fok-preview-loading")).toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    await user.click(screen.getByTestId("trade-tab-sell"));
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    await user.click(screen.getByTestId("trade-tab-liquidity"));
    expect(screen.getByTestId("detail-deposit-step")).toBeInTheDocument();
    expect(onTradeConfirm).not.toHaveBeenCalled();
  });

  it.each(["Buy", "Sell"] as const)(
    "keeps an initial empty %s book neutral with voluntary Liquidity available",
    async (tradeSide) => {
      const user = userEvent.setup();
      render(
        <TradingPanel
          market={makeEmptyBookMarket()}
          isFullyEmptyBook
          tradeSelection={null}
          tradeAmount={0}
          tradePreview={loadingPreview()}
          tradeSide={tradeSide}
        />,
      );

      expect(screen.getByTestId("empty-trade-liquidity")).toBeInTheDocument();
      expect(screen.getAllByRole("tab")).toHaveLength(3);
      expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
      expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
      expect(screen.queryByTestId("fok-preview-loading")).not.toBeInTheDocument();
      expect(screen.getByTestId("empty-trade-liquidity")).toHaveTextContent("Refresh the market");
      expect(screen.getByTestId("empty-trade-liquidity")).not.toHaveTextContent("Add liquidity");
      expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
      await user.click(screen.getByTestId("trade-tab-liquidity"));
      expect(screen.getByTestId("detail-deposit-step")).toBeInTheDocument();
    },
  );

  it.each([
    ["Buy", "No matching sell orders"],
    ["Sell", "No matching buy orders"],
  ] as const)(
    "shows a terminal missing-price result for the %s side without hiding the whole market",
    (tradeSide, message) => {
      render(
        <TradingPanel
          market={makeMarket()}
          tradeSelection={{ side: "yes" }}
          tradeAmount={1}
          tradePreview={null}
          tradeSide={tradeSide}
          tradeCapacityPreview={readyCapacityPreview({
            maxFaceAmountSubunits: 0,
            referencePrice: null,
            effectiveLimitPrice: null,
            quotePaymentSubunits: 0,
            worstPrice: null,
          })}
        />,
      );

      expect(screen.getByTestId("fok-preview-capacity-status")).toHaveTextContent(message);
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      expect(screen.getByTestId("trade-amount-input")).toBeInTheDocument();
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      expect(screen.queryByText("Waiting for a price limit")).not.toBeInTheDocument();
    },
  );

  it.each(["loading", "error", "market_unavailable", "temporarily_unavailable"] as const)(
    "does not present %s capacity as zero liquidity",
    (status) => {
      const preview = readyCapacityPreview({
        referencePrice: null,
        effectiveLimitPrice: null,
        maxFaceAmountSubunits: null,
        quotePaymentSubunits: null,
        worstPrice: null,
        priceDenominator: null,
        previewRevision: null,
      });
      if (status === "loading" || status === "error") {
        preview.status = status;
        preview.response = null;
      } else {
        preview.response!.status = status;
      }
      render(
        <TradingPanel
          market={makeEmptyBookMarket()}
          tradeSelection={{ side: "yes" }}
          tradeAmount={1}
          tradePreview={null}
          tradeSide="Buy"
          tradeCapacityPreview={preview}
        />,
      );
      expect(screen.getByTestId("fok-preview-capacity-status")).toHaveTextContent(
        status === "loading"
          ? "Checking the current market preview..."
          : "The price could not be checked. Wait a moment and try again.",
      );
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      expect(screen.getByTestId("trade-amount-input")).toBeInTheDocument();
    },
  );

  it("removes durable funding when an active LIQUIDITY tab becomes disabled", async () => {
    const user = userEvent.setup();
    depositFundingAction.mockClear();
    const view = render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    await user.click(screen.getByTestId("trade-tab-liquidity"));
    expect(screen.getByTestId("detail-deposit-step")).toBeInTheDocument();
    await user.click(screen.getByTestId("detail-deposit-action"));
    expect(depositFundingAction).toHaveBeenCalledTimes(1);

    view.rerender(
      <TradingPanel
        market={makeMarket({ state: "closed" })}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
        disabled
      />,
    );

    expect(screen.getByTestId("closed-trade-liquidity")).toBeInTheDocument();
    expect(screen.queryByTestId("detail-deposit-step")).not.toBeInTheDocument();
    expect(screen.queryByTestId("detail-deposit-action")).not.toBeInTheDocument();
  });

  it("shows only the closed-market message when a disabled empty book is rendered", () => {
    render(
      <TradingPanel
        market={{ ...makeEmptyBookMarket(), state: "closed" }}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={null}
        tradeSide="Buy"
        disabled
      />,
    );

    expect(screen.getByTestId("closed-trade-liquidity")).toHaveTextContent(
      "This market is no longer accepting orders.",
    );
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-tab-liquidity")).not.toBeInTheDocument();
    expect(screen.queryByTestId("open-liquidity-tab")).not.toBeInTheDocument();
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
  });

  it("keeps outcome selection available when every route is empty before selection", () => {
    render(
      <TradingPanel
        market={makeEmptyBookMarket()}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-outcome-yes")).toBeInTheDocument();
    expect(screen.getByTestId("trade-outcome-no")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-amount-input")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-confirm")).not.toBeInTheDocument();
  });

  it("counts complementary bids as BUY liquidity and direct bids as SELL liquidity", () => {
    const market = makeEmptyBookMarket();
    const withComplementBid = {
      ...market,
      outcomeOrderBooks: {
        Yes: emptyBook,
        No: { ...emptyBook, bids: [{ price: 300, amount: 100, total: 100 }] },
      },
    } satisfies YesNoMarketDetail;
    const { unmount } = render(
      <TradingPanel
        market={withComplementBid}
        tradeSelection={{ side: "yes" }}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-outcome-yes")).toBeInTheDocument();

    unmount();
    render(
      <TradingPanel
        market={{
          ...market,
          outcomeOrderBooks: {
            Yes: { ...emptyBook, bids: [{ price: 400, amount: 100, total: 100 }] },
            No: emptyBook,
          },
        }}
        tradeSelection={{ side: "yes" }}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Sell"
      />,
    );
    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-outcome-yes")).toBeInTheDocument();
  });

  it("shows categorical NO trading from a singleton complement book", () => {
    const categoricalMarket = {
      ...makeMarket(),
      type: "categorical" as const,
      outcomes: [
        { id: "outcome-0", label: "Alice", odds: null, color: "#445566" },
        { id: "outcome-1", label: "Bob", odds: null },
        { id: "outcome-2", label: "Carol", odds: null },
      ],
      outcomePriceHistories: {},
      orderBook: emptyBook,
      outcomeOrderBooks: {
        Alice: { ...emptyBook, bids: [{ price: 300, amount: 100, total: 100 }] },
      },
    } as unknown as CategoricalMarketDetail;

    const { unmount } = render(
      <TradingPanel
        market={categoricalMarket}
        tradeSelection={{ side: "no", outcomeId: "outcome-0" }}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("buy-no-Alice")).toBeInTheDocument();
    expect(screen.getAllByTestId("outcome-color-swatch")[0]).toHaveStyle({
      backgroundColor: "#445566",
    });

    unmount();
    render(
      <TradingPanel
        market={categoricalMarket}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("buy-no-Alice")).toBeInTheDocument();
  });

  it("transforms complementary BUY liquidity with the actual one-million divisibility", () => {
    const market = makeEmptyBookMarket(1_000_000);
    render(
      <TradingPanel
        market={{
          ...market,
          outcomeOrderBooks: {
            Yes: emptyBook,
            No: { ...emptyBook, bids: [{ price: 301_000, amount: 100, total: 100 }] },
          },
        }}
        tradeSelection={{ side: "yes" }}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-outcome-yes")).toBeInTheDocument();
  });

  describe("a numeric market", () => {
    const numericMarket = {
      ...makeMarket({ divisibility: 1_000_000 }),
      type: "numeric" as const,
      facts: { feed: "usd1", slot: "n10", unit: "msats/USD", precision: 0 },
      loBound: 900_000,
      hiBound: 1_100_000,
      stepsPerSat: 1_000,
      index: 1_000_000,
      quote: { hi: 500_000, lo: 250_000 },
      end: null,
      result: null,
      outcomes: ["HI", "LO"].map((label) => ({ id: label, label, odds: null })),
    } as unknown as NumericMarketDetail;
    const panel = (props: Partial<React.ComponentProps<typeof TradingPanel>> = {}) => (
      <TradingPanel
        market={numericMarket}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
        {...props}
      />
    );

    it.each([
      ["0", null],
      ["2000", "0.002 conditional shares (Short)"],
    ])("shows a fee of %s in Short tokens under the name of the side", (fee, shares) => {
      const short = { ...conditionalAsset, outcomeCollection: "LO" };
      render(
        panel({
          tradeSelection: { side: "lo" },
          tradeAmount: 1,
          tradePreview: readyPreview({ quotePaymentSubunits: 500_000 }),
          tradeFeeFacts: feeFacts({
            settlementInputFeeSubunits: "100",
            sourcePreparationFeeSubunits: fee,
            consolidationFeeSubunits: "0",
            sourcePreparationAsset: short,
            consolidationAsset: short,
            sourceMode: "conditional-keyset-swap",
          }),
          feeConsentCurrent: true,
          tradeSide: "Sell",
        }),
      );
      const summary = `Fees: 0.100 sats${shares ? `; ${shares}` : ""}`;
      expect(screen.getByTestId("trade-fee-summary").textContent).toBe(summary);
      expect(screen.queryByTestId("trade-mint-fee-LO")?.textContent ?? null).toBe(shares);
    });

    it("offers both directions with the price and the leverage of a new position", () => {
      const onTradeSelect = vi.fn();
      const { rerender } = render(panel({ onTradeSelect }));
      const long = screen.getByTestId("trade-outcome-hi");
      const short = screen.getByTestId("trade-outcome-lo");
      expect(long).toHaveTextContent("Long500sats10.00x");
      expect(short).toHaveTextContent("Short250sats20.00x");
      fireEvent.click(short);
      expect(onTradeSelect).toHaveBeenCalledExactlyOnceWith({ side: "lo" });
      rerender(panel({ market: { ...numericMarket, quote: { hi: null, lo: null } } }));
      expect(screen.getAllByLabelText("Price unavailable")).toHaveLength(2);
    });

    it("keeps the name of the side in Japanese", async () => {
      await act(() => i18n.changeLanguage("ja"));
      onTestFinished(() => void i18n.changeLanguage("en"));
      const holding = { selectableSubunits: 3_000_000, reservedSubunits: 0 };
      const draft = {
        tradeAmount: 3,
        tradePreview: readyPreview(),
        feeConsentCurrent: true,
        sellHoldings: { status: "ready" as const, byOutcomeSetId: new Map([["LO", holding]]) },
      };
      const { rerender } = render(panel({ ...draft, tradeSelection: { side: "hi" } }));
      // A purchase states the sats: 3 shares at 500 sats each, and at most 505 sats each.
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Long を 1,500 sats 分買う");
      expect(screen.getByLabelText("金額")).toHaveValue("1515");
      expect(within(screen.getByTestId("trade-position")).getByText("ポジション")).toBeVisible();
      expect(screen.queryByText("1枚の受取額は最大 1,000 sats です")).toBeNull();
      rerender(panel({ ...draft, tradeSelection: { side: "lo" }, tradeSide: "Sell" }));
      // A sale states sats too: without its fees, 3 shares at 250 sats each.
      expect(screen.getByTestId("trade-confirm")).toHaveTextContent(
        "Short を売って 750 sats 受け取る",
      );
      expect(screen.getByTestId("trade-sell-part")).toHaveTextContent("ポジションの100%");
    });

    it("has no limit order, no book, and no comment", () => {
      const { container } = render(panel({ tradeSelection: { side: "hi" }, tradeAmount: 2 }));
      expect(screen.getAllByRole("tab")).toHaveLength(2);
      expect(screen.queryByTestId("empty-trade-liquidity")).not.toBeInTheDocument();
      // The only text field is the amount of the purchase, in sats.
      expect(screen.getAllByRole("textbox")).toEqual([screen.getByTestId("trade-spend-input")]);
      expect(container.querySelector("textarea")).toBeNull();
      expect(screen.queryByTestId("trade-amount-input")).toBeNull();
      // Two shares at the price limit of 505 sats.
      expect(screen.getByTestId("trade-spend-input")).toHaveValue("1010");
    });

    it("states a sale as a part of the position and in sats, with the shares in small print", () => {
      const holding = { selectableSubunits: 8_000_000, reservedSubunits: 0 };
      const onAmountChange = vi.fn();
      render(
        panel({
          tradeSelection: { side: "hi" },
          tradeSide: "Sell",
          tradeAmount: 2,
          onAmountChange,
          sellHoldings: { status: "ready", byOutcomeSetId: new Map([["HI", holding]]) },
        }),
      );
      // No field counts shares, and no quick parts: the slider of the sheet sets the part.
      expect(screen.queryByTestId("trade-spend-input")).toBeNull();
      expect(screen.queryByTestId("trade-amount-input")).toBeNull();
      expect(screen.queryByTestId("trade-sell-percentage-50")).toBeNull();
      expect(screen.getByText("You receive")).toBeInTheDocument();
      // Two shares at 500 sats each, before the review of the sale.
      expect(screen.getByTestId("trade-sell-value")).toHaveTextContent(/^1,000$/);
      expect(screen.getByTestId("trade-sell-part")).toHaveTextContent(
        "25% of your position · 2 / 8 Shares",
      );
      fireEvent.change(screen.getByTestId("trade-sell-slider"), { target: { value: "4" } });
      expect(onAmountChange).toHaveBeenLastCalledWith(4);
    });

    it("sells only the direction that the wallet holds", () => {
      const holding = { selectableSubunits: 3_000_000, reservedSubunits: 0 };
      render(
        panel({
          tradeSide: "Sell",
          sellHoldings: { status: "ready", byOutcomeSetId: new Map([["HI", holding]]) },
        }),
      );
      expect(screen.getByTestId("trade-outcome-hi")).toBeEnabled();
      // The side keeps its leverage in a sale.
      expect(screen.getByTestId("trade-outcome-hi")).toHaveTextContent("10.00x");
      expect(screen.getByTestId("trade-outcome-lo")).toBeDisabled();
    });
  });

  it("labels an authoritative empty trade snapshot as no trades", () => {
    const market = makeMarket({
      currentOdds: { yes: null, no: null },
      latestConfirmedTrades: [],
      latestConfirmedTradesValid: true,
    });

    render(
      <TradingPanel
        market={market}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByLabelText("No trades yet")).toHaveLength(2);
    expect(screen.getAllByText("—")).toHaveLength(2);
    expect(screen.queryAllByLabelText("Price unavailable")).toHaveLength(0);
    expect(screen.getByTestId("trade-outcome-yes")).toHaveAccessibleName("YES");
  });

  it("labels malformed or missing price authority as unavailable", () => {
    const market = makeMarket({
      currentOdds: { yes: 2_500, no: 7_500 },
      latestConfirmedTrades: [],
      latestConfirmedTradesValid: false,
    });

    render(
      <TradingPanel
        market={market}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getAllByLabelText("Price unavailable")).toHaveLength(2);
    expect(screen.queryAllByLabelText("No trades yet")).toHaveLength(0);
    expect(screen.getAllByText("—")).toHaveLength(2);
    expect(screen.getByTestId("trade-outcome-yes")).toHaveAccessibleName("YES");
  });

  it("keeps a valid partial categorical snapshot as no trades only for null outcomes", () => {
    const categoricalMarket = {
      ...makeMarket({
        latestConfirmedTrades: [
          {
            primitiveOutcomeId: "Alice",
            fillId: "00000000-0000-0000-0000-000000000001",
            executedAt: "2030-01-01T00:00:00Z",
            eventOrder: "0001",
            priceTick: 250,
            divisibility: 1_000,
            faceAmountSubunits: 100,
          },
        ],
        latestConfirmedTradesValid: true,
      }),
      type: "categorical" as const,
      outcomes: [
        { id: "Alice", label: "Alice", odds: 250 },
        { id: "Bob", label: "Bob", odds: null },
      ],
    } as unknown as CategoricalMarketDetail;

    render(
      <TradingPanel
        market={categoricalMarket}
        tradeSelection={null}
        tradeAmount={0}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(screen.getByText("25.0%")).toBeInTheDocument();
    expect(screen.getByLabelText("No trades yet")).toHaveTextContent("—");
    expect(screen.queryByLabelText("Price unavailable")).not.toBeInTheDocument();
  });

  function StatefulAmountTradingPanel({
    initialTradeAmount = 2,
    onAmountChange,
  }: {
    initialTradeAmount?: number;
    onAmountChange?: (amount: number) => void;
  }) {
    const [tradeAmount, setTradeAmount] = useState(initialTradeAmount);

    return (
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={tradeAmount}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onAmountChange={(amount) => {
          setTradeAmount(amount);
          onAmountChange?.(amount);
        }}
      />
    );
  }

  it.each(["Buy", "Sell"] as const)(
    "shows the %s fee with the full payment at confirmation",
    async (tradeSide) => {
      const user = userEvent.setup();
      render(
        <TradingPanel
          market={makeMarket()}
          tradeSelection={{ side: "yes" }}
          tradeAmount={5}
          tradePreview={readyPreview()}
          tradeFeeFacts={feeFacts()}
          participationScore={{ chargeScore: 2, purchaseScore: 20 }}
          feeConsentCurrent
          tradeSide={tradeSide}
          sellHoldings={sellHoldings({ Yes: { selectableSubunits: 10_000 } })}
          onTradeConfirm={vi.fn()}
        />,
      );

      expect(screen.getByTestId("trade-fee-summary")).toHaveTextContent("Fees: 35.000 sats");
      expect(getFeeBreakdownRow("trade-first-trade-fee")).toHaveTextContent("20.000 sats");
      expect(
        screen.getByTestId(tradeSide === "Buy" ? "trade-grand-total" : "trade-net-proceeds"),
      ).toHaveTextContent(tradeSide === "Buy" ? "50.000 sats" : "-20.000 sats");
      const help = screen.getByRole("button", { name: "About the prepaid fee" });
      expect(help).toHaveAccessibleDescription(
        "An anti-spam fee. You pay it in advance, each trade uses a little of it, and it is topped up when it runs low. See the technical docs.",
      );
      await user.pointer({ keys: "[TouchA]", target: help });
      const link = screen.getByRole("link", { name: "technical docs" });
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute(
        "href",
        "https://bitcasterdoc.com/technical/architecture/trading-model/#participation-score",
      );
    },
  );

  it.each([null, 0, 1, 2])("shows only the payment due for %s sat", async (purchaseScore) => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        participationScore={{ chargeScore: 2, purchaseScore }}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    if (!purchaseScore) {
      expect(screen.queryByTestId("trade-first-trade-fee")).toBeNull();
      expect(screen.getByTestId("trade-grand-total")).toHaveTextContent("30.000 sats");
      return;
    }
    try {
      await act(() => i18n.changeLanguage("ja"));
      expect(getFeeBreakdownRow("trade-first-trade-fee")).toHaveTextContent(
        `${purchaseScore}.000 sats`,
      );
      fireEvent.click(screen.getByRole("button", { name: "前払い手数料について" }));
      expect(screen.getByRole("link", { name: "技術ドキュメント" })).toHaveAttribute(
        "href",
        "https://bitcasterdoc.com/ja/technical/architecture/trading-model/#participation-score",
      );
    } finally {
      await act(() => i18n.changeLanguage("en"));
    }
  });

  it("shows no Score lines when Score is off or its read failed", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        participationScore={null}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByTestId("trade-grand-total")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-first-trade-fee")).not.toBeInTheDocument();
    expect(screen.queryByText("Prepaid fee")).not.toBeInTheDocument();
  });

  it("does not show Score lines before the fee check is current", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeFeeFacts={null}
        participationScore={{ chargeScore: 2, purchaseScore: 20 }}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByTestId("trade-fees-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-first-trade-fee")).not.toBeInTheDocument();
  });

  it("offers the halted earlier sell's retry next to the refusal of a second sell", () => {
    const onRetry = vi.fn();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeSide="Sell"
        tradeSubmitStatus={{
          kind: "error",
          message: "An earlier sell in this market is still preparing its funds.",
          onRetry,
        }}
      />,
    );

    fireEvent.click(
      within(screen.getByTestId("trade-submit-status")).getByRole("button", { name: "Retry" }),
    );

    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows fee help only for a fee status", () => {
    const { rerender } = render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeSide="Buy"
        tradeSubmitStatus={{
          kind: "info",
          message: "The prepaid fee top-up was cancelled. No order was placed.",
          participationScoreHelp: true,
        }}
      />,
    );

    const status = screen.getByTestId("trade-submit-status");
    expect(
      within(status).getByRole("button", { name: "About the prepaid fee" }),
    ).toBeInTheDocument();

    rerender(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={readyPreview()}
        tradeSide="Buy"
        tradeSubmitStatus={{ kind: "error", message: "Order failed." }}
      />,
    );
    expect(
      within(screen.getByTestId("trade-submit-status")).queryByRole("button", {
        name: "About the prepaid fee",
      }),
    ).not.toBeInTheDocument();
  });

  it("uses a share input and shows the authoritative Buy quote and exact fees", () => {
    render(
      <TradingPanel
        market={makeMarket({ divisibility: 1_000_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={readyPreview({ priceDenominator: 1_000_000 })}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByText("Shares")).toBeInTheDocument();
    expect(screen.getByText("1 share = 1,000 sats if it wins")).toBeInTheDocument();
    expect(screen.getByTestId("trade-projected-final-price")).toHaveTextContent("0.0310%");
    expect(screen.getByTestId("trade-winning-payout")).toHaveTextContent("50,000.000 sats");
    expect(screen.queryByTestId("trade-average-execution-price")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-worst-price")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-current-latest-price")).not.toBeInTheDocument();
    expect(screen.getByText("Maximum trade payment")).toBeInTheDocument();
    expect(screen.getByTestId("trade-quote-payment")).toHaveTextContent("15.000 sats");
    expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent(/^15\.000 sats$/);
    expect(screen.getByTestId("trade-grand-total")).toHaveTextContent("30.000 sats");
    expect(screen.getByRole("button", { name: "Buy 50 YES shares" })).toBeInTheDocument();
    expect(screen.queryByText("Market Creator fee (1%)")).not.toBeInTheDocument();
    expect(screen.getByText("Mint fee")).toBeVisible();
    expect(screen.queryByText("Prepaid fee")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Gross settlement payout per filled share if this outcome wins"),
    ).not.toBeInTheDocument();
  });

  it.each([
    [1, "Buy 1 YES share"],
    [2, "Buy 2 YES shares"],
  ] as const)("localizes the confirmation share count for %s", (tradeAmount, buttonName) => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={tradeAmount}
        tradePreview={readyPreview()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: buttonName })).toBeInTheDocument();
  });

  it("turns buy submit into a top-up button when local funds are insufficient", () => {
    const onTopUpRequired = vi.fn();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
        onTopUpRequired={onTopUpRequired}
        tradeFeasibility={{
          canBack: false,
          reason: "funds",
        }}
      />,
    );

    const button = screen.getByTestId("trade-confirm");
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("Top up sats wallet");
    expect(button).not.toHaveAttribute("title");
    expect(screen.getByTestId("trade-feasibility-status")).toHaveTextContent("Insufficient funds");
    expect(screen.queryByRole("button", { name: "Top up sats wallet" })).toBe(button);
    expect(screen.queryByText(/VCS/i)).not.toBeInTheDocument();

    fireEvent.click(button);
    expect(onTopUpRequired).toHaveBeenCalledTimes(1);
  });

  it("disables sell submit and shows outcome-token wording when local tokens are insufficient", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts({
          sourcePreparationAsset: conditionalAsset,
          consolidationAsset: conditionalAsset,
          sourceMode: "conditional-keyset-swap",
        })}
        feeConsentCurrent
        tradeSide="Sell"
        onTradeConfirm={vi.fn()}
        tradeFeasibility={{
          canBack: false,
          reason: "outcome-tokens",
        }}
      />,
    );

    const button = screen.getByTestId("trade-confirm");
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "Insufficient outcome tokens");
    expect(screen.getByTestId("trade-feasibility-status")).toHaveTextContent(
      "Insufficient outcome tokens",
    );
    expect(screen.queryByRole("button", { name: /Top up/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/VCS/i)).not.toBeInTheDocument();
  });

  it("keeps Sell selectable while enabling only outcomes with canonical selectable shares", async () => {
    const user = userEvent.setup();
    renderSellPanel({
      tradeSide: "Buy",
      tradeSelection: { side: "no" },
      sellHoldings: sellHoldings({
        Yes: { selectableSubunits: 0 },
        No: { selectableSubunits: 2_000 },
      }),
    });

    await user.click(screen.getByTestId("trade-tab-sell"));

    expect(screen.getByTestId("trade-tab-sell")).toBeEnabled();
    expect(screen.getByTestId("trade-outcome-yes")).toBeDisabled();
    expect(screen.getByTestId("trade-outcome-yes-availability")).toHaveTextContent(
      "No selectable shares",
    );
    expect(screen.getByTestId("trade-outcome-no")).toBeEnabled();
    expect(screen.getByTestId("trade-outcome-no-availability")).toHaveTextContent(
      "You have 2 shares",
    );
    expect(screen.getByTestId("trade-outcome-no")).toHaveAttribute(
      "aria-describedby",
      "trade-outcome-no-availability",
    );
    expect(screen.getByText("You have 2 shares that can be sold.")).toBeInTheDocument();
    expect(screen.queryByText("Held: 2 shares")).not.toBeInTheDocument();
  });

  it("shows owned shares separately from the selectable Sell limit", () => {
    const onAmountChange = vi.fn();
    renderSellPanel({
      tradeSelection: { side: "yes" },
      tradeAmount: 2,
      sellHoldings: sellHoldings({
        Yes: { selectableSubunits: 1_000, reservedSubunits: 9_000 },
      }),
      onAmountChange,
    });

    expect(screen.getByTestId("trade-outcome-yes-availability")).toHaveTextContent(
      "You have 10 shares; 1 can be sold.",
    );
    expect(screen.getByText("Held: 10 shares")).toBeInTheDocument();
    expect(screen.getByTestId("sell-holding-status")).toHaveTextContent(
      "The selected amount exceeds the shares available to sell.",
    );
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();

    fireEvent.click(screen.getByTestId("trade-sell-percentage-100"));
    expect(onAmountChange).toHaveBeenCalledWith(1);
  });

  it("keeps all Sell choices disabled when the canonical holdings are zero", async () => {
    const user = userEvent.setup();
    renderSellPanel({
      tradeSide: "Buy",
      sellHoldings: sellHoldings({ Yes: { selectableSubunits: 0 }, No: { selectableSubunits: 0 } }),
    });

    await user.click(screen.getByTestId("trade-tab-sell"));

    expect(screen.getByTestId("trade-outcome-yes")).toBeDisabled();
    expect(screen.getByTestId("trade-outcome-no")).toBeDisabled();
    expect(screen.getByTestId("trade-tab-sell")).toBeEnabled();
  });

  it("excludes reserved shares from Sell availability", () => {
    renderSellPanel({
      sellHoldings: sellHoldings({ Yes: { selectableSubunits: 0, reservedSubunits: 3_000 } }),
    });

    expect(screen.getByTestId("trade-outcome-yes")).toBeDisabled();
    expect(screen.getByTestId("trade-outcome-yes-availability")).toHaveTextContent(
      "Available shares are reserved",
    );
    expect(screen.getByTestId("trade-outcome-no")).toBeDisabled();
  });

  it.each([
    [{ status: "loading" as const }, "Checking selectable shares..."],
    [{ status: "unavailable" as const }, "Wallet holdings are unavailable"],
  ])("keeps Sell choices disabled while holdings are %s", (state, expectedMessage) => {
    renderSellPanel({
      tradeSelection: { side: "yes" },
      tradeAmount: 1,
      tradePreview: readyPreview(),
      sellHoldings: state,
    });

    expect(screen.getByTestId("trade-outcome-yes")).toBeDisabled();
    expect(screen.getByTestId("trade-outcome-yes-availability")).toHaveTextContent(expectedMessage);
    expect(screen.getByTestId("sell-holding-status")).toHaveTextContent(expectedMessage);
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
  });

  it.each([
    [25, 1],
    [50, 3],
    [75, 5],
    [100, 7],
  ])("floors the Sell %s%% shortcut against selected whole shares", (percentage, expected) => {
    const onAmountChange = vi.fn();
    renderSellPanel({
      tradeSelection: { side: "yes" },
      sellHoldings: sellHoldings({
        Yes: { selectableSubunits: 7_999 },
        No: { selectableSubunits: 90_000 },
      }),
      onAmountChange,
    });

    fireEvent.click(screen.getByTestId(`trade-sell-percentage-${percentage}`));

    expect(onAmountChange).toHaveBeenCalledWith(expected);
  });

  it("disables a Sell percentage shortcut when flooring would select zero shares", () => {
    const onAmountChange = vi.fn();
    renderSellPanel({
      tradeSelection: { side: "yes" },
      sellHoldings: sellHoldings({ Yes: { selectableSubunits: 3_000 } }),
      onAmountChange,
    });

    expect(screen.getByTestId("trade-sell-percentage-25")).toBeDisabled();
    expect(screen.getByTestId("trade-sell-percentage-50")).toBeEnabled();
    fireEvent.click(screen.getByTestId("trade-sell-percentage-50"));
    expect(onAmountChange).toHaveBeenCalledWith(1);
  });

  it("uses the exact categorical complement collection for Sell No", () => {
    const categoricalMarket = {
      ...makeMarket(),
      type: "categorical" as const,
      outcomes: [
        { id: "outcome-0", label: "Alice", odds: null },
        { id: "outcome-1", label: "Bob", odds: null },
        { id: "outcome-2", label: "Carol", odds: null },
      ],
      outcomePriceHistories: {},
      outcomeOrderBooks: {},
    } as unknown as CategoricalMarketDetail;

    renderSellPanel({
      market: categoricalMarket,
      tradeSelection: { side: "no", outcomeId: "outcome-0" },
      tradeAmount: 2,
      tradePreview: readyPreview(),
      feeConsentCurrent: true,
      sellHoldings: sellHoldings({
        Alice: { selectableSubunits: 1_000 },
        "Bob|Carol": { selectableSubunits: 2_000 },
      }),
    });

    expect(screen.getByTestId("sell-holding-no-outcome-0")).toHaveTextContent("You have 2 shares");
    expect(screen.getByText("You have 2 shares that can be sold.")).toBeInTheDocument();
    expect(screen.queryByText("Held: 2 shares")).not.toBeInTheDocument();
    expect(screen.getByTestId("buy-no-Alice")).toHaveAttribute(
      "aria-describedby",
      "sell-holding-no-0",
    );
  });

  it("disables Sell confirmation when holdings are depleted after selection", () => {
    const props = {
      market: makeEmptyBookMarket(),
      tradeSelection: { side: "yes" as const },
      tradeAmount: 2,
      tradePreview: readyPreview(),
      feeConsentCurrent: true,
      tradeSide: "Sell" as const,
      onTradeConfirm: vi.fn(),
    };
    const { rerender } = renderSellPanel({
      ...props,
      sellHoldings: sellHoldings({ Yes: { selectableSubunits: 2_000 } }),
    });
    expect(screen.getByTestId("trade-confirm")).toBeEnabled();

    rerender(
      <TradingPanel {...props} sellHoldings={sellHoldings({ Yes: { selectableSubunits: 0 } })} />,
    );

    expect(screen.getByTestId("sell-holding-status")).toHaveTextContent("No selectable shares");
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
  });

  it("keeps submit enabled when local backing is sufficient", () => {
    const onTradeConfirm = vi.fn();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={onTradeConfirm}
        tradeFeasibility={{ canBack: true }}
      />,
    );

    const button = screen.getByTestId("trade-confirm");
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onTradeConfirm).toHaveBeenCalledTimes(1);
  });

  it("blocks confirmation when displayed wallet fee facts are not current", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={readyPreview({ quotePaymentSubunits: 150 })}
        tradeFeeFacts={feeFacts({
          settlementInputFeeSubunits: "100",
          sourcePreparationFeeSubunits: "200",
          consolidationFeeSubunits: "300",
        })}
        feeConsentCurrent={false}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByTestId("trade-quote-payment")).toHaveTextContent("0.150 sats");
    expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent(/^0\.600 sats$/);
    expect(screen.getByTestId("trade-fee-consent-required")).toBeInTheDocument();
    expect(screen.getByTestId("trade-fee-summary")).toHaveTextContent("0.600 sats");
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
  });

  it("formats a sat-denominated FOK preview with authoritative quote and fees", () => {
    render(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        tradePreview={readyPreview()}
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByText("Maximum trade payment")).toBeInTheDocument();
    expect(screen.getByTestId("trade-quote-payment")).toHaveTextContent("15.000 sats");
    expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent(/^15\.000 sats$/);
    expect(screen.getByTestId("trade-grand-total")).toHaveTextContent("30.000 sats");
    expect(screen.queryByText("Shares you receive if order fills")).not.toBeInTheDocument();
    expect(screen.queryByText("Market Creator fee (1%)")).not.toBeInTheDocument();
    expect(screen.getByText("Mint fee")).toBeVisible();
    expect(screen.queryByText("Prepaid fee")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Gross settlement payout per filled share if this outcome wins"),
    ).not.toBeInTheDocument();
  });

  it.each(["loading", "fees"] as const)(
    "retains an opened fee disclosure across %s refresh",
    async (transition) => {
      const user = userEvent.setup();
      const props = {
        market: makeMarket({
          baseAsset: "sat",
          baseUnit: "sats",
          divisibility: 1_000,
        }),
        tradeSelection: { side: "yes" as const },
        tradeAmount: 50,
        tradeFeeFacts: feeFacts(),
        feeConsentCurrent: true,
        tradeSide: "Buy" as const,
        tradePreview: readyPreview(),
        onTradeConfirm: vi.fn(),
      };
      const { rerender } = render(<TradingPanel {...props} />);
      await user.click(screen.getByTestId("trade-fee-summary"));
      expect(screen.getByTestId("trade-fee-breakdown")).toHaveAttribute("open");
      rerender(
        <TradingPanel
          {...props}
          tradePreview={transition === "loading" ? loadingPreview() : props.tradePreview}
          tradeFeeFacts={transition === "fees" ? null : props.tradeFeeFacts}
          feeConsentCurrent={false}
        />,
      );
      expect(screen.queryByTestId("trade-fee-breakdown")).not.toBeInTheDocument();
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      rerender(
        <TradingPanel {...props} tradeFeeFacts={feeFacts({ consolidationFeeSubunits: "7" })} />,
      );
      expect(screen.getByTestId("trade-fee-breakdown")).toHaveAttribute("open");
      expect(screen.getByTestId("trade-mint-fee")).toHaveTextContent("12.007 sats");
      await user.click(screen.getByTestId("trade-fee-summary"));
      rerender(<TradingPanel {...props} tradePreview={loadingPreview()} />);
      rerender(<TradingPanel {...props} />);
      expect(screen.getByTestId("trade-fee-breakdown")).not.toHaveAttribute("open");
      await user.click(screen.getByTestId("trade-fee-summary"));
      rerender(<TradingPanel {...props} tradeSelection={{ side: "no" }} />);
      expect(screen.getByTestId("trade-fee-breakdown")).not.toHaveAttribute("open");
    },
  );

  it("keeps disclosure preferences local to each panel and resets them for a new trade context", async () => {
    const user = userEvent.setup();
    const props = {
      market: makeMarket({
        baseAsset: "sat",
        baseUnit: "sats",
        divisibility: 1_000,
      }),
      tradeSelection: { side: "yes" as const },
      tradeAmount: 50,
      tradeSide: "Buy" as const,
      tradeFeeFacts: feeFacts(),
      feeConsentCurrent: true,
      tradePreview: readyPreview(),
    };
    const view = (changed: Partial<ComponentProps<typeof TradingPanel>> = {}) => (
      <>
        <section data-testid="first-panel">
          <TradingPanel {...props} {...changed} />
        </section>
        <section data-testid="second-panel">
          <TradingPanel {...props} />
        </section>
      </>
    );
    const { rerender } = render(view());
    const first = within(screen.getByTestId("first-panel"));
    const second = within(screen.getByTestId("second-panel"));
    for (const change of [
      { market: { ...props.market, id: "another-market" } },
      { tradeTab: "Sell" as const },
      {
        tradeSelection: { side: "yes" as const, outcomeId: "another-outcome" },
      },
    ]) {
      rerender(view());
      await user.click(first.getByTestId("trade-fee-summary"));
      expect(first.getByTestId("trade-fee-breakdown")).toHaveAttribute("open");
      expect(second.getByTestId("trade-fee-breakdown")).not.toHaveAttribute("open");
      rerender(view(change));
      expect(first.getByTestId("trade-fee-breakdown")).not.toHaveAttribute("open");
    }
  });

  it("formats exact msat quote and fee facts as display sats", () => {
    render(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradeFeeFacts={feeFacts({
          settlementInputFeeSubunits: "1",
          sourcePreparationFeeSubunits: "2",
          consolidationFeeSubunits: "3",
        })}
        feeConsentCurrent
        tradeSide="Buy"
        tradePreview={readyPreview({
          quotePaymentSubunits: 100,
          averagePrice: 100,
          worstPrice: 100,
          currentLatestTradePrice: 100,
          projectedFinalPrice: 100,
        })}
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByText("1 share = 1 sats if it wins")).toBeInTheDocument();
    expect(screen.getByTestId("trade-quote-payment")).toHaveTextContent("0.100 sats");
    expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent(/^0\.006 sats$/);
    expect(screen.getByTestId("trade-grand-total")).toHaveTextContent("0.106 sats");
  });

  it("uses market divisibility when displaying one-share face value", () => {
    render(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradePreview={null}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByText("1 share = 1 sats if it wins")).toBeInTheDocument();
  });

  it("shows loading state while the authoritative preview is pending", () => {
    render(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={loadingPreview()}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByTestId("fok-preview-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("trade-quote-payment")).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
  });

  it("offers a manual preview retry and gates confirmation until the refreshed preview is ready", () => {
    const refresh = vi.fn();
    const failedPreview = errorPreview(17);
    failedPreview.refresh = refresh;
    const { rerender } = render(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={failedPreview}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByTestId("fok-preview-error")).toHaveTextContent(
      "The price could not be checked. Wait a moment and try again.",
    );
    expect(screen.getByTestId("fok-preview-error")).toHaveTextContent("Try again in 17 seconds.");
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();

    fireEvent.click(screen.getByTestId("fok-preview-retry"));
    expect(refresh).toHaveBeenCalledTimes(1);

    const oneSecondPreview = errorPreview(1);
    rerender(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={oneSecondPreview}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );
    expect(screen.getByTestId("fok-preview-error")).toHaveTextContent("Try again in 1 second.");

    rerender(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={loadingPreview()}
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );
    expect(screen.getByTestId("fok-preview-loading")).toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();

    rerender(
      <TradingPanel
        market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );
    expect(screen.getByTestId("fok-preview-ready")).toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeEnabled();
  });

  it("shows a nonfillable preview without zero-valued execution estimates", () => {
    const { rerender } = render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={nonfillablePreview()}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByTestId("fok-preview-nonfillable")).toBeInTheDocument();
    expect(screen.getByTestId("fok-preview-subsidy")).toHaveTextContent(
      "Adding liquidity may help. It is non-refundable.",
    );
    expect(screen.queryByTestId("fok-preview-ready")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trade-quote-payment")).not.toBeInTheDocument();
    expect(screen.queryByText(/0\.000 sats/)).not.toBeInTheDocument();
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    // The preview box states the refusal; the disabled button keeps its action label.
    expect(screen.getByTestId("trade-confirm")).toHaveTextContent("Buy 50 YES shares");
    expect(screen.getByTestId("trade-confirm")).not.toHaveTextContent("cannot be filled");

    rerender(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={nonfillablePreview("insufficient_liquidity", false)}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
  });

  it.each([
    ["matching snapshot", "preview-revision", true],
    ["different snapshot", "older-revision", false],
  ] as const)(
    "explains a price-limit refusal and displays only matching book facts (%s)",
    (_case, capacityRevision, showFacts) => {
      render(
        <TradingPanel
          market={makeMarket()}
          tradeSelection={{ side: "yes" }}
          tradeAmount={5}
          tradePreview={nonfillablePreview("price_limit", true)}
          tradeCapacityPreview={readyCapacityPreview({
            referencePrice: 500,
            effectiveLimitPrice: 700,
            previewRevision: capacityRevision,
          })}
          tradeFeeFacts={feeFacts()}
          feeConsentCurrent
          tradeSide="Buy"
          onTradeConfirm={vi.fn()}
        />,
      );

      expect(screen.getByTestId("fok-preview-nonfillable")).toHaveTextContent(
        "This purchase would exceed your maximum price. Try fewer shares or review your price protection.",
      );
      expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();

      const details = screen.queryByTestId("fok-preview-price-limit-details");
      if (!showFacts) {
        expect(details).not.toBeInTheDocument();
        return;
      }

      expect(details).toHaveTextContent("Current best executable price: 50.0%");
      expect(details).toHaveTextContent("Maximum buy price: 70.0%");
    },
  );

  it.each([
    [
      "Buy",
      "There aren't enough sell orders for this purchase. Try fewer shares or wait for more liquidity.",
    ],
    [
      "Sell",
      "There aren't enough buy orders for this sale. Try fewer shares or wait for more liquidity.",
    ],
  ] as const)("gives an actionable %s liquidity refusal", (tradeSide, message) => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={nonfillablePreview("insufficient_liquidity", false)}
        tradeSide={tradeSide}
      />,
    );

    expect(screen.getByTestId("fok-preview-nonfillable")).toHaveTextContent(message);
    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
  });

  it.each([
    ["Buy", "preview-revision", 1, true],
    ["Sell", "preview-revision", 1, true],
    ["Buy", "older-revision", 1, false],
    ["Buy", "preview-revision", 50, false],
  ] as const)(
    "shows a %s minimum hint only from a matching larger capacity (%s, %i shares)",
    (tradeSide, capacityRevision, tradeAmount, belowMinimum) => {
      render(
        <TradingPanel
          market={makeMarket({ baseAsset: "sat", baseUnit: "sats", divisibility: 1_000 })}
          tradeSelection={{ side: "yes" }}
          tradeAmount={tradeAmount}
          tradePreview={nonfillablePreview("insufficient_liquidity", true)}
          tradeCapacityPreview={readyCapacityPreview({
            maxFaceAmountSubunits: 9_000,
            effectiveLimitPrice: tradeSide === "Buy" ? 999 : 1,
            previewRevision: capacityRevision,
          })}
          tradeSide={tradeSide}
        />,
      );

      const refusal = screen.getByTestId("fok-preview-nonfillable");
      expect(screen.getByTestId("trade-confirm")).toBeDisabled();
      expect(screen.getByTestId("fok-preview-response-retry")).toBeInTheDocument();
      if (belowMinimum) {
        expect(refusal).toHaveTextContent(
          "This order may be below a maker’s minimum. Try more shares.",
        );
        expect(refusal).not.toHaveTextContent(/\d/);
        expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
      } else {
        expect(refusal).not.toHaveTextContent(/minimum|possible fill/i);
        expect(refusal).toHaveTextContent(/There aren't enough (sell|buy) orders/);
        expect(screen.getByTestId("fok-preview-subsidy")).toBeInTheDocument();
      }
    },
  );

  it("gives a Sell price-limit refusal in minimum-price terms", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={5}
        tradePreview={nonfillablePreview("price_limit", true)}
        tradeSide="Sell"
      />,
    );

    expect(screen.getByTestId("fok-preview-nonfillable")).toHaveTextContent(
      "This sale would go below your minimum price. Try fewer shares or review your price protection.",
    );
    expect(screen.queryByTestId("fok-preview-subsidy")).not.toBeInTheDocument();
  });

  it.each([
    ["request_too_large", "This order size exceeds the supported preview limit. Try fewer shares."],
    ["market_unavailable", "This market is not available for trading."],
    ["temporarily_unavailable", "The price could not be checked. Wait a moment and try again."],
  ] as const)("explains the %s refusal distinctly", (reason, message) => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={nonfillablePreview(reason, false)}
        tradeSide="Buy"
      />,
    );

    expect(screen.getByTestId("fok-preview-nonfillable")).toHaveTextContent(message);
  });

  it.each([
    "insufficient_liquidity",
    "price_limit",
    "request_too_large",
    "market_unavailable",
    "temporarily_unavailable",
  ] as const)("offers explicit refresh for a ready %s response", (reason) => {
    const refresh = vi.fn();
    const preview = nonfillablePreview(reason, false);
    preview.refresh = refresh;
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={preview}
        tradeSide="Buy"
      />,
    );

    fireEvent.click(screen.getByTestId("fok-preview-response-retry"));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("complements the projected probability for categorical No B", () => {
    const categoricalMarket = {
      ...makeMarket(),
      type: "categorical" as const,
      outcomes: [
        { id: "outcome-a", label: "A", odds: null },
        { id: "outcome-b", label: "B", odds: null },
      ],
      outcomePriceHistories: {},
      outcomeOrderBooks: {},
    } as unknown as CategoricalMarketDetail;

    render(
      <TradingPanel
        market={categoricalMarket}
        tradeSelection={{ side: "no", outcomeId: "outcome-b" }}
        tradeAmount={50}
        tradePreview={readyPreview({
          quotePaymentSubunits: 23_500,
          averagePrice: 470,
          worstPrice: 480,
          currentLatestTradePrice: 400,
          projectedFinalPrice: 450,
          priceDenominator: 1_000,
        })}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
      />,
    );

    expect(screen.getByTestId("trade-projected-final-price")).toHaveTextContent("55.0%");
    expect(screen.getByTestId("trade-quote-payment")).toHaveTextContent("23.500 sats");
  });

  it("omits the confirmed-price row from the trade summary", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={readyPreview({ currentLatestTradePrice: null })}
        tradeFeeFacts={feeFacts()}
        feeConsentCurrent
        tradeSide="Buy"
        onTradeConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("trade-current-latest-price")).not.toBeInTheDocument();
  });

  it.each([
    {
      name: "conditional preparation",
      sourceAsset: conditionalAsset,
      consolidationAsset: conditionalAsset,
      sourceMode: "conditional-keyset-swap" as const,
      expectedNet: "-0.050 sats",
      cash: "0.100 sats",
      shares: "6 conditional shares (YES)",
    },
    {
      name: "cash preparation and conditional consolidation",
      sourceAsset: regularAsset,
      consolidationAsset: conditionalAsset,
      sourceMode: "mixed-source-ctf-convert" as const,
      expectedNet: "-5.050 sats",
      cash: "5.100 sats",
      shares: "1 conditional shares (YES)",
    },
    {
      name: "cash preparation and consolidation",
      sourceAsset: regularAsset,
      consolidationAsset: regularAsset,
      sourceMode: "mixed-source-ctf-convert" as const,
      expectedNet: "-6.050 sats",
      cash: "6.100 sats",
      shares: undefined,
    },
  ])("shows Sell net cash after $name without treating conditional fees as cash", (scenario) => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={50}
        tradePreview={readyPreview({ quotePaymentSubunits: 50 })}
        tradeFeeFacts={feeFacts({
          settlementInputFeeSubunits: "100",
          sourcePreparationFeeSubunits: "5000",
          consolidationFeeSubunits: "1000",
          sourcePreparationAsset: scenario.sourceAsset,
          consolidationAsset: scenario.consolidationAsset,
          sourceMode: scenario.sourceMode,
        })}
        feeConsentCurrent
        tradeSide="Sell"
        onTradeConfirm={vi.fn()}
      />,
    );

    expect(screen.getByText("Minimum trade proceeds")).toBeInTheDocument();
    expect(screen.getByTestId("trade-quote-payment")).toHaveTextContent("0.050 sats");
    expect(screen.getByTestId("trade-net-proceeds")).toHaveTextContent(scenario.expectedNet);
    expect(screen.queryByTestId("trade-winning-payout")).not.toBeInTheDocument();
    expect(getFeeBreakdownRow("trade-mint-fee")).toHaveTextContent(scenario.cash);
    expect(screen.queryByTestId("trade-mint-fee-YES")?.textContent).toBe(scenario.shares);
  });

  it("keeps the share input as an integer of at least one on blur", async () => {
    const onAmountChange = vi.fn();
    const user = userEvent.setup();

    render(<StatefulAmountTradingPanel initialTradeAmount={1} onAmountChange={onAmountChange} />);

    const amountInput = screen.getByTestId("trade-amount-input") as HTMLInputElement;
    await user.clear(amountInput);
    await user.type(amountInput, "50.8");

    expect(amountInput).toHaveValue(50.8);

    fireEvent.blur(amountInput);

    expect(onAmountChange).toHaveBeenCalledWith(51);
    expect(amountInput).toHaveValue(51);
  });

  it("enables confirmation as soon as a valid share amount is typed", async () => {
    const user = userEvent.setup();

    render(<StatefulAmountTradingPanel initialTradeAmount={0} />);

    const confirm = screen.getByTestId("trade-confirm");
    expect(confirm).toBeDisabled();

    await user.type(screen.getByTestId("trade-amount-input"), "1");

    expect(confirm).toBeEnabled();
  });

  it("does not overwrite an in-progress share amount edit when live props refresh", async () => {
    const user = userEvent.setup();

    const { rerender } = render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    const amountInput = screen.getByTestId("trade-amount-input") as HTMLInputElement;
    await user.click(amountInput);
    await user.clear(amountInput);
    await user.type(amountInput, "123");

    rerender(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={9}
        tradePreview={null}
        tradeSide="Buy"
      />,
    );

    expect(amountInput).toHaveValue(123);
  });

  it("allows the share amount to be cleared and restores zero on empty blur", async () => {
    const onAmountChange = vi.fn();
    const user = userEvent.setup();

    render(<StatefulAmountTradingPanel initialTradeAmount={2} onAmountChange={onAmountChange} />);

    const amountInput = screen.getByTestId("trade-amount-input") as HTMLInputElement;
    await user.clear(amountInput);

    expect(amountInput).toHaveValue(null);
    expect(onAmountChange).toHaveBeenCalledWith(0);

    fireEvent.blur(amountInput);

    expect(onAmountChange).toHaveBeenCalledWith(0);
    expect(amountInput).toHaveValue(null);
  });

  it("keeps an order error visible across input changes until explicit dismissal", async () => {
    const dismiss = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={2}
        tradePreview={null}
        tradeSide="Buy"
        tradeSubmitStatus={{ kind: "error", message: "Mint is unavailable." }}
        onTradeSubmitStatusDismiss={dismiss}
      />,
    );

    rerender(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={3}
        tradePreview={null}
        tradeSide="Buy"
        tradeSubmitStatus={{ kind: "error", message: "Mint is unavailable." }}
        onTradeSubmitStatusDismiss={dismiss}
      />,
    );

    expect(screen.getByTestId("trade-submit-status")).toHaveTextContent("Mint is unavailable.");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it.each([
    { divisibility: 1_000, worstPrice: 300, expected: "1.000 sats" },
    { divisibility: 1_000_000, worstPrice: 301_000, expected: "1,000.000 sats" },
  ] as const)(
    "uses registered winning face value and retains hidden accepted bound for D=$divisibility",
    ({ divisibility, worstPrice, expected }) => {
      render(
        <TradingPanel
          market={makeMarket({ divisibility })}
          tradeSelection={{ side: "yes" }}
          tradeAmount={1}
          tradePreview={readyPreview({ priceDenominator: divisibility, worstPrice })}
          tradeSide="Buy"
        />,
      );
      expect(screen.getByTestId("trade-winning-payout")).toHaveTextContent(expected);
      expect(screen.getByTestId("fok-preview-ready")).toHaveAttribute(
        "data-worst-price-numerator",
        String(worstPrice),
      );
    },
  );
  it("keeps exact fee totals visible while the accessible breakdown starts collapsed", async () => {
    const user = userEvent.setup();
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradePreview={readyPreview()}
        tradeFeeFacts={feeFacts({
          settlementInputFeeSubunits: "1",
          sourcePreparationFeeSubunits: "2",
          consolidationFeeSubunits: "3",
        })}
        feeConsentCurrent
        tradeSide="Buy"
      />,
    );
    const disclosure = screen.getByTestId("trade-fee-breakdown");
    expect(disclosure).not.toHaveAttribute("open");
    expect(screen.getByTestId("trade-fee-summary")).toHaveTextContent("Fees: 0.006 sats");
    expect(screen.getByTestId("trade-mint-fee")).not.toBeVisible();
    expect(screen.getByTestId("trade-grand-total")).toBeVisible();
    await user.click(screen.getByTestId("trade-fee-summary"));
    expect(disclosure).toHaveAttribute("open");
    expect(screen.getByTestId("trade-mint-fee")).toBeVisible();
    await user.click(screen.getByTestId("trade-fee-summary"));
    expect(disclosure).not.toHaveAttribute("open");
  });

  it("keeps conditional asset totals separate and excludes source fees from Buy cash and delivered payout", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "no" }}
        tradeAmount={2}
        tradePreview={readyPreview({ quotePaymentSubunits: 1001 })}
        feeConsentCurrent
        tradeSide="Buy"
        tradeFeeFacts={feeFacts({
          settlementInputFeeSubunits: "1",
          sourcePreparationFeeSubunits: "2001",
          consolidationFeeSubunits: "3002",
          sourcePreparationAsset: conditionalAsset,
          consolidationAsset: { ...conditionalAsset, outcomeCollection: "NO" },
          sourceMode: "conditional-keyset-swap",
        })}
      />,
    );
    expect(screen.getByTestId("trade-fee-summary")).toHaveTextContent(
      "0.001 sats; 2.001 conditional shares (YES); 3.002 conditional shares (NO)",
    );
    expect(screen.getByTestId("trade-grand-total")).toHaveTextContent("1.002 sats");
    expect(screen.getByTestId("trade-winning-payout")).toHaveTextContent("2.000 sats");
  });

  it("keeps a failed attempt's reviewed preparation fees available without making a stale quote spendable", () => {
    render(
      <TradingPanel
        market={makeMarket()}
        tradeSelection={{ side: "yes" }}
        tradeAmount={1}
        tradePreview={nonfillablePreview("insufficient_liquidity", false)}
        tradeSide="Buy"
        tradeSubmitStatus={{ kind: "error", message: "Order refused." }}
        attemptedTradeFeeFacts={feeFacts()}
        feeConsentCurrent={false}
      />,
    );
    expect(screen.getByTestId("trade-attempt-fees")).toHaveTextContent(
      "Mint fees can apply even without a trade.",
    );
    expect(screen.getByTestId("trade-attempt-fee-summary")).toHaveTextContent("15.000 sats");
    expect(getFeeBreakdownRow("trade-attempt-mint-fee")).toHaveTextContent("15.000 sats");
    expect(screen.getByTestId("trade-confirm")).toBeDisabled();
    expect(screen.queryByTestId("trade-winning-payout")).not.toBeInTheDocument();
  });

  it.each([Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 0.5])(
    "does not throw for invalid input %s with an old supplied preview",
    (amount) => {
      render(
        <TradingPanel
          market={makeMarket()}
          tradeSelection={{ side: "yes" }}
          tradeAmount={amount}
          tradePreview={readyPreview()}
          tradeSide="Buy"
        />,
      );
      if (!Number.isSafeInteger(amount * 1000))
        expect(screen.queryByTestId("trade-winning-payout")).not.toBeInTheDocument();
    },
  );
});
