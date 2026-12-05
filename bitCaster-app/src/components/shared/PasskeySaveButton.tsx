import { Check, Fingerprint } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  alsoSaveWithPasskey,
  confirmPasskey,
  isPasskeyVaultStale,
} from "@/lib/browserPasskeyVault";
import {
  passkeyFailureMessageKey,
  usePasskeyActions,
  usePasskeyDeviceSecrets,
  usePasskeyEnrollmentOffer,
  usePasskeyList,
  usePasskeyVaultRuntime,
} from "@/hooks/usePasskeyVault";

/**
 * "Also save with passkey" in a backup dialog (ADR-055). It saves the
 * current key and seed. It never confirms a backup.
 */
export function PasskeySaveButton() {
  const { t } = useTranslation();
  const runtime = usePasskeyVaultRuntime();
  const offered = usePasskeyEnrollmentOffer(runtime);
  const device = usePasskeyDeviceSecrets();
  const entries = usePasskeyList();
  const { busy, failure, pending, setPending, run } = usePasskeyActions();
  if (runtime === null || !offered) return null;
  const message = failure === null ? null : passkeyFailureMessageKey(failure);
  if (message === "passkey.notAvailable") {
    return <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">{t(message)}</p>;
  }
  if (
    pending === null &&
    entries.length > 0 &&
    !entries.some((e) => isPasskeyVaultStale(e, device))
  ) {
    return (
      <p className="mb-3 flex items-center justify-center gap-2 text-sm text-green-700 dark:text-green-400">
        <Check className="h-4 w-4" />
        {t("passkey.saved")}
      </p>
    );
  }
  const onClick =
    pending === null
      ? () => run(async () => setPending(await alsoSaveWithPasskey(runtime)))
      : () =>
          run(async () => {
            await confirmPasskey(runtime, pending);
            setPending(null);
          });
  return (
    <div className="mb-3">
      <button
        type="button"
        disabled={busy}
        onClick={() => void onClick()}
        className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
      >
        <Fingerprint className="h-4 w-4" />
        {pending === null ? t("passkey.save") : t("passkey.confirm")}
      </button>
      {message && (
        <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
          {t(message)}
        </p>
      )}
    </div>
  );
}
