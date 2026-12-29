import { outcomeDisplayName } from "@/lib/outcomeTerms";
import { Heart, Share2, Clock, CheckCircle2, TrendingUp, Droplet, Landmark } from "lucide-react";
import { nip19 } from "nostr-tools";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import type { MarketDetail } from "@/types/market-detail";
import { normalizeMarketBaseAsset } from "@bitcaster/client-sdk/marketUnits";
import {
  MAX_NOSTR_PROFILE_NAME_CHARACTERS,
  parseNostrPublicKey,
  sanitizeNostrDisplayText,
} from "@bitcaster/client-sdk/nostrProfilePage";
import { CopyNpubButton } from "@/components/shared/CopyNpubButton";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { MetricExplanation } from "@/components/shared/MetricExplanation";
import { useAbortableLoad } from "@/hooks/useAbortableLoad";
import { fetchPublicNostrProfile } from "@/lib/nostr";
import { getMintIconUrl } from "@/lib/mints";
import { MARKET_RESOLUTION_LABEL_KEYS, marketDetailResolutionState } from "@/lib/marketResolution";
import { useBookmarkStore } from "@/stores/bookmarks";
import { useWalletStore } from "@/stores/wallet";

interface MarketHeaderProps {
  market: MarketDetail;
  onShare?: () => void;
  extra?: React.ReactNode;
}

function formatShortNpub(npub: string): string {
  if (npub.length <= 24) return npub;
  return `${npub.slice(0, 12)}...${npub.slice(-8)}`;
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

export function MarketHeader({ market, onShare, extra }: MarketHeaderProps) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const baseAsset = normalizeMarketBaseAsset(market.baseAsset);
  const activeMintUrl = useWalletStore((s) => s.activeMintUrl);
  const activeMint = useWalletStore((s) => s.mints.find((m) => m.url === activeMintUrl));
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
  // The creator may differ from the announcement signer and cannot fill in for a missing key.
  const oracleHex = market.oraclePubkey ? parseNostrPublicKey(market.oraclePubkey) : null;
  const oracleNpub = oracleHex ? nip19.npubEncode(oracleHex) : null;
  const profile = useAbortableLoad(oracleHex ?? "", async (signal) =>
    oracleHex ? fetchPublicNostrProfile(oracleHex, signal) : null,
  );
  const oracleProfile =
    profile.status === "ready" && profile.value?.pubkey === oracleHex ? profile.value : null;
  // An empty sanitized name has no visible character, so the label falls back to the key.
  const profileName = sanitizeNostrDisplayText(
    oracleProfile?.displayName,
    MAX_NOSTR_PROFILE_NAME_CHARACTERS,
    { singleLine: true },
  );
  // Only our own oracle makes numeric markets. Its key has no Nostr profile.
  const oracleName = profileName || (market.type === "numeric" ? "bitCaster" : "");
  const oracleLabel =
    oracleName || (oracleNpub ? formatShortNpub(oracleNpub) : t("market.oraclePubkeyUnavailable"));
  const mintIconUrl = activeMint
    ? getMintIconUrl(activeMint.url, activeMint.info as Record<string, unknown> | undefined)
    : undefined;
  const mintLabel = market.mint
    ? `${market.mint.collateral.toUpperCase()} CTF${
        market.mint.keysetCount > 0 ? ` - ${market.mint.keysetCount} keysets` : ""
      }`
    : "Unknown";

  useEffect(() => {
    if (!market.closingDate || isClosed) return;
    setNow(new Date());
    const intervalId = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(intervalId);
  }, [market.closingDate, isClosed]);

  const oracleIdentity = (
    <>
      {oracleHex ? (
        <DefaultProfileIcon
          pubkey={oracleHex}
          loading={profile.status === "loading"}
          picture={oracleProfile?.avatar}
          alt={oracleLabel}
          className="w-10 h-10 rounded-full"
        />
      ) : (
        <div className="w-10 h-10 rounded-full bg-gradient-to-br from-blue-500 to-blue-600 flex items-center justify-center text-white font-bold">
          {oracleLabel.charAt(0).toUpperCase()}
        </div>
      )}
      <div
        className={`min-w-0 flex-1 ${market.imageUrl ? "text-white" : "text-slate-900 dark:text-white"}`}
      >
        <p className="truncate text-sm font-medium">{t("market.oracle")}</p>
        {/* A name is text. Only the Nostr ID fallback is an identifier in monospace. */}
        <p
          className={`truncate text-xs ${!oracleName ? "font-mono" : ""} ${market.imageUrl ? "text-slate-400" : "text-slate-500 dark:text-slate-400"}`}
        >
          {oracleLabel}
        </p>
        {!oracleHex ? (
          <p className="text-xs">{t("market.oracleSignatureUnavailable")}</p>
        ) : profile.status !== "loading" && !oracleName && !oracleProfile?.avatar ? (
          <p className="text-xs">{t("market.unknownInNostr")}</p>
        ) : null}
      </div>
    </>
  );

  const resolvedDate =
    isResolved && market.resolution.resolutionDate !== null
      ? new Date(market.resolution.resolutionDate).toLocaleDateString(i18n.language, {
          month: "long",
          day: "numeric",
          year: "numeric",
        })
      : null;

  return (
    <div className="relative">
      {/* Background Image with Gradient Overlay */}
      {market.imageUrl && (
        <div className="absolute inset-0 h-64 overflow-hidden rounded-t-2xl">
          <img src={market.imageUrl} alt="" className="w-full h-full object-cover" />
          <div className="absolute inset-0 bg-gradient-to-b from-slate-900/60 via-slate-900/80 to-slate-900" />
        </div>
      )}

      {/* Content */}
      <div className={`relative ${market.imageUrl ? "pt-8 pb-6 px-6" : "py-6 px-6"}`}>
        {/* Category Tags */}
        <div className="flex flex-wrap gap-2 mb-4">
          {market.categoryTags.map((tag) => (
            <span
              key={tag.id}
              className="px-3 py-1 text-xs font-medium rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30"
            >
              {tag.label}
            </span>
          ))}
        </div>

        {/* Title */}
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <h1
            className={`min-w-0 [overflow-wrap:anywhere] text-2xl md:text-3xl font-bold leading-tight ${market.imageUrl ? "text-white" : "text-slate-900 dark:text-white"}`}
          >
            {market.title}
          </h1>
          {resolutionState !== "open" && (
            <div className="shrink-0">
              <span
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-full border uppercase tracking-wider ${isResolved ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" : "bg-amber-500/20 text-amber-600 dark:text-amber-400 border-amber-500/30"}`}
              >
                {isResolved ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <Clock className="w-3.5 h-3.5" />
                )}
                {t(MARKET_RESOLUTION_LABEL_KEYS[resolutionState])}
              </span>
              {isResolved && market.resolution.finalOutcome && (
                <div className="mt-2 text-right">
                  <p className="text-[10px] uppercase tracking-wider text-emerald-500/80">
                    {t("market.finalOutcome")}
                  </p>
                  <p className="text-2xl font-black leading-tight text-emerald-400">
                    {outcomeDisplayName(market.resolution.finalOutcome)}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {extra}

        {/* Meta Row */}
        <div className="flex flex-wrap items-center gap-4 mb-4">
          {/* Time Remaining / Resolved Date — hidden when no real deadline known.
              The badge alone shows that a closed market awaits resolution. */}
          {(isResolved || timeRemaining) && (
            <div
              className={`flex items-center gap-1.5 ${isResolved ? "text-slate-400" : isClosingSoon ? "text-amber-400" : market.imageUrl ? "text-slate-300" : "text-slate-600 dark:text-slate-400"}`}
            >
              {isResolved ? <CheckCircle2 className="w-4 h-4" /> : <Clock className="w-4 h-4" />}
              <span className="text-sm font-medium">
                {isResolved
                  ? resolvedDate
                    ? t("market.resolvedOn", { date: resolvedDate })
                    : t("marketStatus.resolved")
                  : timeRemaining}
              </span>
            </div>
          )}

          {/* Share Button */}
          <button
            onClick={onShare}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full transition-colors ${market.imageUrl ? "bg-white/10 text-slate-300 hover:bg-white/20" : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700"}`}
          >
            <Share2 className="w-4 h-4" />
            <span className="text-sm font-medium">{t("common.share")}</span>
          </button>
        </div>

        <div className="flex flex-col sm:flex-row gap-3">
          {/* Oracle Info */}
          <div
            className={`flex min-w-0 flex-1 items-center gap-3 p-3 rounded-xl ${market.imageUrl ? "bg-white/10" : "bg-slate-100 dark:bg-slate-800"}`}
          >
            {oracleNpub ? (
              <Link
                to={`/user/${oracleNpub}`}
                title={t("market.oracleAuditHint")}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-lg transition-opacity hover:opacity-80"
              >
                {oracleIdentity}
              </Link>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-3">{oracleIdentity}</div>
            )}
            {oracleNpub && (
              <CopyNpubButton
                npub={oracleNpub}
                label={t("market.copyOraclePubkey")}
                copiedMessage={t("market.oraclePubkeyCopied")}
                failedMessage={t("market.oraclePubkeyCopyFailed")}
                className={`p-2 ${market.imageUrl ? "text-slate-300 hover:bg-white/15 hover:text-white" : "text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"}`}
              />
            )}
          </div>

          <button
            type="button"
            onClick={() => navigate(`/mint-details?mintUrl=${encodeURIComponent(activeMintUrl)}`)}
            className={`flex min-w-0 flex-1 items-center gap-3 p-3 rounded-xl text-left transition-colors ${market.imageUrl ? "bg-white/10 hover:bg-white/15" : "bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700"}`}
          >
            <div className="w-10 h-10 overflow-hidden rounded-full bg-amber-500/15 flex items-center justify-center text-amber-500">
              {mintIconUrl ? (
                <img
                  src={mintIconUrl}
                  alt=""
                  className="h-full w-full object-cover"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = "none";
                  }}
                />
              ) : (
                <Landmark className="w-5 h-5" />
              )}
            </div>
            <div className="min-w-0">
              <p
                className={`truncate text-sm font-medium ${market.imageUrl ? "text-white" : "text-slate-900 dark:text-white"}`}
              >
                Mint
              </p>
              <p
                className={`truncate text-xs font-mono ${market.imageUrl ? "text-slate-400" : "text-slate-500 dark:text-slate-400"}`}
              >
                {mintLabel}
              </p>
            </div>
          </button>
        </div>

        {/* Metrics Footer */}
        <div
          className={`flex items-center justify-between text-xs pt-4 mt-4 border-t ${market.imageUrl ? "border-white/10 text-slate-300" : "border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400"}`}
        >
          <MetricExplanation
            className="flex items-center gap-1 font-mono font-semibold text-amber-600 dark:text-amber-400"
            label={t("market.volume")}
            description={t("market.volumeDescription")}
          >
            <TrendingUp aria-hidden="true" className="w-3.5 h-3.5" />
            <InlineAmount
              amountSubunits={market.volumeLifetimeSubunits}
              baseAsset={baseAsset}
              showTitle={false}
            />
          </MetricExplanation>
          {market.type !== "numeric" && (
            <MetricExplanation
              className="flex items-center gap-1"
              label={t("market.botBudgetLabel")}
              description={t("market.botFundingDescription")}
              align="right"
              testId="market-bot-budget"
            >
              <Droplet aria-hidden="true" className="w-3.5 h-3.5" />
              <span className="font-mono font-medium">
                <InlineAmount
                  amountSubunits={market.ammBotBudgetSubunits}
                  baseAsset={baseAsset}
                  showTitle={false}
                />
              </span>
            </MetricExplanation>
          )}
          <button
            onClick={() => void toggleBookmark(market.id)}
            className={`flex items-center cursor-pointer transition-colors ${isBookmarked ? "text-rose-500" : market.imageUrl ? "text-slate-300 hover:text-rose-500" : "text-slate-600 dark:text-slate-400 hover:text-rose-500"}`}
            title={isBookmarked ? t("market.removeBookmark") : t("market.bookmark")}
            aria-pressed={isBookmarked}
          >
            <Heart className="w-3.5 h-3.5" fill={isBookmarked ? "currentColor" : "none"} />
          </button>
        </div>
      </div>
    </div>
  );
}
