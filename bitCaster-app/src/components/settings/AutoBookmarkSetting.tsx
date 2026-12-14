import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { useToastStore } from "@/stores/toast";

/**
 * The account setting "Bookmark markets I trade in" (ADR-059 decisions 1 and
 * 8). It is on by default and applies to every browser of the account. The
 * switch shows only after the engine value loads; the next mount reads again.
 */
export function AutoBookmarkSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    createAuthenticatedBrowserEngineClient(getNdk().signer)
      .getAccountSettings(controller.signal)
      .then(
        (settings) => setEnabled(settings.autoBookmark),
        () => {
          if (controller.signal.aborted) return;
          useToastStore
            .getState()
            .addToast({ type: "error", message: t("settings.accountSettingLoadFailed") });
        },
      );
    return () => controller.abort();
  }, [t]);

  const change = async (next: boolean) => {
    setSaving(true);
    try {
      await createAuthenticatedBrowserEngineClient(getNdk().signer).changeAccountSetting(
        "autoBookmark",
        next,
      );
      setEnabled(next);
    } catch {
      useToastStore
        .getState()
        .addToast({ type: "error", message: t("settings.accountSettingFailed") });
    } finally {
      setSaving(false);
    }
  };

  if (enabled === null) return null;
  return (
    <div>
      <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2">
        {t("settings.bookmarks")}
      </h3>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        disabled={saving}
        onClick={() => void change(!enabled)}
        className="group flex w-full items-center justify-between gap-4 text-left text-sm font-medium text-slate-900 disabled:cursor-not-allowed disabled:opacity-50 dark:text-white"
      >
        {t("settings.autoBookmark")}
        <span className="inline-flex h-6 w-11 shrink-0 items-center rounded-full bg-slate-300 transition-colors group-aria-checked:bg-blue-600 dark:bg-slate-600 dark:group-aria-checked:bg-blue-600">
          <span className="h-4 w-4 translate-x-1 rounded-full bg-white transition-transform group-aria-checked:translate-x-6" />
        </span>
      </button>
    </div>
  );
}
