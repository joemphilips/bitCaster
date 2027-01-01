import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { Portfolio } from "@/components/portfolio";
import { DepositWithdrawOverlay } from "@/components/deposit-withdraw/DepositWithdrawOverlay";
import { RollDialog } from "@/components/portfolio/RollDialog";
import { UnfinishedRolls } from "@/components/portfolio/UnfinishedRolls";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { usePortfolioState } from "./usePortfolioState";
import { useFunderShares } from "@/hooks/useFunderShares";
import { useRefusedFundings } from "@/hooks/useRefusedFundings";
import { useSettingsStore } from "@/stores/settings";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { useRollsStore } from "@/stores/rolls";
import { requestTradeRetry } from "@/stores/tradeRetryRequest";
import { subscribeBrowserRolls } from "@/lib/browserNumericRoll";
import { useActivityLogStore } from "@/stores/activity-log";
import { useBalance, useWalletStore } from "@/stores/wallet";
import { useWalletHeaderBalance } from "@/hooks/useWalletHeaderBalance";
import { DEFAULT_MARKET_BASE_ASSET } from "@bitcaster/client-sdk/marketUnits";
import { assertNever } from "@/lib/enumDiscipline";
import { claimPortfolioPosition } from "@/lib/browserPortfolioClaim";
import { clearWonNotice } from "@/lib/heldPositionCloseNotifications";
import {
  removePortfolioPosition,
  type BrowserPortfolioRemoveFailure,
} from "@/lib/browserPortfolioRemove";
import {
  activeBrowserWalletScopeId,
  browserWalletIdFromMnemonic,
  isActiveBrowserWalletId,
} from "@/lib/browserWalletProfile";
import type { BrowserCtfClaimFailureCategory } from "@/lib/browserCtfRedeemCoordinator";
import type { ClaimCelebration, PLTimeSelector } from "@/types/portfolio";
import type { DepositWithdrawMode } from "@/types/deposit-withdraw";
import { readPortfolioPositionsRequest } from "@/lib/portfolioRoute";

export function toPortfolioMarketDetailId(marketId: string, outcomeId?: string | null): string {
  const suffix = outcomeId ? `-${outcomeId}` : "";
  if (suffix && marketId.endsWith(suffix)) {
    return marketId.slice(0, -suffix.length);
  }
  return marketId;
}

const CLAIM_FAILURE_TRANSLATION_KEYS = {
  "profile-ownership": "portfolio.claimFailureProfileOwnership",
  "counter-readiness": "portfolio.claimFailureCounterReadiness",
  "keyset-authority": "portfolio.claimFailureKeysetAuthority",
  "result-unrecorded": "portfolio.claimFailureResultUnrecorded",
  "result-unavailable": "portfolio.claimFailureResultUnavailable",
  "persisted-recovery": "portfolio.claimFailurePersistedRecovery",
  "mint-refusal": "portfolio.claimFailureMintRefusal",
  "unknown-mint-result": "portfolio.claimFailureUnknownMintResult",
  "local-commit": "portfolio.claimFailureLocalCommit",
} as const satisfies Record<BrowserCtfClaimFailureCategory, string>;

function isCurrentWallet(walletId: string): boolean {
  const mnemonic = useWalletStore.getState().mnemonic;
  return isActiveBrowserWalletId(walletId, mnemonic);
}

type PositionActionDialog = { scopeId: string | null; epoch: number; message: string };
type RemovalConfirmation = {
  epoch: number;
  scopeId: string | null;
  positionId: string;
  walletId: string;
  mintUrl: string;
  conditionId: string;
  outcomeCollection: string;
};
type PositionOperation = {
  token: symbol;
  epoch: number;
  scopeId: string | null;
  walletId: string;
  positionId: string;
  kind: "claim" | "remove";
};

type ScopedClaimCelebration = ClaimCelebration & {
  epoch: number;
  scopeId: string | null;
  walletId: string;
};

export function PortfolioPage() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const state = usePortfolioState();
  const { shares: funderShares, cashOut: cashOutFunderShare } = useFunderShares();
  const { fundings: refusedFundings, takeBack } = useRefusedFundings();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // A notification opens /portfolio?tab=closed&position=<marketId>. The
  // location key changes on each navigation, so the same link works again.
  const positionsQuery = useMemo(() => readPortfolioPositionsRequest(searchParams), [searchParams]);
  const positionsRequest = useMemo(
    () =>
      positionsQuery.tab === null && positionsQuery.positionMarketId === null
        ? undefined
        : { key: location.key, positionMarketId: positionsQuery.positionMarketId },
    [location.key, positionsQuery],
  );
  const { setPositionsTab, recordCashOut } = state;
  useEffect(() => {
    if (positionsQuery.tab !== null) setPositionsTab(positionsQuery.tab);
  }, [location.key, positionsQuery.tab, setPositionsTab]);
  const [overlayMode, setOverlayMode] = useState<DepositWithdrawMode | null>(null);
  const [positionAction, setPositionAction] = useState<PositionOperation | null>(null);
  const operation = useRef<PositionOperation | null>(null);
  const epoch = useRef(0);
  const claimSequence = useRef(0);
  const [claimCelebrations, setClaimCelebrations] = useState<ScopedClaimCelebration[]>([]);
  const mounted = useRef(true);
  const confirmation = useRef<RemovalConfirmation | null>(null);
  const [removalConfirmation, setRemovalConfirmation] = useState<RemovalConfirmation | null>(null);
  const [actionDialog, setActionDialog] = useState<PositionActionDialog | null>(null);
  const activeScopeId = activeBrowserWalletScopeId();
  const [move, setMove] = useState<{ scopeId: string | null; marketId: string } | null>(null);
  const activeMint = useWalletStore((s) => s.activeMintUrl);
  useEffect(() => {
    const load = () => void useRollsStore.getState().load();
    load();
    return subscribeBrowserRolls(load);
  }, [activeScopeId, activeMint]);
  const visibleDialog =
    actionDialog?.scopeId === activeScopeId && actionDialog.epoch === epoch.current
      ? actionDialog
      : null;
  const visibleAction =
    positionAction?.scopeId === activeScopeId && positionAction.epoch === epoch.current
      ? positionAction
      : undefined;
  const visibleConfirmation =
    removalConfirmation?.scopeId === activeScopeId && removalConfirmation.epoch === epoch.current
      ? removalConfirmation
      : null;
  const addActivity = useActivityLogStore((s) => s.addActivity);

  useEffect(() => {
    mounted.current = true;
    const invalidate = () => {
      epoch.current++;
      operation.current = null;
      confirmation.current = null;
      setPositionAction(null);
      setRemovalConfirmation(null);
      setActionDialog(null);
      setClaimCelebrations([]);
      // A withdrawal view can hold a token of the former wallet.
      setOverlayMode(null);
    };
    // A store subscription sees each transition, including batched A → B → A.
    const unsubscribe = useWalletStore.subscribe((current, previous) => {
      if (current.mnemonic !== previous.mnemonic) invalidate();
    });
    return () => {
      mounted.current = false;
      epoch.current++;
      operation.current = null;
      confirmation.current = null;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const timers = claimCelebrations.map((snapshot) =>
      window.setTimeout(
        () => {
          if (
            !mounted.current ||
            snapshot.epoch !== epoch.current ||
            snapshot.scopeId !== activeBrowserWalletScopeId() ||
            !isCurrentWallet(snapshot.walletId)
          )
            return;
          // Expiry removes only presentation. A residual/new holding keeps its own authority.
          setClaimCelebrations((current) => current.filter((item) => item.id !== snapshot.id));
        },
        Math.max(0, snapshot.expiresAtMs - Date.now()),
      ),
    );
    return () => timers.forEach(window.clearTimeout);
  }, [claimCelebrations]);

  const isCurrentOperation = useCallback(
    (captured: PositionOperation) =>
      mounted.current &&
      operation.current?.token === captured.token &&
      captured.epoch === epoch.current &&
      captured.scopeId === activeBrowserWalletScopeId() &&
      isCurrentWallet(captured.walletId),
    [],
  );
  const beginOperation = useCallback(
    (kind: PositionOperation["kind"], positionId: string, walletId: string) => {
      const captured: PositionOperation = {
        token: Symbol(kind),
        epoch: epoch.current,
        scopeId: activeBrowserWalletScopeId(),
        walletId,
        positionId,
        kind,
      };
      operation.current = captured;
      confirmation.current = null;
      setRemovalConfirmation(null);
      setActionDialog(null);
      setPositionAction(captured);
      return captured;
    },
    [],
  );
  const finishOperation = useCallback(
    (captured: PositionOperation) => {
      if (!isCurrentOperation(captured)) return;
      operation.current = null;
      setPositionAction(null);
    },
    [isCurrentOperation],
  );
  const showActionMessage = useCallback((message: string) => {
    setActionDialog({ message, scopeId: activeBrowserWalletScopeId(), epoch: epoch.current });
  }, []);
  const celebrateClaim = useCallback(
    (
      { epoch: claimEpoch, scopeId, walletId }: PositionOperation,
      position: ClaimCelebration["position"],
      creditedAmountSubunits: number,
      isOwnFunding = false,
    ) => {
      const snapshot: ScopedClaimCelebration = {
        id: `claim-${claimEpoch}-${++claimSequence.current}`,
        position,
        isOwnFunding,
        creditedAmountSubunits,
        expiresAtMs: Date.now() + 3_000,
        epoch: claimEpoch,
        scopeId,
        walletId,
      };
      setClaimCelebrations((current) => [...current, snapshot]);
    },
    [],
  );

  const removeFailureMessage = useCallback(
    (failure: BrowserPortfolioRemoveFailure) =>
      [
        t("portfolio.removeFailed"),
        t("portfolio.removeAttemptReference", {
          reference: `${failure.stage}: ${failure.attemptRef}`,
        }),
        ...(failure.claimFailure
          ? [
              t(CLAIM_FAILURE_TRANSLATION_KEYS[failure.claimFailure.category]),
              t("portfolio.claimAttemptReference", { reference: failure.claimFailure.attemptRef }),
              ...(failure.claimFailure.operationRef
                ? [
                    t("portfolio.claimOperationReference", {
                      reference: failure.claimFailure.operationRef,
                    }),
                  ]
                : []),
            ]
          : []),
      ].join("\n"),
    [t],
  );

  const handleTimeRangeChange = useCallback(
    (range: PLTimeSelector) => {
      state.setSelectedTimeRange(range);
    },
    [state],
  );

  const handleDeposit = useCallback(() => {
    setOverlayMode("deposit");
  }, []);

  const handleWithdraw = useCallback(() => {
    setOverlayMode("withdraw");
  }, []);

  const handleSellPosition = useCallback(
    (positionId: string) => {
      const position = state.positions.find((p) => p.id === positionId);
      if (!position) return;
      const conditionId = toPortfolioMarketDetailId(position.marketId, position.outcomeId);
      // The page of the market opens its Sell form with this token. The request
      // waits in memory, so it also reaches the page of a Futures market.
      if (position.outcomeId)
        requestTradeRetry({
          conditionId,
          heldOutcomeSetId: position.outcomeId,
          side: "Sell",
          amountSubunits: 0,
        });
      navigate(`/markets/${conditionId}`);
    },
    [navigate, state.positions],
  );

  const handleViewPosition = useCallback(
    (positionId: string) => {
      const position = state.positions.find((p) => p.id === positionId);
      if (position) {
        navigate(`/markets/${toPortfolioMarketDetailId(position.marketId, position.outcomeId)}`);
      }
    },
    [navigate, state.positions],
  );

  const handleViewMarket = useCallback(
    (marketId: string) => {
      navigate(`/markets/${toPortfolioMarketDetailId(marketId)}`);
    },
    [navigate],
  );

  const handleClaimPayout = useCallback(
    async (positionId: string) => {
      if (operation.current) return;
      const position = state.positions.find((p) => p.id === positionId);
      if (
        !position ||
        position.status !== "closed" ||
        (!position.isWinner && !position.claimRecoveryPending) ||
        position.canClaimPayout !== true
      ) {
        return;
      }
      const walletId = browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic);
      if (walletId === null || !isCurrentWallet(walletId)) return;

      const captured = beginOperation("claim", positionId, walletId);
      try {
        const conditionId = toPortfolioMarketDetailId(position.marketId, position.outcomeId);
        const outcomeCollection = position.outcomeLabel ?? position.outcomeId;
        if (!outcomeCollection) throw new Error("Position outcome is unavailable");
        const result = await claimPortfolioPosition({
          conditionId,
          mintUrl: position.mintUrl,
          outcomeCollection,
          onCommittedLeg: ({ payoutAmount }) => {
            addActivity({
              walletId,
              type: "payout_claimed",
              baseAsset: position.baseAsset,
              amountSubunits: payoutAmount,
              status: "completed",
              marketId: position.marketId,
              marketTitle: position.marketTitle,
            });
          },
        });
        const cashedOut =
          result.kind === "completed" &&
          Number.isSafeInteger(result.committedPayoutAmount) &&
          result.committedPayoutAmount > 0;
        if (cashedOut && captured.scopeId) clearWonNotice(captured.scopeId, conditionId);
        if (!isCurrentOperation(captured)) return;
        if (cashedOut) {
          recordCashOut(positionId);
          celebrateClaim(captured, { ...position }, result.committedPayoutAmount);
        }
        const warning =
          result.oracleEvidence?.status === "unverified"
            ? t("portfolio.unverifiedOracleOutcome")
            : null;
        if (result.kind === "pending") {
          showActionMessage([t("portfolio.claimPending"), warning].filter(Boolean).join("\n"));
        }
        if (result.kind === "error") {
          showActionMessage(
            [
              t("portfolio.claimFailed"),
              t(CLAIM_FAILURE_TRANSLATION_KEYS[result.error.category]),
              t("portfolio.claimAttemptReference", { reference: result.error.attemptRef }),
              ...(warning === null ? [] : [warning]),
              ...(result.error.operationRef
                ? [t("portfolio.claimOperationReference", { reference: result.error.operationRef })]
                : []),
            ].join("\n"),
          );
        }
        if ((result.kind === "completed" || result.kind === "stopped") && warning !== null) {
          showActionMessage(warning);
        }
      } catch {
        if (isCurrentOperation(captured)) showActionMessage(t("portfolio.claimFailed"));
      } finally {
        finishOperation(captured);
      }
    },
    [
      addActivity,
      recordCashOut,
      beginOperation,
      celebrateClaim,
      finishOperation,
      isCurrentOperation,
      state.positions,
      t,
      showActionMessage,
    ],
  );

  /** Run one press on a row that is not a position. `show` gives the feedback of its result. */
  const runRowClaim = useCallback(
    async <Result,>(
      rowId: string,
      claim: () => Promise<Result>,
      show: (captured: PositionOperation, result: Result) => void,
    ) => {
      if (operation.current) return;
      const walletId = browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic);
      if (walletId === null || !isCurrentWallet(walletId)) return;

      const captured = beginOperation("claim", rowId, walletId);
      try {
        const result = await claim();
        if (isCurrentOperation(captured)) show(captured, result);
      } catch {
        if (isCurrentOperation(captured)) showActionMessage(t("portfolio.claimFailed"));
      } finally {
        finishOperation(captured);
      }
    },
    [beginOperation, finishOperation, isCurrentOperation, showActionMessage, t],
  );

  const handleCashOutFunderShare = useCallback(
    async (shareId: string) => {
      const share = funderShares.find(({ id }) => id === shareId);
      if (share?.status !== "closed") return;
      const { id, marketTitle, amountMsat } = share;
      await runRowClaim(
        id,
        () => cashOutFunderShare(share),
        (captured, result) => {
          switch (result) {
            case "paid":
              celebrateClaim(captured, { id, marketTitle, baseAsset: "sat" }, amountMsat);
              break;
            case "pending":
              showActionMessage(t("portfolio.claimPending"));
              break;
            case "paid-elsewhere":
              break;
            default:
              assertNever(result);
          }
        },
      );
    },
    [cashOutFunderShare, celebrateClaim, funderShares, runRowClaim, showActionMessage, t],
  );

  const handleTakeBackFunding = useCallback(
    async (fundingId: string) => {
      const funding = refusedFundings.find(({ id }) => id === fundingId);
      if (funding === undefined) return;
      const { id, marketTitle } = funding;
      await runRowClaim(
        id,
        () => takeBack(funding),
        (captured, result) => {
          switch (result.state) {
            case "returned":
              celebrateClaim(
                captured,
                { id, marketTitle, baseAsset: "sat" },
                result.amountMsat,
                true,
              );
              break;
            case "spent":
              showActionMessage(t("portfolio.takeBackSpent"));
              break;
            case "pending":
              showActionMessage(t("portfolio.claimPending"));
              break;
            case "changed":
              // The row shows the new amount.
              break;
            default:
              assertNever(result);
          }
        },
      );
    },
    [celebrateClaim, refusedFundings, runRowClaim, showActionMessage, t, takeBack],
  );

  const handleDiscardLostPosition = useCallback(
    async (positionId: string, confirmed?: RemovalConfirmation) => {
      if (operation.current) return;
      const position = state.positions.find((p) => p.id === positionId);
      if (!position || !position.isLoser || position.isWinner || position.isPending) return;
      const walletId = browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic);
      if (walletId === null || !isCurrentWallet(walletId)) return;
      const conditionId = toPortfolioMarketDetailId(position.marketId, position.outcomeId);
      const outcomeCollection = position.outcomeLabel ?? position.outcomeId;
      if (!outcomeCollection) return;
      if (confirmed === undefined) {
        const request: RemovalConfirmation = {
          epoch: epoch.current,
          scopeId: activeBrowserWalletScopeId(),
          positionId,
          walletId,
          mintUrl: position.mintUrl,
          conditionId,
          outcomeCollection,
        };
        confirmation.current = request;
        setRemovalConfirmation(request);
        return;
      }
      if (
        confirmation.current !== confirmed ||
        confirmed.epoch !== epoch.current ||
        confirmed.walletId !== walletId ||
        confirmed.scopeId !== activeBrowserWalletScopeId() ||
        confirmed.positionId !== position.id ||
        confirmed.mintUrl !== position.mintUrl ||
        confirmed.conditionId !== conditionId ||
        confirmed.outcomeCollection !== outcomeCollection
      ) {
        confirmation.current = null;
        setRemovalConfirmation(null);
        return;
      }
      const captured = beginOperation("remove", positionId, walletId);
      try {
        // The catalogue label cannot authorize deletion. The coordinator verifies mint evidence.
        const result = await removePortfolioPosition({
          mintUrl: position.mintUrl,
          conditionId,
          outcomeCollection,
          onCommittedLeg: ({ payoutAmount }) => {
            addActivity({
              walletId,
              type: "payout_claimed",
              baseAsset: position.baseAsset,
              amountSubunits: payoutAmount,
              status: "completed",
              marketId: position.marketId,
              marketTitle: position.marketTitle,
            });
          },
        });
        if (!isCurrentOperation(captured)) return;
        const warning =
          result.oracleEvidence?.status === "unverified"
            ? t("portfolio.unverifiedOracleOutcome")
            : null;
        const showRemoveMessage = (message: string) =>
          showActionMessage([message, warning].filter(Boolean).join("\n"));
        switch (result.kind) {
          case "completed":
            if (warning !== null) showActionMessage(warning);
            break;
          case "pending":
            showRemoveMessage(t("portfolio.removePending"));
            break;
          case "stopped":
            showRemoveMessage(t("portfolio.removePayout"));
            break;
          case "partial":
            showRemoveMessage(
              result.error ? removeFailureMessage(result.error) : t("portfolio.removePending"),
            );
            break;
          case "error":
            showRemoveMessage(removeFailureMessage(result.error));
            break;
        }
      } catch {
        if (isCurrentOperation(captured)) showActionMessage(t("portfolio.removeFailed"));
      } finally {
        finishOperation(captured);
      }
    },
    [
      addActivity,
      beginOperation,
      finishOperation,
      isCurrentOperation,
      state.positions,
      t,
      removeFailureMessage,
      showActionMessage,
    ],
  );

  const handlePositionsTabChange = useCallback(
    (tab: "active" | "closed") => {
      state.setPositionsTab(tab);
    },
    [state],
  );

  const handleConnectNostr = useLoginDialogStore((s) => s.openLogin);

  const nostrConnectionStatus = useSettingsStore((s) => s.signerConnectionStatus);
  const showConnectNostrCta = nostrConnectionStatus === "disconnected";

  // The same number as in the header of a desktop. A phone has no header balance.
  const spendableMsat = useWalletHeaderBalance(
    useBalance(undefined, { baseAsset: DEFAULT_MARKET_BASE_ASSET }),
  );

  const openMove = (marketId: string) => setMove({ scopeId: activeScopeId, marketId });

  return (
    <>
      <UnfinishedRolls onContinue={openMove} />
      {move && move.scopeId === activeScopeId && (
        <RollDialog key={move.marketId} marketId={move.marketId} onClose={() => setMove(null)} />
      )}
      <Portfolio
        walletState={state.walletState}
        baseCurrency={state.baseCurrency}
        selectedTimeRange={state.selectedTimeRange}
        plChartData={state.plChartData}
        plChartLoading={state.plChartLoading}
        stats={state.stats}
        spendableMsat={spendableMsat}
        positions={state.positions}
        funderShares={funderShares}
        refusedFundings={refusedFundings}
        funds={state.funds}
        holdings={state.holdings}
        activity={state.activity}
        createdMarkets={state.createdMarkets}
        positionsTab={state.positionsTab}
        positionsRequest={positionsRequest}
        monitoring={state.monitoring}
        onGetStarted={handleConnectNostr}
        onTimeRangeChange={handleTimeRangeChange}
        onDeposit={handleDeposit}
        onWithdraw={handleWithdraw}
        onSellPosition={handleSellPosition}
        onViewPosition={handleViewPosition}
        onMovePosition={(id) => {
          const position = state.positions.find((p) => p.id === id);
          if (position) openMove(position.marketId);
        }}
        onViewMarket={handleViewMarket}
        onClaimPayout={handleClaimPayout}
        onCashOutFunderShare={handleCashOutFunderShare}
        onTakeBackFunding={handleTakeBackFunding}
        onDiscardLostPosition={handleDiscardLostPosition}
        onPositionsTabChange={handlePositionsTabChange}
        claimCelebrations={claimCelebrations.filter(
          (snapshot) =>
            snapshot.epoch === epoch.current &&
            snapshot.scopeId === activeScopeId &&
            isCurrentWallet(snapshot.walletId),
        )}
        positionAction={visibleAction}
        removalConfirmationPositionId={visibleConfirmation?.positionId}
        onConfirmDiscardLostPosition={(id) => {
          const selected = confirmation.current;
          if (selected?.positionId === id) void handleDiscardLostPosition(id, selected);
        }}
        onCancelDiscardLostPosition={() => {
          confirmation.current = null;
          setRemovalConfirmation(null);
        }}
        onDismissMonitoringError={state.dismissMonitoringError}
        onLoadMoreAssets={state.loadMoreAssets}
        onRetryLoadMoreAssets={state.loadMoreAssets}
        onDismissAssetPageError={state.dismissAssetPageError}
        showConnectNostrCta={showConnectNostrCta}
        nostrConnectionPending={nostrConnectionStatus === "connecting"}
        onConnectNostr={handleConnectNostr}
      />
      {visibleAction?.kind === "claim" && (
        <p role="status" className="mx-auto max-w-6xl px-4 py-2 text-sm text-slate-400">
          {t("portfolio.claimInProgress")}
        </p>
      )}
      {visibleDialog && (
        <NativeDialog
          ariaLabel={t("portfolio.positionActionTitle")}
          onDismiss={() => setActionDialog(null)}
        >
          {(dismiss) => (
            <section className="mx-auto mt-24 max-w-lg rounded-xl border border-neutral-700 bg-neutral-900 p-6 text-neutral-100 shadow-xl">
              <h2 className="mb-4 text-lg font-semibold">{t("portfolio.positionActionTitle")}</h2>
              <p className="select-text whitespace-pre-wrap break-words text-sm">
                {visibleDialog.message}
              </p>
              <div className="mt-6 flex justify-end gap-3">
                <button
                  type="button"
                  className="rounded-lg border border-neutral-600 px-4 py-2 text-sm"
                  onClick={dismiss}
                >
                  {t("common.close")}
                </button>
              </div>
            </section>
          )}
        </NativeDialog>
      )}
      {overlayMode && (
        <DepositWithdrawOverlay mode={overlayMode} onClose={() => setOverlayMode(null)} />
      )}
    </>
  );
}
