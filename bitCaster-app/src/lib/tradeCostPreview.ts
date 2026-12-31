import { normalizeMarketDivisibility } from "@bitcaster/client-sdk/marketUnits";

export function displaySharesToFaceSubunits(
  displayShares: number,
  baseAsset: string | null | undefined = "sat",
  divisibility?: number | null,
): number {
  return displayShares * normalizeMarketDivisibility(divisibility, baseAsset);
}

export function faceSubunitsToDisplayShares(
  faceSubunits: number,
  baseAsset: string | null | undefined = "sat",
  divisibility?: number | null,
): number {
  return Math.floor(faceSubunits / normalizeMarketDivisibility(divisibility, baseAsset));
}
