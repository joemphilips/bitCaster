import { useEffect } from "react";
import i18n from "@/i18n";
import {
  captureBrowserOnchainDepositRuntime,
  checkBrowserOnchainDeposits,
} from "@/lib/browserOnchainDeposit";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { useToastStore } from "@/stores/toast";

/** An event starts no check sooner than this after the last check started. */
const EVENT_CHECK_GAP_MS = 30_000;

/**
 * At each start, when connectivity returns, and when the tab becomes visible,
 * one check reads every on-chain deposit quote with the NUT-29 batch check and
 * mints each credit. Only events start a check. One check runs at a time, the
 * event gap limits how often, and the refusal backoff holds a refused quote.
 */
export function useOnchainDepositStartCheck(walletMnemonic: string, nostrSignerReady: boolean) {
  useEffect(() => {
    if (!walletMnemonic || !nostrSignerReady) return;
    if (browserWalletScopeIdFromMnemonic(walletMnemonic) === null) return;
    let running = false;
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
        if (BigInt(mintedMsat) > 0n) {
          useToastStore.getState().addToast({
            type: "success",
            message: i18n.t("deposit.paymentReceived"),
          });
        }
      } catch {
        // The next start, online event, or visible tab checks again.
      } finally {
        running = false;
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
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [nostrSignerReady, walletMnemonic]);
}
