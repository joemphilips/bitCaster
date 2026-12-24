import { useEffect } from "react";
import {
  captureBrowserOnchainDepositRuntime,
  checkBrowserOnchainDeposits,
} from "@/lib/browserOnchainDeposit";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { browserOnchainDepositReads, showDepositToast } from "@/lib/onchainDepositReads";

/** An event starts no check sooner than this after the last check started. */
const EVENT_CHECK_GAP_MS = 30_000;

/**
 * At each start, when connectivity returns, and when the tab becomes visible,
 * one check reads every on-chain deposit quote with the NUT-29 batch check and
 * mints each credit. Only events start a check. One check runs at a time, the
 * event gap limits how often, and the refusal backoff holds a refused quote.
 * After the check, `browserOnchainDepositReads` reads the quotes that wait.
 */
export function useOnchainDepositStartCheck(walletMnemonic: string, nostrSignerReady: boolean) {
  useEffect(() => {
    if (!walletMnemonic || !nostrSignerReady) return;
    if (browserWalletScopeIdFromMnemonic(walletMnemonic) === null) return;
    let running = false;
    let stopped = false;
    let lastStartMs: number | null = null;
    const runCheck = async (fromEvent: boolean) => {
      if (running) return;
      const nowMs = Date.now();
      if (fromEvent && lastStartMs !== null && nowMs - lastStartMs < EVENT_CHECK_GAP_MS) return;
      lastStartMs = nowMs;
      running = true;
      try {
        const { mintedMsat } = await checkBrowserOnchainDeposits(
          captureBrowserOnchainDepositRuntime(),
        );
        if (BigInt(mintedMsat) > 0n) showDepositToast();
      } catch {
        // The next start, online event, or visible tab checks again.
      } finally {
        running = false;
        // Also after a failed check. A quote that waited before the reload still waits.
        if (!stopped) browserOnchainDepositReads.followWaiting();
      }
    };
    const onOnline = () => void runCheck(true);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void runCheck(true);
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    void runCheck(false);
    return () => {
      stopped = true;
      browserOnchainDepositReads.stop();
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [nostrSignerReady, walletMnemonic]);
}
