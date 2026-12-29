import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { MarketBaseAsset } from "@bitcaster/client-sdk/marketUnits";
import { assertNever } from "@/lib/enumDiscipline";
import type { NumericFacts } from "@/lib/numericMarket";
import type { ProductMarketDivisibility } from "@/types/market";

/**
 * Cap on how many notifications we keep in memory / localStorage. Once the
 * list passes this, the oldest entries fall off. 100 is generous for a UI
 * that shows a handful per session — it just exists so the persisted blob
 * doesn't grow without bound across many trades.
 */
const MAX_NOTIFICATIONS = 100;

/**
 * Mirrors the engine's final order statuses so the bell can render without
 * translating between a separate vocabulary. The other statuses never produce
 * a notification.
 *
 * `deposit_received` reports each increase in the cumulative issued amount
 * of one on-chain deposit quote. It belongs to the wallet, as `deposit_detected`
 * and `deposit_below_minimum` do: the first sight of one on-chain payment that
 * waits for its credit, or that is too small to get one.
 * `market_closed` is not an order status. It is a market-lifecycle event the
 * client detects for the user's bookmarked ("liked") markets (P22 Link G).
 * `position_won` and `position_lost` report the verified result of a market in
 * which a wallet holds outcome tokens, once for each wallet and condition.
 * `market_resolved` and `market_created` come from the catch-up read of the
 * account (ADR-059 decision 7): a bookmarked market resolved, or a followed
 * user created a market. `futures_ended`, `futures_ended_early` and
 * `futures_next` come from the same read: a bookmarked Futures market ended, or
 * the market after it opened. These kinds carry no order fields.
 */
export type NotificationKind =
  | "accepted"
  | "Filled"
  | "cancelled"
  | "expired"
  | "evicted_capacity"
  | "rejected_capacity"
  | "Failed"
  | "market_closed"
  | "deposit_detected"
  | "deposit_below_minimum"
  | "deposit_received"
  | "position_won"
  | "position_lost"
  | "market_resolved"
  | "market_created"
  | "futures_ended"
  | "futures_ended_early"
  | "futures_next";

/**
 * The notices of the logged-in account, not of the wallet. Logout clears them
 * (ADR-059 decision 4). A `market_closed` notice came from a bookmark.
 */
export function isAccountNotification(kind: NotificationKind): boolean {
  switch (kind) {
    case "market_closed":
    case "market_resolved":
    case "market_created":
    case "futures_ended":
    case "futures_ended_early":
    case "futures_next":
      return true;
    case "accepted":
    case "Filled":
    case "cancelled":
    case "expired":
    case "evicted_capacity":
    case "rejected_capacity":
    case "Failed":
    case "deposit_detected":
    case "deposit_below_minimum":
    case "deposit_received":
    case "position_won":
    case "position_lost":
      return false;
    default:
      return assertNever(kind);
  }
}

export interface Notification {
  /**
   * Stable, content-derived identifier so the poller can emit the same
   * notification twice (across reloads, retries, etc.) without creating
   * duplicate bell entries. Format:
   *
   *   filled / cancelled / failed → `{orderId}-{status}` (terminal, one per order)
   *   deposit_received → `deposit:{quoteRecordId}:{amountIssued}`
   *   deposit_detected / deposit_below_minimum →
   *     `deposit-detected:{quoteRecordId}:{outpoint}` (one per payment)
   *   market_closed      → `{conditionId}-market_closed` (one per liked market)
   *   market_resolved / market_created → the engine notice identity
   *     `{conditionId}-resolved` or `{conditionId}-created`
   *   futures_ended / futures_ended_early / futures_next → the engine notice
   *     identity `{conditionId}-ended` or `{conditionId}-successor`
   *   position_won / position_lost → `{conditionId}-position_result-{walletScopeId}`
   *     (one per wallet and condition)
   */
  id: string;
  kind: NotificationKind;
  /**
   * Owning order. Empty for non-order notifications, which are keyed on the
   * market instead.
   */
  orderId: string;
  /**
   * `{conditionId}-{outcomeName}` for order and position kinds. The bare
   * condition ID for the market kinds.
   */
  marketId: string;
  /** Absolute market subunits filled at the moment this notification was generated. */
  filledAmountSubunits: number;
  /** Market subunits remaining on the order at the moment this notification was generated. */
  remainingAmountSubunits: number;
  /** Legacy persisted field; new notifications use filledAmountSubunits. */
  filledAmountSats?: number;
  /** Legacy persisted field; new notifications use remainingAmountSubunits. */
  remainingAmountSats?: number;
  /** Explicit product base asset used to format amount fields. */
  unit: MarketBaseAsset;
  /**
   * Registered market denominator of an order entry. The amount fields are
   * share face subunits, so the bell divides by it to count shares. Order
   * entries stored before it was kept lack it.
   */
  divisibility?: ProductMarketDivisibility;
  /** Unix ms. */
  occurredAt: number;
  read: boolean;

  /**
   * Market title when the entry was created. Order and closed-market entries
   * created before titles were stored lack it.
   */
  marketTitle?: string;

  // ── market and position kinds ────────────────────────────────────────────
  /** Condition the market belongs to. */
  conditionId?: string;
  /** The shown name of the creator (ADR-057) of a market_created entry. Absent when the name was unknown. */
  creatorName?: string;
  /**
   * The market of a futures kind. The bell makes its name in the active language. `previousEndsAt` of a
   * `futures_next` entry is the end of the market before it, when that market was still open.
   */
  futures?: Pick<NumericFacts, "feed" | "slot"> & { previousEndsAt?: string | null };
  /** Unix ms the market was observed closed. */
  closedAt?: number;
}

/** Kinds that earlier versions stored and the bell does not show. */
const RETIRED_KINDS: ReadonlySet<string> = new Set(["Matched", "partially_filled"]);

interface NotificationState {
  items: Notification[];
  /**
   * The account and the notice identities of its last catch-up read. A notice
   * that the bell showed once does not come back after "Clear all".
   */
  accountNotices: { subject: string; ids: string[] } | null;
  add: (n: Notification) => void;
  /** Adds the notices of a catch-up read that the bell did not show before, by time. */
  addAccountNotices: (subject: string, notices: Notification[]) => void;
  /** Removes the account notices and their record. Wallet notices stay. */
  clearAccountNotices: () => void;
  markAllRead: () => void;
  clear: () => void;
}

/** The identities of a catch-up read that the bell did not show before. */
export function newAccountNoticeIds(
  state: Pick<NotificationState, "items" | "accountNotices">,
  subject: string,
  ids: readonly string[],
): string[] {
  const shown = new Set(state.items.map((n) => n.id));
  if (state.accountNotices?.subject === subject)
    for (const id of state.accountNotices.ids) shown.add(id);
  return ids.filter((id) => !shown.has(id));
}

/**
 * Unread count. Exposed as a selector helper to avoid re-subscribing the
 * bell to the whole items array for every render elsewhere.
 */
export const selectUnreadCount = (s: NotificationState): number =>
  s.items.reduce((c, n) => (n.read ? c : c + 1), 0);

export const useNotificationsStore = create<NotificationState>()(
  persist(
    (set) => ({
      items: [],
      accountNotices: null,
      add: (n) => {
        set((s) => {
          if (s.items.some((x) => x.id === n.id)) return s;
          const next = [n, ...s.items];
          if (next.length > MAX_NOTIFICATIONS) next.length = MAX_NOTIFICATIONS;
          return { items: next };
        });
      },
      addAccountNotices: (subject, notices) => {
        set((s) => {
          const ids = notices.map((n) => n.id);
          const added = new Set(newAccountNoticeIds(s, subject, ids));
          // A catch-up notice can be older than a wallet notice, so the oldest falls off first.
          const items = [...notices.filter((n) => added.has(n.id)), ...s.items]
            .sort((a, b) => b.occurredAt - a.occurredAt)
            .slice(0, MAX_NOTIFICATIONS);
          return { items, accountNotices: { subject, ids } };
        });
      },
      clearAccountNotices: () =>
        set((s) => ({
          items: s.items.filter((n) => !isAccountNotification(n.kind)),
          accountNotices: null,
        })),
      markAllRead: () => {
        set((s) => {
          if (s.items.every((n) => n.read)) return s;
          return { items: s.items.map((n) => (n.read ? n : { ...n, read: true })) };
        });
      },
      clear: () => set({ items: [] }),
    }),
    {
      name: "bitcaster-notifications",
      // Rehydration after removal must also discard the old in-memory notices.
      merge: (stored, current) => {
        const saved = stored as Partial<NotificationState> | undefined;
        return {
          ...current,
          accountNotices: saved?.accountNotices ?? null,
          items: (saved?.items ?? []).filter((n) => !RETIRED_KINDS.has(n.kind)),
        };
      },
    },
  ),
);

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== useNotificationsStore.persist.getOptions().name) return;
    void useNotificationsStore.persist.rehydrate();
  });
}
