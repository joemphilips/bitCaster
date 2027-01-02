import type { YesNoMarketDetail } from "@/types/market-detail";

export const creatorPubkey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
// The announcement signer differs from the creator, so a test can tell them apart.
export const oraclePubkey = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

/** An open Yes/No market for the tests of the parts of the market page. */
export function makeYesNoMarket(overrides: Partial<YesNoMarketDetail> = {}): YesNoMarketDetail {
  return {
    id: "abc123",
    title: "Will BTC hit 100K?",
    type: "yesno",
    imageUrl: undefined,
    categoryTags: [],
    volume: 0,
    liquidity: 0,
    liquiditySubunits: 0,
    ammBotBudgetSubunits: 0,
    volumeLifetimeSubunits: 0,
    closingDate: "2030-12-31T23:59:59Z",
    createdDate: "2026-01-01T00:00:00Z",
    activeSince: "2026-01-01T00:00:00Z",
    baseUnit: "sats",
    baseAsset: "sat",
    divisibility: 1_000,
    mint: {
      collateral: "sat",
      keysetCount: 2,
    },
    creator: {
      id: creatorPubkey,
      name: `${creatorPubkey.slice(0, 8)}...${creatorPubkey.slice(-4)}`,
      totalMarketsCreated: 0,
      feePercent: 0,
    },
    oraclePubkey,
    resolution: {
      criteria: "Will BTC hit 100K?",
      source: "oracle",
      resolutionDate: "2030-12-31T23:59:59Z",
    },
    priceHistory: { data: [], timeframe: "7d" },
    orderBook: { bids: [], asks: [], spread: 0 },
    recentTrades: [],
    comments: [],
    relatedMarkets: [],
    currentOdds: { yes: 50, no: 50 },
    ...overrides,
  };
}
