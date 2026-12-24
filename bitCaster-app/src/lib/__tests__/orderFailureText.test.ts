import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { RefundLine } from "@/components/shell/TradeSteps";
import type { OrderFailureFunds } from "@/stores/orderFailureNotices";
import i18n from "@/i18n";
import type { CtfRangeOrderLock } from "../ctfRangeOrderFunds";

function refund(funds: OrderFailureFunds, lock: CtfRangeOrderLock | null = null) {
  const view = render(createElement(RefundLine, { funds, lock }));
  const text = view.container.firstChild?.textContent ?? null;
  view.unmount();
  return text;
}

function lock(unlockAtMs: number): CtfRangeOrderLock {
  return {
    side: "Buy",
    lockedSubunits: 1_250_000,
    divisibility: 1_000,
    unlockAtMs,
    retry: {
      conditionId: "condition",
      orderRouteId: "condition-Yes",
      tokenSide: "Outcome",
      side: "Buy",
      amountSubunits: 2_000,
    },
  };
}

describe("refund line", () => {
  beforeEach(async () => {
    // Local times on one day, so the line shows the time alone in any time zone.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 19, 14, 0));
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names shares and only claims a refund when known", async () => {
    expect(refund("pending")).toBe("Refund pending less fees, after the order expires");
    expect(refund("refunded")).toBe("Refunded, less fees");
    expect(refund("ended")).toBeNull();
    expect(refund("settled")).toBeNull();
    await i18n.changeLanguage("ja");
    const sell = {
      ...lock(new Date(2026, 10, 19, 14, 5).getTime()),
      side: "Sell" as const,
      lockedSubunits: 25000,
    };
    expect(refund("pending", sell)).toBe("返金待ち 25 枚 − 手数料 · 14:05 以降");
  });

  // The clock time has no seconds. A time that is too early would promise the
  // funds before the refund can start.
  it.each([
    ["one second after a minute", new Date(2026, 10, 19, 14, 4, 1)],
    ["the end of a minute", new Date(2026, 10, 19, 14, 4, 59, 999)],
    ["an exact minute", new Date(2026, 10, 19, 14, 5, 0)],
  ])("rounds a lock end at %s up to the next minute", (_case, unlockAt) => {
    expect(refund("pending", lock(unlockAt.getTime()))).toMatch(
      /^Refund pending 1,250 sats less fees, after 2:05\sPM$/u,
    );
  });
});
