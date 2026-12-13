import { Fingerprint } from "lucide-react";
import { useTranslation } from "react-i18next";
import { testPasskeyRestore } from "@/lib/browserPasskeyRestore";
import { HelpTip } from "@/components/shared/HelpTip";
import { PasskeyFailureNotice } from "@/components/shared/PasskeySaveButton";
import { type PasskeyAction, usePasskeyOffer } from "@/hooks/usePasskeyBackup";
import {
  startPasskeyEnrollment,
  removePasskey,
  type PasskeyCardState,
} from "@/lib/browserPasskeyVault";

const ACTION =
  "flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-200 disabled:opacity-60 dark:border-slate-600 dark:bg-slate-700 dark:text-white dark:hover:bg-slate-600";
const SMALL =
  "shrink-0 rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700";

export function PasskeySettings({
  card,
  action,
}: {
  card: PasskeyCardState;
  action: PasskeyAction;
}) {
  const { t } = useTranslation();
  const offered = usePasskeyOffer();
  const { busy, failure, run, succeeded } = action;
  return (
    <div>
      <ul className="divide-y divide-slate-100 dark:divide-slate-700">
        {card.passkeys.map((entry) => {
          const day = new Date(entry.createdAtSeconds * 1000).toISOString().slice(0, 10);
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
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {card.add && offered && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => run("create", startPasskeyEnrollment)}
              className={ACTION}
            >
              {t("passkey.backup")}
            </button>
            <HelpTip label={t("passkey.helpLabel")} content={t("passkey.help")} />
          </div>
        )}
        {offered && (
          <button
            type="button"
            disabled={busy}
            onClick={() => run("test", testPasskeyRestore)}
            className={ACTION}
          >
            {t("passkey.test")}
          </button>
        )}
      </div>
      {succeeded === "test" && (
        <p role="status" className="mt-2 text-sm text-green-700 dark:text-green-400">
          {t("passkey.testPassed")}
        </p>
      )}
      <PasskeyFailureNotice failure={failure} />
    </div>
  );
}
