import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { FunderShare, Position, PortfolioProps, RefusedFunding } from "@/types/portfolio";
import { portfolioPositionAnchorId } from "@/lib/portfolioRoute";
import { PositionRow } from "./PositionRow";
import { ClaimCelebrationRow } from "./ClaimCelebrationRow";
import type {
  WalletRecoveryHoldingsRead,
  WalletRecoveryStatus,
} from "@bitcaster/client-sdk/walletRecoveryStatus";
import { walletRecoveryRowsEmptyIsTerminal } from "@/lib/walletRecoveryDisplay";

interface PositionsListProps {
  positions: Position[];
  funderShares?: readonly FunderShare[];
  refusedFundings?: readonly RefusedFunding[];
  /** The local read behind `positions`. */
  read: WalletRecoveryHoldingsRead<Position>;
  recoveryStatus: WalletRecoveryStatus;
  positionsTab: "active" | "closed";
  onPositionsTabChange?: (tab: "active" | "closed") => void;
  onSellPosition?: (positionId: string) => void;
  onClaimPayout?: (positionId: string) => void;
  onDiscardLostPosition?: (positionId: string) => void;
  onViewPosition?: (positionId: string) => void;
  onMovePosition?: (positionId: string) => void;
  onCashOutFunderShare?: (shareId: string) => void;
  onTakeBackFunding?: (fundingId: string) => void;
  onViewMarket?: (marketId: string) => void;
  positionAction?: PortfolioProps["positionAction"];
  claimCelebrations?: PortfolioProps["claimCelebrations"];
  removalConfirmationPositionId?: string;
  onConfirmDiscardLostPosition?: (positionId: string) => void;
  onCancelDiscardLostPosition?: () => void;
  /** A position to scroll to and focus. The owner clears it after the handled callback. */
  positionsRequest?: PortfolioProps["positionsRequest"];
  /** Called with the request key after the position is scrolled into view and focused. */
  onPositionsRequestHandled?: (requestKey: string) => void;
}

export function PositionsList({
  positions,
  funderShares = [],
  refusedFundings = [],
  read,
  recoveryStatus,
  positionsTab,
  onPositionsTabChange,
  onSellPosition,
  onClaimPayout,
  onDiscardLostPosition,
  onViewPosition,
  onMovePosition,
  onCashOutFunderShare,
  onTakeBackFunding,
  onViewMarket,
  positionAction,
  claimCelebrations = [],
  removalConfirmationPositionId,
  onConfirmDiscardLostPosition,
  onCancelDiscardLostPosition,
  positionsRequest,
  onPositionsRequestHandled,
}: PositionsListProps) {
  const { t } = useTranslation();
  // An empty tab is known to be empty only after the recovery and a later read.
  const tabRows = (tab: "active" | "closed") => positions.filter((p) => p.status === tab);
  const filtered = tabRows(positionsTab);
  // These rows have no outcome token. A refused payment is always in the closed tab.
  const tabShares = (tab: "active" | "closed") => [
    ...(tab === "closed" ? refusedFundings : []),
    ...funderShares.filter((s) => s.status === tab),
  ];
  const shareRows = tabShares(positionsTab).map((share) => (
    <PositionRow
      key={share.id}
      position={{
        id: share.id,
        marketId: share.conditionId,
        marketTitle: share.marketTitle,
        marketLoading: share.marketLoading,
        marketImageUrl: share.marketImageUrl,
        side: "Outcome",
        baseAsset: "sat",
        currentValueMsat: share.amountMsat,
        status: positionsTab,
        isWinner: false,
        isLoser: false,
        isPending: false,
        canSell: false,
        canDiscard: false,
        canClaimPayout: positionsTab === "closed",
        claimRecoveryPending: "cashOutPending" in share && share.cashOutPending,
      }}
      {...("mintFeeMsat" in share
        ? {
            badge: t("portfolio.refusedFunding"),
            takeBackFeeMsat: share.mintFeeMsat,
            onClaim: onTakeBackFunding,
          }
        : { badge: t("portfolio.funderShare"), onClaim: onCashOutFunderShare })}
      onView={onViewMarket && (() => onViewMarket(share.conditionId))}
      action={positionAction?.positionId === share.id ? positionAction.kind : undefined}
      actionsDisabled={positionAction !== undefined}
    />
  ));
  // One row for each market ID owns the anchor. The same collection can be
  // held at more than one mint, and a DOM ID must be unique.
  const anchoredMarketIds = new Set<string>();
  const targetMarketId = positionsRequest?.positionMarketId ?? null;
  const targetRendered =
    targetMarketId !== null && filtered.some(({ marketId }) => marketId === targetMarketId);
  useEffect(() => {
    const requestKey = positionsRequest?.key;
    if (!targetRendered || targetMarketId === null || requestKey === undefined) return;
    const row = document.getElementById(portfolioPositionAnchorId(targetMarketId));
    if (row === null) return;
    row.scrollIntoView?.({ block: "center" });
    row.focus({ preventScroll: true });
    onPositionsRequestHandled?.(requestKey);
  }, [positionsRequest?.key, targetMarketId, targetRendered, onPositionsRequestHandled]);

  return (
    <div>
      {/* Sub-tabs */}
      <div className="flex gap-1 mb-3" role="tablist">
        {(["active", "closed"] as const).map((tab) => {
          const rows = tabRows(tab);
          const count = rows.length + tabShares(tab).length;
          return (
            <button
              key={tab}
              role="tab"
              aria-selected={positionsTab === tab}
              onClick={() => onPositionsTabChange?.(tab)}
              className={`px-3 py-1.5 text-sm font-medium rounded-lg transition-colors ${
                positionsTab === tab
                  ? "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400"
                  : "text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700"
              }`}
            >
              {t(`common.${tab}`)}
              {count === 0 && !walletRecoveryRowsEmptyIsTerminal(recoveryStatus, read, rows)
                ? null
                : ` (${count})`}
            </button>
          );
        })}
      </div>

      {/* Position List */}
      {claimCelebrations.map((celebration) => (
        <ClaimCelebrationRow key={celebration.id} celebration={celebration} />
      ))}
      {filtered.length + shareRows.length === 0 && claimCelebrations.length === 0 ? (
        !walletRecoveryRowsEmptyIsTerminal(recoveryStatus, read, filtered) ? null : (
          <div className="py-8 text-center text-sm text-slate-400 dark:text-slate-500">
            {positionsTab === "active"
              ? t("portfolio.noActivePositions")
              : t("portfolio.noClosedPositions")}
          </div>
        )
      ) : (
        <div className="enter-list space-y-1">
          {/* A row that waits for the user comes first. A growing share does not. */}
          {positionsTab === "closed" && shareRows}
          {filtered.map((position) => {
            const ownsAnchor = !anchoredMarketIds.has(position.marketId);
            anchoredMarketIds.add(position.marketId);
            return (
              <PositionRow
                key={position.id}
                position={position}
                anchorId={ownsAnchor ? portfolioPositionAnchorId(position.marketId) : undefined}
                onSell={onSellPosition}
                onClaim={onClaimPayout}
                onDiscard={onDiscardLostPosition}
                onView={onViewPosition}
                onMove={onMovePosition}
                action={
                  positionAction?.positionId === position.id ? positionAction.kind : undefined
                }
                actionsDisabled={positionAction !== undefined}
                confirmingRemoval={removalConfirmationPositionId === position.id}
                onConfirmDiscard={onConfirmDiscardLostPosition}
                onCancelDiscard={onCancelDiscardLostPosition}
              />
            );
          })}
          {positionsTab === "active" && shareRows}
        </div>
      )}
    </div>
  );
}
