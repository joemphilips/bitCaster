import { describe, expect, it } from "vitest";
import { tradeSelectionForHolding, tradeSelectionForRetry } from "../tradeRetrySelection";

const yesNo = {
  id: "condition-yn",
  type: "yesno" as const,
  baseAsset: "sat" as const,
  divisibility: 1_000,
  outcomes: [
    { id: "Yes", label: "Yes" },
    { id: "No", label: "No" },
  ],
};

const categorical = {
  id: "condition-cat",
  type: "categorical" as const,
  baseAsset: "sat" as const,
  divisibility: 1_000,
  outcomes: [
    { id: "alpha-id", label: "Alpha" },
    { id: "beta-id", label: "Beta" },
    { id: "gamma-id", label: "Gamma" },
  ],
};

describe("trade selection of a retried order", () => {
  it.each([
    ["Outcome", { side: "yes" }],
    ["Complement", { side: "no" }],
  ] as const)("selects the %s token of a yes/no market", (tokenSide, selection) => {
    expect(tradeSelectionForRetry(yesNo, { orderRouteId: "condition-yn-Yes", tokenSide })).toEqual(
      selection,
    );
  });

  it.each([
    ["Outcome", { side: "yes", outcomeId: "beta-id" }],
    ["Complement", { side: "no", outcomeId: "beta-id" }],
  ] as const)("selects the %s token of one categorical outcome", (tokenSide, selection) => {
    expect(
      tradeSelectionForRetry(categorical, { orderRouteId: "condition-cat-Beta", tokenSide }),
    ).toEqual(selection);
  });

  it.each(["condition-other-Beta", "condition-cat-Delta"])(
    "selects nothing for the route %s that this market does not have",
    (orderRouteId) => {
      expect(
        tradeSelectionForRetry(categorical, { orderRouteId, tokenSide: "Outcome" }),
      ).toBeNull();
    },
  );
});

describe("trade selection that sells a held token", () => {
  it.each([
    [yesNo, "Yes", { side: "yes" }],
    [yesNo, "No", { side: "no" }],
    [categorical, "Beta", { side: "yes", outcomeId: "beta-id" }],
    // The token of "not Beta" names the two other outcomes.
    [categorical, "Alpha|Gamma", { side: "no", outcomeId: "beta-id" }],
    [categorical, "Delta", null],
    [yesNo, "Alpha", null],
  ] as const)("finds in the market %o the selection of the token %s", (market, held, selection) => {
    expect(tradeSelectionForHolding(market, held)).toEqual(selection);
  });
});

it.each(["hi", "lo"])("restores only the numeric %s outcome", (side) => {
  const market = {
    ...yesNo,
    type: "numeric" as const,
    divisibility: 1_000_000,
    outcomes: ["HI", "LO"].map((label) => ({ id: label, label })),
  };
  const orderRouteId = market.id + "-" + side.toUpperCase();
  expect(tradeSelectionForRetry(market, { orderRouteId, tokenSide: "Outcome" })).toEqual({ side });
  expect(tradeSelectionForRetry(market, { orderRouteId, tokenSide: "Complement" })).toBeNull();
});
