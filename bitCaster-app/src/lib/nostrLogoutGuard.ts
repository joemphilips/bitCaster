import { passkeyDeviceSecrets, passkeySaveState } from "./browserPasskeyVault";
import { readPasskeyRecord } from "./browserPasskeyRecord";
import type { NostrIdentityState } from "@/stores/settings";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { hasActiveCtfRangePreparation } from "@/stores/ctf-range-order-db";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { db, type BitcasterDB } from "@/stores/proof-db";
import { useWalletStore } from "@/stores/wallet";

export function nostrLogoutNeedsBackupConfirmation(
  identity: NostrIdentityState,
  record = readPasskeyRecord(),
  change: IdentityChange = "logout",
): boolean {
  if (identity.nostrSignerMode !== "nsec" || identity.signerBackupState === "confirmed")
    return false;
  if (change === "dangerous") return false;
  // A passkey permits logout. Replacing a local key still requires a written backup.
  if (change === "replace" || !record.passkeys.length) return true;
  const device = passkeyDeviceSecrets({
    ...identity,
    mnemonic: useWalletStore.getState().mnemonic,
  });
  return passkeySaveState(record, device, "nostr-key") !== "saved";
}

export type IdentityChange = "replace" | "logout" | "dangerous";

export function nostrLogoutBlock(identity: NostrIdentityState, change: IdentityChange = "logout") {
  const record = readPasskeyRecord();
  if (record.pending) return "passkey";
  return nostrLogoutNeedsBackupConfirmation(identity, record, change) ? "key" : null;
}

/**
 * Order status reads and settlement need the Nostr signer. Read only local
 * state: the pending orders that the settlement lifecycle keeps until they
 * are terminal, and the active range orders in the wallet journal.
 */
export async function hasLocalOrdersInProgress(database: BitcasterDB = db): Promise<boolean> {
  // Include every wallet. A later restore of that wallet still needs this signer.
  if (Object.keys(usePendingTradesStore.getState().byOrderId).length > 0) return true;
  const scopeId = browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic);
  if (scopeId === null) return false;
  try {
    return await hasActiveCtfRangePreparation(scopeId, database);
  } catch {
    // An unreadable journal can hold active work. Keep the only copy of the key.
    return true;
  }
}
