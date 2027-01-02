import type { MarketBaseAsset } from './marketUnits.ts'

export interface SdkMarketOutcome {
  id: string
  label: string
}

export interface SdkOrderBookLevel {
  price: number
  amount: number
  total?: number
}

export interface SdkOrderBook {
  bids: SdkOrderBookLevel[]
  asks: SdkOrderBookLevel[]
  spread: number
}

export type SdkMarketType = 'yesno' | 'categorical' | 'numeric' | 'twodimensional'
export type SdkTradeSide = 'Buy' | 'Sell'
export type SdkOrderType = 'market' | 'limit'

export interface SdkMarketForTrading {
  id: string
  type: SdkMarketType
  outcomes?: SdkMarketOutcome[]
  baseAsset: MarketBaseAsset
  divisibility: number
}

export interface SdkTradeSelection {
  side: string
  outcomeId?: string
}

export interface SdkSubmitOrderRequest {
  outcomeId: string
  tokenSide: 'Outcome' | 'Complement'
  side: 'Buy' | 'Sell'
  price: number
  maxQuotePaymentSubunits?: number | null
  minQuotePaymentSubunits?: number | null
  amountSubunits: number
  /** Set by the ticket of a numeric market: the whole amount. */
  minimumFillAmountSubunits?: number
  timeInForce: 'FOK'
}
