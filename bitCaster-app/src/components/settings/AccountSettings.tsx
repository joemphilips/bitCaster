import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BellOff, Loader2 } from "lucide-react";
import type {
  AccountSettingName,
  AccountSettings as Values,
} from "@bitcaster/client-sdk/accountData";
import { InstallGuidance, useInstallGuidance } from "@/components/shared/InstallGuidance";
import { usePushNotifications } from "@/hooks/usePushNotifications";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { useToastStore } from "@/stores/toast";

export const HEADING =
  "text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2";
const WARNING = "text-xs text-amber-600 dark:text-amber-400";

/** The notice settings of ADR-059 decision 8, in their order on the page. */
const NOTICE_SETTINGS = [
  ["resolutionNotices", "settings.resolutionNotices"],
  ["creationNotices", "settings.creationNotices"],
] as const satisfies ReadonlyArray<readonly [AccountSettingName, string]>;

export function SettingSwitch({
  label,
  checked,
  disabled,
  busy = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  busy?: boolean;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={busy}
      disabled={disabled}
      onClick={onChange}
      className="group flex w-full items-center justify-between gap-4 text-left text-sm font-medium text-slate-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-white"
    >
      {label}
      <span className="flex shrink-0 items-center gap-2">
        {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin text-slate-400" />}
        <span className="inline-flex h-6 w-11 items-center rounded-full bg-slate-300 transition-colors group-aria-checked:bg-blue-600 dark:bg-slate-600 dark:group-aria-checked:bg-blue-600">
          <span className="h-4 w-4 translate-x-1 rounded-full bg-white transition-transform group-aria-checked:translate-x-6" />
        </span>
      </span>
    </button>
  );
}

/**
 * The account settings of ADR-059 decision 8. They apply to every browser of the account.
 * A switch shows only after the engine value loads, and the next mount reads again.
 */
function useAccountSettings() {
  const { t } = useTranslation();
  const [values, setValues] = useState<Values | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    createAuthenticatedBrowserEngineClient(getNdk().signer)
      .getAccountSettings(controller.signal)
      .then(setValues, () => {
        if (controller.signal.aborted) return;
        useToastStore
          .getState()
          .addToast({ type: "error", message: t("settings.accountSettingLoadFailed") });
      });
    return () => controller.abort();
  }, [t]);

  const change = async (name: AccountSettingName, next: boolean) => {
    setSaving(true);
    try {
      await createAuthenticatedBrowserEngineClient(getNdk().signer).changeAccountSetting(
        name,
        next,
      );
      setValues((current) => current && { ...current, [name]: next });
    } catch {
      useToastStore
        .getState()
        .addToast({ type: "error", message: t("settings.accountSettingFailed") });
    } finally {
      setSaving(false);
    }
  };

  return (name: AccountSettingName, label: string) =>
    values && (
      <SettingSwitch
        key={name}
        label={label}
        checked={values[name]}
        disabled={saving}
        onChange={() => void change(name, !values[name])}
      />
    );
}

/** The bookmark setting of the logged-in account (ADR-059 decision 1). */
export function BookmarkSettings() {
  const { t } = useTranslation();
  const bookmark = useAccountSettings()("autoBookmark", t("settings.autoBookmark"));
  if (!bookmark) return null;
  return (
    <div>
      <h3 className={HEADING}>{t("settings.bookmarks")}</h3>
      {bookmark}
    </div>
  );
}

/**
 * The notice settings of the logged-in account (ADR-059 decisions 4, 5 and 8).
 * The first switch is this browser only.
 */
export function NotificationSettings() {
  const { t } = useTranslation();
  const accountSwitch = useAccountSettings();
  const push = usePushNotifications();
  const guidance = useInstallGuidance();
  const { state } = push;
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <SettingSwitch
          label={t("settings.notificationsThisBrowser")}
          checked={state === "subscribed"}
          busy={state === "pending"}
          disabled={state === "unsupported" || state === "denied" || state === "pending"}
          onChange={() => void (state === "subscribed" ? push.turnOff() : push.turnOn())}
        />
        {state === "denied" && <p className={WARNING}>{t("settings.notificationsBlocked")}</p>}
        {state === "unsupported" && guidance !== "ios" && (
          <p className={WARNING}>{t("settings.notificationsUnsupported")}</p>
        )}
        <InstallGuidance />
      </div>
      {NOTICE_SETTINGS.map(([name, label]) => accountSwitch(name, t(label)))}
      <button
        type="button"
        disabled={state === "pending"}
        onClick={() => void push.turnOffEverywhere()}
        className="inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-red-600 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:text-red-400 dark:hover:bg-slate-700"
      >
        <BellOff aria-hidden="true" className="h-4 w-4" />
        {t("settings.notificationsOffAllBrowsers")}
      </button>
    </div>
  );
}
