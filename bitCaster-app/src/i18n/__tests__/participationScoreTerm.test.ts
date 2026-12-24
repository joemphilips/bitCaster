import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import ja from "../locales/ja.json";

type Catalogue = Record<string, unknown>;

function lookup(catalogue: Catalogue, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (value, part) =>
        value !== null && typeof value === "object" ? (value as Catalogue)[part] : undefined,
      catalogue,
    );
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value as Catalogue).flatMap(strings);
}

const SCORE_KEYS = [
  "participationScore.name",
  "participationScore.helpLabel",
  "trade.feePaymentUnknown",
  "settlementProgress.OwnOutputReused",
  "trade.scoreTopUpCancelled",
  "trade.scoreTopUpRequired",
  "trade.scoreRecoveryUnavailable",
  "trade.feePaymentPending",
  "trade.feeUpdatePending",
  "chat.scoreStillRequired",
  "chat.scorePurchaseFailed",
  "activityType.score_purchase",
  "insufficientBalance.scoreTitle",
  "insufficientBalance.scoreNeeds",
  "topUp.scoreMinimumError",
  "walletRecovery.errors.score-top-up-required",
  "walletRecovery.errors.score-top-up-cancelled",
  "walletRecovery.errors.settlement-capability-score-required",
];

describe("First-trade fee copy", () => {
  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)("%s has every first-trade fee string", (_locale, catalogue) => {
    for (const key of SCORE_KEYS) {
      expect(lookup(catalogue, key), key).toMatch(/first-trade fee|初回取引手数料/i);
    }
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)("%s uses fee wording in all values", (_locale, catalogue) => {
    expect(
      strings(catalogue).filter((value) =>
        /score|スコア|trading fee|(?<!初回)取引手数料/i.test(value),
      ),
    ).toEqual([]);
    expect(lookup(catalogue, "trade.engineScoreFee")).toBeUndefined();
    expect(lookup(catalogue, "trade.engineScoreFeeTooltip")).toBeUndefined();
    expect(lookup(catalogue, "trade.engineScoreFeeShownAtConfirmation")).toBeUndefined();
  });
});
