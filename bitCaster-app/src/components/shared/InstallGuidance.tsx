import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Download, Share } from "lucide-react";
import { installGuidance, promptInstall, subscribeInstallGuidance } from "@/lib/pushPermission";

export const useInstallGuidance = () =>
  useSyncExternalStore(subscribeInstallGuidance, installGuidance);

/** The install guidance of ADR-059 decision 5. An installed app shows nothing. */
export function InstallGuidance() {
  const { t } = useTranslation();
  const guidance = useInstallGuidance();
  if (guidance === "ios")
    return (
      <p className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
        <Share aria-hidden="true" className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
        {t("push.installIos")}
      </p>
    );
  if (guidance === "android")
    return (
      <button
        type="button"
        onClick={() => void promptInstall()}
        className="inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-700"
      >
        <Download aria-hidden="true" className="h-4 w-4" />
        {t("push.install")}
      </button>
    );
  return null;
}
