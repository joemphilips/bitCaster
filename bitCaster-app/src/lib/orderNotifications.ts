import type { Notification } from "@/stores/notifications";
import type { ProductMarketDivisibility } from "@/types/market";

interface OrderAcceptedNotificationInput {
  add: (notification: Notification) => void;
  orderId: string;
  marketId: string;
  marketTitle: string;
  divisibility: ProductMarketDivisibility;
  requestedAmountSubunits: number;
  now?: number;
}

/** The order status reader adds the final entry of the order (orderStatus.ts). */
export function addOrderAcceptedNotification({
  add,
  orderId,
  marketId,
  marketTitle,
  divisibility,
  requestedAmountSubunits,
  now = Date.now(),
}: OrderAcceptedNotificationInput): void {
  add({
    id: `${orderId}-accepted`,
    kind: "accepted",
    orderId,
    marketId,
    marketTitle,
    filledAmountSubunits: 0,
    remainingAmountSubunits: requestedAmountSubunits,
    unit: "sat",
    divisibility,
    occurredAt: now,
    read: false,
  });
}
