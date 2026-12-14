import { useEffect } from "react";
import { runAccountBookmarkBackfillOnce } from "@bitcaster/client-sdk/accountData";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import {
  activeBrowserWalletScopeId,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { readCanonicalPortfolioCustody } from "@/stores/portfolio-custody";
import { useWalletStore } from "@/stores/wallet";

/**
 * Runs the one-time bookmark backfill of the logged-in account when the wallet is ready (ADR-059 decision 1). The
 * SDK sends nothing for an empty wallet and sends the backfill once for each account in this browser. A failure
 * shows nothing; the next start tries again.
 */
export function useAccountBookmarkBackfill(): void {
  const subject = useConnectedSignerPubkey();
  const mnemonic = useWalletStore((state) => state.mnemonic);
  const setupComplete = useWalletStore((state) => state.setupComplete);

  useEffect(() => {
    const signer = getNdk().signer;
    const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
    if (subject === null || !setupComplete || !signer || scopeId === null) return;
    if (activeBrowserWalletScopeId() !== scopeId) return;
    const engine = createAuthenticatedBrowserEngineClient(signer);
    const controller = new AbortController();
    void runAccountBookmarkBackfillOnce({
      subject,
      storage: window.localStorage,
      readPositions: async () => (await readCanonicalPortfolioCustody(scopeId)) ?? [],
      backfill: (conditionIds, signal) => engine.backfillAccountBookmarks(conditionIds, signal),
      signal: controller.signal,
    });
    return () => controller.abort();
  }, [mnemonic, setupComplete, subject]);
}
