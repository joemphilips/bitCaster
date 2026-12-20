import { useState } from "react";
import { BrowserRouter } from "react-router";
import { useTranslation } from "react-i18next";
import { DEFAULT_MARKET_BASE_ASSET } from "@bitcaster/client-sdk/marketUnits";
import { DepositWithdrawOverlay } from "@/components/deposit-withdraw/DepositWithdrawOverlay";
import { NostrLogoutConfirmModal } from "@/components/shared/NostrLogoutConfirmModal";
import { SecretBackupDialog } from "@/components/shared/SecretBackupDialogs";
import { ToastContainer } from "@/components/ui/Toast";
import { useNostrLogout } from "@/hooks/useNostrLogout";
import { useBrowserRecoveryIndex } from "@/hooks/useBrowserRecoveryIndex";
import { useBrowserCtfRangeOrderRecovery } from "@/hooks/useBrowserCtfRangeOrderRecovery";
import { useWalletHeaderBalance } from "@/hooks/useWalletHeaderBalance";
import { formatAmount } from "@/lib/formatAmount";
import { readBrowserAccountState } from "@/lib/browserAccountState";
import { resumeAccountRemoval } from "@/lib/identityOps";
import { useSettingsStore } from "@/stores/settings";
import { openStoredWallet, storedSeedScopeId, useBalance, useWalletStore } from "@/stores/wallet";
import { ERROR, HEADING, PRIMARY_BUTTON, SECONDARY_BUTTON } from "./loginButtons";

export async function accountStart() {
  const state = readBrowserAccountState(localStorage);
  if (state.kind === "interrupted-removal" && state.marker && !(await resumeAccountRemoval()))
    return "interrupted";
  if (!(await openStoredWallet())) return "unavailable";
  const { kind } = readBrowserAccountState(localStorage);
  return kind === "recovery-required" || kind === "interrupted-removal" ? "recovery" : "ready";
}

export function AccountStart({ failure, retry }: { failure: string; retry: () => Promise<void> }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  function resume() {
    setBusy(true);
    void retry().finally(() => setBusy(false));
  }
  return (
    <BrowserRouter>
      <main className="mx-auto max-w-md space-y-3 p-6 text-slate-900 dark:text-white">
        {failure === "interrupted" ? (
          <>
            <h1 role="alert" className={HEADING}>
              {t("login.interrupted")}
            </h1>
            <button disabled={busy} className={PRIMARY_BUTTON} onClick={resume}>
              {t("common.retry")}
            </button>
          </>
        ) : (
          <Recovery unavailable={failure === "unavailable"} />
        )}
      </main>
      <ToastContainer />
    </BrowserRouter>
  );
}

function Recovery({ unavailable }: { unavailable: boolean }) {
  const { t } = useTranslation();
  const mnemonic = useWalletStore((s) => s.mnemonic);
  const key = useSettingsStore((s) => s.nsecSecret);
  const [show, setShow] = useState<"seed" | "nostr-key">();
  const { requestLogout, confirmation } = useNostrLogout();
  const secret = show === "seed" ? mnemonic : key;
  return (
    <>
      <h1 className={HEADING}>{t("login.recovery")}</h1>
      {unavailable ? (
        <p role="alert" className={ERROR}>
          {t("login.unavailable")}
        </p>
      ) : (
        storedSeedScopeId(mnemonic) && <RecoveryWallet walletMnemonic={mnemonic} />
      )}
      {typeof key === "string" && key && (
        <button className={SECONDARY_BUTTON} onClick={() => setShow("nostr-key")}>
          {t("settings.nostrKeyBackupDialogLabel")}
        </button>
      )}
      {typeof mnemonic === "string" && mnemonic && (
        <button className={SECONDARY_BUTTON} onClick={() => setShow("seed")}>
          {t("settings.seedBackupDialogLabel")}
        </button>
      )}
      {show && secret && (
        <SecretBackupDialog
          settings
          recovery
          secret={secret}
          passkeySecret={show}
          onClose={() => setShow(undefined)}
        />
      )}
      <button className={SECONDARY_BUTTON} onClick={() => requestLogout()}>
        {t("nav.logout")}
      </button>
      {confirmation && (
        <NostrLogoutConfirmModal {...confirmation} onBackUp={confirmation.onDismiss} />
      )}
    </>
  );
}

function RecoveryWallet({ walletMnemonic }: { walletMnemonic: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const walletMintUrls = useWalletStore((s) => s.mints.map((m) => m.url).join("\n"));
  useBrowserRecoveryIndex(walletMnemonic);
  useBrowserCtfRangeOrderRecovery({ walletMnemonic, walletMintUrls, nostrSignerReady: true });
  const balance = useWalletHeaderBalance(
    useBalance(undefined, { baseAsset: DEFAULT_MARKET_BASE_ASSET }),
  );
  return (
    <>
      <p>
        {t("topUp.yourBalance")}{" "}
        {balance === null ? "—" : formatAmount(balance, DEFAULT_MARKET_BASE_ASSET)}
      </p>
      <button className={PRIMARY_BUTTON} onClick={() => setOpen(true)}>
        {t("common.withdraw")}
      </button>
      {open && <DepositWithdrawOverlay mode="withdraw" onClose={() => setOpen(false)} />}
    </>
  );
}
