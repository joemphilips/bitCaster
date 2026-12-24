import { formatMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { assertNever } from "@/lib/enumDiscipline";
import { formatClockTime } from "@/lib/format";
import type { CtfRangeOrderLock } from "@/lib/ctfRangeOrderFunds";
import {
  orderFailureReasonTextKey,
  type OrderFailureFunds,
  type OrderFailureReason,
} from "@/stores/orderFailureNotices";

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The journal facts that let a pending funds sentence name the amount and the time. */
export interface FundsLockText {
  readonly lock: CtfRangeOrderLock | null;
  /** The active language, for the clock time when the lock ends. */
  readonly locale: string;
}

const NO_LOCK: FundsLockText = { lock: null, locale: "en" };

/**
 * The funds sentence carries the fee clause (ADR-040, section 7). A pending
 * refund names the locked amount and the clock time when the lock ends, when
 * the journal gives them. A journal that ended without a refund gets no funds
 * claim. Nothing shows a settled order as a failure.
 */
export function refundText(
  t: Translate,
  funds: OrderFailureFunds,
  { lock, locale }: FundsLockText,
) {
  switch (funds) {
    case "pending":
      return lock === null
        ? {
            i18nKey: "settlementProgress.refundPendingNoLock",
            walletKey: "settlementProgress.fundsPending",
          }
        : {
            i18nKey: "settlementProgress.refundPending",
            walletKey:
              lock.side === "Buy"
                ? "settlementProgress.fundsLockedSats"
                : "settlementProgress.fundsLockedShares",
            values: lockedFundsValues(t, lock, locale),
          };
    case "refunded":
      return {
        i18nKey: "settlementProgress.refunded",
        walletKey: "settlementProgress.fundsReturned",
      };
    case "ended":
    case "settled":
      return null;
    default:
      return assertNever(funds);
  }
}

/** A reason and its funds sentence as one paragraph, in the active language. */
export function withFundsSentence(
  t: Translate,
  reason: string,
  funds: OrderFailureFunds,
  lock: FundsLockText = NO_LOCK,
): string {
  const line = refundText(t, funds, lock);
  return line === null
    ? reason
    : t("settlementProgress.withFunds", { reason, funds: t(line.walletKey, line.values) });
}

/** The reason line of a failure notice, or null when the cause is not known. */
export function orderFailureReasonText(t: Translate, reason: OrderFailureReason): string | null {
  const key = orderFailureReasonTextKey(reason);
  return key === null ? null : t(key);
}

const MINUTE_MS = 60_000;

/**
 * Sats for a Buy, shares for a Sell: the asset that the authorization offered.
 * The clock time shows no seconds, so it rounds the lock end up to the next
 * minute. A time that is too early would promise the funds before the refund.
 */
function lockedFundsValues(t: Translate, lock: CtfRangeOrderLock, locale: string) {
  const endsAtMs = Math.ceil(lock.unlockAtMs / MINUTE_MS) * MINUTE_MS;
  const time = formatClockTime(endsAtMs, Date.now(), locale);
  switch (lock.side) {
    case "Buy":
      return {
        amount: formatMarketSubunits(lock.lockedSubunits, "sat"),
        time,
      };
    case "Sell": {
      const shares = lock.lockedSubunits / lock.divisibility;
      return {
        count: shares,
        amount: t("trade.shareCount", {
          count: shares,
          formattedCount: shares.toLocaleString(locale, { maximumFractionDigits: 6 }),
        }),
        time,
      };
    }
    default:
      return assertNever(lock.side);
  }
}
