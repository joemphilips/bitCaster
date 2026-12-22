import { beforeEach, describe, expect, it } from "vitest";
import { useNotificationsStore } from "@/stores/notifications";
import { addOrderAcceptedNotification } from "../orderNotifications";
import {
  buildOrderLifecycleNotifications,
  buildOrderStatusNotifications,
  type OrderStatusResponse,
} from "../orderStatus";

describe("bell entries of one order", () => {
  const trade = {
    orderId: "881ac8f5-0000-4000-8000-000000000000",
    marketId: `${"c".repeat(64)}-Yes`,
    baseAsset: "sat" as const,
    divisibility: 1_000 as const,
    amountSubunits: 10_000,
    marketTitle: "Will it rain?",
  };

  beforeEach(() => {
    useNotificationsStore.setState({ items: [] });
  });

  // The order hub delta and the status read both report each status.
  it("shows accepted, then completed once, and nothing for the reservation between them", () => {
    const add = useNotificationsStore.getState().add;
    addOrderAcceptedNotification({
      add,
      orderId: trade.orderId,
      marketId: trade.marketId,
      marketTitle: trade.marketTitle,
      divisibility: trade.divisibility,
      requestedAmountSubunits: trade.amountSubunits,
      now: 1,
    });
    for (const status of ["matched", "filled"] as const) {
      for (const notification of [
        ...buildOrderLifecycleNotifications(status, 0, trade, 2),
        ...buildOrderStatusNotifications(
          {
            status,
            remainingAmountSubunits: 0,
            filledAmountSubunits: trade.amountSubunits,
          } as OrderStatusResponse,
          trade,
          3,
        ),
      ])
        add(notification);
    }

    const items = useNotificationsStore.getState().items;
    expect(items.map((item) => item.kind)).toEqual(["Filled", "accepted"]);
    // The bell counts shares with the denominator and quotes the market title.
    for (const item of items) {
      expect(item).toMatchObject({ marketTitle: "Will it rain?", divisibility: 1_000 });
    }
  });
});
