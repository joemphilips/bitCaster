import { type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type {
  CreatedMarket,
  CreatedMarketStatus,
  CreatorEngineDataStatus,
} from "@/types/portfolio";
import { formatMarketSubunits, normalizeMarketBaseAsset } from "@bitcaster/client-sdk/marketUnits";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { CheckCircle2, Eye } from "lucide-react";
import {
  CreatorMarketActions,
  ORACLE_PUBLICATION_STATE_LABELS,
  type CreatorOraclePublication,
} from "@/components/creator/CreatorMarketActions";
import { oraclePublicationState } from "@bitcaster/client-sdk/oraclePublication";

const STATUS_STYLES: Record<CreatedMarketStatus, string> = {
  active: "bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400",
  awaitingResolution: "bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400",
  resolved: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400",
  refunded: "bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400",
  unknown: "bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300",
};

const CLOSED_THUMBNAIL: Record<CreatedMarketStatus, boolean> = {
  active: false,
  awaitingResolution: true,
  resolved: true,
  refunded: true,
  unknown: false,
};
// Known engine data that permits the creator's first oracle answer. A saved answer hides the action.
// A verified outcome closes the first answer. Another signature with the same
// nonce and a different outcome would disclose the oracle key.
const ORACLE_ANSWER_OPEN: Record<CreatedMarketStatus, boolean> = {
  active: true,
  awaitingResolution: true,
  resolved: false,
  refunded: false,
  unknown: false,
};
// A refresh of known data has one list-level indicator, so a stale row has no own label.
const ENGINE_DATA_LABELS: Record<CreatorEngineDataStatus, string | null> = {
  current: null,
  stale: null,
  unavailable: "creator.engineDataUnavailable",
};

interface CreatedMarketRowProps {
  market: CreatedMarket;
  onView?: (marketId: string) => void;
  onClaimFees?: (marketId: string) => void;
  onPublishOracleAttestation?: (marketId: string) => void;
  isPublishingOracleAttestation?: boolean;
  onOraclePublication?: CreatorOraclePublication;
  oraclePublicationBusy?: boolean;
}

export function CreatedMarketRow({
  market,
  onView,
  onClaimFees,
  onPublishOracleAttestation,
  isPublishingOracleAttestation = false,
  onOraclePublication,
  oraclePublicationBusy = false,
}: CreatedMarketRowProps) {
  const { t } = useTranslation();
  const baseAsset = normalizeMarketBaseAsset(market.baseAsset);
  const engineDataLabel = market.engineDataStatus
    ? ENGINE_DATA_LABELS[market.engineDataStatus]
    : null;
  const canClaimFees =
    market.status === "resolved" &&
    market.creatorFeesEarned !== null &&
    market.creatorFeesEarned > 0;
  const hasOwnerActions =
    !!onOraclePublication &&
    (market.oracleOwnerKind === "imported" || !!market.oracle?.destinations);
  const immutableOutcome = market.oracle?.chosenOutcome ?? market.oracle?.attestedOutcome;
  // A saved outcome is delivered automatically. Only a first choice needs an action.
  const canPublishOracleAttestation =
    !hasOwnerActions &&
    ORACLE_ANSWER_OPEN[market.status] &&
    market.oracle?.type === "self" &&
    !immutableOutcome &&
    market.oracle.outcomes.length > 0 &&
    !!onPublishOracleAttestation;
  // A stale open state predates the published result. It is not evidence that trading continues.
  const hideStaleActive =
    market.status === "active" &&
    market.engineDataStatus === "stale" &&
    !!immutableOutcome &&
    !!market.oracle?.engineEvidence;
  const publicationState =
    !hasOwnerActions && market.oracle && immutableOutcome
      ? oraclePublicationState(
          { engineEvidence: market.oracle.engineEvidence ?? null },
          market.oracle.publicationFailures ?? [],
        )
      : null;

  const handleRowClick = () => {
    onView?.(market.id);
  };

  const handleRowKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!onView) return;
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onView(market.id);
  };

  return (
    <div
      data-created-market-id={market.id}
      data-condition-id={market.id}
      data-testid={
        market.oracleOwnerKind === "imported" ? "creator-imported-oracle" : "creator-market"
      }
      onClick={onView ? handleRowClick : undefined}
      onKeyDown={handleRowKeyDown}
      tabIndex={onView ? 0 : undefined}
      className={`rounded-lg p-3 transition-colors hover:bg-slate-50 dark:hover:bg-slate-700/50 ${
        onView ? "cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500" : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap">
        {/* Market Image */}
        <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-slate-200 dark:bg-slate-700">
          {market.imageUrl && (
            <img
              src={market.imageUrl}
              alt=""
              className="h-full w-full object-cover"
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = "none";
              }}
            />
          )}
          {CLOSED_THUMBNAIL[market.status] && (
            <div className="absolute inset-0 flex items-center justify-center bg-slate-950/65 text-[9px] font-semibold uppercase tracking-wide text-white">
              {t("common.closed")}
            </div>
          )}
        </div>

        {/* Market Info */}
        <div className="min-w-0 flex-1 basis-40 sm:basis-0">
          <p
            data-testid="creator-market-title"
            className="truncate text-sm font-medium text-slate-900 dark:text-white"
          >
            {market.title}
          </p>
          {market.oracleOwnerKind === "imported" && (
            <p className="text-xs text-slate-500">{t("oracleBackup.owner_imported")}</p>
          )}
          <div className="mt-0.5 flex flex-wrap items-center gap-2">
            {!hideStaleActive && (
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLES[market.status]}`}
              >
                {t(`marketStatus.${market.status}`)}
              </span>
            )}
            {market.volume !== null && market.volume > 0 && (
              <span className="text-xs text-slate-400 dark:text-slate-500">
                {t("portfolio.volLabel", {
                  value: formatMarketSubunits(market.volume, baseAsset),
                })}
              </span>
            )}
            {engineDataLabel && (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {t(engineDataLabel)}
              </span>
            )}
            {/* Owner actions show the saved outcome and its state on their own line. A signed
                local answer is not a verified resolution, so this line does not say Resolved. */}
            {market.oracle?.attestedOutcome && !hasOwnerActions && (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {t("oracleBackup.savedOutcome", {
                  outcome: market.oracle.attestedOutcome,
                })}
              </span>
            )}
            {publicationState && (
              <span role="status" className="text-xs text-slate-500 dark:text-slate-400">
                {t(ORACLE_PUBLICATION_STATE_LABELS[publicationState])}
              </span>
            )}
          </div>
        </div>

        {/* Fees & Action */}
        {/* The percentage row is hidden while the engine accrues no fees
            (creatorFeePercent === 0); showing "0% fee" was the P7 §`/creator`
            regression. A non-zero value still renders so a future engine-side
            fee model surfaces without further UI work. */}
        <div className="shrink-0 text-right">
          {market.creatorFeesEarned !== null && market.creatorFeesEarned > 0 && (
            <div className="font-mono text-sm text-amber-600 dark:text-amber-400">
              <InlineAmount amountSubunits={market.creatorFeesEarned} baseAsset={baseAsset} />
            </div>
          )}
          {market.creatorFeePercent !== null && market.creatorFeePercent > 0 && (
            <div className="text-xs text-slate-400 dark:text-slate-500">
              {t("portfolio.creatorFeePercent", { percent: market.creatorFeePercent })}
            </div>
          )}
        </div>

        {canClaimFees && onClaimFees && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onClaimFees(market.id);
            }}
            className="shrink-0 rounded-lg bg-amber-100 px-3 py-1.5 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-200 dark:bg-amber-900/30 dark:text-amber-400 dark:hover:bg-amber-800/40"
          >
            {t("portfolio.claimFees")}
          </button>
        )}

        {canPublishOracleAttestation && (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={isPublishingOracleAttestation}
              aria-label={
                isPublishingOracleAttestation
                  ? t("creator.closingMarket")
                  : t("creator.closeMarket")
              }
              onClick={(event) => {
                event.stopPropagation();
                onPublishOracleAttestation?.(market.id);
              }}
              className="inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 text-sm font-semibold text-white transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300 dark:disabled:bg-slate-700"
            >
              <CheckCircle2 className="h-4 w-4" />
              <span className="hidden sm:inline">
                {isPublishingOracleAttestation
                  ? t("creator.closingMarket")
                  : t("creator.closeMarket")}
              </span>
            </button>
          </div>
        )}

        {onView && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onView(market.id);
            }}
            aria-label={t("portfolio.viewMarket", { title: market.title })}
            className="shrink-0 rounded-lg p-2 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
          >
            <Eye className="h-4 w-4" />
          </button>
        )}
      </div>
      {hasOwnerActions && (
        <CreatorMarketActions
          conditionId={market.id}
          title={market.title}
          onPublish={onOraclePublication!}
          publicationBusy={oraclePublicationBusy}
        />
      )}
    </div>
  );
}
