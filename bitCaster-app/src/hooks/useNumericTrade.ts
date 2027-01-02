import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { NumericOutcome } from "@bitcaster/client-sdk/ctfNumericCondition";
import { NUMERIC_MARKET_DIVISIBILITY } from "@bitcaster/client-sdk/marketUnits";
import { ParticipationScoreConsentChangedError } from "@bitcaster/client-sdk/participationScore";
import {
  NUMERIC_PRICE_TOLERANCE_SUBUNITS,
  numericPriceLimit,
} from "@bitcaster/client-sdk/tradeTicket";
import { rememberMarketTitle } from "@/hooks/useMarketTitles";
import { useMarketTradeRecovery, type SubmittedTradeOrder } from "@/hooks/useMarketTradeRecovery";
import type { useNumericMarket } from "@/hooks/useNumericMarket";
import { useFokPreviewRequest } from "@/hooks/useFokPreviewRequest";
import {
  useParticipationScoreBalance,
  useSellHoldings,
  useSettledOrderNotice,
  useTradeAccount,
} from "@/hooks/useTradeWallet";
import {
  activeBrowserWalletScopeId,
  browserWalletIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import { BrowserCtfRangeOrderError } from "@/lib/browserCtfRangeOrderCoordinator";
import {
  previewBrowserCtfRangeOrderScore,
  type BrowserCtfRangeOrderScorePreview,
  type previewBrowserNumericOrder,
} from "@/lib/browserCtfRangeOrderSubmission";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostr";
import { NO_NOSTR_SIGNER_ERROR } from "@/lib/nostrSignerError";
import { addOrderAcceptedNotification } from "@/lib/orderNotifications";
import {
  evaluateTradeCost,
  orderFailureNotice,
  settledOrderNotice,
  tradeCostView,
  type OrderFailureNotice,
  type TradeCost,
} from "@/lib/tradeOrder";
import { accountReady, useLoginDialogStore } from "@/stores/loginDialog";
import { useNotificationsStore } from "@/stores/notifications";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { takeTradeRetryRequest, useTradeRetryRequest } from "@/stores/tradeRetryRequest";
import { useWalletStore } from "@/stores/wallet";
import type { MarketDetailProps, TradeSide } from "@/types/market-detail";

type Verified = ReturnType<typeof useNumericMarket>;
type Quote = Awaited<ReturnType<typeof previewBrowserNumericOrder>>;
type QuoteFacts = Quote["preview"]["numeric"];
type QuoteRequest = { outcome: NumericOutcome; side: TradeSide; face: number };
type Tick = NonNullable<Verified["live"]>["tick"];
type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The last price of an order comes in a moment. After this time the form offers a Stop. */
const SLOW_QUOTE_MS = 2_000;

function tickPrice(tick: Tick, outcome: NumericOutcome, side: TradeSide) {
  if (!tick) return null;
  if (outcome === "HI") return side === "Buy" ? tick.hiBuy : tick.hiSell;
  return side === "Buy" ? tick.loBuy : tick.loSell;
}

/** A purchase states sats, so its largest order is in sats too. */
function refusalText(facts: QuoteFacts, t: Translate, buyPriceMsat?: number | null): string | null {
  switch (facts.refusal) {
    case null:
      return null;
    case "numeric-position-limit":
    case "numeric-flow-limit": {
      const count = Math.floor((facts.maxFaceAmountSubunits ?? 0) / NUMERIC_MARKET_DIVISIBILITY);
      // The sats that the form turns into this count of shares.
      if (count > 0 && buyPriceMsat)
        return t("trade.numericRefusal.largestSpend", {
          amount: Math.ceil(
            (count * numericPriceLimit("Buy", buyPriceMsat)) / 1_000,
          ).toLocaleString(),
        });
      if (count > 0)
        return t("trade.numericRefusal.largest", { count, formattedCount: count.toLocaleString() });
      return t(`trade.numericRefusal.${facts.refusal === "numeric-flow-limit" ? "busy" : "full"}`);
    }
    case "numeric-near-bound":
      return t("trade.numericRefusal.nearBound");
    case "numeric-market-ended":
      return t("trade.numericRefusal.ended");
    case "order-price-unavailable":
      return t("trade.numericRefusal.noPrice");
  }
}

/** The order form of one numeric market: its quote, its cost, and its submission. */
export function useNumericTrade({
  conditionId,
  title,
  verified: { market, preview, live, failed, retry },
  mintUrl,
  initialOutcome = null,
}: {
  conditionId: string;
  title: string;
  verified: Verified;
  mintUrl: string;
  /** The side that the form of another market of the asset had. */
  initialOutcome?: NumericOutcome | null;
}) {
  const { t } = useTranslation();
  const account = useTradeAccount();
  const openLogin = useLoginDialogStore((s) => s.openLogin);
  const addPendingTrade = usePendingTradesStore((s) => s.add);
  const mnemonic = useWalletStore((s) => s.mnemonic);
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
    getNostrSignerRevision,
  );

  const [outcome, setOutcome] = useState<NumericOutcome | null>(initialOutcome);
  const [side, setSide] = useState<TradeSide>("Buy");
  const [shares, setShares] = useState(0);
  const [notice, setNotice] = useState<
    (OrderFailureNotice & { settling?: SubmittedTradeOrder }) | null
  >(null);
  const draftKey = `${outcome} ${side} ${shares}`;
  const draft = useRef(draftKey);
  draft.current = draftKey;
  const [submitted, setSubmitted] = useState<SubmittedTradeOrder | null>(null);
  const [acceptedOrderId, setAcceptedOrderId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [quoteRefreshWait, setQuoteRefreshWait] = useState<
    "quoting" | "waiting" | "stopping" | null
  >(null);
  // An order can stop while it waits for a price. A request on its way ends without the form.
  const stoppable = useRef<AbortController>(null);
  const dropped = useRef(false);
  const drop = useCallback(() => {
    dropped.current = true;
    stoppable.current?.abort();
  }, []);
  useEffect(() => drop, [drop]);
  // A new value reads the fees and the Participation Score again.
  const [attempt, setAttempt] = useState(0);
  const [topUp, setTopUp] = useState<{ deficit: number } | null>(null);

  const recovery = useMarketTradeRecovery({
    mnemonic,
    conditionId,
    signerRevision,
    submittedOrder: submitted,
  });
  const { sellHoldings, inventoryWake } = useSellHoldings(conditionId, conditionId);

  // The accepted limit covers a small move of the price. A larger move needs a new quote.
  const price = outcome && tickPrice(live?.tick, outcome, side);
  const [quoted, setQuoted] = useState<{
    round: number;
    response: Quote | null;
    price: typeof price;
  }>({ round: 0, response: null, price: null });

  const priced = live?.tick === undefined || live.tick?.index != null;
  const request =
    priced && preview !== null && outcome !== null && shares > 0 && !submitting
      ? { outcome, side, face: shares * NUMERIC_MARKET_DIVISIBILITY }
      : null;
  const quote = useFokPreviewRequest<QuoteRequest, Quote>({
    request,
    requestKey: request && JSON.stringify(request),
    cooldownConditionId: conditionId,
    invalidationKey: JSON.stringify([quoted.round, recovery.invalidationKey]),
    debounceMs: 200,
    snapshotRequest: useCallback((value) => ({ ...value }), []),
    preview: useCallback(
      ({ outcome, side, face }, signal) => {
        if (preview === null) throw new Error("The numeric market is not ready.");
        return preview(outcome, side, face, undefined, signal);
      },
      [preview],
    ),
  });
  if (quote.response !== null) {
    if (quote.response !== quoted.response)
      setQuoted({ ...quoted, response: quote.response, price });
    else if (
      price !== quoted.price &&
      (price === null ||
        quoted.price === null ||
        Math.abs(price - quoted.price) > NUMERIC_PRICE_TOLERANCE_SUBUNITS)
    )
      setQuoted({ ...quoted, round: quoted.round + 1 });
  }
  const ticket = quote.response?.ticket ?? null;

  const scopeId = activeBrowserWalletScopeId();
  const [cost, setCost] = useState<
    | (TradeCost & {
        key: string;
        wake: typeof inventoryWake;
        scorePreview?: BrowserCtfRangeOrderScorePreview | null;
      })
    | null
  >(null);
  const costKey =
    ticket !== null && account.walletReady
      ? JSON.stringify([ticket, scopeId, mintUrl, recovery.invalidationKey, attempt])
      : null;
  useEffect(() => {
    if (costKey === null || ticket === null || !market) return;
    let cancelled = false;
    void (async () => {
      const order = { market, ticket, mintUrl };
      const result = await evaluateTradeCost(order, ticket.request.side);
      if (cancelled) return;
      setCost({ key: costKey, wake: inventoryWake, ...result });
      if (result.feeFacts === null) return;
      const scorePreview = await previewBrowserCtfRangeOrderScore(order).catch(() => null);
      if (!cancelled) setCost({ key: costKey, wake: inventoryWake, ...result, scorePreview });
    })();
    return () => {
      cancelled = true;
    };
  }, [costKey, inventoryWake, market, mintUrl, ticket]);

  const score = useParticipationScoreBalance(
    account.walletReady && outcome !== null && shares > 0,
    attempt,
  );
  const currentCost = cost?.key === costKey && cost?.wake === inventoryWake ? cost : null;
  const costView = tradeCostView({
    ticket,
    divisibility: NUMERIC_MARKET_DIVISIBILITY,
    feeFacts: currentCost?.feeFacts ?? null,
    scorePreview: currentCost?.scorePreview,
    score,
    balanceMsat: currentCost?.balanceMsat ?? null,
  });

  useSettledOrderNotice(
    notice?.settling ?? null,
    t,
    useCallback(
      (order, settled) => setNotice((current) => (current?.settling === order ? settled : current)),
      [],
    ),
  );

  const submit = async () => {
    if (!accountReady()) return openLogin();
    const place = quote.response?.place;
    const feeFacts = currentCost?.feeFacts;
    if (!place || !ticket || !feeFacts || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setNotice(null);
    const clientOrderId = crypto.randomUUID();
    const controller = new AbortController();
    stoppable.current = controller;
    dropped.current = false;
    // The last price before the order has no time limit. A slow answer shows the Stop.
    const slowQuote = setTimeout(() => setQuoteRefreshWait("quoting"), SLOW_QUOTE_MS);
    const walletId = browserWalletIdFromMnemonic(mnemonic);
    try {
      if (walletId === null) throw new Error("The active wallet is unavailable.");
      rememberMarketTitle(ticket.marketId, title);
      const { preview: last, order } = await place({
        clientOrderId,
        mintUrl,
        mnemonic,
        consentedFeeFacts: feeFacts,
        reviewedPurchaseScore: costView.scoreCost?.purchaseScore ?? 0,
        signal: controller.signal,
        onQuoted: () => {
          clearTimeout(slowQuote);
          stoppable.current = null;
          setQuoteRefreshWait(null);
        },
        onQuotesRefreshing: () => {
          // Nobody can stop the order after the user left the page or closed the form.
          if (dropped.current) return controller.abort();
          stoppable.current = controller;
          setQuoteRefreshWait("waiting");
        },
      });
      if (order === null) {
        const message =
          refusalText(last.numeric, t, side === "Buy" ? price : null) ??
          t("trade.numericRefusal.moved");
        setNotice({ kind: "info", message });
        return;
      }
      addPendingTrade({
        orderId: order.orderId,
        walletId,
        marketId: ticket.marketId,
        marketTitle: title,
        clientOrderId,
        baseAsset: "sat",
        divisibility: NUMERIC_MARKET_DIVISIBILITY,
        side: ticket.request.side,
        tokenSide: ticket.request.tokenSide,
        priceSubunits: ticket.request.price,
        amountSubunits: ticket.request.amountSubunits,
        submittedAt: Date.now(),
      });
      if (browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic) !== walletId) return;
      const accepted = { orderId: order.orderId, walletId, marketId: ticket.marketId };
      setSubmitted(accepted);
      addOrderAcceptedNotification({
        add: useNotificationsStore.getState().add,
        orderId: order.orderId,
        marketId: ticket.marketId,
        marketTitle: title,
        divisibility: NUMERIC_MARKET_DIVISIBILITY,
        requestedAmountSubunits: ticket.request.amountSubunits,
      });
      const ended = settledOrderNotice(order.status, t);
      // The user can write the next order during the submission.
      if (draft.current === draftKey) {
        setShares(0);
        // An order that settles or is complete needs no form. One that ended without a trade
        // keeps the form for the next attempt, and so does a newer draft.
        if (ended === null || ended.kind === "success") setAcceptedOrderId(order.orderId);
      }
      // The settled status replaces this notice after the mint commit or a settlement failure.
      setNotice(ended ?? { kind: "info", message: t("trade.orderSettling"), settling: accepted });
    } catch (error) {
      // The user stopped the order, and the engine refused nothing.
      if (
        error instanceof BrowserCtfRangeOrderError
          ? error.stopCause === "user-cancelled"
          : controller.signal.aborted
      )
        return;
      if (error instanceof ParticipationScoreConsentChangedError)
        setNotice({ kind: "info", message: t("trade.scoreConsentChanged") });
      else if (error instanceof Error && error.message.includes(NO_NOSTR_SIGNER_ERROR)) openLogin();
      else setNotice(orderFailureNotice(error, t));
    } finally {
      clearTimeout(slowQuote);
      stoppable.current = null;
      setQuoteRefreshWait(null);
      submittingRef.current = false;
      setSubmitting(false);
      setAttempt((current) => current + 1);
    }
  };

  // The panel names this amount the most that a Buy pays or the least that a Sell gets.
  const tradePreview = useMemo(() => {
    const response = quote.response?.preview ?? null;
    const bound =
      ticket?.request.maxQuotePaymentSubunits ?? ticket?.request.minQuotePaymentSubunits;
    return {
      ...quote,
      response: response && { ...response, quotePaymentSubunits: bound ?? null },
      // Without the terms of the market, no quote can start.
      ...(failed && !market && { status: "error" as const, refresh: retry }),
    };
  }, [failed, market, quote, retry, ticket]);

  // A Retry from a failure notice opens this form with the same order.
  const retryRequest = useTradeRetryRequest((s) => s.request);
  const [tabRequest, setTabRequest] = useState<{ readonly side: TradeSide } | null>(null);
  useEffect(() => {
    if (retryRequest?.conditionId !== conditionId || submitting) return;
    takeTradeRetryRequest(retryRequest);
    setNotice(null);
    // A Retry names the route of its order. A Sell of My page names the held token.
    const hi =
      "heldOutcomeSetId" in retryRequest
        ? retryRequest.heldOutcomeSetId === "HI"
        : retryRequest.orderRouteId.endsWith("-HI");
    setOutcome(hi ? "HI" : "LO");
    setSide(retryRequest.side);
    setShares(retryRequest.amountSubunits / NUMERIC_MARKET_DIVISIBILITY);
    setTabRequest({ side: retryRequest.side });
  }, [conditionId, retryRequest, submitting]);

  const change = () => setNotice((current) => (current?.settling ? current : null));
  const view = {
    tradeSelection: outcome && { side: outcome === "HI" ? "hi" : "lo" },
    tradeAmount: shares,
    tradeSide: side,
    tradeTabRequest: tabRequest,
    onTradeTabRequestApplied: () => setTabRequest(null),
    tradePreview,
    tradeRefusal:
      quote.response &&
      refusalText(quote.response.preview.numeric, t, side === "Buy" ? price : null),
    tradeFeeFacts: currentCost?.feeFacts ?? null,
    participationScore: costView.scoreCost,
    feeConsentCurrent: costView.consentCurrent,
    tradeFeasibility: currentCost && costView.feasibility(currentCost.refusal),
    tradeRecovery: recovery,
    suppressFundingHint: submitting || recovery.suppressFundingHint,
    sellHoldings,
    tradeSubmitStatus: notice,
    isTradeSubmitting: submitting,
    acceptedOrderId,
    quoteRefreshWait,
    onCancelQuoteRefresh: () => {
      setQuoteRefreshWait("stopping");
      stoppable.current?.abort();
    },
    ...account,
    onTradeSelect: (selection) => {
      change();
      setOutcome(selection.side === "hi" ? "HI" : "LO");
    },
    onTradeClear: () => {
      drop();
      change();
      setOutcome(null);
      setShares(0);
    },
    onAmountChange: (amount) => {
      change();
      setShares(amount);
    },
    onTradeSideChange: (next) => {
      change();
      setSide(next);
    },
    onTradeConfirm: () => void submit(),
    onTradeSubmitStatusDismiss: () => setNotice(null),
    onTradeFeasibilityRetry: () => setAttempt((current) => current + 1),
    onWalletRequired: openLogin,
    // The new sats start a new cost check. The user confirms the order after it.
    onTopUpRequired: () =>
      accountReady()
        ? setTopUp({ deficit: Math.max(costView.costMsat - (costView.balanceMsat ?? 0), 0) })
        : openLogin(),
  } satisfies Partial<MarketDetailProps>;
  return { view, side, topUp, closeTopUp: () => setTopUp(null) };
}
