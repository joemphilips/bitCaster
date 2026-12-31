import { describe, expect, it, vi } from "vitest";
import {
  numericPreviewRequest,
  pricedNumericPreview,
  NUMERIC_D,
} from "../../../../bitcaster-client-sdk/test/support/numericMarketFixture";
import { buildNumericTradeTicket } from "@bitcaster/client-sdk/tradeTicket";
import { orderFailureNotice, tradeCostView } from "../tradeOrder";
import { WalletUserError } from "../walletOperationError";
import { BrowserCtfRangeOrderError } from "../browserCtfRangeOrderCoordinator";
import { BrowserCtfRangeScoreTopUpRequiredError } from "../browserCtfRangeOrderSubmission";

vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));

const previewRequest = numericPreviewRequest({ faceAmountSubunits: 2 * NUMERIC_D });
const ticket = buildNumericTradeTicket({
  previewRequest,
  previewResponse: pricedNumericPreview(previewRequest, 508_000),
});
const feeFacts = {
  settlementInputFeeSubunits: "10",
  sourcePreparationFeeSubunits: "2",
  consolidationFeeSubunits: "0",
  settlementAsset: { kind: "regular", unit: "msat" },
  sourcePreparationAsset: { kind: "regular", unit: "msat" },
  consolidationAsset: { kind: "regular", unit: "msat" },
  sourceMode: "wallet-send",
} as never;
const view = (change: object = {}) =>
  tradeCostView({
    ticket,
    divisibility: NUMERIC_D,
    feeFacts,
    scorePreview: null,
    score: { enabled: false, balance: 0 } as never,
    balanceMsat: 1_026_012,
    ...change,
  });

describe("tradeCostView", () => {
  it("counts the most that a Buy pays and the fees", () => {
    expect(view()).toMatchObject({ consentCurrent: true, feeMsat: 12, costMsat: 1_026_012 });
    expect(view().feasibility(null)).toEqual({ canBack: true });
    expect(view({ balanceMsat: 1_026_011 }).feasibility(null)).toEqual({
      canBack: false,
      reason: "funds",
    });
    expect(view().feasibility("mint-limits")).toEqual({
      canBack: false,
      reason: "mint-limits",
    });
  });

  it("adds the first-trade fee and reports missing sats only with the full cost", () => {
    const score = { enabled: true, balance: 20, topUpSatsPerPoint: 1 } as never;
    const poor = { score, balanceMsat: 1_026_012 };
    const pending = view({ ...poor, scorePreview: undefined });
    expect(pending.consentCurrent).toBe(false);
    expect(view({ ...poor, balanceMsat: 0, scorePreview: undefined }).feasibility(null)).toBeNull();
    const known = view({ ...poor, scorePreview: { requiredScore: 2, deposit: 100 } });
    expect(known.scoreCost).toEqual({ chargeScore: 2, purchaseScore: 102 });
    expect(known).toMatchObject({ consentCurrent: true, costMsat: 1_026_012 + 102_000 });
    expect(known.feasibility(null)).toMatchObject({ reason: "funds" });
  });

  it("requires cash for a Sell purchase and preparation before the sale pays out", () => {
    const sell = {
      ticket: { ...ticket, request: { ...ticket.request, side: "Sell" } },
      score: { enabled: true, balance: 20 },
      scorePreview: { requiredScore: 2, deposit: 100 },
    };
    const short = view({ ...sell, balanceMsat: 102_001 });
    expect(short.costMsat).toBe(102_002);
    expect(short.feasibility(null)).toEqual({ canBack: false, reason: "funds" });
    expect(view({ ...sell, balanceMsat: 102_002 }).feasibility(null)).toEqual({ canBack: true });
    expect(view({ ...sell, balanceMsat: null }).feasibility(null)?.canBack).toBe(false);
  });

  it("has no consent and no balance before the fees are known", () => {
    expect(view({ feeFacts: null })).toMatchObject({
      consentCurrent: false,
      balanceMsat: null,
      costMsat: 0,
    });
  });
});

describe("orderFailureNotice", () => {
  const t = (key: string) => key;
  it("names a missing Participation Score and offers its help", () => {
    const error = new BrowserCtfRangeScoreTopUpRequiredError({ requiredSats: 1, balanceSats: 0 });
    expect(orderFailureNotice(error, t)).toMatchObject({
      kind: "error",
      participationScoreHelp: true,
    });
  });

  it("offers a retry only when the error has one", () => {
    const error = Object.assign(Object.create(BrowserCtfRangeOrderError.prototype), {
      code: "source-preparation-pending",
      retry: {},
    });
    expect(orderFailureNotice(error, t).onRetry).toBeTypeOf("function");
    expect(orderFailureNotice(new Error("x"), t)).not.toHaveProperty("onRetry");
  });

  it("keeps the advice of the wallet, and hides an internal text", () => {
    const message = (error: unknown) => orderFailureNotice(error, t).message;
    expect(message(new WalletUserError("deposit.tooManyProofsFixed"))).toBe(
      "deposit.tooManyProofsFixed",
    );
    expect(message(new WalletUserError("trade.noteSigningFailed"))).toBe("trade.noteSigningFailed");
    expect(message(new Error("internal"))).toBe("trade.orderFailedUnknown");
  });
});
