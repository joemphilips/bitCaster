import { useEffect, useRef, useState } from "react";
import { Fingerprint, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  applyPasskeyRestore,
  discardPasskeyRestore,
  readPasskeyRestore,
  shortNpub,
  type PendingPasskeyRestore,
} from "@/lib/browserPasskeyVault";
import {
  passkeyFailureMessageKey,
  usePasskeyActions,
  usePasskeyVaultRuntime,
} from "@/hooks/usePasskeyVault";
import { DefaultProfileIcon } from "./DefaultProfileIcon";

const BUTTON =
  "flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY = `${BUTTON} border border-slate-200 bg-white text-slate-900 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-white dark:hover:bg-slate-700`;

/**
 * "Restore with passkey" (ADR-055): read the vault of a passkey, show what it
 * holds, and restore it after the confirmation. It replaces no secret.
 */
export function PasskeyRestore({
  labelKey = "passkey.restore",
  onRestored,
  onRestoringChange,
}: {
  labelKey?: string;
  onRestored: () => void;
  /** The owner keeps its dialog open while the restore writes. */
  onRestoringChange?: (restoring: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const runtime = usePasskeyVaultRuntime();
  const { busy, failure, run } = usePasskeyActions();
  const [pending, setPending] = useState<PendingPasskeyRestore | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Zero the secrets of a restore that the user leaves.
  useEffect(() => {
    if (pending === null) return;
    return () => discardPasskeyRestore(pending);
  }, [pending]);

  if (runtime === null || !runtime.ceremonies.supported) return null;
  const message = failure === null ? null : passkeyFailureMessageKey(failure);
  const alert = message && (
    <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
      {t(message)}
    </p>
  );

  if (pending === null) {
    return (
      <div>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const read = await readPasskeyRestore(runtime);
              // A read that ends after the dialog closed has no owner.
              if (mounted.current) setPending(read);
              else discardPasskeyRestore(read);
            })
          }
          className={SECONDARY}
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Fingerprint className="h-4 w-4" />
          )}
          {t(labelKey)}
        </button>
        {alert}
      </div>
    );
  }

  const restore = () =>
    run(async () => {
      onRestoringChange?.(true);
      try {
        await applyPasskeyRestore(pending);
      } finally {
        onRestoringChange?.(false);
        setPending(null);
      }
      onRestored();
    });
  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-left text-sm dark:border-slate-700 dark:bg-slate-900/60">
      {pending.publicKey && (
        <div className="flex items-center gap-2">
          <DefaultProfileIcon pubkey={pending.publicKey} alt="" className="h-8 w-8 rounded-full" />
          <span className="font-mono text-slate-900 dark:text-white">
            {shortNpub(pending.publicKey)}
          </span>
        </div>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-slate-600 dark:text-slate-400">
        {pending.walletId && (
          <>
            <dt>{t("passkey.walletId")}</dt>
            <dd className="font-mono">{pending.walletId.slice(0, 8)}</dd>
          </>
        )}
        <dt>{t("passkey.savedAt")}</dt>
        <dd>{new Date(pending.writtenAtSeconds * 1000).toLocaleString(i18n.language)}</dd>
      </dl>
      {pending.restoresNostrKey && (
        <p role="note" className="text-amber-800 dark:text-amber-300">
          {t("passkey.restoreOracleWarning")}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => setPending(null)}
          className={SECONDARY}
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void restore()}
          className={`${BUTTON} bg-blue-600 text-white hover:bg-blue-700`}
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {t("passkey.restoreConfirm")}
        </button>
      </div>
      {alert}
    </div>
  );
}
