import type { FuturesAsset } from "@/lib/numericMarket";

/** The sign of each asset and the colour behind it. */
export const ASSET_MARKS: Record<FuturesAsset, { mark: string; tone: string }> = {
  usd: { mark: "$", tone: "bg-emerald-600" },
  eth: { mark: "Ξ", tone: "bg-indigo-600" },
  gold: { mark: "Au", tone: "bg-amber-600" },
};

/** The round sign of an asset. The name of the asset stands beside it. */
export function AssetMark({
  asset,
  className = "h-10 w-10 text-lg",
}: {
  asset: FuturesAsset;
  /** The size of the circle and of its sign. */
  className?: string;
}) {
  const { mark, tone } = ASSET_MARKS[asset];
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center rounded-full font-bold text-white ${tone} ${className}`}
    >
      {mark}
    </span>
  );
}
