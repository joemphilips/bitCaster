import { AlertTriangle, Fingerprint, Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { HelpTip } from "@/components/shared/HelpTip";
import { PasskeyFailureNotice } from "@/components/shared/PasskeySaveButton";
import { usePasskeyAction, usePasskeyOffer } from "@/hooks/usePasskeyBackup";
import {
  addPasskey,
  confirmPasskeyEnrollment,
  discardPasskeyEnrollment,
  removePasskey,
  startNewPasskeyBackup,
  type PasskeyCardState,
} from "@/lib/browserPasskeyVault";

const DAY_MS = 86_400_000;

const ACTION =
  "flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-200 disabled:opacity-60 dark:border-slate-600 dark:bg-slate-700 dark:text-white dark:hover:bg-slate-600";
const SMALL =
  "shrink-0 rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700";
const DANGER =
  "shrink-0 rounded-lg border border-red-300 px-3 py-1.5 text-sm font-medium text-red-700 transition-colors hover:bg-red-50 disabled:opacity-60 dark:border-red-700 dark:text-red-300 dark:hover:bg-red-900/20";

/**
 * Settings "Passkeys" (ADR-058 decision 7): the passkeys of the vault of this
 * device, a pending enrollment with "Confirm passkey" and "Discard", "Add
 * passkey", and "Start a new backup". "Remove" and "Confirm passkey" start
 * their ceremony in the click task. "Discard" needs no ceremony.
 */
export function PasskeySettings({ card }: { card: PasskeyCardState }) {
  const { t } = useTranslation();
  const offered = usePasskeyOffer();
  const { busy, failure, run } = usePasskeyAction();
  // The pending passkey whose "Discard" shows the warning of ADR-058 accepted risk 7.
  const [warned, setWarned] = useState<string | null>(null);
  const { pending } = card;
  const warning = pending !== null && warned === pending.credentialId;
  const discard = (credentialId: string) => {
    setWarned(null);
    run("discard", () => discardPasskeyEnrollment(credentialId));
  };
  const newBackup = () => {
    setWarned(null);
    run("discard", () => startNewPasskeyBackup());
  };
  return (
    <div>
      <ul className="divide-y divide-slate-100 dark:divide-slate-700">
        {card.passkeys.map((entry) => {
          const day = new Date(entry.day * DAY_MS).toISOString().slice(0, 10);
          return (
            <li key={entry.credentialId} className="flex flex-wrap items-center gap-3 py-2">
              <Fingerprint aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
              <div className="min-w-0 basis-[calc(100%-1.75rem)] sm:flex-1">
                <p className="break-words text-sm text-slate-900 dark:text-white">
                  {entry.label.replace(/ \d{4}-\d{2}-\d{2}$/, "")} · {entry.credentialId.slice(-6)}
                </p>
                {!entry.backupEligible && (
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {t("passkey.deviceBound")}
                  </p>
                )}
              </div>
              <time dateTime={day} className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
                {day}
              </time>
              <button
                type="button"
                disabled={busy}
                onClick={() => run("remove", () => removePasskey(entry.credentialId))}
                className={SMALL}
              >
                {t("passkey.remove")}
              </button>
            </li>
          );
        })}
        {pending !== null && (
          <li className="py-2">
            <div className="flex flex-wrap items-center gap-3">
              <Fingerprint aria-hidden="true" className="h-4 w-4 shrink-0 text-amber-500" />
              <p className="min-w-0 basis-[calc(100%-1.75rem)] break-words text-sm sm:flex-1 text-slate-900 dark:text-white">
                {pending.label} · {pending.credentialId.slice(-6)}
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => run("confirm", () => confirmPasskeyEnrollment())}
                className={ACTION}
              >
                {t("passkey.confirm")}
              </button>
              {!warning && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    pending.wrapAttempted
                      ? setWarned(pending.credentialId)
                      : discard(pending.credentialId)
                  }
                  className={SMALL}
                >
                  {t("passkey.discard")}
                </button>
              )}
            </div>
            {warning && (
              <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-700/50 dark:bg-amber-900/20">
                <p className="flex gap-2 text-sm text-amber-800 dark:text-amber-300">
                  <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  {t("passkey.discardWarning")}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => discard(pending.credentialId)}
                    className={DANGER}
                  >
                    {t("passkey.discard")}
                  </button>
                  <button type="button" disabled={busy} onClick={newBackup} className={SMALL}>
                    {t("passkey.newBackup")}
                  </button>
                  <button type="button" onClick={() => setWarned(null)} className={SMALL}>
                    {t("common.cancel")}
                  </button>
                </div>
              </div>
            )}
          </li>
        )}
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {card.add === "offer" && offered && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => run("create", () => addPasskey())}
              className={ACTION}
            >
              <Plus aria-hidden="true" className="h-4 w-4" />
              {t("passkey.add")}
            </button>
            <HelpTip label={t("passkey.helpLabel")} content={t("passkey.help")} />
          </div>
        )}
        {card.add === "full" && (
          <p className="text-sm text-slate-600 dark:text-slate-400">{t("passkey.failure.full")}</p>
        )}
        {card.hasVault && !warning && (
          <div className="flex items-center gap-1">
            <button type="button" disabled={busy} onClick={newBackup} className={SMALL}>
              {t("passkey.newBackup")}
            </button>
            <HelpTip label={t("passkey.newBackupHelpLabel")} content={t("passkey.newBackupHelp")} />
          </div>
        )}
      </div>
      <PasskeyFailureNotice failure={failure} />
    </div>
  );
}
