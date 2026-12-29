import {
  planParticipationScoreTopUp,
  type ParticipationScoreLike,
} from "@bitcaster/client-sdk/participationScore";
import { NUMERIC_MARKET_DIVISIBILITY } from "@bitcaster/client-sdk/marketUnits";
import { regularCtfRangeOrderFeeTotal } from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import type { TradeTicket } from "@bitcaster/client-sdk/tradeTicket";
import { BrowserCtfRangeOrderError } from "@/lib/browserCtfRangeOrderCoordinator";
import {
  BrowserCtfRangeScoreTopUpRequiredError,
  estimateBrowserCtfRangeOrderFees,
  previewBrowserCtfRangeOrderFees,
  type BrowserCtfRangeOrderFeePreview,
  type BrowserCtfRangeOrderScorePreview,
} from "@/lib/browserCtfRangeOrderSubmission";
import { retryBrowserCtfRangeOrderRecovery } from "@/lib/browserCtfRangeRecoveryRetry";
import { assertNever } from "@/lib/enumDiscipline";
import type { OrderSettlementObservation } from "@/stores/orderSettlementObservations";
import { getExactUnitBalance } from "@/stores/wallet";
import type {
  ParticipationScoreOrderCost,
  TradeFeasibilityReason,
  TradeSide,
} from "@/types/market-detail";

export interface OrderNotice {
  kind: "info" | "success" | "error";
  message: string;
}

/**
 * The order's Score charge and the Score that confirming it buys, from the
 * same SDK plan as the submission. Null when Score is off or the balance is
 * unknown.
 */
function participationScoreOrderCostFor(
  score: ParticipationScoreLike | null,
  preview: BrowserCtfRangeOrderScorePreview,
  numeric: boolean,
): ParticipationScoreOrderCost | null {
  if (score === null) return null;
  const plan = planParticipationScoreTopUp(score, preview.requiredScore, numeric);
  switch (plan.kind) {
    case "disabled":
      return null;
    case "sufficient":
      return { chargeScore: preview.requiredScore, purchaseScore: null };
    case "needs-top-up":
      return { chargeScore: preview.requiredScore, purchaseScore: plan.topUpScore };
    default:
      return assertNever(plan);
  }
}

function scoreTopUpRequiredMessageKey(
  status: BrowserCtfRangeScoreTopUpRequiredError["recoveryStatus"],
): string {
  switch (status) {
    case "insufficient":
      return "trade.scoreTopUpRequired";
    case "unavailable":
      return "trade.scoreRecoveryUnavailable";
    default:
      return assertNever(status);
  }
}

/**
 * Labels a fee-preview refusal from the typed source shortfall. Only the
 * offered asset differs by side: outcome tokens for Sell, sats for Buy.
 */
function refusalReason(error: unknown, side: TradeSide): TradeFeasibilityReason {
  if (!(error instanceof BrowserCtfRangeOrderError)) return "unavailable";
  if (error.code !== "insufficient-funds") return "unavailable";
  switch (error.shortfall) {
    case "offered":
      switch (side) {
        case "Buy":
          return "funds";
        case "Sell":
          return "outcome-tokens";
        default:
          return assertNever(side);
      }
    case "collateral":
      return "preparation-fee-cash";
    case "mint-limits":
      return "mint-limits";
    case null:
      // An untyped shortfall cannot name the missing asset.
      return "unavailable";
    default:
      return assertNever(error.shortfall);
  }
}

export interface TradeCost {
  /** Null when the wallet could not calculate the fees. */
  readonly feeFacts: BrowserCtfRangeOrderFeePreview | null;
  /** The sats available before settlement. Null when the wallet could not read them. */
  readonly balanceMsat: number | null;
  /** Null when the wallet can back the order. */
  readonly refusal: TradeFeasibilityReason | null;
}

/** The exact fees of an order, and whether the wallet can back it. */
export async function evaluateTradeCost(
  order: { market: Parameters<typeof previewBrowserCtfRangeOrderFees>[0]["market"] } & {
    ticket: TradeTicket;
    mintUrl: string;
  },
  side: TradeSide,
): Promise<TradeCost> {
  const balanceMsat = await getExactUnitBalance(order.mintUrl, "msat").catch(() => null);
  try {
    const feeFacts = await previewBrowserCtfRangeOrderFees(order);
    return { feeFacts, balanceMsat, refusal: null };
  } catch (error) {
    const refusal = refusalReason(error, side);
    // Show the full cost before the wallet has the funds, so that one deposit is enough.
    const feeFacts =
      refusal === "funds" ? await estimateBrowserCtfRangeOrderFees(order).catch(() => null) : null;
    // The panel shows a coarse reason. Log the code for diagnosis, not the proof details.
    console.warn(
      "[trade] cost check refused:",
      error instanceof BrowserCtfRangeOrderError ? error.code : (error as Error)?.name,
    );
    return { feeFacts, balanceMsat, refusal };
  }
}

/** What the panel shows and what the wallet needs for an order, from its fees and its Score. */
export function tradeCostView(input: {
  ticket: TradeTicket | null;
  divisibility: number;
  /** Null until the wallet calculated the fees of this ticket. */
  feeFacts: BrowserCtfRangeOrderFeePreview | null;
  /** Undefined while it is pending, null when it failed. */
  scorePreview: BrowserCtfRangeOrderScorePreview | null | undefined;
  score: ParticipationScoreLike | null | undefined;
  balanceMsat: number | null;
}) {
  const { ticket, feeFacts, scorePreview, score } = input;
  const consentCurrent =
    feeFacts !== null && score !== undefined && (!score?.enabled || scorePreview !== undefined);
  const numeric = input.divisibility === NUMERIC_MARKET_DIVISIBILITY;
  const scoreCost = scorePreview
    ? participationScoreOrderCostFor(score ?? null, scorePreview, numeric)
    : null;
  const buy = ticket?.request.side === "Buy" ? ticket.request : null;
  const purchase = (scoreCost?.purchaseScore ?? 0) * 1_000;
  // A sale pays the settlement fee from its proceeds. Preparation and Score need sats now.
  const feeMsat =
    feeFacts && (buy || purchase)
      ? Number(
          regularCtfRangeOrderFeeTotal(
            buy ? feeFacts : { ...feeFacts, settlementInputFeeSubunits: "0" },
          ),
        )
      : undefined;
  const costMsat =
    feeMsat === undefined
      ? 0
      : purchase +
        feeMsat +
        (buy ? Math.ceil((buy.price * buy.amountSubunits) / input.divisibility) : 0);
  const balanceMsat = feeFacts === null ? null : input.balanceMsat;
  return {
    consentCurrent,
    scoreCost,
    feeMsat,
    /** Zero while it is unknown. */
    costMsat,
    balanceMsat,
    /** Null while the full cost of a Buy without enough sats is not known. */
    feasibility(
      refusal: TradeFeasibilityReason | null,
    ): { canBack: boolean; reason?: TradeFeasibilityReason } | null {
      if (!refusal && !buy && purchase && balanceMsat === null)
        return { canBack: false, reason: "unavailable" };
      const reason =
        refusal ?? (balanceMsat !== null && balanceMsat < costMsat ? ("funds" as const) : null);
      if (reason === null) return { canBack: true };
      // A top-up starts from the full cost. Wait for the first-trade fee.
      return reason === "funds" && feeMsat !== undefined && !consentCurrent
        ? null
        : { canBack: false, reason };
    },
  };
}

/**
 * The final notice of an order, or null while it can still settle.
 * One term names an order that ended without a trade, here and in the failure notice.
 */
export function settledOrderNotice(
  status: OrderSettlementObservation["status"],
  t: (key: string) => string,
): OrderNotice | null {
  switch (status) {
    case "resting":
    case "matched":
    case "partially_filled":
      return null;
    case "filled":
      return { kind: "success", message: t("trade.orderCompleted") };
    case "failed":
      return { kind: "error", message: t("trade.tradeFailed") };
    // The engine cancels a FOK only when it cannot fill within the consented total.
    case "cancelled":
      return { kind: "info", message: t("trade.fokCancelled") };
    case "expired":
    case "evicted_capacity":
    case "rejected_capacity":
      return { kind: "info", message: t("trade.tradeFailed") };
    default:
      return assertNever(status);
  }
}

export interface OrderFailureNotice extends OrderNotice {
  /** The message names Participation Score, so the term's help goes next to it. */
  participationScoreHelp?: boolean;
  /** A halted earlier operation blocks this order. The user can retry it here. */
  onRetry?: () => void;
}

/** The notice of an order that did not reach the engine or that it refused. */
export function orderFailureNotice(error: unknown, t: (key: string) => string): OrderFailureNotice {
  if (error instanceof BrowserCtfRangeScoreTopUpRequiredError)
    return {
      kind: "error",
      message: t(scoreTopUpRequiredMessageKey(error.recoveryStatus)),
      participationScoreHelp: true,
    };
  const retry =
    error instanceof BrowserCtfRangeOrderError && error.code === "source-preparation-pending"
      ? error.retry
      : null;
  return {
    kind: "error",
    message: orderErrorMessage(error, t),
    ...(retry && { onRetry: () => void retryBrowserCtfRangeOrderRecovery(retry) }),
  };
}

/** The text of a submission that the engine or the wallet refused. */
function orderErrorMessage(error: unknown, t: (key: string) => string): string {
  if (
    error instanceof BrowserCtfRangeOrderError &&
    (error.code === "order-invalid-note" ||
      error.code === "score-top-up-required" ||
      error.code === "score-top-up-cancelled" ||
      error.code === "settlement-capability-score-required")
  )
    return t(`walletRecovery.errors.${error.code}`);
  return error instanceof Error ? error.message : "Failed to submit order.";
}
