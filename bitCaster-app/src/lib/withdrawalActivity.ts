import type { DurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import { mapOutgoingCashuWithdrawalActivity } from "@bitcaster/client-sdk/outgoingCashuActivity";
import { useActivityLogStore } from "@/stores/activity-log";

/**
 * Record the Activity row of a bearer Ecash withdrawal. The row is keyed by
 * the transfer, so each later observation updates the same row: pending while
 * the token is retained, completed when spent, failed when reclaimed.
 */
export function recordBearerWithdrawalActivity(
  walletId: string,
  transfer: DurableOutgoingCashuTransfer,
): void {
  try {
    const item = mapOutgoingCashuWithdrawalActivity({
      walletId,
      transfer,
      createdAtMs: Date.now(),
    });
    if (item !== null) useActivityLogStore.getState().recordWithdrawal(item);
  } catch (error) {
    // The Activity row is display data. The durable transfer is the withdrawal.
    console.warn("[activity] bearer withdrawal row was not recorded", error);
  }
}

/** Record a paid Lightning withdrawal once. The operation key names the durable melt. */
export function recordLightningWithdrawalActivity(input: {
  readonly walletId: string;
  readonly operationKey: string;
  readonly amountMsat: number;
  readonly invoice: string | null;
}): void {
  try {
    useActivityLogStore.getState().recordWithdrawal({
      id: `lightning-withdrawal:${input.operationKey}`,
      walletId: input.walletId,
      type: "withdrawal",
      amountSubunits: input.amountMsat,
      baseAsset: "sat",
      date: new Date().toISOString(),
      status: "completed",
      txId: null,
      lightningInvoice: input.invoice,
    });
  } catch (error) {
    // The Activity row is display data. The durable melt is the withdrawal.
    console.warn("[activity] Lightning withdrawal row was not recorded", error);
  }
}
