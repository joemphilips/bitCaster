import { outcomeDisplayName } from "@/lib/outcomeTerms";
import { CheckCircle2, Clock, Heart, Share2 } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { MarketDetail } from "@/types/market-detail";
import { PageTopBar, TOP_BAR_BUTTON } from "@/components/shell/PageTopBar";
import { MARKET_RESOLUTION_LABEL_KEYS, marketDetailResolutionState } from "@/lib/marketResolution";
import { useBookmarkStore } from "@/stores/bookmarks";
import { play } from "@/lib/motion";

interface MarketHeaderProps {
  market: MarketDetail;
  onShare?: () => void;
  /** The mark at the left of the name. A market with a picture shows the picture. */
  icon?: ReactNode;
  extra?: ReactNode;
}

function formatTimeRemaining(
  closingDate: string | null,
  now: Date,
  t: (key: string, opts?: Record<string, unknown>) => string,
  locale: string,
): string {
  if (!closingDate) return "";

  const close = new Date(closingDate);
  const diff = close.getTime() - now.getTime();

  if (diff < 0) return "";

  const days = Math.floor(diff / (1000 * 60 * 60 * 24));
  const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));

  if (days > 7) {
    return new Date(closingDate).toLocaleDateString(locale, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  if (days > 0) return t("market.daysHoursRemaining", { days, hours });
  if (hours > 0) return t("market.hoursRemaining", { hours });

  const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
  return t("market.minutesRemaining", { minutes });
}

/** The name of the market, its state and the time that it has left. */
export function MarketHeader({ market, onShare, icon, extra }: MarketHeaderProps) {
  const { t, i18n } = useTranslation();
  const resolutionState = marketDetailResolutionState(market);
  const isResolved = resolutionState === "resolved";
  const isClosed = resolutionState !== "open";
  const [now, setNow] = useState(() => new Date());
  const timeRemaining = isClosed
    ? ""
    : formatTimeRemaining(market.closingDate, now, t, i18n.language);
  const isClosingSoon =
    !isClosed &&
    market.closingDate != null &&
    new Date(market.closingDate).getTime() - now.getTime() < 7 * 24 * 60 * 60 * 1000;
  const isBookmarked = useBookmarkStore((s) => s.markets.includes(market.id));
  const toggleBookmark = useBookmarkStore((s) => s.toggle);

  useEffect(() => {
    if (!market.closingDate || isClosed) return;
    setNow(new Date());
    const intervalId = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(intervalId);
  }, [market.closingDate, isClosed]);

  const resolvedDate =
    isResolved && market.resolution.resolutionDate !== null
      ? new Date(market.resolution.resolutionDate).toLocaleDateString(i18n.language, {
          month: "long",
          day: "numeric",
          year: "numeric",
        })
      : null;

  return (
    <header>
      <PageTopBar fallback={market.type === "numeric" ? "/futures" : "/markets"}>
        <button
          type="button"
          onClick={(event) => {
            play(event.currentTarget.firstElementChild, "beat");
            void toggleBookmark(market.id);
          }}
          className={`${TOP_BAR_BUTTON} ${isBookmarked ? "!text-rose-500" : ""}`}
          title={isBookmarked ? t("market.removeBookmark") : t("market.bookmark")}
          aria-label={isBookmarked ? t("market.removeBookmark") : t("market.bookmark")}
          aria-pressed={isBookmarked}
        >
          <Heart
            className="h-5 w-5"
            fill={isBookmarked ? "currentColor" : "none"}
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          onClick={onShare}
          aria-label={t("common.share")}
          title={t("common.share")}
          className={TOP_BAR_BUTTON}
        >
          <Share2 className="h-5 w-5" aria-hidden="true" />
        </button>
      </PageTopBar>

      <div className="flex items-start gap-3 px-4 pt-1 lg:px-0">
        {market.imageUrl ? (
          <img
            src={market.imageUrl}
            alt=""
            className="h-11 w-11 shrink-0 rounded-xl object-cover"
          />
        ) : (
          icon
        )}
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-bold leading-snug text-slate-900 [overflow-wrap:anywhere] dark:text-white lg:text-2xl">
            {market.title}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {resolutionState !== "open" && (
              <span
                className={`inline-flex items-center gap-1 font-semibold ${isResolved ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}
              >
                {isResolved ? (
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Clock className="h-4 w-4" aria-hidden="true" />
                )}
                {t(MARKET_RESOLUTION_LABEL_KEYS[resolutionState])}
              </span>
            )}
            {/* Hidden when no real deadline is known. The state alone shows that a
                closed market awaits resolution. */}
            {(isResolved || timeRemaining) && (
              <span
                className={`inline-flex items-center gap-1 ${isResolved ? "text-slate-500 dark:text-slate-400" : isClosingSoon ? "text-amber-600 dark:text-amber-400" : "text-slate-500 dark:text-slate-400"}`}
              >
                {!isResolved && <Clock className="h-4 w-4" aria-hidden="true" />}
                {isResolved
                  ? resolvedDate
                    ? t("market.resolvedOn", { date: resolvedDate })
                    : t("marketStatus.resolved")
                  : timeRemaining}
              </span>
            )}
          </div>
          {isResolved && market.resolution.finalOutcome && (
            <p className="mt-2">
              <span className="block text-[10px] uppercase tracking-wider text-emerald-600/80 dark:text-emerald-500/80">
                {t("market.finalOutcome")}
              </span>
              <span className="text-2xl font-black leading-tight text-emerald-600 dark:text-emerald-400">
                {outcomeDisplayName(market.resolution.finalOutcome)}
              </span>
            </p>
          )}
        </div>
      </div>
      {extra && <div className="mt-3 px-4 lg:px-0">{extra}</div>}
    </header>
  );
}
