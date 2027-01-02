import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import type { PortfolioProps } from "@/types/portfolio";
import { PLChart } from "./PLChart";
import { StatsRow, shownTotalValueKnown } from "./StatsRow";
import { PositionsList } from "./PositionsList";
import { FundsList } from "./FundsList";
import { ActivityFeed } from "./ActivityFeed";
import { MyMarkets } from "./MyMarkets";
import { LikedMarkets } from "./LikedMarkets";
import { FollowedUsers } from "./FollowedUsers";
import { useWalletProfileExpected, useWalletRecoveryStatus } from "@/hooks/useWalletRecoveryStatus";
import { WalletRecoveryStatusRow } from "@/components/shared/WalletRecoveryStatusRow";
import { SeedRestoreResult } from "@/components/shared/SeedRestoreResult";
import { WalletRestoreNotice } from "./WalletRestoreNotice";
import { useSeedRestoreResult } from "@/hooks/useSeedRestoreResult";
import {
  walletRecoveryDisplay,
  walletRecoveryHoldingsUnknown,
  walletRecoveryZeroUnknown,
} from "@/lib/walletRecoveryDisplay";

type MainTab = "positions" | "funds" | "activity";

function MonitoringStatus({
  monitoring,
  onDismissError,
  onRetryAssets,
  onDismissAssetError,
  refreshing,
  loginRequired,
}: {
  monitoring: PortfolioProps["monitoring"];
  onDismissError?: () => void;
  onRetryAssets?: () => void;
  onDismissAssetError?: () => void;
  refreshing?: boolean;
  /** No Nostr signer is connected. The page then sends no portfolio read. */
  loginRequired?: boolean;
}) {
  const { t } = useTranslation();
  if (loginRequired) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
      >
        <span className="flex-1">{t("portfolio.monitoringLoginRequired")}</span>
      </div>
    );
  }
  if (!monitoring) return null;
  const error = monitoring.error ?? monitoring.assetPageError;
  const needsAttention = error || monitoring.incomplete;
  const states = [
    refreshing && t("common.loading"),
    monitoring.incomplete && t("portfolio.monitoringIncomplete"),
    monitoring.unvaluedAssetCount > 0 &&
      t("portfolio.monitoringUnvalued", { count: monitoring.unvaluedAssetCount }),
  ].filter(Boolean);
  if (!error && states.length === 0) return null;
  return (
    <div
      role="status"
      className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
        needsAttention
          ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200"
          : "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
      }`}
    >
      <span className="flex-1">
        {error
          ? monitoring.error
            ? [
                t(
                  monitoring.retainingDisplay
                    ? "portfolio.monitoringRetainedUnavailable"
                    : "portfolio.monitoringUnavailable",
                ),
                ...states,
              ].join(" ")
            : t("portfolio.assetPageUnavailable")
          : states.join(" ")}
      </span>
      {monitoring.assetPageError && onRetryAssets && (
        <button
          type="button"
          onClick={onRetryAssets}
          className="rounded px-1 font-medium underline"
        >
          {t("common.retry")}
        </button>
      )}
      {monitoring.error && onDismissError && (
        <button
          type="button"
          onClick={onDismissError}
          aria-label={t("portfolio.dismissMonitoringError")}
          className="rounded px-1 font-medium underline"
        >
          {t("common.close")}
        </button>
      )}
      {monitoring.assetPageError && onDismissAssetError && (
        <button
          type="button"
          onClick={onDismissAssetError}
          aria-label={t("portfolio.dismissAssetPageError")}
          className="rounded px-1 font-medium underline"
        >
          {t("common.close")}
        </button>
      )}
    </div>
  );
}

function LoadMoreAssets({
  monitoring,
  onLoadMore,
}: {
  monitoring: PortfolioProps["monitoring"];
  onLoadMore?: () => void;
}) {
  const { t } = useTranslation();
  if (!monitoring?.hasMoreAssets || !onLoadMore) return null;
  return (
    <div className="pt-3 text-center">
      <button
        type="button"
        onClick={onLoadMore}
        disabled={monitoring.loadingMoreAssets}
        className="rounded-lg px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:cursor-wait disabled:opacity-60 dark:text-blue-300 dark:hover:bg-blue-950/30"
      >
        {monitoring.loadingMoreAssets
          ? t("portfolio.loadingMoreAssets")
          : t("portfolio.loadMoreAssets")}
      </button>
    </div>
  );
}

// Deposit and withdraw under the balance. The arrows are those of the activity rows.
const WALLET_ACTION =
  "inline-flex h-11 items-center justify-center gap-1.5 rounded-full px-5 text-sm font-semibold transition-[transform,background-color] duration-150 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-slate-950 sm:min-w-36";

export function Portfolio(props: PortfolioProps) {
  const { t } = useTranslation();
  const [mainTab, setMainTab] = useState<MainTab>("positions");
  // One status read gates the status row, the empty states and the totals.
  const recoveryStatus = useWalletRecoveryStatus();
  const profileExpected = useWalletProfileExpected();
  const recoveryDisplay = walletRecoveryDisplay({
    status: recoveryStatus,
    profileExpected,
    reads: [props.holdings.funds, props.holdings.positions],
  });
  // The restore result shows once the recovery row is gone (ADR-039).
  const restoreResult = useSeedRestoreResult();
  // While the wallet recovery checks, waits or failed, the totals are not known.
  const positionsRestoring = walletRecoveryHoldingsUnknown(recoveryDisplay);
  // After limited coverage, a zero total or count is not final either (ADR-039).
  const zeroUnknown = walletRecoveryZeroUnknown(recoveryStatus, recoveryDisplay);
  const positionsRequestKey = props.positionsRequest?.key;
  useEffect(() => {
    if (positionsRequestKey !== undefined) setMainTab("positions");
  }, [positionsRequestKey]);
  // The positions list unmounts on another main tab. The handled key lives
  // here, so a return to the positions tab does not scroll and focus again.
  const [handledPositionsRequestKey, setHandledPositionsRequestKey] = useState<string | null>(null);
  const pendingPositionsRequest =
    props.positionsRequest?.key === handledPositionsRequestKey ? undefined : props.positionsRequest;

  // No-wallet CTA state
  if (props.walletState === "none") {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center px-4 text-center">
        <div className="w-20 h-20 rounded-full bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center mb-6">
          <span className="text-4xl">&#8383;</span>
        </div>
        <h2 className="text-2xl font-bold text-slate-900 dark:text-white mb-2">
          {t("portfolio.welcomeTitle")}
        </h2>
        <p className="text-slate-500 dark:text-slate-400 max-w-sm mb-6">
          {t("portfolio.welcomeDesc")}
        </p>
        <button
          onClick={() => props.onGetStarted?.()}
          className="px-8 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold transition-colors"
        >
          {t("wallet.getStarted")}
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-6 sm:px-6">
      <MonitoringStatus
        monitoring={props.monitoring}
        onDismissError={props.onDismissMonitoringError}
        onRetryAssets={props.onRetryLoadMoreAssets}
        onDismissAssetError={props.onDismissAssetPageError}
        refreshing={props.stats.totalValueLoading}
        loginRequired={props.showConnectNostrCta}
      />

      {props.nostrConnectionPending && (
        <p role="status" className="text-sm text-slate-500 dark:text-slate-400">
          {t("settings.nostrConnecting")}
        </p>
      )}
      {/* A user without a Nostr identity logs in from here. */}
      {props.showConnectNostrCta && (
        <button
          type="button"
          onClick={() => props.onConnectNostr?.()}
          className="w-full rounded-xl border border-slate-300 px-4 py-3 text-sm font-semibold text-slate-900 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-white dark:hover:bg-slate-800"
        >
          {t("portfolio.loginWithNostr")}
        </button>
      )}

      {/* Balance and its chart */}
      <div>
        <PLChart
          chartData={props.plChartData}
          selectedTimeRange={props.selectedTimeRange}
          totalValueMsat={props.stats.totalValueMsat}
          totalValueKnown={shownTotalValueKnown(props.stats, positionsRestoring, zeroUnknown)}
          totalValueLoading={props.stats.totalValueLoading}
          loading={props.plChartLoading}
          onTimeRangeChange={props.onTimeRangeChange}
          actions={
            <div className="mb-4 grid grid-cols-2 gap-2 sm:flex sm:gap-3">
              <button
                type="button"
                onClick={() => props.onDeposit?.()}
                className={`${WALLET_ACTION} bg-blue-600 text-white hover:bg-blue-700`}
              >
                <ArrowDownLeft aria-hidden="true" className="size-4" />
                {t("common.deposit")}
              </button>
              <button
                type="button"
                onClick={() => props.onWithdraw?.()}
                className={`${WALLET_ACTION} bg-slate-200/70 text-slate-900 hover:bg-slate-300 dark:bg-white/10 dark:text-white dark:hover:bg-white/20`}
              >
                <ArrowUpRight aria-hidden="true" className="size-4" />
                {t("common.withdraw")}
              </button>
            </div>
          }
        />
        {/* The unavailable notice already says that the kept estimate can be old. */}
        {props.monitoring?.stale && !props.monitoring.error && (
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            {t("portfolio.monitoringStale")}
          </p>
        )}
      </div>

      <StatsRow
        stats={props.stats}
        spendableMsat={props.spendableMsat}
        positionsRestoring={positionsRestoring}
        zeroUnknown={zeroUnknown}
      />

      <WalletRecoveryStatusRow display={recoveryDisplay} />
      {recoveryDisplay.state === "complete" && <SeedRestoreResult result={restoreResult} />}
      <WalletRestoreNotice status={recoveryStatus} holdings={props.holdings} />

      {/* Main Tabs: Positions | Funds | Activity */}
      <div data-testid="portfolio-tabs">
        <div
          className="relative flex border-b border-slate-200 dark:border-white/10"
          role="tablist"
        >
          {/* The line below the open tab. It slides to the tab that the user opens. */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0 left-0 h-0.5 w-1/3 bg-blue-600 transition-transform duration-200 ease-out motion-reduce:transition-none dark:bg-blue-400"
            style={{
              transform: `translateX(${["positions", "funds", "activity"].indexOf(mainTab) * 100}%)`,
            }}
          />
          {(["positions", "funds", "activity"] as const).map((tab) => (
            <button
              key={tab}
              role="tab"
              aria-selected={mainTab === tab}
              onClick={() => setMainTab(tab)}
              className={`flex-1 py-3 text-sm font-medium transition-colors relative ${
                mainTab === tab
                  ? "text-blue-600 dark:text-blue-400"
                  : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
              }`}
            >
              {t(`portfolio.${tab}`)}
            </button>
          ))}
        </div>

        <div className="pt-4" role="tabpanel">
          {mainTab === "positions" && (
            <>
              <PositionsList
                positions={props.positions}
                funderShares={props.funderShares}
                refusedFundings={props.refusedFundings}
                read={props.holdings.positions}
                recoveryStatus={recoveryStatus}
                positionsTab={props.positionsTab}
                onPositionsTabChange={props.onPositionsTabChange}
                onSellPosition={props.onSellPosition}
                onClaimPayout={props.onClaimPayout}
                onCashOutFunderShare={props.onCashOutFunderShare}
                onTakeBackFunding={props.onTakeBackFunding}
                onViewMarket={props.onViewMarket}
                onDiscardLostPosition={props.onDiscardLostPosition}
                positionAction={props.positionAction}
                claimCelebrations={props.claimCelebrations}
                removalConfirmationPositionId={props.removalConfirmationPositionId}
                onConfirmDiscardLostPosition={props.onConfirmDiscardLostPosition}
                onCancelDiscardLostPosition={props.onCancelDiscardLostPosition}
                onViewPosition={props.onViewPosition}
                onMovePosition={props.onMovePosition}
                positionsRequest={pendingPositionsRequest}
                onPositionsRequestHandled={setHandledPositionsRequestKey}
              />
              <LoadMoreAssets monitoring={props.monitoring} onLoadMore={props.onLoadMoreAssets} />
              {props.monitoring?.liveUpdateCoverageLimited && (
                <p
                  role="note"
                  className="pt-3 text-center text-xs text-slate-500 dark:text-slate-400"
                >
                  {t("portfolio.liveUpdatesCoverFirstPage")}
                </p>
              )}
            </>
          )}
          {mainTab === "funds" && (
            <>
              <FundsList
                funds={props.funds}
                read={props.holdings.funds}
                recoveryStatus={recoveryStatus}
              />
              <LoadMoreAssets monitoring={props.monitoring} onLoadMore={props.onLoadMoreAssets} />
            </>
          )}
          {mainTab === "activity" && <ActivityFeed activity={props.activity} />}
        </div>
      </div>

      <MyMarkets markets={props.createdMarkets} onViewMarket={props.onViewMarket} />
      <LikedMarkets onViewMarket={props.onViewMarket} />
      <FollowedUsers />
    </div>
  );
}
