import { useEffect } from "react";
import { getWalletForMnemonicUnit } from "@/stores/wallet";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { RECOVERY_RETRY_MS, startWalletRecoveryLoop } from "@/lib/browserCtfRangeOrderRecoveryWake";
import { captureBrowserMintPersistenceContext } from "@/lib/cashu";
import {
  recoverBrowserDurableBolt11MintQuotesInPass,
  watchPendingBrowserDurableBolt11MintQuotes,
} from "@/lib/browserDurableBolt11MintQuote";
import {
  recoverBrowserDurableWalletMeltsInPass,
  walletMeltRecoveryDelayMs,
  type BrowserDurableWalletMeltWallet,
} from "@/lib/browserDurableWalletMelt";

export function useBrowserPaymentRecovery(walletMnemonic: string, nostrSignerReady: boolean) {
  useEffect(() => {
    if (!walletMnemonic || !nostrSignerReady) return;
    const scopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
    if (scopeId === null) return;
    let lastCutoffMs = 0;
    const stopQuotes = startWalletRecoveryLoop(scopeId, async (current) => {
      // The cutoff is exclusive. Include a watcher failure in this same millisecond.
      const passCutoffMs = Math.max(Date.now(), lastCutoffMs) + 1;
      lastCutoffMs = passCutoffMs;
      let pending = 0;
      while (current()) {
        const page = await recoverBrowserDurableBolt11MintQuotesInPass({
          passCutoffMs,
          watchingInvoices: true,
        });
        pending += page.pending;
        if (!page.hasMore) break;
      }
      return pending > 0 ? RECOVERY_RETRY_MS : null;
    });
    const stopWatching = watchPendingBrowserDurableBolt11MintQuotes();
    const stopMelts = startWalletRecoveryLoop(scopeId, async (current) => {
      const waiting = { pending: 0, waitingOnchain: 0 };
      let cursor: string | null = null;
      const context = captureBrowserMintPersistenceContext();
      while (current()) {
        const page = await recoverBrowserDurableWalletMeltsInPass({
          context,
          cursor,
          walletForMint: async (url, unit) =>
            (await getWalletForMnemonicUnit(
              url,
              unit,
              walletMnemonic,
            )) as BrowserDurableWalletMeltWallet,
        });
        waiting.pending += page.pending;
        waiting.waitingOnchain += page.waitingOnchain;
        if (!page.hasMore) break;
        cursor = page.nextCursor;
      }
      return walletMeltRecoveryDelayMs(waiting);
    });
    return () => {
      stopQuotes();
      stopWatching();
      stopMelts();
    };
  }, [nostrSignerReady, walletMnemonic]);
}
