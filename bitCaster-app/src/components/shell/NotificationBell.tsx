import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Bell,
  Check,
  Clock,
  Settings,
  X,
  AlertCircle,
  Flag,
  TriangleAlert,
  Trophy,
  CircleX,
  CirclePlus,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  type Notification,
  type NotificationKind,
  selectUnreadCount,
  useNotificationsStore,
} from "@/stores/notifications";
import {
  isFinalFunds,
  offersRetry,
  showsOrderFailure,
  useOrderFailureNotices,
  type OrderFailureNotice,
} from "@/stores/orderFailureNotices";
import { requestTradeRetry } from "@/stores/tradeRetryRequest";
import { useWalletStore } from "@/stores/wallet";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { MobileNavItem } from "./MobileNavItem";
import { RefundLine } from "./TradeSteps";
import { orderFailureReasonText } from "@/lib/orderFailureText";
import { useCtfRangeOrderLocks } from "@/hooks/useCtfRangeOrderLocks";
import { assertNever } from "@/lib/enumDiscipline";
import { splitMarketId } from "@/lib/orderStatus";
import { portfolioClosedPositionHref } from "@/lib/portfolioRoute";
import { formatTimeAgo } from "@/lib/format";
import { formatNotificationText, moveUntil, notificationMarketName } from "@/lib/notificationText";

interface NotificationBellProps {
  /** Called when the user picks a notification — parent handles routing. */
  onNavigate?: (href: string) => void;
  /** Visual variant: desktop inline button vs. mobile bottom-nav tile. */
  variant?: "desktop" | "mobile";
}

const BADGE_BASE_CLASSES =
  "absolute min-w-[16px] h-4 px-1 rounded-full bg-[#f7931a] text-white text-[10px] font-bold flex items-center justify-center";

// Empty-array singleton so the "panel closed" subscription returns a stable
// reference — otherwise every notification-store mutation would re-render the
// bell even while it's just displaying the badge.
const EMPTY_ITEMS: Notification[] = [];
const NO_FAILURES: Readonly<Record<string, OrderFailureNotice>> = {};

const NOTIFICATION_SETTINGS_PATH = "/settings?category=notifications";
const HEAD_BUTTON =
  "flex h-10 w-10 items-center justify-center rounded-full text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white";

const GROUPS = ["today", "lastSevenDays", "earlier"] as const;
type NotificationGroup = (typeof GROUPS)[number];

/** Today starts at local midnight. With today, the six days before it are the last seven days. */
function notificationGroup(occurredAt: number, now: Date): NotificationGroup {
  const day = (offset: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).getTime();
  if (occurredAt >= day(0)) return "today";
  return occurredAt >= day(-6) ? "lastSevenDays" : "earlier";
}

export function NotificationBell({ onNavigate, variant = "desktop" }: NotificationBellProps) {
  const { t } = useTranslation();
  const mobile = variant === "mobile";
  const headingId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setIsOpen(false), []);
  const unreadCount = useNotificationsStore(selectUnreadCount);
  const items = useNotificationsStore((s) => (isOpen ? s.items : EMPTY_ITEMS));
  const notices = useOrderFailureNotices((s) => (isOpen ? s.notices : NO_FAILURES));
  const failures = useMemo(
    () =>
      new Map(
        Object.values(notices)
          .filter(showsOrderFailure)
          .map((notice) => [notice.orderId, notice] as const),
      ),
    [notices],
  );
  // Only the journal of the current wallet can name the locked funds.
  const scopeId = browserWalletScopeIdFromMnemonic(useWalletStore((s) => s.mnemonic));
  const pendingOperations = useMemo(
    () =>
      [...failures.values()]
        .filter((notice) => notice.scopeId === scopeId && !isFinalFunds(notice.funds))
        .map((notice) => notice.operationId),
    [failures, scopeId],
  );
  const locks = useCtfRangeOrderLocks(scopeId, pendingOperations);
  const markAllRead = useNotificationsStore((s) => s.markAllRead);
  const clear = useNotificationsStore((s) => s.clear);

  // Mark everything read the moment the panel opens. The user has "seen"
  // them; the badge should reflect that even if they click away without
  // interacting with any individual entry.
  useEffect(() => {
    if (isOpen && unreadCount > 0) markAllRead();
  }, [isOpen, unreadCount, markAllRead]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen, close]);

  // The panel of a phone covers the bell, so the focus starts on its close button.
  // Every way to close the panel returns the focus to the bell.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (isOpen) {
      wasOpen.current = true;
      if (mobile) closeRef.current?.focus();
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    triggerRef.current?.focus();
  }, [isOpen, mobile]);

  const groups = useMemo(() => {
    const now = new Date();
    return GROUPS.map((group) => ({
      group,
      entries: items.filter((n) => notificationGroup(n.occurredAt, now) === group),
    })).filter(({ entries }) => entries.length > 0);
  }, [items]);

  const handleNotificationClick = (n: Notification) => {
    close();
    const href = notificationHref(n);
    if (href !== null && onNavigate) onNavigate(href);
  };

  /** Retry opens the market page first; that page prefills the trade form. */
  const handleRetry = (failure: OrderFailureNotice) => {
    const lock = locks?.[failure.operationId];
    if (lock === undefined) return;
    close();
    requestTradeRetry(lock.retry);
    onNavigate?.(`/markets/${lock.retry.conditionId}`);
  };

  const renderEntry = (n: Notification) => {
    const failure = carriesFailureReason(n.kind) ? failures.get(n.orderId) : undefined;
    const lock = failure === undefined ? null : (locks?.[failure.operationId] ?? null);
    const pending = failure !== undefined && !isFinalFunds(failure.funds);
    const reason = failure === undefined ? null : orderFailureReasonText(t, failure.reason);
    // A pending refund of this wallet waits for the journal read.
    return (
      <li key={n.id}>
        <button
          onClick={() => handleNotificationClick(n)}
          className="w-full text-left px-4 py-3 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-start gap-3"
        >
          <NotificationIcon kind={n.kind} />
          <div className="flex-1 min-w-0">
            <div className="text-sm text-slate-900 dark:text-slate-100">
              {formatNotificationText(n, t)}
            </div>
            {reason !== null && (
              <div className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">{reason}</div>
            )}
            {failure && !(pending && failure.scopeId === scopeId && locks === undefined) && (
              <RefundLine funds={failure.funds} lock={lock} />
            )}
            <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {formatTimeAgo(n.occurredAt)}
            </div>
          </div>
        </button>
        {failure !== undefined && pending && lock !== null && offersRetry(failure.reason) && (
          <div className="-mt-2 pb-1 pl-11 pr-4">
            <button
              type="button"
              className="-ml-2 inline-flex min-h-11 items-center rounded px-2 text-sm font-medium text-slate-900 underline hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-slate-700"
              aria-label={t("settlementProgress.retryTrade", {
                market: notificationMarketName(n),
              })}
              onClick={() => handleRetry(failure)}
            >
              {t("settlementProgress.retry")}
            </button>
          </div>
        )}
      </li>
    );
  };

  const badge =
    unreadCount > 0 ? (
      // A new count is a new badge: it pops in again.
      <span
        key={unreadCount}
        className={`${BADGE_BASE_CLASSES} animate-enter-pop ${mobile ? "-top-1 -right-1.5" : "-top-0.5 -right-0.5"}`}
      >
        {unreadCount > 99 ? "99+" : unreadCount}
      </span>
    ) : null;

  const trigger = mobile ? (
    <MobileNavItem ref={triggerRef} label={t("nav.notifications")} onClick={() => setIsOpen(true)}>
      <div className="relative">
        <Bell className="h-6 w-6" />
        {badge}
      </div>
    </MobileNavItem>
  ) : (
    <button
      ref={triggerRef}
      onClick={() => setIsOpen(!isOpen)}
      className="relative p-2 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors"
      aria-label={t("nav.notifications")}
    >
      <Bell className="w-5 h-5" />
      {badge}
    </button>
  );

  const panel = isOpen && (
    <div
      data-testid="notification-panel"
      className={
        mobile
          ? "fixed inset-0 flex flex-col bg-slate-50 dark:bg-slate-950"
          : "absolute right-0 z-50 mt-2 flex max-h-[70vh] w-80 animate-enter-drop flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-800"
      }
    >
      <div
        className={
          mobile
            ? "flex items-center gap-1 px-4 pb-2 pt-4"
            : "flex items-center gap-1 border-b border-slate-200 py-2 pl-4 pr-2 dark:border-slate-700"
        }
      >
        <h2
          className={`min-w-0 flex-1 font-bold text-slate-900 dark:text-white ${
            mobile ? "text-3xl" : "text-lg"
          }`}
        >
          {t("nav.notifications")}
        </h2>
        <button
          type="button"
          onClick={() => {
            close();
            onNavigate?.(NOTIFICATION_SETTINGS_PATH);
          }}
          className={HEAD_BUTTON}
          aria-label={t("notification.settings")}
          title={t("notification.settings")}
        >
          <Settings className="h-[22px] w-[22px]" aria-hidden="true" />
        </button>
        <button
          ref={closeRef}
          type="button"
          onClick={close}
          className={HEAD_BUTTON}
          aria-label={t("notification.close")}
        >
          <X className="h-[22px] w-[22px]" aria-hidden="true" />
        </button>
      </div>

      <div className="overflow-y-auto flex-1">
        {items.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            {t("notification.empty")}
          </div>
        ) : (
          groups.map(({ group, entries }, index) => (
            <section key={group} aria-labelledby={`${headingId}-${group}`}>
              <div className="flex min-h-11 items-center justify-between gap-3 px-4 pt-2">
                <h3
                  id={`${headingId}-${group}`}
                  className="text-sm font-semibold text-slate-500 dark:text-slate-400"
                >
                  {t(`notification.${group}`)}
                </h3>
                {index === 0 && (
                  <button
                    type="button"
                    onClick={clear}
                    className="-mr-2 rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-100"
                  >
                    {t("common.clearAll")}
                  </button>
                )}
              </div>
              <ul className="divide-y divide-slate-200 dark:divide-white/10">
                {entries.map(renderEntry)}
              </ul>
            </section>
          ))
        )}
      </div>
    </div>
  );

  return (
    <div className="relative">
      {trigger}
      {panel &&
        (mobile ? (
          // A dialog of the browser: nothing behind the panel takes the focus.
          <NativeDialog ariaLabel={t("nav.notifications")} onDismiss={close}>
            {() => panel}
          </NativeDialog>
        ) : (
          <>
            <div
              data-testid="notification-backdrop"
              className="fixed inset-0 z-40"
              onClick={close}
            />
            {panel}
          </>
        ))}
    </div>
  );
}

function NotificationIcon({ kind }: { kind: Notification["kind"] }) {
  if (kind === "accepted" || kind === "deposit_received") {
    return <Check className="w-4 h-4 text-emerald-500 flex-shrink-0 mt-0.5" />;
  }
  if (kind === "deposit_detected") {
    return <Clock className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />;
  }
  if (kind === "deposit_below_minimum") {
    return <TriangleAlert className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />;
  }
  if (kind === "Filled") {
    return <Check className="w-4 h-4 text-green-500 flex-shrink-0 mt-0.5" />;
  }
  if (
    kind === "market_closed" ||
    kind === "market_resolved" ||
    kind === "futures_ended" ||
    kind === "futures_ended_early"
  ) {
    return <Flag className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />;
  }
  if (kind === "market_created" || kind === "futures_next") {
    return <CirclePlus className="w-4 h-4 text-blue-500 flex-shrink-0 mt-0.5" />;
  }
  if (kind === "position_lost") {
    return <CircleX className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />;
  }
  if (kind === "position_won") {
    return <Trophy className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />;
  }
  return <AlertCircle className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" />;
}

/**
 * Only the entry that ends an order without a trade shows the failure notice,
 * as the panel does: a failed settlement, a cancelled FOK, an expired order,
 * or an order that the order book capacity removed or refused.
 */
function carriesFailureReason(kind: NotificationKind): boolean {
  switch (kind) {
    case "Failed":
    case "cancelled":
    case "expired":
    case "evicted_capacity":
    case "rejected_capacity":
      return true;
    case "deposit_detected":
    case "deposit_below_minimum":
    case "deposit_received":
    case "accepted":
    case "Filled":
    case "market_closed":
    case "market_resolved":
    case "market_created":
    case "futures_ended":
    case "futures_ended_early":
    case "futures_next":
    case "position_won":
    case "position_lost":
      return false;
    default:
      return assertNever(kind);
  }
}

/**
 * Order entries open their market. A market entry stores the bare condition
 * ID. A held-position result opens that position in Portfolio.
 */
function notificationHref(n: Notification): string | null {
  switch (n.kind) {
    case "deposit_detected":
    case "deposit_below_minimum":
    case "deposit_received":
      return "/portfolio";
    case "market_closed":
    case "market_resolved":
    case "market_created":
    case "futures_ended":
    case "futures_ended_early":
    case "futures_next": {
      if (moveUntil(n) !== null) return "/portfolio";
      const conditionId = n.conditionId || n.marketId;
      return conditionId ? `/markets/${conditionId}` : null;
    }
    case "position_won":
    case "position_lost":
      return portfolioClosedPositionHref(n.marketId);
    default: {
      const parts = splitMarketId(n.marketId);
      return parts ? `/markets/${parts.conditionId}` : null;
    }
  }
}
