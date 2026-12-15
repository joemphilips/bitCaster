import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Bell, Loader2 } from "lucide-react";
import { InstallGuidance } from "@/components/shared/InstallGuidance";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { usePushNotifications } from "@/hooks/usePushNotifications";
import { usePushAskStore, type PushAskReason } from "@/stores/pushAsk";

/** The ask in context after a bookmark or a follow (ADR-059 decision 5). The app shell has one. */
export function PushAskDialog() {
  const reason = usePushAskStore((s) => s.reason);
  return reason === null ? null : <PushAsk reason={reason} />;
}

function PushAsk({ reason }: { reason: PushAskReason }) {
  const { t } = useTranslation();
  const close = usePushAskStore((s) => s.close);
  const push = usePushNotifications();
  const descriptionId = useId();
  const pending = push.state === "pending";
  // iOS outside the home screen has no push: the install guidance replaces the action.
  const canTurnOn = push.state === "default" || push.state === "granted" || pending;

  return (
    <NativeDialog
      ariaLabel={t("settings.notifications")}
      describedBy={descriptionId}
      canDismiss={!pending}
      onDismiss={close}
    >
      {(dismiss) => (
        <div
          className="flex min-h-full items-center justify-center p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) dismiss();
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-700 dark:bg-slate-800">
            <div className="mb-5 flex items-start gap-3">
              <div className="rounded-full bg-blue-100 p-2 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400">
                <Bell aria-hidden="true" className="h-5 w-5" />
              </div>
              <p
                id={descriptionId}
                className="pt-1 text-base font-semibold text-slate-900 dark:text-white"
              >
                {t(reason === "bookmark" ? "push.askBookmark" : "push.askFollow")}
              </p>
            </div>
            <div className="flex flex-col gap-3">
              {canTurnOn && (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void push.turnOn().then(close)}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-60"
                >
                  {pending && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
                  {t("settings.enableNotifications")}
                </button>
              )}
              <InstallGuidance />
              <button
                type="button"
                disabled={pending}
                onClick={dismiss}
                className="rounded-xl px-4 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-60 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                {t("push.notNow")}
              </button>
            </div>
          </div>
        </div>
      )}
    </NativeDialog>
  );
}
