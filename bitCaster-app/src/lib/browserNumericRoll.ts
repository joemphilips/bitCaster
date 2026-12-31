import { liveQuery } from "dexie";
import i18n from "@/i18n";
import * as sdk from "@bitcaster/client-sdk/numericRoll";
import { readNumericMarketEntry } from "@bitcaster/client-sdk/numericMarket";
import { NUMERIC_MARKET_DIVISIBILITY as divisibility } from "@bitcaster/client-sdk/marketUnits";
import { conditionIdFromMarketId } from "@bitcaster/client-sdk/orderRoute";
import {
  ParticipationScoreConsentChangedError,
  PARTICIPATION_SCORE_TARGET_BALANCE,
} from "@bitcaster/client-sdk/participationScore";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import { decodeCtfRangeOrderFeeConsentArtifact } from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import { browserRollStore, readCtfRangePreparation } from "@/stores/ctf-range-order-db";
import { db, type BitcasterDB } from "@/stores/proof-db";
import { rememberMarketTitle } from "@/hooks/useMarketTitles";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { useWalletStore } from "@/stores/wallet";
import * as profile from "./browserWalletProfile";
import * as range from "./browserCtfRangeOrderCoordinator";
import * as orders from "./browserCtfRangeOrderSubmission";
import { publishBrowserCtfRangeRecoveryWake } from "./browserCtfRangeOrderRecoveryWake";
import { readCanonicalMarketSellHoldings } from "./canonicalSellHoldings";
import { createAuthenticatedBrowserEngineClient } from "./markets";
import { ensureParticipationScoreForNextMatch } from "./participationScorePayment";
import { futuresTitle } from "./numericMarket";
import { normalizeUrl } from "./url";

function waitForTerminal(database: BitcasterDB, scopeId: string, id: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const stop = () => finish(false);
    function finish(ok: boolean) {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      subscription.unsubscribe();
      resolve(ok);
    }
    const timer = setTimeout(stop, 60000);
    const read = () => database.ctfRangePreparations.get([scopeId, id]);
    const subscription = liveQuery(read).subscribe({
      next: (record) => {
        if (record?.lifecycleState === "terminal") finish(true);
      },
      error: stop,
    });
    signal.addEventListener("abort", stop);
    if (signal.aborted) stop();
    else publishBrowserCtfRangeRecoveryWake({ scopeId });
  });
}

const sum = (proofs: readonly { amount: unknown }[]) =>
  proofs.reduce((n, p) => n + amountToNumber(p.amount), 0);

function adapter(
  activation = profile.activeBrowserWalletActivation(),
  signal = new AbortController().signal,
): sdk.RollAdapter {
  const { mnemonic, activeMintUrl } = useWalletStore.getState();
  const { scopeId } = activation;
  const database = db;
  const mint = normalizeUrl(activeMintUrl ?? "");
  const current = () =>
    activation === profile.activeBrowserWalletActivation() &&
    database === db &&
    useWalletStore.getState().mnemonic === mnemonic &&
    useWalletStore.getState().activeMintUrl === activeMintUrl;
  if (
    !scopeId ||
    !mint ||
    !current() ||
    profile.browserWalletScopeIdFromMnemonic(mnemonic) !== scopeId
  )
    throw new sdk.RollError("interrupted");
  const engine = createAuthenticatedBrowserEngineClient();
  const markets = new Map<string, NonNullable<ReturnType<typeof readNumericMarketEntry>>>();
  function marketFor(marketId: string) {
    const id = conditionIdFromMarketId(marketId);
    return { id, type: "numeric", divisibility, numeric: markets.get(id)!.numeric } as const;
  }
  return {
    ...browserRollStore(database, mint),
    mint,
    score: () => engine.getParticipationScore(),
    async market(id) {
      const page = await engine.queryMarkets({ ids: [id], numeric: "include", state: "All" });
      const market = readNumericMarketEntry(page.markets[0]);
      if (!market || market.conditionId !== id) throw new Error("Numeric market unavailable");
      markets.set(id, market);
      return market;
    },
    async held(conditionId, side) {
      const h = await readCanonicalMarketSellHoldings(
        { conditionId, routeId: conditionId + "-" + side, scopeId, mintUrl: mint },
        database,
      );
      return Math.floor((h.byOutcomeSetId.get(side)?.selectableSubunits ?? 0) / divisibility);
    },
    preview: (r) => engine.previewNumericOrder(r, signal),
    async fees(ticket, estimate, cash) {
      if (!current()) throw new sdk.RollError("interrupted");
      const preview = estimate
        ? orders.estimateBrowserCtfRangeOrderFees
        : orders.previewBrowserCtfRangeOrderFees;
      let headroom = NaN,
        required = 0;
      try {
        const fees = await preview({
          market: marketFor(ticket.marketId),
          ticket,
          mintUrl: mint,
          rollPlan: (plan) => {
            headroom = Number(plan.reservedFeeHeadroom);
            required = Number(plan.inputAmount);
          },
        });
        return { fees, headroom };
      } catch (e) {
        if (!(e instanceof range.BrowserCtfRangeOrderError) || e.code !== "insufficient-funds")
          throw e;
        if (required > cash && ticket.request.side === "Buy") return null;
        throw new sdk.RollError("funds");
      }
    },
    async result(row, link) {
      const record = await readCtfRangePreparation(scopeId, link.operationId, database);
      const sale = link.kind === "sale";
      const id = sale ? row.sourceConditionId : row.targetConditionId;
      if (
        (!sale && link.kind !== "purchase") ||
        !record?.feeConsentBytes ||
        record.normalizedMint !== mint ||
        record.conditionId !== id ||
        record.orderRouteId !== id + "-" + row.side ||
        record.side !== (sale ? "Sell" : "Buy") ||
        record.tokenSide !== "Outcome"
      )
        throw new Error("Wrong roll preparation");
      if (record.lifecycleState !== "terminal") return "pending";
      const applied = await range.readBrowserRangeResult(record, database);
      if (typeof applied === "string") return applied;
      if (!applied.exact) throw new Error("Incomplete roll settlement");
      return sdk.appliedRollResult(
        link,
        record.amountSubunits,
        sum(applied.operation.inputs),
        sum(applied.result.receive),
        sum(applied.result.change),
        decodeCtfRangeOrderFeeConsentArtifact(record.feeConsentBytes),
      );
    },
    async place(row, { ticket, fees, retryReady }, rollDeadline) {
      try {
        const clientOrderId = crypto.randomUUID();
        if (!signal.aborted && current()) {
          const market = marketFor(ticket.marketId);
          const marketTitle = futuresTitle(market.numeric, i18n.t) ?? undefined;
          if (marketTitle) rememberMarketTitle(ticket.marketId, marketTitle);
          const { orderId } = await orders.submitBrowserCtfRangeOrder({
            market,
            ticket,
            clientOrderId,
            mintUrl: mint,
            mnemonic,
            consentedFeeFacts: fees,
            signal,
            roll: { row, rollDeadline, retryReady },
          });
          // Like each other order: the order hub reports its end, and the history gets its trade.
          usePendingTradesStore.getState().add({
            orderId,
            walletId: profile.browserWalletIdFromMnemonic(mnemonic)!,
            marketId: ticket.marketId,
            marketTitle,
            clientOrderId,
            baseAsset: "sat",
            divisibility,
            side: ticket.request.side,
            tokenSide: ticket.request.tokenSide,
            priceSubunits: ticket.request.price,
            amountSubunits: ticket.request.amountSubunits,
            submittedAt: Date.now(),
          });
        } else return "interrupted";
      } catch (e) {
        if (e instanceof ParticipationScoreConsentChangedError) return "score";
        if (e instanceof range.BrowserCtfRangeOrderError) {
          if (e.code === "settlement-capability-score-required") return "score";
          if (e.code === "insufficient-funds") return "funds";
          if (e.code === "order-market-closed" || e.code === "numeric-market-ended")
            return "market";
          if (
            !e.stopCause &&
            e.code !== "order-submission-uncertain" &&
            /^(order|numeric|settlement-capability)-/.test(e.code)
          )
            return "refused";
        }
        return "interrupted";
      }
      const saved = await database.numericRolls.get({ rollId: row.rollId });
      const link = saved?.orders[row.orders.length];
      return link && (await waitForTerminal(database, scopeId, link.operationId, signal))
        ? null
        : "interrupted";
    },
  };
}

export async function previewBrowserRoll(marketId: string) {
  const activation = profile.activeBrowserWalletActivation();
  return { ...(await sdk.previewRoll(adapter(activation), marketId)), activation };
}

/** Pay the first-trade fee that the preview shows. Only the user can start this. */
export async function payRollFee({
  row,
  progress,
  deposit,
  activation,
}: Awaited<ReturnType<typeof previewBrowserRoll>>) {
  if (adapter(activation).mint !== row.mint) throw new sdk.RollError("interrupted");
  const paid = await ensureParticipationScoreForNextMatch({
    mintUrl: row.mint,
    requiredScore: PARTICIPATION_SCORE_TARGET_BALANCE,
    deposit,
    reviewedPurchaseScore: progress.purchaseScore,
  });
  if (paid.kind === "needs-regular-top-up") throw new sdk.RollError("funds");
}

export async function runBrowserRoll(
  preview: Awaited<ReturnType<typeof previewBrowserRoll>>,
  onProgress?: (p: sdk.RollProgress) => void,
  signal?: AbortSignal,
) {
  const controller = new AbortController();
  const unsubscribe = profile.subscribeBrowserWalletActivation(() => controller.abort());
  try {
    const wallet = adapter(
      preview.activation,
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    );
    if (wallet.mint !== preview.row.mint) throw new sdk.RollError("interrupted");
    return await sdk.runRoll(wallet, preview, onProgress);
  } finally {
    unsubscribe();
  }
}

export async function readBrowserRolls() {
  return sdk.readRolls(adapter());
}

export function subscribeBrowserRolls(onChange: () => void): () => void {
  const database = db;
  const scopeId = profile.activeBrowserWalletScopeId();
  if (!scopeId) return () => {};
  const subscription = liveQuery(async () => {
    const rows = await database.numericRolls.toArray();
    const keys = rows.flatMap((row) =>
      row.orders.map(({ operationId }): [string, string] => [scopeId, operationId]),
    );
    await database.ctfRangePreparations.bulkGet(keys);
  }).subscribe({
    next: onChange,
    error: () => subscription.unsubscribe(),
  });
  return () => subscription.unsubscribe();
}
