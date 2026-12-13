import { useMemo, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { resolveNsecIdentity } from "@/lib/identityOps";
import { copySecretToClipboard } from "@/lib/secretClipboard";
import { useSettingsStore } from "@/stores/settings";
import { storedSeedScopeId, useWalletStore } from "@/stores/wallet";
import type { PasskeySecret } from "@/lib/browserPasskeyVault";
import { NativeDialog } from "./NativeDialog";
import { usePasskeyAction, usePendingPasskey } from "@/hooks/usePasskeyBackup";
import { PasskeySaveButton, PasskeySetup } from "./PasskeySaveButton";
import { SeedPhraseWords } from "./SeedPhraseWords";

interface NostrKeyDue {
  readonly nsec: string;
  readonly publicKey: string;
}

interface SeedDue {
  readonly mnemonic: string;
  readonly scopeId: string;
}

/**
 * One backup dialog for each secret that this browser generated (ADR-017
 * amendment 2026-12-05). A generated secret starts with `needs_backup`; an
 * imported or restored secret starts confirmed and gets no dialog. After the
 * user closes the dialog of a secret, it does not show again for that secret.
 * When one action creates both secrets, the key dialog comes first. Each
 * dialog can also save its secret with a passkey (ADR-058).
 */
export function SecretBackupDialogs() {
  const { t } = useTranslation();
  const nostrKey = useNostrKeyDue();
  const seed = useSeedDue();
  if (nostrKey !== null) {
    return (
      <SecretBackupDialog
        key={nostrKey.publicKey}
        title={t("backupDialog.nostrKeyTitle")}
        copyLabel={t("settings.copyNsec")}
        secret={nostrKey.nsec}
        passkeySecret="nostr-key"
        onClose={(saved) => closeNostrKeyDialog(nostrKey, saved)}
      >
        <p className="mb-4 break-all rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-sm text-slate-900 dark:border-slate-600 dark:bg-slate-700/50 dark:text-white">
          {nostrKey.nsec}
        </p>
      </SecretBackupDialog>
    );
  }
  if (seed !== null) {
    return (
      <SecretBackupDialog
        key={seed.scopeId}
        title={t("backupDialog.seedPhraseTitle")}
        copyLabel={t("seed.copySeedPhrase")}
        secret={seed.mnemonic}
        passkeySecret="seed"
        onClose={(saved) => closeSeedDialog(seed, saved)}
      >
        <SeedPhraseWords words={seed.mnemonic.split(" ")} />
      </SecretBackupDialog>
    );
  }
  return null;
}

function useNostrKeyDue(): NostrKeyDue | null {
  const nsec = useSettingsStore((s) =>
    s.nostrSignerMode === "nsec" &&
    s.signerSource === "implicit-generated" &&
    s.signerBackupState === "needs_backup"
      ? s.nsecSecret
      : null,
  );
  const shownPubkey = useSettingsStore((s) => s.signerBackupDialogShownPubkey);
  const publicKey = useMemo(() => resolveNsecIdentity(nsec)?.publicKey ?? null, [nsec]);
  return nsec && publicKey && publicKey !== shownPubkey ? { nsec, publicKey } : null;
}

function useSeedDue(): SeedDue | null {
  const mnemonic = useWalletStore((s) =>
    s.walletBackupState === "needs_backup" ? s.mnemonic : "",
  );
  const shownScopeId = useWalletStore((s) => s.walletBackupDialogShownScopeId);
  // The scope derivation stretches the seed. Derive it once for each phrase.
  const scopeId = useMemo(() => storedSeedScopeId(mnemonic), [mnemonic]);
  return scopeId !== null && scopeId !== shownScopeId ? { mnemonic, scopeId } : null;
}

// "I saved it" confirms the backup as the Settings confirmation does.
function closeNostrKeyDialog({ nsec, publicKey }: NostrKeyDue, saved: boolean): void {
  const settings = useSettingsStore.getState();
  if (settings.nsecSecret !== nsec) return;
  if (saved) settings.setSignerBackupState("confirmed");
  settings.recordSignerBackupDialogShown(publicKey);
}

function closeSeedDialog({ mnemonic, scopeId }: SeedDue, saved: boolean): void {
  const wallet = useWalletStore.getState();
  if (wallet.mnemonic !== mnemonic) return;
  if (saved) wallet.markWalletBackupConfirmed();
  wallet.recordWalletBackupDialogShown(scopeId);
}

function SecretBackupDialog({
  title,
  copyLabel,
  secret,
  passkeySecret,
  children,
  onClose,
}: {
  title: string;
  copyLabel: string;
  secret: string;
  passkeySecret: PasskeySecret;
  children: ReactNode;
  onClose: (saved: boolean) => void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const action = usePasskeyAction();
  // Creation persists a pending record even on the one-prompt path. Wait for it to settle.
  const pending = usePendingPasskey();
  const setup = action.running !== "create" && pending;
  return (
    <NativeDialog
      ariaLabel={setup ? t("passkey.finish") : title}
      canDismiss={!action.busy}
      dismissOnBackdrop={false}
      onDismiss={() => onClose(false)}
    >
      {() => (
        <div className="flex min-h-full items-center justify-center p-4">
          <div className="max-h-full w-full max-w-md overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-800">
            {setup ? (
              <PasskeySetup pending={setup} action={action} />
            ) : (
              <>
                <h2 className="mb-4 text-lg font-semibold text-slate-900 dark:text-white">
                  {title}
                </h2>
                {children}
                <button
                  type="button"
                  onClick={async () => setCopied(await copySecretToClipboard(secret))}
                  className="mb-3 flex w-full items-center justify-center gap-2 rounded-lg bg-slate-100 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
                >
                  {copied ? (
                    <Check className="h-4 w-4 text-green-500" />
                  ) : (
                    <Copy className="h-4 w-4" />
                  )}
                  {copied ? t("common.copied") : copyLabel}
                </button>
                <PasskeySaveButton
                  action={action}
                  secret={passkeySecret}
                  variant="dialog"
                  className="mb-3"
                />
                <div className="flex gap-3">
                  <button
                    type="button"
                    disabled={action.busy}
                    onClick={() => onClose(false)}
                    className="flex-1 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700"
                  >
                    {t("backupDialog.later")}
                  </button>
                  <button
                    type="button"
                    disabled={action.busy}
                    onClick={() => onClose(true)}
                    className="flex-1 rounded-lg bg-blue-600 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700"
                  >
                    {t("backupDialog.saved")}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </NativeDialog>
  );
}
