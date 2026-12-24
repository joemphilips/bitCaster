import type { AccountRemovalMarker } from "./browserAccountState";

/**
 * Tell the other tabs of this browser that the account was removed. A storage event is not
 * sufficient: when a tab is suspended and another wallet is stored before it wakes, the tab reads
 * only the new wallet. It then keeps the notices of the removed account and stores them again. A
 * suspended tab runs the queued message when it wakes.
 */
const REMOVED = "account-removed";

let channel: BroadcastChannel | null = null;

function removalChannel(): BroadcastChannel | null {
  channel ??=
    typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("bitcaster-account");
  return channel;
}

export function announceAccountRemoval(marker: AccountRemovalMarker): void {
  removalChannel()?.postMessage({ type: REMOVED, ...marker });
}

/** Run `listener` when another tab removes the account. */
export function onAccountRemoval(listener: (marker: AccountRemovalMarker) => void): void {
  removalChannel()?.addEventListener("message", (event) => {
    if (event.data?.type === REMOVED) listener(event.data);
  });
}
