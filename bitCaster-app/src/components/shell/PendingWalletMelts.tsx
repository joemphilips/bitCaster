import { useLiveQuery } from "dexie-react-hooks";
import { Clock } from "lucide-react";
import { useTranslation } from "react-i18next";
import { hasBrowserWalletMeltInProgress } from "@/lib/browserDurableWalletMelt";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { useWalletStore } from "@/stores/wallet";

/**
 * A Lightning or on-chain withdrawal without a final mint result. The wallet
 * recovery settles it; this notice ends when the durable operation ends.
 */
export function PendingWalletMelts() {
  const { t } = useTranslation();
  const mnemonic = useWalletStore((state) => state.mnemonic);
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  const inProgress = useLiveQuery(
    async () => (scopeId === null ? false : hasBrowserWalletMeltInProgress(scopeId)),
    [scopeId],
  );
  if (inProgress !== true) return null;
  return (
    <p
      role="status"
      className="mb-4 flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <Clock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      {t("walletRecovery.withdrawalPending")}
    </p>
  );
}
