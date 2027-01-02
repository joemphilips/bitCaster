import { create } from "zustand";

/**
 * The order inputs that a Retry starts again from. It holds no preview, fee
 * consent, or capability: the market page reads a new preview, and the user
 * confirms the order as usual.
 */
export interface TradeRetryRequest {
  readonly conditionId: string;
  /** The public `{conditionId}-{outcome}` route of the failed order. */
  readonly orderRouteId: string;
  readonly tokenSide: "Outcome" | "Complement";
  readonly side: "Buy" | "Sell";
  /** Share face subunits. */
  readonly amountSubunits: number;
}

/**
 * The sale of one position that My page starts. It names the token as the wallet
 * holds it. The market page finds the selection of its form that sells this token,
 * and the user states the amount there.
 */
export interface PositionSaleRequest {
  readonly conditionId: string;
  /** The outcome set of the held token. */
  readonly heldOutcomeSetId: string;
  readonly side: "Sell";
  readonly amountSubunits: 0;
}

export type TradeFormRequest = TradeRetryRequest | PositionSaleRequest;

/**
 * The one request that waits for its market page. It stays in memory only, so a
 * reload or another tab never prefills a form.
 */
export const useTradeRetryRequest = create<{ readonly request: TradeFormRequest | null }>(() => ({
  request: null,
}));

/** A new request replaces an earlier one, also for the same order. */
export function requestTradeRetry(request: TradeFormRequest): void {
  useTradeRetryRequest.setState({ request: { ...request } });
}

/** The market page took this request. A later request stays. */
export function takeTradeRetryRequest(request: TradeFormRequest): void {
  if (useTradeRetryRequest.getState().request === request)
    useTradeRetryRequest.setState({ request: null });
}
