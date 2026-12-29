import { DEFAULT_SAT_MARKET_DIVISIBILITY } from "@bitcaster/client-sdk/marketUnits";
import i18n from "@/i18n";
import { formatClockTime } from "@/lib/format";
import { formatAmount } from "@/lib/formatAmount";
import { splitMarketId } from "@/lib/orderStatus";
import { futuresFeedTitle } from "@/lib/numericMarket";
import type { Notification } from "@/stores/notifications";

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The market name of one notification. */
export function notificationMarketName(n: Notification): string {
  const parts = splitMarketId(n.marketId);
  // Entries stored before titles were kept name the route outcome instead.
  return n.marketTitle ?? (parts ? parts.outcomeName : n.marketId);
}

function depositTextKey(kind: Notification["kind"]): string | null {
  if (kind === "deposit_detected") return "notification.depositDetected";
  if (kind === "deposit_below_minimum") return "notification.depositBelowMinimum";
  return kind === "deposit_received" ? "notification.depositReceived" : null;
}

function futuresTextKey(kind: Notification["kind"]): string | null {
  if (kind === "futures_ended_early") return "notification.futuresEndedEarly";
  if (kind === "futures_ended") return "notification.futuresEnded";
  return kind === "futures_next" ? "notification.futuresNext" : null;
}

/** The end of the market whose position can still move to the market of `n`, or null. */
export function moveUntil(n: Notification): number | null {
  const end = n.kind === "futures_next" ? Date.parse(n.futures?.previousEndsAt ?? "") : NaN;
  return end > Date.now() ? end : null;
}

/**
 * Text of one notification in the active language. The bell and the order
 * toast use it, so the same event reads the same in both places.
 */
export function formatNotificationText(n: Notification, t: Translate): string {
  const depositKey = depositTextKey(n.kind);
  if (depositKey) return t(depositKey, { amount: formatAmount(n.filledAmountSubunits, "sat") });
  const futuresKey = futuresTextKey(n.kind);
  if (futuresKey) {
    // A feed that this version does not know has no name.
    const name = n.futures && futuresFeedTitle(n.futures, t);
    if (!name) return t("notification.futuresNews");
    const end = moveUntil(n);
    return end === null
      ? t(futuresKey, { market: name })
      : t("notification.futuresMove", {
          market: name,
          time: formatClockTime(end, Date.now(), i18n.resolvedLanguage ?? "en"),
        });
  }
  const market = notificationMarketName(n);
  // Order amounts are share face subunits. Order entries stored before the
  // denominator was kept all come from sat markets with D = 1,000.
  const divisibility = n.divisibility ?? DEFAULT_SAT_MARKET_DIVISIBILITY;
  const shares = (amountSubunits: number) => {
    const count = amountSubunits / divisibility;
    return t("trade.shareCount", {
      count,
      formattedCount: count.toLocaleString(undefined, { maximumFractionDigits: 6 }),
    });
  };
  if (n.kind === "accepted") {
    return t("notification.accepted", { market });
  }
  if (n.kind === "Filled") {
    return t("notification.completed", {
      amount: shares(n.filledAmountSubunits ?? n.filledAmountSats ?? 0),
      market,
    });
  }
  if (n.kind === "market_closed") {
    // Entries stored before titles were kept hold only the bare condition ID.
    return n.marketTitle
      ? t("notification.marketClosed", { market: n.marketTitle })
      : t("notification.marketClosedTitle");
  }
  if (n.kind === "market_resolved") {
    return n.marketTitle
      ? t("notification.marketResolved", { market: n.marketTitle })
      : t("notification.marketResolvedTitle");
  }
  if (n.kind === "market_created") {
    if (!n.marketTitle) return t("notification.marketCreatedTitle");
    return n.creatorName
      ? t("notification.marketCreatedBy", { name: n.creatorName, market: n.marketTitle })
      : t("notification.marketCreated", { market: n.marketTitle });
  }
  if (n.kind === "position_won") {
    return t("notification.positionWon", { market });
  }
  if (n.kind === "position_lost") {
    return t("notification.positionLost", { market });
  }
  if (n.kind === "cancelled") {
    return t("notification.cancelled", { market });
  }
  if (n.kind === "expired") {
    return t("notification.expired", { market });
  }
  if (n.kind === "evicted_capacity") {
    return t("notification.evictedCapacity", { market });
  }
  if (n.kind === "rejected_capacity") {
    return t("notification.rejectedCapacity", { market });
  }
  return t("notification.failed", { market });
}
