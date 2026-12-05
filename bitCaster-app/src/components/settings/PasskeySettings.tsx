import { Fingerprint, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  addPasskey,
  confirmPasskey,
  isPasskeyVaultStale,
  removePasskeyVault,
  updatePasskeyVault,
} from "@/lib/browserPasskeyVault";
import {
  passkeyFailureMessageKey,
  usePasskeyActions,
  usePasskeyDeviceSecrets,
  usePasskeyEnrollmentOffer,
  usePasskeyList,
  usePasskeyVaultRuntime,
} from "@/hooks/usePasskeyVault";

const ROW_BUTTON =
  "rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-60";

/** A narrow row cuts the label in the middle, so the npub end after "…" stays visible. */
function PasskeyLabel({ label }: { label: string }) {
  const cut = label.lastIndexOf("…") + 1;
  return (
    <span className="flex min-w-0 flex-1 text-sm text-slate-900 dark:text-white">
      <span className="truncate">{cut === 0 ? label : label.slice(0, cut)}</span>
      {cut > 0 && <span className="shrink-0">{label.slice(cut)}</span>}
    </span>
  );
}

/**
 * Settings "Passkeys" (ADR-055): the local passkey list of the current key
 * and seed. A stale vault offers an update. Each update and removal asks for
 * its own passkey.
 */
export function PasskeySettings() {
  const { t } = useTranslation();
  const runtime = usePasskeyVaultRuntime();
  const offered = usePasskeyEnrollmentOffer(runtime);
  const device = usePasskeyDeviceSecrets();
  const entries = usePasskeyList();
  const { busy, failure, pending, setPending, run } = usePasskeyActions();
  if (runtime === null) return null;
  const message = failure === null ? null : passkeyFailureMessageKey(failure);
  return (
    <div>
      {entries.length > 0 && (
        <ul className="mb-3 divide-y divide-slate-100 dark:divide-slate-700">
          {entries.map((entry) => (
            <li key={entry.credentialId} className="flex items-center gap-3 py-2">
              <Fingerprint className="h-4 w-4 shrink-0 text-slate-400" />
              <PasskeyLabel label={entry.label} />
              <span className="text-xs text-slate-500 dark:text-slate-400">{entry.day}</span>
              {isPasskeyVaultStale(entry, device) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(() => updatePasskeyVault(runtime, entry))}
                  className={`${ROW_BUTTON} border-amber-300 text-amber-800 hover:bg-amber-50 dark:border-amber-700 dark:text-amber-300 dark:hover:bg-amber-900/20`}
                >
                  {t("passkey.update")}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => removePasskeyVault(runtime, entry))}
                className={`${ROW_BUTTON} border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700`}
              >
                {t("passkey.remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {offered && (device.nostrKey || device.seed) && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void (pending === null
              ? run(async () => setPending(await addPasskey(runtime)))
              : run(async () => {
                  await confirmPasskey(runtime, pending);
                  setPending(null);
                }))
          }
          className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-100 px-4 py-2.5 text-sm font-medium text-slate-900 transition-colors hover:bg-slate-200 disabled:opacity-60 dark:border-slate-600 dark:bg-slate-700 dark:text-white dark:hover:bg-slate-600"
        >
          {pending === null ? <Plus className="h-4 w-4" /> : <Fingerprint className="h-4 w-4" />}
          {pending === null ? t("passkey.add") : t("passkey.confirm")}
        </button>
      )}
      {message && (
        <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {t(message)}
        </p>
      )}
    </div>
  );
}
