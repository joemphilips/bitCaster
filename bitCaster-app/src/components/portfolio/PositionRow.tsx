import { FUTURES_SIDE_TERM, outcomeDisplayName } from "@/lib/outcomeTerms";
import { useEffect, useRef } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Position } from "@/types/portfolio";
import { normalizeMarketBaseAsset } from "@bitcaster/client-sdk/marketUnits";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { formatAmount } from "@/lib/formatAmount";
import { OutcomeLabel } from "@/components/shared/OutcomeLabel";

interface PositionRowProps {
  position: Omit<Position, "acquiredDate" | "mintUrl">;
  /** Shown in place of the outcome, for a row that holds no outcome token. */
  badge?: string;
  /** For a refused payment: the mint fee. The button then takes the payment back. */
  takeBackFeeMsat?: number;
  /** DOM ID that a Portfolio deep link scrolls to. */
  anchorId?: string;
  onSell?: (positionId: string) => void;
  onClaim?: (positionId: string) => void;
  onDiscard?: (positionId: string) => void;
  onView?: (positionId: string) => void;
  /** Moves the position to the next market of its series. */
  onMove?: (positionId: string) => void;
  action?: "claim" | "remove";
  actionsDisabled?: boolean;
  confirmingRemoval?: boolean;
  onConfirmDiscard?: (positionId: string) => void;
  onCancelDiscard?: () => void;
}

const PLACEHOLDER_CLASSES =
  "block h-4 max-w-full rounded bg-slate-200 dark:bg-slate-700 motion-safe:animate-pulse";

const activeSideColors: Record<Position["side"], string> = {
  yes: "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300",
  no: "bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300",
  Outcome: "bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300",
};

function fallbackPositionLabel(position: PositionRowProps["position"], sideLabel: string): string {
  const explicit = position.outcomeLabel?.trim();
  if (explicit) return outcomeDisplayName(explicit);
  const outcomeId = position.outcomeId?.trim();
  if (outcomeId) {
    return outcomeId
      .split("|")
      .map((part) => outcomeDisplayName(part.trim()))
      .filter(Boolean)
      .join(" or ");
  }
  return position.side === "Outcome" ? "Position" : sideLabel;
}

export function PositionRow({
  position,
  badge,
  takeBackFeeMsat,
  anchorId,
  onSell,
  onClaim,
  onDiscard,
  onView,
  onMove,
  action,
  actionsDisabled = false,
  confirmingRemoval = false,
  onConfirmDiscard,
  onCancelDiscard,
}: PositionRowProps) {
  const { t, i18n } = useTranslation();
  const discardRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirmingRemoval) cancelRef.current?.focus();
    else if (wasConfirming.current && action !== "remove") discardRef.current?.focus();
    wasConfirming.current = confirmingRemoval;
  }, [confirmingRemoval, action]);
  // Single source-of-truth (P22 F1/F2/F3): the "Won"/"Lost" badge, the Claim
  // button, and the destructive "Remove" gate all read these flags, derived
  // once in usePortfolioState. They can never disagree, so the Remove button
  // can never be offered on a position the badge calls "Won".
  const { isWinner, isLoser, isPending } = position;
  const marketLoading = position.marketLoading === true;
  const baseAsset = normalizeMarketBaseAsset(position.baseAsset);
  const canClaim = position.canClaimPayout ?? (position.status === "closed" && isWinner);
  const canDiscard =
    position.canDiscard ?? (position.status === "closed" && isLoser && !isWinner && !isPending);
  const claimAriaKey =
    takeBackFeeMsat !== undefined
      ? "portfolio.takeBackAria"
      : badge === undefined
        ? "portfolio.claimAria"
        : "portfolio.claimBadgeAria";
  const sideLabel = position.side.toUpperCase();
  const { futures } = position;
  const isLong = position.outcomeId === "HI";
  const positionLabel = futures
    ? FUTURES_SIDE_TERM[isLong ? "hi" : "lo"]
    : fallbackPositionLabel(position, sideLabel);
  const hasOutcomeLabel = Boolean(position.outcomeLabel?.trim());
  // The outcome color comes from the market read, so a loading row shows no swatch.
  const categoricalOutcomeLabel = marketLoading ? (
    <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
      {positionLabel}
    </span>
  ) : (
    <OutcomeLabel
      outcome={{ label: positionLabel, color: position.outcomeColor }}
      className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700"
      labelClassName="text-slate-700 dark:text-slate-300"
      swatchClassName="h-2.5 w-2.5"
    />
  );
  // A loading row holds only the fallback title, so action names omit it.
  const discardLabel = marketLoading
    ? t("portfolio.discardLostPositionUntitled")
    : t("portfolio.discardLostPosition", { title: position.marketTitle });
  const handleView = () => onView?.(position.id);
  const titleClassName =
    "block text-left text-sm font-medium text-slate-900 dark:text-white break-words sm:truncate";
  const title = marketLoading ? (
    <>
      <span aria-hidden="true" className={`my-0.5 w-48 ${PLACEHOLDER_CLASSES}`} />
      <span className="sr-only">{t("common.loading")}</span>
    </>
  ) : (
    position.marketTitle
  );

  const handleDiscard = (event: { stopPropagation: () => void }) => {
    event.stopPropagation();
    onDiscard?.(position.id);
  };

  return (
    // The row is no control: it holds the action buttons. A click on the row
    // opens the position, as its title button does for the keyboard. A
    // Portfolio link focuses the row of its anchor, outside the tab order.
    <div
      id={anchorId}
      tabIndex={anchorId === undefined ? undefined : -1}
      onClick={handleView}
      aria-busy={action !== undefined || marketLoading}
      className={`w-full flex flex-col gap-3 p-3 rounded-lg transition-colors text-left sm:flex-row sm:items-center hover:bg-slate-50 dark:hover:bg-slate-700/50 focus:outline-none focus:ring-2 focus:ring-blue-500 ${onView ? "cursor-pointer" : ""}`}
    >
      <div className="flex min-w-0 items-start gap-3 sm:contents">
        {/* Market Image */}
        <div className="w-10 h-10 rounded-lg bg-slate-200 dark:bg-slate-700 overflow-hidden shrink-0">
          {position.marketImageUrl && (
            <img
              src={position.marketImageUrl}
              alt=""
              className="w-full h-full object-cover"
              onError={(e) => {
                (e.target as HTMLImageElement).style.display = "none";
              }}
            />
          )}
        </div>

        {/* Market Info */}
        <div className="flex-1 min-w-0">
          {onView ? (
            // The click goes up to the row, which opens the position.
            <button
              type="button"
              className={`${titleClassName} w-fit max-w-full cursor-pointer rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`}
            >
              {title}
            </button>
          ) : (
            <p className={titleClassName}>{title}</p>
          )}
          <div className="flex flex-wrap items-center gap-2 mt-0.5">
            {futures ? (
              <>
                {futures.ended && (
                  <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                    {t(futures.ended === "early" ? "market.earlyEndTitle" : "market.endTitle")}
                  </span>
                )}
                <span
                  className={`text-xs font-semibold px-1.5 py-0.5 rounded ${activeSideColors[isLong ? "yes" : "no"]}`}
                >
                  {positionLabel}
                </span>
                {futures.ended !== "early" && (
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    {new Date(futures.facts.endsAt).toLocaleDateString(i18n.language, {
                      dateStyle: "medium",
                    })}
                  </span>
                )}
              </>
            ) : isWinner ? (
              <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                {t("portfolio.won")}
                <span aria-hidden="true">😋</span>
              </span>
            ) : isLoser ? (
              <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                {t("portfolio.lost")}
                <span aria-hidden="true">😭</span>
              </span>
            ) : isPending ? (
              <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                {t("marketStatus.awaitingResolution")}
              </span>
            ) : badge !== undefined ? (
              <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                {badge}
              </span>
            ) : position.side === "Outcome" ? (
              categoricalOutcomeLabel
            ) : (
              <span
                className={`text-xs font-semibold px-1.5 py-0.5 rounded ${
                  position.status === "active"
                    ? activeSideColors[position.side]
                    : activeSideColors.Outcome
                }`}
              >
                {positionLabel}
              </span>
            )}
            {!futures &&
              hasOutcomeLabel &&
              (isWinner || isLoser || isPending) &&
              (position.side === "Outcome" ? (
                categoricalOutcomeLabel
              ) : (
                <span className="text-xs font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                  {positionLabel}
                </span>
              ))}
            {position.shares !== undefined && (
              <span className="text-xs text-slate-400 dark:text-slate-500">
                {t("trade.shareCount", {
                  count: position.shares,
                  formattedCount: position.shares.toLocaleString(),
                })}
              </span>
            )}
            {takeBackFeeMsat !== undefined && takeBackFeeMsat > 0 && (
              <span className="text-xs text-slate-400 dark:text-slate-500">
                {t("portfolio.takeBackFee", { amount: formatAmount(takeBackFeeMsat, baseAsset) })}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Position value */}
      {(position.retainedUnverifiedAmountSubunits ?? 0) > 0 && (
        <p
          role="status"
          className="w-full text-xs text-amber-700 dark:text-amber-300 max-w-xs sm:w-auto"
        >
          {t("portfolio.retainedUnverified", {
            amount: position.retainedUnverifiedAmountSubunits!.toLocaleString(),
          })}
        </p>
      )}
      {position.claimRecoveryPending && action !== "claim" && (
        <p
          role="status"
          className="w-full text-xs text-amber-700 dark:text-amber-300 max-w-xs sm:w-auto"
        >
          {t("portfolio.claimPending")}
        </p>
      )}
      {position.removalPending && (
        <p
          role="status"
          className="w-full text-xs text-amber-700 dark:text-amber-300 max-w-xs sm:w-auto"
        >
          {t("portfolio.removePending")}
        </p>
      )}
      <div
        className={`flex w-full gap-3 sm:contents ${confirmingRemoval ? "flex-col items-stretch" : "items-center justify-between"}`}
      >
        <div className="shrink-0 text-left sm:text-right">
          {position.valueKnown === false && marketLoading ? (
            <span aria-hidden="true" className={`w-16 ${PLACEHOLDER_CLASSES}`} />
          ) : position.valueKnown === false ? (
            <div className="max-w-48 text-slate-500 dark:text-slate-400">
              <div className="text-sm font-medium">{t("portfolio.unvalued")}</div>
              <p className="text-xs">{t("portfolio.unvaluedReason")}</p>
            </div>
          ) : (
            <div className="text-sm font-mono font-medium text-slate-900 dark:text-white">
              <InlineAmount amountSubunits={position.currentValueMsat} baseAsset={baseAsset} />
            </div>
          )}
        </div>

        <div
          className={`flex items-center gap-2 sm:contents ${confirmingRemoval ? "min-w-0 w-full" : "ml-auto shrink-0"}`}
        >
          {/* Action Button */}
          {futures?.next && position.canSell !== false && onMove && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onMove(position.id);
              }}
              className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 hover:bg-blue-200 dark:hover:bg-blue-800/40 transition-colors"
            >
              {t("futures.roll.title")}
            </button>
          )}
          {position.canSell !== false && position.status === "active" && onSell && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onSell(position.id);
              }}
              aria-label={
                marketLoading ? undefined : t("portfolio.sellAria", { title: position.marketTitle })
              }
              className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors"
            >
              {t("common.sell")}
            </button>
          )}
          {canClaim && onClaim && (
            <button
              disabled={actionsDisabled}
              onClick={(e) => {
                e.stopPropagation();
                onClaim(position.id);
              }}
              aria-label={
                marketLoading ? undefined : t(claimAriaKey, { title: position.marketTitle, badge })
              }
              className="shrink-0 px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 hover:bg-amber-200 dark:hover:bg-amber-800/40 transition-colors"
            >
              {t(takeBackFeeMsat === undefined ? "common.claim" : "portfolio.takeBack")}
            </button>
          )}
          {action === "remove" ? (
            <span
              role="status"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-blue-500"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span className="sr-only">{t("portfolio.removalInProgress")}</span>
            </span>
          ) : canDiscard && onDiscard && confirmingRemoval ? (
            <div
              data-testid="position-removal-confirmation"
              role="group"
              aria-label={discardLabel}
              className="min-w-0 w-full max-w-64 space-y-2 text-left [overflow-wrap:anywhere]"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape") {
                  event.preventDefault();
                  onCancelDiscard?.();
                }
              }}
            >
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {t("portfolio.discardLostPositionConfirm")}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => onConfirmDiscard?.(position.id)}
                  className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
                >
                  {t("common.remove")}
                </button>
                <button
                  ref={cancelRef}
                  type="button"
                  onClick={onCancelDiscard}
                  className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700 dark:bg-slate-700 dark:text-slate-200"
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          ) : (
            canDiscard &&
            onDiscard && (
              <button
                ref={discardRef}
                disabled={actionsDisabled}
                onClick={handleDiscard}
                aria-label={discardLabel}
                title={discardLabel}
                className="shrink-0 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-slate-600 transition-colors hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
            )
          )}
        </div>
      </div>
    </div>
  );
}
