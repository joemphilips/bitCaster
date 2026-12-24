import { passkeyDeviceSecrets, passkeySaveState } from "./browserPasskeyVault";
import { readPasskeyRecord } from "./browserPasskeyRecord";
import type { NostrIdentityState } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";

export function nostrLogoutNeedsBackupConfirmation(
  identity: NostrIdentityState,
  record = readPasskeyRecord(),
): boolean {
  if (identity.nostrSignerMode !== "nsec" || identity.signerBackupState === "confirmed")
    return false;
  if (!record.passkeys.length) return true;
  const device = passkeyDeviceSecrets({
    ...identity,
    mnemonic: useWalletStore.getState().mnemonic,
  });
  return passkeySaveState(record, device, "nostr-key") !== "saved";
}
