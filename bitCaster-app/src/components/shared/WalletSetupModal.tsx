import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, X } from "lucide-react";
import { SeedWordGrid } from "./SeedWordGrid";
import { NativeDialog } from "./NativeDialog";
import { PasskeyRestore } from "./PasskeyRestore";
import { usePasskeyOffer } from "@/hooks/usePasskeyBackup";

import { validate, validateWord } from "@/lib/bip39";

interface WalletSetupModalProps {
  isCreating?: boolean;
  error?: string | null;
  onClose: () => void;
  onCreateNew?: () => void;
  onImportSeed: (words: string[]) => void | Promise<void>;
}

export function WalletSetupModal({
  isCreating = false,
  error,
  onClose,
  onCreateNew,
  onImportSeed,
}: WalletSetupModalProps) {
  const { t } = useTranslation();
  const [showImport, setShowImport] = useState(!onCreateNew);
  const [words, setWords] = useState<string[]>(Array(12).fill(""));
  const wordCountIsValid = (words.length === 12 || words.length === 24) && words.every(Boolean);
  const invalidWords = words.map((word) => !!word && !validateWord(word));
  const seedPhraseIsValid = wordCountIsValid && !invalidWords.some(Boolean) && validate(words);
  const passkeys = usePasskeyOffer();
  const [restoring, setRestoring] = useState(false);
  const canDismiss = (!!onCreateNew || !isCreating) && !restoring;

  return (
    <NativeDialog
      ariaLabel={t(onCreateNew ? "wallet.setupTitle" : "wallet.restoreWallet")}
      canDismiss={canDismiss}
      onDismiss={onClose}
    >
      {(dismiss) => (
        <div
          data-testid="wallet-setup-dialog-backdrop"
          className="flex min-h-full items-center justify-center p-4"
          onClick={(event) => {
            if (canDismiss && event.target === event.currentTarget) dismiss();
          }}
        >
          <div className="relative w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-4 flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                  {t(onCreateNew ? "wallet.setupTitle" : "wallet.restoreWallet")}
                </h2>
                <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                  {t(onCreateNew ? "wallet.setupDesc" : "wallet.restoreNotice")}
                </p>
              </div>
              <button
                onClick={dismiss}
                disabled={!canDismiss}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-white"
                aria-label={t("common.close")}
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {error && (
              <div className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300">
                {error}
              </div>
            )}

            <div className="space-y-3">
              {onCreateNew && (
                <>
                  <button
                    onClick={onCreateNew}
                    disabled={isCreating || restoring}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isCreating && !showImport && <Loader2 className="h-4 w-4 animate-spin" />}
                    {t("wallet.createNewWallet")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowImport(true)}
                    className="w-full rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-semibold text-slate-900 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-white dark:hover:bg-slate-700"
                  >
                    {t("wallet.importExistingWallet")}
                  </button>
                  {/* A passkey restores a seed only on a device with no seed. */}
                  {passkeys && (
                    <PasskeyRestore
                      label={t("passkey.restore.start")}
                      emphasis="secondary"
                      disabled={isCreating}
                      onRestored={onClose}
                      onRestoringChange={setRestoring}
                    />
                  )}
                </>
              )}

              {showImport && (
                <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-left dark:border-slate-700 dark:bg-slate-900/60">
                  <SeedWordGrid
                    words={words}
                    onChange={setWords}
                    disabled={isCreating}
                    invalidWords={invalidWords}
                    valid={seedPhraseIsValid}
                  />
                  <button
                    type="button"
                    onClick={() => void onImportSeed(words)}
                    disabled={isCreating || !seedPhraseIsValid}
                    className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isCreating && showImport && <Loader2 className="h-4 w-4 animate-spin" />}
                    {t("wallet.restoreWallet")}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </NativeDialog>
  );
}
