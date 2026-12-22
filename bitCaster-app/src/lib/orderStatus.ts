import type { Notification, NotificationKind } from "@/stores/notifications";
import type {
  OrderLifecycleStatus,
  OrderSettlementFailureResponse,
} from "@bitcaster/client-sdk/engineClient";
import type { components } from "@/generated/api";
import { generateNip98Header } from "@/lib/markets";
import { resolveApiSigningUrl } from "@/lib/hubUrl";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import { normalizeMarketBaseAsset } from "@bitcaster/client-sdk/marketUnits";
import type { ProductMarketDivisibility } from "@/types/market";

export type OrderStatusResponse = components["schemas"]["OrderStatusResponse"];
export type OrderStatus = components["schemas"]["OrderLifecycleStatus"];

export { mapConfirmedTradeActivities } from "@bitcaster/client-sdk/activityLog";
export type { ConfirmedTradeActivityContext } from "@bitcaster/client-sdk/activityLog";

/**
 * The bell shows the end of an order only. A matched order is reserved, not
 * complete: the engine reports "filled" after the mint commits the trade, when
 * the wallet can collect its tokens.
 */
function finalNotificationKind(status: OrderLifecycleStatus): NotificationKind | null {
  switch (status) {
    case "filled":
      return "Filled";
    case "failed":
      return "Failed";
    case "cancelled":
    case "expired":
    case "evicted_capacity":
    case "rejected_capacity":
      return status;
    case "resting":
    case "matched":
    case "partially_filled":
      return null;
    default:
      return assertNever(status);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled order lifecycle status: ${value}`);
}

type PendingTradeForPromotion = {
  orderId: string;
  clientOrderId?: string;
  marketId: string;
  marketTitle?: string;
  baseAsset: "sat";
  divisibility: ProductMarketDivisibility;
  side?: "Buy" | "Sell";
  tokenSide?: "Outcome" | "Complement";
  priceSubunits?: number | null;
  amountSubunits?: number | null;
};

type OrderNotificationState = {
  status: OrderLifecycleStatus;
  filledAmountSubunits: number;
  remainingAmountSubunits: number;
};

export function buildOrderLifecycleNotifications(
  status: OrderLifecycleStatus,
  remainingAmountSubunits: number,
  trade: PendingTradeForPromotion,
  now = Date.now(),
): Notification[] {
  return buildOrderNotifications(
    {
      status,
      remainingAmountSubunits,
      filledAmountSubunits: Math.max(
        0,
        (trade.amountSubunits ?? remainingAmountSubunits) - remainingAmountSubunits,
      ),
    },
    trade,
    now,
  );
}

export async function fetchOrderStatus(
  marketId: string,
  orderId: string,
  signal?: AbortSignal,
): Promise<OrderStatusResponse | null> {
  return (await new BitcasterEngineClient({
    baseUrl: window.location.origin,
    authorization: ({ url, method }) => generateNip98Header(resolveApiSigningUrl(url), method),
  }).getOrderStatus(marketId, orderId, signal)) as OrderStatusResponse | null;
}

/** The recorded settlement failure of one owned order, or null when the engine does not find the order. */
export async function fetchOrderSettlementFailure(
  marketId: string,
  orderId: string,
  signal?: AbortSignal,
): Promise<OrderSettlementFailureResponse | null> {
  return new BitcasterEngineClient({
    baseUrl: window.location.origin,
    authorization: ({ url, method }) => generateNip98Header(resolveApiSigningUrl(url), method),
  }).getOrderSettlementFailure(marketId, orderId, signal);
}

export function buildOrderStatusNotifications(
  status: OrderStatusResponse,
  trade: PendingTradeForPromotion,
  now = Date.now(),
): Notification[] {
  return buildOrderNotifications(status, trade, now);
}

function buildOrderNotifications(
  state: OrderNotificationState,
  trade: PendingTradeForPromotion,
  now: number,
): Notification[] {
  const kind = finalNotificationKind(state.status);
  if (kind === null) return [];
  return [
    {
      // The order hub delta and the status read report the same final status.
      // They share this identity, so the bell keeps one entry.
      id: `${trade.orderId}-${state.status}`,
      kind,
      orderId: trade.orderId,
      marketId: trade.marketId,
      filledAmountSubunits: state.filledAmountSubunits,
      remainingAmountSubunits: state.remainingAmountSubunits,
      unit: normalizeMarketBaseAsset(trade.baseAsset),
      divisibility: trade.divisibility,
      marketTitle: trade.marketTitle,
      occurredAt: now,
      read: false,
    },
  ];
}

/**
 * Split a marketId of the form `{conditionId}-{outcomeName}` back into its
 * parts. Public market ids use primitive outcome names, while condition ids
 * may come from external systems with their own separator conventions.
 * Returns `null` for malformed IDs so callers can fall back to the raw string.
 */
export function splitMarketId(
  marketId: string,
): { conditionId: string; outcomeName: string } | null {
  const idx = marketId.lastIndexOf("-");
  if (idx <= 0 || idx >= marketId.length - 1) return null;
  return {
    conditionId: marketId.slice(0, idx),
    outcomeName: marketId.slice(idx + 1),
  };
}
