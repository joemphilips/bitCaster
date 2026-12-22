import { useEffect, useId } from "react";
import { Loader2, Shield, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { NostrLogoutConfirmation } from "@/hooks/useNostrLogout";
import { usePasskeyAction, usePendingPasskey } from "@/hooks/usePasskeyBackup";
import { useToastStore } from "@/stores/toast";
import { ERROR } from "@/components/login/loginButtons";
import { PasskeySetup } from "./PasskeySaveButton";
import { CliCommandText } from "./CliCommandText";
import { NativeDialog } from "./NativeDialog";

const surface =
  "text-slate-900 dark:text-white rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-700 dark:bg-slate-800";
const descriptionClass = "mt-1 text-sm text-slate-500 dark:text-slate-400";

export function NostrLogoutConfirmModal({
  setup,
  warning,
  busy,
  onBackUp,
  onConfirm,
  onDismiss,
}: NostrLogoutConfirmation) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const pending = usePendingPasskey();
  const action = usePasskeyAction();
  // Saving or canceling setup never implicitly logs out or replaces a key.
  useEffect(() => {
    if (!setup || pending || action.busy) return;
    if (action.succeeded === "confirm") {
      useToastStore.getState().addToast({ type: "success", message: t("passkey.saved") });
    }
    onDismiss();
  }, [setup, pending, action.busy, action.succeeded, onDismiss, t]);
  if (setup && !pending) return null;
  const missing = warning?.missing;
  const backup = { key: "auth.backUpKey", both: "auth.backUpBoth", seed: "auth.backUpSeed" };
  const description = warning?.wallet
    ? warning.localKey
      ? "auth.removeDesc"
      : "auth.removeWallet"
    : warning?.localKey
      ? "auth.removeKey"
      : "auth.removeAccount";
  if (busy && !warning)
    return (
      <NativeDialog ariaLabel={t("auth.checking")} onDismiss={onDismiss}>
        {(dismiss) => (
          <div className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 ${surface}`}>
            <p role="status">{t("auth.checking")}</p>
            <button className="mt-3 w-full rounded-lg bg-blue-600 p-2 text-white" onClick={dismiss}>
              {t("common.cancel")}
            </button>
          </div>
        )}
      </NativeDialog>
    );
  const title = t(
    missing === "both"
      ? "auth.unbackedBothLogoutTitle"
      : missing === "key"
        ? "auth.unbackedKeyLogoutTitle"
        : "nav.logout",
  );

  return (
    <NativeDialog
      ariaLabel={pending ? t("passkey.finish") : title}
      canDismiss={!action.busy && !busy}
      describedBy={descriptionId}
      onDismiss={onDismiss}
    >
      {(dismiss) => (
        <div
          data-testid="nostr-logout-confirm-dialog-backdrop"
          className="flex min-h-full items-center justify-center p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) dismiss();
          }}
        >
          <div className={`relative w-full max-w-md ${surface}`}>
            <div className="mb-5 flex items-start justify-between gap-4">
              {pending ? (
                <div>
                  <PasskeySetup pending={pending} action={action} />
                  <p id={descriptionId} className="mt-3 text-sm">
                    {t("auth.setupPending")}
                  </p>
                </div>
              ) : (
                <div className="flex items-start gap-3">
                  <div className="rounded-full bg-amber-100 p-2 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                    <Shield className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                      {title}
                    </h2>
                    <p id={descriptionId} className={descriptionClass}>
                      {t(description)}
                    </p>
                    {warning?.unknown && (
                      <p role="alert" className={ERROR}>
                        {t("login.unknown")}
                      </p>
                    )}
                    {warning?.pending && (
                      <p role="alert" className={ERROR}>
                        {t("auth.pendingWork")}
                      </p>
                    )}
                    {missing && (
                      <p role="alert" className={descriptionClass}>
                        {t(`auth.removeRisk.${missing}`)}
                      </p>
                    )}
                    {warning?.commands.map((command) => (
                      <p key={command} role="alert" className={descriptionClass}>
                        <CliCommandText command={command} i18nKey="auth.partial" />
                      </p>
                    ))}
                  </div>
                </div>
              )}
              <button
                type="button"
                disabled={action.busy || busy}
                onClick={dismiss}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                aria-label={t("common.close")}
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {!pending && (
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  disabled={busy}
                  onClick={missing ? onBackUp : onDismiss}
                  className="flex-1 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors enabled:hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t(missing ? backup[missing] : "common.cancel")}
                </button>
                {onConfirm && (
                  <button
                    type="button"
                    disabled={busy}
                    aria-busy={busy}
                    onClick={onConfirm}
                    className="rounded-xl bg-red-600 px-4 py-2.5 text-sm font-semibold text-white enabled:hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busy && (
                      <Loader2 aria-hidden="true" className="mr-2 inline size-4 animate-spin" />
                    )}
                    {t(
                      missing
                        ? "auth.dangerousLogout"
                        : warning?.unknown || warning?.pending
                          ? "auth.logoutAnyway"
                          : "nav.logout",
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </NativeDialog>
  );
}
