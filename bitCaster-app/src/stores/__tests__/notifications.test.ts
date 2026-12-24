import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatNotificationText } from "@/lib/notificationText";
import i18n from "@/i18n";
import { type Notification, selectUnreadCount, useNotificationsStore } from "../notifications";

function makeNotification(id: string, overrides: Partial<Notification> = {}): Notification {
  return {
    id,
    kind: "Filled",
    orderId: "order-1",
    marketId: "cond-Alice",
    filledAmountSubunits: 100,
    remainingAmountSubunits: 0,
    unit: "sat",
    occurredAt: 1_700_000_000_000,
    read: false,
    ...overrides,
  };
}

beforeEach(() => {
  useNotificationsStore.setState({ items: [] });
});

afterEach(() => {
  useNotificationsStore.setState(useNotificationsStore.getInitialState());
  useNotificationsStore.persist.clearStorage();
});

describe("useNotificationsStore", () => {
  it("syncs the bell without a mounted wallet and handles storage clear", () => {
    const key = "bitcaster-notifications";
    const items = [
      makeNotification("credit", { kind: "deposit_received", filledAmountSubunits: 3000 }),
    ];
    localStorage.setItem(key, JSON.stringify({ state: { items }, version: 0 }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
    const notices = useNotificationsStore.getState().items;
    expect(notices).toEqual(items);
    expect(formatNotificationText(notices[0], i18n.t)).toBe("Deposit received: 3 sats");
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(useNotificationsStore.getState().items).toEqual([]);
  });

  it("drops stored entries of the kinds that the bell does not show", () => {
    const key = "bitcaster-notifications";
    const completed = makeNotification("order-1-filled");
    const items = ["Matched", "partially_filled"].map((kind) => ({ ...completed, id: kind, kind }));
    localStorage.setItem(
      key,
      JSON.stringify({ state: { items: [...items, completed] }, version: 0 }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key }));
    expect(useNotificationsStore.getState().items).toEqual([completed]);
  });

  it("prepends new notifications so latest comes first", () => {
    useNotificationsStore.getState().add(makeNotification("a", { occurredAt: 1 }));
    useNotificationsStore.getState().add(makeNotification("b", { occurredAt: 2 }));

    const items = useNotificationsStore.getState().items;
    expect(items.map((i) => i.id)).toEqual(["b", "a"]);
  });

  it("dedups by id — re-adding the same notification is a no-op", () => {
    useNotificationsStore.getState().add(makeNotification("a"));
    useNotificationsStore.getState().add(makeNotification("a"));

    expect(useNotificationsStore.getState().items).toHaveLength(1);
  });

  it("caps the list at 100 entries, dropping the oldest", () => {
    for (let i = 0; i < 105; i++) {
      useNotificationsStore.getState().add(makeNotification(`n-${i}`));
    }
    const items = useNotificationsStore.getState().items;
    expect(items).toHaveLength(100);
    // Newest at front, oldest that survived is n-5 (0..4 were evicted).
    expect(items[0].id).toBe("n-104");
    expect(items[items.length - 1].id).toBe("n-5");
  });

  it("selectUnreadCount returns only unread", () => {
    useNotificationsStore.getState().add(makeNotification("a"));
    useNotificationsStore.getState().add(makeNotification("b", { read: true }));
    useNotificationsStore.getState().add(makeNotification("c"));

    expect(selectUnreadCount(useNotificationsStore.getState())).toBe(2);
  });

  it("markAllRead flips every unread entry and is a no-op when already read", () => {
    useNotificationsStore.getState().add(makeNotification("a"));
    useNotificationsStore.getState().add(makeNotification("b"));

    const before = useNotificationsStore.getState().items;
    useNotificationsStore.getState().markAllRead();
    const after = useNotificationsStore.getState().items;

    expect(after.every((n) => n.read)).toBe(true);
    // Reference equality shouldn't change when nothing needed updating.
    useNotificationsStore.getState().markAllRead();
    expect(useNotificationsStore.getState().items).toBe(after);
    // Sanity: before/after are distinct references.
    expect(before).not.toBe(after);
  });

  it("clear empties the list", () => {
    useNotificationsStore.getState().add(makeNotification("a"));
    useNotificationsStore.getState().clear();
    expect(useNotificationsStore.getState().items).toEqual([]);
  });
});
