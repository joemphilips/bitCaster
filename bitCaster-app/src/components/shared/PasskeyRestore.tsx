import { useEffect, useRef, useState } from "react";
import { Fingerprint, Loader2 } from "lucide-react";
import { nip19 } from "nostr-tools";
import { useTranslation } from "react-i18next";
import { usePasskeyAction } from "@/hooks/usePasskeyBackup";
import {
  applyPasskeyRestore,
  readPasskeyRestore,
  type PasskeyRestoreView,
  type PendingPasskeyRestore,
} from "@/lib/browserPasskeyRestore";
import { DefaultProfileIcon } from "./DefaultProfileIcon";
import { PasskeyFailureNotice } from "./PasskeySaveButton";

const BUTTON =
  "flex w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60";
const EMPHASIS = {
  primary: `${BUTTON} bg-blue-600 text-white hover:bg-blue-700`,
  secondary: `${BUTTON} border border-slate-200 bg-white text-slate-900 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-white dark:hover:bg-slate-700`,
} as const;

/**
 * "Restore with passkey" (ADR-017, ADR-058 decision 7): the click reads the
 * vault of a passkey, the preview shows what it holds, and "Restore" stores
 * it on this device. It creates and replaces no secret. The view keeps only
 * the preview: the secrets stay in the pending restore, which a cancel or an
 * unmount zeroes.
 */
export function PasskeyRestore({
  label,
  emphasis,
  disabled = false,
  onRestored,
  onRestoringChange,
}: {
  label: string;
  /** The look of the start button. */
  emphasis: keyof typeof EMPHASIS;
  disabled?: boolean;
  onRestored: () => void;
  /** The owner keeps its dialog open while the restore writes. */
  onRestoringChange?: (restoring: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const { busy, failure, run } = usePasskeyAction();
  const [view, setView] = useState<PasskeyRestoreView | null>(null);
  const pending = useRef<PendingPasskeyRestore | null>(null);
  const confirmation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      confirmation.current?.abort();
      pending.current?.discard();
      pending.current = null;
    };
  }, []);

  // The get() runs in the click task (ADR-058 decision 7): `run` starts the read at once.
  const read = () =>
    run("restore", async () => {
      const restore = await readPasskeyRestore();
      // A read that ends after its owner closed has no user.
      if (!mounted.current) return restore.discard();
      pending.current = restore;
      setView(restore.view);
    });

  const cancel = () => {
    pending.current?.discard();
    pending.current = null;
    setView(null);
  };

  const confirm = () => {
    const restore = pending.current;
    if (restore === null) return;
    // One preview gives one restore. A failure needs a new read.
    pending.current = null;
    run("restore", async () => {
      const controller = new AbortController();
      confirmation.current = controller;
      onRestoringChange?.(true);
      try {
        await applyPasskeyRestore(restore, controller.signal);
      } finally {
        confirmation.current = null;
        onRestoringChange?.(false);
        if (mounted.current) setView(null);
      }
      if (mounted.current) onRestored();
    });
  };

  const spinner = busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : null;

  if (view === null) {
    return (
      <div>
        <button
          type="button"
          disabled={busy || disabled}
          onClick={read}
          className={EMPHASIS[emphasis]}
        >
          {spinner ?? <Fingerprint aria-hidden="true" className="h-4 w-4" />}
          {label}
        </button>
        <PasskeyFailureNotice failure={failure} />
      </div>
    );
  }

  const npub = view.publicKey === null ? null : nip19.npubEncode(view.publicKey);
  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-left text-sm dark:border-slate-700 dark:bg-slate-900/60">
      {view.publicKey !== null && npub !== null && (
        <div className="flex items-center gap-2">
          <DefaultProfileIcon pubkey={view.publicKey} alt="" className="h-8 w-8 rounded-full" />
          <span className="font-mono text-slate-900 dark:text-white" title={npub}>
            {`${npub.slice(0, 12)}…${npub.slice(-4)}`}
          </span>
        </div>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-slate-600 dark:text-slate-400">
        {view.walletId !== null && (
          <>
            <dt>{t("passkey.restore.walletId")}</dt>
            <dd className="font-mono">{view.walletId.slice(0, 8)}</dd>
          </>
        )}
        <dt>{t("passkey.restore.savedAt")}</dt>
        <dd>{new Date(view.writtenAtSeconds * 1000).toLocaleString(i18n.language)}</dd>
      </dl>
      {view.restoresNostrKey && (
        <p role="note" className="text-amber-800 dark:text-amber-300">
          {t("passkey.restore.oracleWarning")}
        </p>
      )}
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={cancel} className={EMPHASIS.secondary}>
          {t("common.cancel")}
        </button>
        <button type="button" disabled={busy} onClick={confirm} className={EMPHASIS.primary}>
          {spinner}
          {t("passkey.restore.confirm")}
        </button>
      </div>
    </div>
  );
}
