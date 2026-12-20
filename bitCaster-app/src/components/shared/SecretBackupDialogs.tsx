import { useEffect, useMemo, useState } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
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
 * imported or restored secret gets no automatic dialog of its own.
 * The key step always leads to the current wallet phrase. Each
 * dialog can also save its secret with a passkey (ADR-058).
 */
export function SecretBackupDialogs() {
  const nostrKey = useNostrKeyDue();
  const [followup, setFollowup] = useState<string | null>(null);
  const seed = useSeedDue(followup);
  if (nostrKey !== null) {
    return (
      <SecretBackupDialog
        key={nostrKey.publicKey}
        secret={nostrKey.nsec}
        passkeySecret="nostr-key"
        onClose={(saved) => {
          closeNostrKeyDialog(nostrKey, saved);
          // Include an existing wallet even if its phrase was backed up before.
          setFollowup(storedSeedScopeId(useWalletStore.getState().mnemonic));
        }}
      />
    );
  }
  if (seed !== null) {
    return (
      <SecretBackupDialog
        key={seed.scopeId}
        secret={seed.mnemonic}
        passkeySecret="seed"
        onClose={(saved) => {
          setFollowup(null);
          closeSeedDialog(seed, saved);
        }}
      />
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

function useSeedDue(followup: string | null): SeedDue | null {
  const mnemonic = useWalletStore((s) => s.mnemonic);
  const needsBackup = useWalletStore((s) => s.walletBackupState === "needs_backup");
  const shownScopeId = useWalletStore((s) => s.walletBackupDialogShownScopeId);
  // The scope derivation stretches the seed. Derive it once for each phrase.
  const scopeId = useMemo(() => storedSeedScopeId(mnemonic), [mnemonic]);
  if (!scopeId || (scopeId !== followup && (!needsBackup || scopeId === shownScopeId))) return null;
  return { mnemonic, scopeId };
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

const FIELD_BUTTON =
  "shrink-0 rounded-lg p-3 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-slate-600";

export function SecretBackupDialog({
  secret,
  passkeySecret,
  settings = false,
  recovery = false,
  onClose,
}: {
  secret: string;
  passkeySecret: PasskeySecret;
  settings?: boolean;
  recovery?: boolean;
  onClose: (saved: boolean) => void;
}) {
  const { t } = useTranslation();
  const key = passkeySecret === "nostr-key";
  const title = settings
    ? t(key ? "settings.nostrKeyBackupDialogLabel" : "settings.seedBackupDialogLabel")
    : t(key ? "backupDialog.nostrKeyTitle" : "backupDialog.seedPhraseTitle");
  const copyLabel = key ? t("settings.copyNsec") : t("seed.copySeedPhrase");
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const [accessed, setAccessed] = useState(false);
  // A change in another tab must never reveal a replacement secret.
  const [previous, setPrevious] = useState(secret);
  if (previous !== secret) {
    setPrevious(secret);
    setVisible(false);
    setAccessed(false);
    setCopied(false);
  }
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => setVisible(false), 15000);
    return () => window.clearTimeout(timer);
  }, [visible]);
  const action = usePasskeyAction();
  // Creation persists a pending record even on the one-prompt path. Wait for it to settle.
  const pending = usePendingPasskey();
  const setup = !recovery && action.running !== "create" && pending;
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
                <h2 className="text-lg font-semibold text-slate-900 dark:text-white">{title}</h2>
                <div className="my-3 flex flex-wrap items-center rounded-lg bg-slate-50 dark:bg-slate-700/50">
                  <div className="min-w-0 flex-1 break-all py-2 pl-3 font-mono text-sm text-slate-900 dark:text-white">
                    {!visible && (key ? "nsec1••••••••••••" : "••••••••••••")}
                    {visible && key && <span data-testid="generated-nsec-value">{secret}</span>}
                  </div>
                  <button
                    type="button"
                    aria-label={visible ? t("backupDialog.hide") : t("backupDialog.show")}
                    onClick={() => {
                      setVisible(!visible);
                      setAccessed(true);
                    }}
                    className={FIELD_BUTTON}
                  >
                    {visible ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                  </button>
                  <button
                    type="button"
                    aria-label={copied ? t("common.copied") : copyLabel}
                    onClick={async () => {
                      if (!(await copySecretToClipboard(secret))) return;
                      setAccessed(true);
                      setCopied(true);
                    }}
                    className={FIELD_BUTTON}
                  >
                    {copied ? (
                      <span className="flex items-center gap-1 text-xs">
                        <Check className="h-5 w-5 text-green-500" />
                        {t("common.copied")}
                      </span>
                    ) : (
                      <Copy className="h-5 w-5" />
                    )}
                  </button>
                  {visible && !key && <SeedPhraseWords words={secret.split(" ")} />}
                </div>
                {!settings && (
                  <PasskeySaveButton
                    action={action}
                    secret={passkeySecret}
                    variant="dialog"
                    className="mb-3"
                  />
                )}
                <div className="flex gap-3">
                  <button
                    type="button"
                    disabled={action.busy}
                    onClick={() => onClose(false)}
                    className="flex-1 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700"
                  >
                    {settings ? t("common.close") : t("backupDialog.later")}
                  </button>
                  {/* In Settings, Close changes nothing. Only this statement confirms a written backup. */}
                  <button
                    hidden={recovery}
                    type="button"
                    disabled={action.busy || (settings && !accessed)}
                    onClick={() => onClose(true)}
                    className="flex-1 rounded-lg bg-blue-600 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                  >
                    {settings ? t("backupDialog.wroteItDown") : t("backupDialog.saved")}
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
