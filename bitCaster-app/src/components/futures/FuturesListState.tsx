import { useTranslation } from "react-i18next";
import { useFuturesStore } from "@/stores/futures";

/** What the view "Futures" shows without a market. */
export function FuturesListState({ loading = false }: { loading?: boolean }) {
  const { t } = useTranslation();
  const { markets, failed, load } = useFuturesStore();
  return (
    <div className="flex min-h-[40vh] flex-col items-center justify-center gap-4 text-slate-500 dark:text-slate-400">
      {failed ? (
        <>
          <p role="alert">{t("market.catalogueLoadFailedFallback")}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium dark:border-slate-600"
          >
            {t("common.retry")}
          </button>
        </>
      ) : (
        <p role="status">{t(loading || markets === null ? "common.loading" : "futures.none")}</p>
      )}
    </div>
  );
}
