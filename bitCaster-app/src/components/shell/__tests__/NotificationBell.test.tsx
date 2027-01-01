import { act, render, screen, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationBell } from "../NotificationBell";
import { useNotificationsStore, type Notification } from "@/stores/notifications";
import { orderFailureNoticeKey, useOrderFailureNotices } from "@/stores/orderFailureNotices";
import { useTradeRetryRequest } from "@/stores/tradeRetryRequest";
import type { CtfRangeOrderLock } from "@/lib/ctfRangeOrderFunds";
import { formatClockTime } from "@/lib/format";
import i18n from "@/i18n";
import en from "@/i18n/locales/en.json";
import ja from "@/i18n/locales/ja.json";
import release9Notifications from "./fixtures/release9-notifications.json";

// The journal read is browser storage I/O; the panel tests read a real journal.
const mocks = vi.hoisted(() => ({
  locks: {} as Record<string, CtfRangeOrderLock>,
  lockReads: [] as Array<{ scopeId: string | null; operationIds: readonly string[] }>,
}));
vi.mock("@/hooks/useCtfRangeOrderLocks", () => ({
  useCtfRangeOrderLocks: (scopeId: string | null, operationIds: readonly string[]) => {
    mocks.lockReads.push({ scopeId, operationIds });
    return mocks.locks;
  },
}));

const COND = "b".repeat(64);
const TITLE = "Will Alice win the 2026 cup?";

/** The exact shape the liked-market reconcile persisted before titles were stored. */
function persistedBareMarketClosed(): Notification {
  return {
    id: `${COND}-market_closed`,
    kind: "market_closed",
    orderId: "",
    marketId: COND,
    filledAmountSubunits: 0,
    remainingAmountSubunits: 0,
    unit: "sat",
    occurredAt: Date.now(),
    read: false,
    conditionId: COND,
    closedAt: Date.now(),
  };
}

function positionClosed(kind: "position_won" | "position_lost", outcome: string): Notification {
  return {
    id: `${COND}-${outcome}-${kind}`,
    kind,
    orderId: "",
    marketId: `${COND}-${outcome}`,
    filledAmountSubunits: 0,
    remainingAmountSubunits: 0,
    unit: "sat",
    occurredAt: Date.now(),
    read: false,
    conditionId: COND,
    marketTitle: TITLE,
  };
}

function openBell(onNavigate?: (href: string) => void) {
  render(<NotificationBell onNavigate={onNavigate} />);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("nav.notifications") }));
}

beforeEach(async () => {
  useNotificationsStore.setState({ items: [] });
  useOrderFailureNotices.setState({ notices: {} });
  useTradeRetryRequest.setState({ request: null });
  mocks.locks = {};
  mocks.lockReads = [];
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  await i18n.changeLanguage("en");
});

describe("NotificationBell market_closed", () => {
  it("shows the market title and opens the market page", () => {
    useNotificationsStore.getState().add({ ...persistedBareMarketClosed(), marketTitle: TITLE });
    let navigated: string | null = null;

    openBell((href) => (navigated = href));
    fireEvent.click(screen.getByText(`Market closed: ${TITLE}`));

    expect(navigated).toBe(`/markets/${COND}`);
  });

  it("reads a stored release 9 notice from browser storage and opens its market", async () => {
    // ADR-059 decision 5: the app adds no new market_closed notice, but it keeps showing the stored ones.
    localStorage.setItem("bitcaster-notifications", JSON.stringify(release9Notifications));
    await useNotificationsStore.persist.rehydrate();
    let navigated: string | null = null;

    openBell((href) => (navigated = href));
    fireEvent.click(screen.getByText("Market closed: Will it snow in Tokyo on Christmas?"));

    expect(navigated).toBe(`/markets/${"c".repeat(64)}`);
  });

  it("opens an old bare-ID entry on the market page without showing the raw ID", () => {
    useNotificationsStore.getState().add(persistedBareMarketClosed());
    let navigated: string | null = null;

    openBell((href) => (navigated = href));

    expect(screen.queryByText(new RegExp(COND))).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("A market you follow has closed"));
    expect(navigated).toBe(`/markets/${COND}`);
  });
});

describe("NotificationBell Futures", () => {
  const notice = (kind: Notification["kind"], feed: string, slot: string): Notification => ({
    ...persistedBareMarketClosed(),
    id: `${COND}-${kind}`,
    kind,
    futures: { feed, slot },
  });

  it.each([
    [
      notice("futures_ended_early", "usd1", "n10"),
      "US dollar 10x ended early",
      "米ドル 10xのマーケットが早期終了しました",
    ],
    [
      notice("futures_ended", "eth1", "n20"),
      "Ether 5x ended",
      "イーサ 5xのマーケットが終了しました",
    ],
    [
      notice("futures_next", "usd1", "w202703261500"),
      "The next US dollar 1x market opened",
      "次の米ドル 1xのマーケットが始まりました",
    ],
    [
      notice("futures_ended", "silver1", "n10"),
      "News about a Futures market",
      "先物マーケットのお知らせ",
    ],
  ])("shows %j in both languages and opens the market", async (item, english, japanese) => {
    useNotificationsStore.getState().add(item);
    const onNavigate = vi.fn();
    openBell(onNavigate);
    expect(screen.getByText(english)).toBeVisible();
    await act(() => i18n.changeLanguage("ja"));
    fireEvent.click(screen.getByText(japanese));
    expect(onNavigate).toHaveBeenCalledWith(`/markets/${COND}`);
    // The notice belongs to the account, so logout removes it.
    useNotificationsStore.getState().clearAccountNotices();
    expect(useNotificationsStore.getState().items).toEqual([]);
  });
});

describe("NotificationBell move of a Futures position", () => {
  const next = (previousEndsAt: string | null): Notification => ({
    ...persistedBareMarketClosed(),
    id: `${COND}-successor`,
    kind: "futures_next",
    futures: { feed: "usd1", slot: "n10", previousEndsAt },
  });

  it("names the end and opens the portfolio while a position can move", async () => {
    const end = new Date(new Date().getFullYear() + 1, 0, 8, 12);
    useNotificationsStore.getState().add(next(end.toISOString()));
    const onNavigate = vi.fn();
    openBell(onNavigate);
    expect(
      screen.getByText("US dollar 10x ends Jan 8, 12:00 PM. Positions can now be extended."),
    ).toBeVisible();
    await act(() => i18n.changeLanguage("ja"));
    fireEvent.click(
      screen.getByText("米ドル 10xは1月8日 12:00に終了します。ポジションを継続できます。"),
    );
    expect(onNavigate).toHaveBeenCalledWith("/portfolio");
  });

  it.each([null, "2026-01-08T15:00:00Z"])("names only the next market after %s", (end) => {
    useNotificationsStore.getState().add(next(end));
    const onNavigate = vi.fn();
    openBell(onNavigate);
    fireEvent.click(screen.getByText("The next US dollar 10x market opened"));
    expect(onNavigate).toHaveBeenCalledWith(`/markets/${COND}`);
  });
});

describe("NotificationBell on-chain deposits", () => {
  it.each([
    [
      "deposit_detected",
      "Bitcoin deposit detected: 50,000 sats. Waiting for confirmation.",
      "50,000 satsの送金を検出しました。承認待ちです。",
    ],
    [
      "deposit_below_minimum",
      "Bitcoin deposit below the minimum: 50,000 sats. Not credited.",
      "50,000 satsの送金は最低金額未満のため、入金に反映されません。",
    ],
    ["deposit_received", "Deposit received: 50,000 sats", "50,000 satsの入金を受け取りました"],
  ] as const)("shows %s in both languages and opens Portfolio", async (kind, english, japanese) => {
    const notice = { ...positionClosed("position_won", "Alice"), kind, marketId: "" };
    useNotificationsStore.getState().add({ ...notice, filledAmountSubunits: 50_000_000 });
    // The notice belongs to the wallet, not to the Nostr account.
    useNotificationsStore.getState().clearAccountNotices();
    const onNavigate = vi.fn();
    openBell(onNavigate);
    expect(screen.getByText(english)).toBeVisible();
    await act(() => i18n.changeLanguage("ja"));
    fireEvent.click(screen.getByText(japanese));
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/portfolio");
  });
});

describe("NotificationBell held position results", () => {
  it("opens the won position in the closed Portfolio tab", () => {
    useNotificationsStore.getState().add(positionClosed("position_won", "Alice"));
    let navigated: string | null = null;

    openBell((href) => (navigated = href));
    fireEvent.click(screen.getByText(`You won your bet on “${TITLE}”. Please cash it.`));

    expect(navigated).toBe(`/portfolio?tab=closed&position=${encodeURIComponent(`${COND}-Alice`)}`);
  });

  it("opens the lost position in the closed Portfolio tab", () => {
    useNotificationsStore.getState().add(positionClosed("position_lost", "Bob|Carol"));
    let navigated: string | null = null;

    openBell((href) => (navigated = href));
    fireEvent.click(screen.getByText(`You lost your bet on “${TITLE}” 😢`));

    expect(navigated).toBe(
      `/portfolio?tab=closed&position=${encodeURIComponent(`${COND}-Bob|Carol`)}`,
    );
  });

  it("shows the Japanese result text", async () => {
    await i18n.changeLanguage("ja");
    useNotificationsStore.getState().add(positionClosed("position_won", "Alice"));
    useNotificationsStore.getState().add(positionClosed("position_lost", "Bob"));

    openBell();

    expect(
      screen.getByText(`「${TITLE}」の予想が当たりました！換金してください。`),
    ).toBeInTheDocument();
    expect(screen.getByText(`「${TITLE}」の予想は外れました 😢`)).toBeInTheDocument();
  });
});

describe("NotificationBell result icons", () => {
  it("marks a lost position with its own icon, not the market-closed flag", () => {
    useNotificationsStore.getState().add({ ...persistedBareMarketClosed(), marketTitle: TITLE });
    useNotificationsStore.getState().add(positionClosed("position_lost", "Bob"));
    openBell();

    const icon = (text: string) =>
      screen.getByText(text).closest("button")!.querySelector("svg")!.getAttribute("class");
    const closed = icon(`Market closed: ${TITLE}`);
    const lost = icon(`You lost your bet on “${TITLE}” 😢`);
    expect(closed).toMatch(/lucide-flag/);
    expect(lost).not.toMatch(/lucide-flag/);
    expect(lost).not.toMatch(/text-amber-500/);
  });
});

describe("NotificationBell panel", () => {
  it.each(["desktop", "mobile"] as const)(
    "closes the %s panel with Escape and returns focus to the bell",
    (variant) => {
      render(<NotificationBell variant={variant} />);
      const bell = screen.getByRole("button", { name: i18n.t("nav.notifications") });
      fireEvent.click(bell);
      expect(screen.getByText(en.notification.empty)).toBeInTheDocument();

      fireEvent.keyDown(document, { key: "Escape" });

      expect(screen.queryByText(en.notification.empty)).not.toBeInTheDocument();
      expect(bell).toHaveFocus();
    },
  );

  it.each(["desktop", "mobile"] as const)(
    "returns focus to the bell when the %s panel closes with its close button",
    (variant) => {
      render(<NotificationBell variant={variant} />);
      const bell = screen.getByRole("button", { name: "Notifications" });
      fireEvent.click(bell);
      bell.blur();

      fireEvent.click(screen.getByRole("button", { name: "Close notifications" }));

      expect(screen.queryByTestId("notification-panel")).not.toBeInTheDocument();
      expect(bell).toHaveFocus();
    },
  );

  it("returns focus to the bell after a press outside the desktop panel", () => {
    render(<NotificationBell />);
    const bell = screen.getByRole("button", { name: "Notifications" });
    fireEvent.click(bell);
    bell.blur();

    fireEvent.click(screen.getByTestId("notification-backdrop"));

    expect(screen.queryByTestId("notification-panel")).not.toBeInTheDocument();
    expect(bell).toHaveFocus();
  });

  it("shows the panel of a phone in a dialog, with the focus on its close button", () => {
    render(<NotificationBell variant="mobile" />);
    const bell = screen.getByRole("button", { name: "Notifications" });
    fireEvent.click(bell);

    // The dialog of the browser keeps the focus inside the panel.
    const dialog = screen.getByRole<HTMLDialogElement>("dialog", { name: "Notifications" });
    expect(dialog.open).toBe(true);
    expect(dialog).toContainElement(screen.getByTestId("notification-panel"));
    expect(dialog).not.toContainElement(bell);
    expect(screen.getByRole("button", { name: "Close notifications" })).toHaveFocus();

    // The browser sends this event for its own ways to close a dialog.
    fireEvent(dialog, new Event("cancel", { cancelable: true }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(bell).toHaveFocus();
  });

  it("shows the desktop panel without a dialog, so the page stays in reach", () => {
    render(<NotificationBell />);
    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));

    expect(screen.getByTestId("notification-panel")).toBeVisible();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("NotificationBell panel head and groups", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const at = (id: string, occurredAt: number): Notification => ({
    ...positionClosed("position_won", id),
    marketTitle: id,
    occurredAt,
  });
  /** The entries of one group, each by the market title that its text quotes. */
  const members = (group: string) =>
    within(screen.getByRole("region", { name: group }))
      .getAllByRole("listitem")
      .map((entry) => /“(.+?)”/.exec(entry.textContent ?? "")?.[1]);
  const groupsShown = () =>
    screen
      .getAllByRole("region")
      .map((group) => [
        within(group).getByRole("heading", { level: 3 }).textContent,
        within(group).getAllByRole("listitem").length,
      ]);

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["desktop", "mobile"] as const)(
    "opens the notification settings from the gear of the %s panel",
    (variant) => {
      const onNavigate = vi.fn();
      render(<NotificationBell variant={variant} onNavigate={onNavigate} />);
      fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
      expect(screen.getByRole("heading", { level: 2, name: "Notifications" })).toHaveClass(
        variant === "mobile" ? "text-3xl" : "text-lg",
      );

      fireEvent.click(screen.getByRole("button", { name: "Notification settings" }));

      expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/settings?category=notifications");
      // The panel closed.
      expect(screen.queryByRole("heading", { name: "Notifications" })).not.toBeInTheDocument();
    },
  );

  it("groups the entries by today, the last seven days and earlier, by the local day", () => {
    // 10:00 local time. Yesterday 23:59 is not today, also when it is less than 24 hours ago.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 0, 10, 10, 0, 0));
    const midnight = new Date(2027, 0, 10).getTime();
    useNotificationsStore.setState({
      items: [
        at("now", Date.now()),
        at("midnight", midnight),
        at("yesterday", midnight - 60_000),
        at("six-days", midnight - 6 * DAY),
        at("seven-days", midnight - 6 * DAY - 1),
        at("old", midnight - 40 * DAY),
      ],
    });
    openBell();

    expect(groupsShown()).toEqual([
      ["Today", 2],
      ["Last 7 days", 2],
      ["Earlier", 2],
    ]);
    expect(members("Today")).toEqual(["now", "midnight"]);
    // With today these are seven days. The entry of one millisecond earlier is outside.
    expect(members("Last 7 days")).toEqual(["yesterday", "six-days"]);
    expect(members("Earlier")).toEqual(["seven-days", "old"]);
  });

  it("shows only the groups that have an entry, and clears all from the first one", () => {
    useNotificationsStore.setState({ items: [at("old", Date.now() - 40 * DAY)] });
    openBell();

    expect(groupsShown()).toEqual([["Earlier", 1]]);
    fireEvent.click(
      within(screen.getByRole("region", { name: "Earlier" })).getByRole("button", {
        name: "Clear all",
      }),
    );

    expect(useNotificationsStore.getState().items).toEqual([]);
    expect(screen.getByText(en.notification.empty)).toBeVisible();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear all" })).not.toBeInTheDocument();
  });

  it("names the groups and the gear in Japanese", async () => {
    await i18n.changeLanguage("ja");
    const midnight = new Date(new Date().setHours(0, 0, 0, 0)).getTime();
    useNotificationsStore.setState({
      items: [
        at("now", Date.now()),
        at("week", midnight - 2 * DAY),
        at("old", midnight - 40 * DAY),
      ],
    });
    openBell();

    expect(groupsShown().map(([name]) => name)).toEqual(["今日", "過去7日間", "それ以前"]);
    expect(screen.getByRole("button", { name: "通知設定" })).toBeVisible();
  });
});

describe("NotificationBell language", () => {
  it("names the panel controls and the entry age in Japanese", async () => {
    await i18n.changeLanguage("ja");
    useNotificationsStore.getState().add(positionClosed("position_won", "Alice"));
    render(<NotificationBell />);

    fireEvent.click(screen.getByRole("button", { name: "通知" }));

    expect(screen.getByText("たった今")).toBeInTheDocument();
    expect(screen.queryByText("Just now")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "通知を閉じる" }));
    expect(screen.queryByText("たった今")).not.toBeInTheDocument();
  });
});

describe("NotificationBell order failures", () => {
  it("does not describe a failed order as cancelled", () => {
    useNotificationsStore.getState().add({
      ...orderNotice("Failed", 0, 1_000),
      id: "order-1-failed",
    });
    let navigated: string | null = null;

    openBell((href) => (navigated = href));
    fireEvent.click(screen.getByText(`Trade failed on “${TITLE}”`));

    expect(screen.queryByText(/Order cancelled|Order failed/i)).not.toBeInTheDocument();
    expect(navigated).toBe(`/markets/${COND}`);
  });

  // The reason and the funds sentence of the notice are separate lines.
  it.each([
    [
      "en",
      "OwnOutputReused",
      "pending",
      [en.settlementProgress.OwnOutputReused, "Refund pending less fees, after the order expires"],
    ],
    [
      "ja",
      "GroupOutputReused",
      "refunded",
      [ja.settlementProgress.GroupOutputReused, ja.settlementProgress.refunded],
    ],
  ] as const)(
    "shows the recorded failure reason in the %s Failed notification, also after dismissal (%s, funds %s)",
    async (language, reason, funds, lines) => {
      await i18n.changeLanguage(language);
      useNotificationsStore.getState().add(orderNotice("Filled", 1_000, 0));
      useNotificationsStore
        .getState()
        .add({ ...orderNotice("Failed", 0, 1_000), id: "order-1-failed" });
      useOrderFailureNotices.getState().record({
        scopeId: "scope-1",
        operationId: "operation-1",
        orderId: "order-1",
        marketId: `${COND}-Yes`,
        marketTitle: null,
        reason,
      });
      if (funds !== "pending")
        useOrderFailureNotices
          .getState()
          .settleFunds({ [orderFailureNoticeKey("scope-1", "operation-1")]: funds });
      useOrderFailureNotices.getState().dismiss("scope-1", ["operation-1"]);

      openBell();

      const entries = screen.getAllByRole("listitem");
      expect(entries).toHaveLength(2);
      const failed = entries.find((entry) => entry.textContent?.includes(lines[0]));
      expect(failed).toBeDefined();
      // Only the Failed entry of the order carries the reason.
      for (const line of lines) {
        expect(failed).toHaveTextContent(line);
        expect(entries.filter((entry) => entry.textContent?.includes(line))).toHaveLength(1);
      }
    },
  );

  it("shows no reason line and no funds claim for a failure with no reason and no refund", () => {
    useNotificationsStore
      .getState()
      .add({ ...orderNotice("Failed", 0, 1_000), id: "order-1-failed" });
    useOrderFailureNotices.getState().record({
      scopeId: "scope-1",
      operationId: "operation-1",
      orderId: "order-1",
      marketId: `${COND}-Yes`,
      marketTitle: null,
      reason: "Unspecified",
    });
    useOrderFailureNotices
      .getState()
      .settleFunds({ [orderFailureNoticeKey("scope-1", "operation-1")]: "ended" });

    openBell();

    const entry = screen.getByRole("listitem");
    expect(entry).toHaveTextContent(`Trade failed on “${TITLE}”`);
    expect(entry).not.toHaveTextContent(/Refund pending|Refunded/);
  });

  describe("an engine-cancelled FOK", () => {
    const unlockAtMs = Date.UTC(2026, 10, 19, 5, 5);
    const retry = {
      conditionId: COND,
      orderRouteId: `${COND}-Yes`,
      tokenSide: "Complement" as const,
      side: "Buy" as const,
      amountSubunits: 2_000,
    };
    const lock: CtfRangeOrderLock = {
      side: "Buy",
      lockedSubunits: 1_025,
      divisibility: 1_000,
      unlockAtMs,
      retry,
    };
    const lockedSats = "Refund pending {{amount}} less fees, after {{time}}"
      .replace("{{amount}}", "1.025 sats")
      .replace("{{time}}", formatClockTime(unlockAtMs, Date.now(), "en"));
    const retryName = en.settlementProgress.retryTrade.replace("{{market}}", TITLE);

    beforeEach(() => {
      useNotificationsStore
        .getState()
        .add({ ...orderNotice("cancelled", 0, 2_000), id: "order-1-cancelled" });
      useOrderFailureNotices.getState().record({
        scopeId: "scope-1",
        operationId: "operation-1",
        orderId: "order-1",
        marketId: `${COND}-Yes`,
        marketTitle: null,
        reason: "FokCancelled",
      });
      mocks.locks = { "operation-1": lock };
    });

    it("shows the reason, the locked sats and their lock end, and Retry", () => {
      openBell();

      const entry = screen.getByRole("listitem");
      expect(entry).toHaveTextContent(`Trade failed on “${TITLE}”`);
      expect(within(entry).getByText(en.settlementProgress.FokCancelled)).toBeVisible();
      expect(entry).toHaveTextContent(lockedSats);
      expect(within(entry).getByRole("button", { name: retryName })).toBeVisible();
    });

    it("opens the market page first, then asks it for the same order", () => {
      let navigated: string | null = null;
      openBell((href) => (navigated = href));

      fireEvent.click(screen.getByRole("button", { name: retryName }));

      expect(navigated).toBe(`/markets/${COND}`);
      expect(useTradeRetryRequest.getState().request).toEqual(retry);
      // The panel closes, so the market page shows the prefilled trade form.
      expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
    });

    it.each(["evicted_capacity", "rejected_capacity"] as const)(
      "shows the locked funds and Retry on the %s entry, as the panel does",
      (kind) => {
        useNotificationsStore.setState({ items: [] });
        useNotificationsStore
          .getState()
          .add({ ...orderNotice(kind, 0, 2_000), id: `order-1-${kind}` });
        useOrderFailureNotices.setState({ notices: {} });
        useOrderFailureNotices.getState().record({
          scopeId: "scope-1",
          operationId: "operation-1",
          orderId: "order-1",
          marketId: `${COND}-Yes`,
          marketTitle: null,
          reason: "Unspecified",
        });

        openBell();

        const entry = screen.getByRole("listitem");
        expect(entry).toHaveTextContent(lockedSats);
        expect(within(entry).getByRole("button", { name: retryName })).toBeVisible();
      },
    );

    // A retry from a wallet that another browser uses can repeat the penalty.
    it("offers no Retry when this wallet was used in two places", () => {
      useOrderFailureNotices.setState({ notices: {} });
      useOrderFailureNotices.getState().record({
        scopeId: "scope-1",
        operationId: "operation-1",
        orderId: "order-1",
        marketId: `${COND}-Yes`,
        marketTitle: null,
        reason: "OwnOutputReused",
      });

      openBell();

      const entry = screen.getByRole("listitem");
      expect(within(entry).getByText(en.settlementProgress.OwnOutputReused)).toBeVisible();
      expect(entry).toHaveTextContent(lockedSats);
      expect(within(entry).queryByRole("button", { name: retryName })).toBeNull();
    });

    it("shows that the funds were returned and no Retry after the refund", () => {
      useOrderFailureNotices
        .getState()
        .settleFunds({ [orderFailureNoticeKey("scope-1", "operation-1")]: "refunded" });

      openBell();

      const entry = screen.getByRole("listitem");
      expect(within(entry).getByText(en.settlementProgress.refunded)).toBeVisible();
      expect(within(entry).queryByRole("button", { name: retryName })).toBeNull();
    });
  });

  it("shows no failure reason for an order whose settlement completed after all", () => {
    useNotificationsStore
      .getState()
      .add({ ...orderNotice("Failed", 0, 1_000), id: "order-1-failed" });
    useOrderFailureNotices.getState().record({
      scopeId: "scope-1",
      operationId: "operation-1",
      orderId: "order-1",
      marketId: `${COND}-Yes`,
      marketTitle: null,
      reason: "OwnOutputReused",
    });
    useOrderFailureNotices
      .getState()
      .settleFunds({ [orderFailureNoticeKey("scope-1", "operation-1")]: "settled" });

    openBell();

    expect(screen.getByRole("listitem")).not.toHaveTextContent(
      en.settlementProgress.OwnOutputReused,
    );
  });

  it("shows a Failed notification without a recorded reason as before", () => {
    useNotificationsStore
      .getState()
      .add({ ...orderNotice("Failed", 0, 1_000), id: "order-1-failed" });

    openBell();

    const entry = screen.getByRole("listitem");
    expect(entry).toHaveTextContent(`Trade failed on “${TITLE}”`);
    expect(entry).not.toHaveTextContent(en.settlementProgress.OwnOutputReused);
    expect(entry).not.toHaveTextContent(en.settlementProgress.GroupOutputReused);
    expect(within(entry).queryByRole("button", { name: /Retry/ })).toBeNull();
  });
});

/** An order entry as the order builders store it: share face subunits and D = 1,000. */
function orderNotice(
  kind: Notification["kind"],
  filledAmountSubunits: number,
  remainingAmountSubunits: number,
): Notification {
  return {
    id: `order-1-${kind}-${remainingAmountSubunits}`,
    kind,
    orderId: "order-1",
    // A No order on a Yes/No market uses the Yes route with the complement token.
    marketId: `${COND}-Yes`,
    filledAmountSubunits,
    remainingAmountSubunits,
    unit: "sat",
    divisibility: 1_000,
    marketTitle: TITLE,
    occurredAt: Date.now(),
    read: false,
  };
}

describe("NotificationBell order notices", () => {
  it("counts shares, not sats, and names the market", () => {
    useNotificationsStore.getState().add(orderNotice("accepted", 0, 1_000_000));
    useNotificationsStore.getState().add(orderNotice("Filled", 1_000_000, 0));

    openBell();

    expect(screen.getByText(`Order accepted on “${TITLE}”`)).toBeInTheDocument();
    expect(screen.getByText(`Order completed: 1,000 shares on “${TITLE}”`)).toBeInTheDocument();
    expect(screen.queryByText(/sats|on Yes/)).not.toBeInTheDocument();
  });

  it("shows the Japanese order text with the market title and share count", async () => {
    await i18n.changeLanguage("ja");
    useNotificationsStore.getState().add(orderNotice("Filled", 1_000_000, 0));
    useNotificationsStore.getState().add(orderNotice("cancelled", 0, 1_000));

    openBell();

    expect(screen.getByText(`「${TITLE}」の注文が完了しました: 1,000 枚`)).toBeInTheDocument();
    expect(screen.getByText(`「${TITLE}」の取引が失敗しました`)).toBeInTheDocument();
  });

  // ADR-049: entries persisted before release 4 have no title and no denominator.
  it.each([
    ["en", "Order completed: 250 shares on “Yes”"],
    ["ja", "「Yes」の注文が完了しました: 250 枚"],
  ])("reads an order entry stored before titles were kept in %s", async (language, text) => {
    await i18n.changeLanguage(language);
    useNotificationsStore.getState().add({
      id: "o-filled",
      kind: "Filled",
      orderId: "o",
      marketId: `${COND}-Yes`,
      filledAmountSubunits: 250_000,
      remainingAmountSubunits: 0,
      unit: "sat",
      occurredAt: Date.now(),
      read: false,
    });

    openBell();

    expect(screen.getByText(text)).toBeInTheDocument();
  });
});
