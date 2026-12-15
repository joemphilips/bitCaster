import { useSyncExternalStore, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import {
  walletRecoveryEmptyIsTerminal,
  type WalletRecoveryStatus,
} from "@bitcaster/client-sdk/walletRecoveryStatus";
import { WalletSetupModal } from "@/components/shared/WalletSetupModal";
import { useSettingsStore } from "@/stores/settings";
import { unusedGeneratedSeed, useWalletStore } from "@/stores/wallet";
import type { PortfolioHoldingsReads } from "@/types/portfolio";

// Read the store through its external-store interface. Page tests replace the
// wallet store with a plain object that has only `getState` and `subscribe`.
const subscribeToWallet = (listener: () => void) => useWalletStore.subscribe(listener);
const readWalletBackupState = () => {
  const { snapshotAttempted, walletBackupState } = useWalletStore.getState();
  return snapshotAttempted ? "none" : walletBackupState;
};

/**
 * After an address change, a user meets a new empty wallet (release 7 D5).
 * The browser generated the wallet and its seed backup is not confirmed: an
 * entered seed is always confirmed. The notice shows only when the recovery
 * has made both empty holdings lists final.
 */
export function WalletRestoreNotice({
  status,
  holdings,
}: {
  status: WalletRecoveryStatus;
  holdings: PortfolioHoldingsReads;
}) {
  const backupState = useSyncExternalStore(
    subscribeToWallet,
    readWalletBackupState,
    readWalletBackupState,
  );
  const dismissed = useSettingsStore((s) => s.walletRestoreNoticeDismissed);
  const shown =
    backupState === "needs_backup" &&
    dismissed !== true &&
    walletRecoveryEmptyIsTerminal(status, holdings.funds) &&
    walletRecoveryEmptyIsTerminal(status, holdings.positions);
  return shown ? <RestoreNoticeRow /> : null;
}

function RestoreNoticeRow() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const mnemonic = useWalletStore.getState().mnemonic;
  const unused = useLiveQuery(() => unusedGeneratedSeed(mnemonic), [mnemonic]);
  if (!unused) return null;
  if (open)
    return (
      <WalletSetupModal
        isCreating={busy}
        error={error}
        onClose={() => setOpen(false)}
        onImportSeed={async (words) => {
          setBusy(true);
          try {
            const result = await useWalletStore.getState().recoverFromMnemonic(words);
            if (result.valid) setOpen(false);
            else setError(result.error);
          } catch {
            setError(t("wallet.setupFailed"));
          } finally {
            setBusy(false);
          }
        }}
      />
    );

  return (
    <div
      role="note"
      data-testid="wallet-restore-notice"
      className="flex items-start gap-2 rounded-xl bg-slate-100 px-3 py-2 text-sm text-slate-600 dark:bg-slate-900 dark:text-slate-300"
    >
      {/* On a narrow screen, the action moves below the text. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p>{t("wallet.restoreNotice")}</p>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="-my-2 shrink-0 py-2 font-medium underline md:my-0 md:py-0"
        >
          {t("wallet.restoreWallet")}
        </button>
      </div>
      <button
        type="button"
        onClick={() => useSettingsStore.getState().dismissWalletRestoreNotice()}
        aria-label={t("common.dismiss")}
        className="shrink-0 rounded p-0.5 hover:bg-slate-200 dark:hover:bg-slate-800"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
