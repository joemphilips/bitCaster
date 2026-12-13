import { useEffect, useId } from "react";
import { Shield, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { NostrLogoutConfirmation } from "@/hooks/useNostrLogout";
import { usePasskeyAction, usePendingPasskey } from "@/hooks/usePasskeyBackup";
import { useToastStore } from "@/stores/toast";
import { PasskeySetup } from "./PasskeySaveButton";
import { NativeDialog } from "./NativeDialog";

export function NostrLogoutConfirmModal({
  setup,
  ordersInProgress,
  onBackUp,
  onDangerousLogout,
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

  return (
    <NativeDialog
      ariaLabel={t(pending ? "passkey.finish" : "auth.unbackedKeyLogoutTitle")}
      canDismiss={!action.busy}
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
          <div className="relative w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-5 flex items-start justify-between gap-4">
              {pending ? (
                <div>
                  <PasskeySetup pending={pending} action={action} />
                  <p id={descriptionId} className="mt-3 text-sm">
                    {t("auth.walletStays")}
                  </p>
                </div>
              ) : (
                <div className="flex items-start gap-3">
                  <div className="rounded-full bg-amber-100 p-2 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                    <Shield className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                      {t("auth.unbackedKeyLogoutTitle")}
                    </h2>
                    <p
                      id={descriptionId}
                      className="mt-1 text-sm text-slate-500 dark:text-slate-400"
                    >
                      {t(
                        ordersInProgress
                          ? "auth.unbackedKeyOrdersInProgressDesc"
                          : "auth.unbackedKeyLogoutDesc",
                      )}{" "}
                      {t("auth.walletStays")}
                    </p>
                  </div>
                </div>
              )}
              <button
                type="button"
                disabled={action.busy}
                onClick={dismiss}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-white"
                aria-label={t("common.close")}
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {!pending && (
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={onBackUp}
                  className="flex-1 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
                >
                  {t("auth.backUpKey")}
                </button>
                {onDangerousLogout && (
                  <button
                    type="button"
                    onClick={onDangerousLogout}
                    className="rounded-xl bg-red-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-700"
                  >
                    {t("auth.dangerousLogout")}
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
