import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";

/** All markets use the default mint. A user can select another mint in Settings. */
export function useOtherMintSelected(): boolean {
  return useWalletStore((s) => !!s.activeMintUrl && s.activeMintUrl !== DEFAULT_MINT_URL);
}
