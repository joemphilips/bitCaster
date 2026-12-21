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

/**
 * The reason lines that the failure panel and the bell show for a final order
 * failure. A failure with no known cause has no reason line.
 */
const REASON_KEYS = [
  "settlementProgress.OwnOutputReused",
  "settlementProgress.GroupOutputReused",
  "settlementProgress.FokCancelled",
];

/** The funds lines of a pending refund that name the locked amount. */
const LOCKED_FUNDS_KEYS = [
  "settlementProgress.fundsLockedSats",
  "settlementProgress.fundsLockedShares_other",
];

/** Order-failure alerts and labels that used protocol jargon before. */
const REWORDED_ORDER_FAILURE_KEYS = [
  ...REASON_KEYS,
  ...LOCKED_FUNDS_KEYS,
  "settlementProgress.orderOnMarket",
  "settlementProgress.title",
  "settlementProgress.ended",
  "settlementProgress.failed",
  "settlementProgress.refundPending",
  "settlementProgress.refundPendingNoLock",
  "settlementProgress.refunded",
  "settlementProgress.dismissAllFailures",
  "settlementProgress.fundsPending",
  "settlementProgress.fundsReturned",
  "settlementProgress.dismissFailure",
  "settlementProgress.retryTrade",
  "walletRecovery.errors.order-attempt-ended",
  "walletRecovery.errors.settlement-capability-conflict",
  "walletRecovery.errors.order-capability-not-current",
];

/** The pane uses one failure label instead of a sentence for each status. */
const REPLACED_STATUS_KEYS = [
  "settlementProgress.endedWithoutTrade",
  "settlementProgress.failedTitleCount",
  "settlementProgress.orderRequestRejected",
  "settlementProgress.submissionRejected",
  "settlementProgress.DefinitivelyRejected",
  "settlementProgress.Refundable",
  "settlementProgress.ExpiredBeforeSubmission",
  "settlementProgress.RejectedBeforeSubmission",
];

describe("final order failure copy", () => {
  it("uses the approved plain English reasons and heading", () => {
    // Each reason starts with its cause.
    expect(en.settlementProgress.OwnOutputReused).toBe(
      "This wallet was used on another device at the same time. A penalty was taken from your first-trade fee balance.",
    );
    expect(en.settlementProgress.GroupOutputReused).toBe(
      "Another order in the same settlement failed. No penalty was charged.",
    );
    // The engine cancels a FOK only when it cannot fill within the consented total.
    expect(en.settlementProgress.FokCancelled).toBe("The price or the available shares changed.");
    expect(en.settlementProgress.title).toBe("Trade progress");
    expect(en.settlementProgress.ended).toBe("Ended without a trade");
    expect(en.settlementProgress.failed).toBe("Failed");
    expect(en.settlementProgress.dismissAllFailures).toBe("Dismiss all failures");
    expect(en.settlementProgress.refundPending).toBe(
      "<status>Refund pending</status> <amount>{{amount}}</amount> less fees, after {{time}}",
    );
    expect(en.settlementProgress.refundPendingNoLock).toBe(
      "<status>Refund pending</status> less fees, after the order expires",
    );
    expect(en.settlementProgress.refunded).toBe("Refunded, less fees");
    // The fee clause is part of the funds sentence (ADR-040, section 7).
    expect(lookup(en, "settlementProgress.fundsLockedSats")).toBe(
      "{{amount}} are locked until {{time}}. Then they return to this wallet, less mint fees.",
    );
    expect(lookup(en, "settlementProgress.fundsLockedShares_one")).toBe(
      "{{amount}} is locked until {{time}}. Then it returns to this wallet, less mint fees.",
    );
    expect(lookup(en, "settlementProgress.fundsLockedShares_other")).toBe(
      "{{amount}} are locked until {{time}}. Then they return to this wallet, less mint fees.",
    );
    // Without the journal facts, the funds sentence names no amount or time.
    expect(lookup(en, "settlementProgress.fundsPending")).toBe(
      "Your funds, less mint fees, return to this wallet after the order expires.",
    );
    expect(lookup(en, "settlementProgress.fundsReturned")).toBe(
      "Your funds, less mint fees, were returned to this wallet.",
    );
  });

  it.each([
    ["en", en, /output|authori[sz]ation|operation/i],
    ["ja", ja, /出力|認可|承認|操作/],
  ] as const)("%s order-failure texts use no protocol jargon", (_locale, catalogue, jargon) => {
    for (const key of REWORDED_ORDER_FAILURE_KEYS) {
      expect(lookup(catalogue, key), key).toEqual(expect.any(String));
      expect(lookup(catalogue, key), key).not.toMatch(jargon);
    }
  });

  // Consolidation rounds commit before the mint refuses the source
  // preparation, so a consolidation fee can already be paid on this path.
  it.each([
    ["en", en, "less any mint fee"],
    ["ja", ja, "ミント手数料"],
  ] as const)(
    "%s names the paid consolidation fee when the reserved funds are released",
    (_locale, catalogue, fee) => {
      expect(catalogue.walletRecovery.fundsReleased).toContain(fee);
    },
  );

  it("uses one English term for a trade that failed", () => {
    expect(JSON.stringify(en)).not.toMatch(
      /did not go through|was not completed|Order failed|Order cancelled/i,
    );
    expect(en.walletRecovery.orderFailure).toBe("Trade failed");
    expect(en.notification.failed).toBe("Trade failed on “{{market}}”");
    expect(en.notification.cancelled).toBe("Trade failed on “{{market}}”");
    expect(en.trade.fokCancelled).toBe(`Trade failed. ${en.settlementProgress.FokCancelled}`);
    expect(en.trade.tradeFailed).toBe("Trade failed.");
  });

  it("uses one Japanese term for a trade that failed", () => {
    // The settlement reason names a different order (別の注文) that failed.
    expect(JSON.stringify(ja)).not.toMatch(
      /注文は完了しませんでした|(?<!別の)注文が失敗しました|注文がキャンセルされました/,
    );
    expect(ja.walletRecovery.orderFailure).toBe("取引が失敗しました");
    expect(ja.notification.failed).toBe("「{{market}}」の取引が失敗しました");
    expect(ja.notification.cancelled).toBe("「{{market}}」の取引が失敗しました");
    expect(ja.trade.tradeFailed).toBe("取引が失敗しました。");
    expect(ja.trade.fokCancelled).toBe(`取引が失敗しました。${ja.settlementProgress.FokCancelled}`);
  });

  it.each([
    ["en", en],
    ["ja", ja],
  ] as const)("%s omits obsolete trade status texts", (_locale, catalogue) => {
    for (const key of REPLACED_STATUS_KEYS) expect(lookup(catalogue, key), key).toBeUndefined();
  });

  it("uses the existing Japanese terms", () => {
    expect(ja.settlementProgress.OwnOutputReused).toContain("初回取引手数料");
    expect(ja.settlementProgress.GroupOutputReused).not.toContain("初回取引手数料");
    expect(ja.settlementProgress.OwnOutputReused).toBe(
      "このウォレットが別の端末で同時に使われました。初回取引手数料からペナルティを差し引きました。",
    );
    expect(ja.settlementProgress.GroupOutputReused).toBe(
      "同じ決済の別の注文が失敗しました。ペナルティはありません。",
    );
    expect(ja.settlementProgress.FokCancelled).toBe("価格または約定可能な枚数が変わりました。");
    expect(ja.settlementProgress.title).toBe("取引の進行状況");
    expect(ja.settlementProgress.ended).toBe("取引なしで終了");
    expect(ja.settlementProgress.failed).toBe("失敗");
    expect(ja.settlementProgress.dismissAllFailures).toBe("失敗をすべて閉じる");
    expect(ja.settlementProgress.refundPending).toBe(
      "<status>返金待ち</status> <amount>{{amount}}</amount> − 手数料 · {{time}} 以降",
    );
    expect(ja.settlementProgress.refundPendingNoLock).toBe(
      "<status>返金待ち</status> − 手数料 · 注文の期限後",
    );
    expect(ja.settlementProgress.refunded).toBe("手数料を差し引いて返金しました");
    // The fee terms of the existing fee notice.
    for (const key of [
      "settlementProgress.fundsPending",
      "settlementProgress.fundsReturned",
      ...LOCKED_FUNDS_KEYS,
    ]) {
      expect(lookup(ja, key), key).toContain("ミント手数料");
      expect(lookup(ja, key), key).toContain("このウォレットに戻");
    }
    expect(lookup(ja, "settlementProgress.fundsPending")).toContain("注文の有効期限が切れた後");
    for (const key of LOCKED_FUNDS_KEYS) {
      expect(lookup(ja, key), key).toContain("{{amount}}");
      expect(lookup(ja, key), key).toContain("{{time}}まで");
    }
    expect(ja.settlementProgress.retryTrade).toContain("{{market}}");
    expect(lookup(ja, "settlementProgress.orderOnMarket")).toContain("{{market}}");
    expect(ja.settlementProgress.dismissFailure).toMatch(/閉じる$/);
    expect(ja.settlementProgress.dismissFailure).toContain("{{market}}");
  });

  it.each([
    ["en", en, "A. B."],
    ["ja", ja, "A。B。"],
  ] as const)(
    "%s joins a reason and its funds sentence as one paragraph",
    (_locale, catalogue, joined) => {
      const template = lookup(catalogue, "settlementProgress.withFunds") as string;
      const [reason, funds] = _locale === "en" ? ["A.", "B."] : ["A。", "B。"];
      expect(template.replace("{{reason}}", reason).replace("{{funds}}", funds)).toBe(joined);
    },
  );
});
