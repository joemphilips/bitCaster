import type { FuturesAsset } from "@/lib/numericMarket";

/** The groups of the list "Futures", in the order of their chips. */
export const ASSET_CATEGORIES = ["fx", "crypto", "commodity"] as const;
export type AssetCategory = (typeof ASSET_CATEGORIES)[number];

export const ASSET_CATEGORY: Record<FuturesAsset, AssetCategory> = {
  usd: "fx",
  eth: "crypto",
  gold: "commodity",
};
