import type { MarketCreationTextInspection } from "@bitcaster/client-sdk/marketCreationLimits";
import type { TFunction } from "i18next";

export function marketCreationTextCount(
  t: TFunction,
  { characters, utf8Bytes }: MarketCreationTextInspection,
  maxCharacters: number,
  maxBytes: number,
) {
  return utf8Bytes / maxBytes > characters / maxCharacters
    ? t("marketCreation.textCountBytes", { bytes: utf8Bytes, maxBytes })
    : t("marketCreation.textCountCharacters", { characters, maxCharacters });
}
