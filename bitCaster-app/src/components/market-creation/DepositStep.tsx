import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Check, Info, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useLiveQuery } from "dexie-react-hooks";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import {
  exceedsMarketFundingCap,
  MarketFundingCapError,
} from "@bitcaster/client-sdk/marketFundingDelivery";
import {
  BrowserMarketFundingInsufficientBalanceError,
  executeBrowserMarketFundingDelivery,
  readBrowserFundingRefusal,
  readBrowserMarketFundingHeadId,
  type BrowserMarketFundingDeliveryAttempt,
  type BrowserMarketFundingDeliveryResult,
  type MarketFundingDeliveryProgress,
} from "@/lib/browserMarketFundingDelivery";
import { InsufficientBalanceModal } from "@/components/shared/InsufficientBalanceModal";
import { TopUpOverlay } from "@/components/market-detail/TopUpOverlay";
import { resolveCreatorPubkey } from "@/lib/identityOps";
import { useSettingsStore } from "@/stores/settings";
import { useBalance, useWalletStore } from "@/stores/wallet";
import type { MarketBaseAsset } from "@/types/market-creation";
import { assertNever } from "@/lib/enumDiscipline";
import { useOrderHub } from "@/hooks/useOrderHub";
import { useErrorAfterBlur } from "@/hooks/useErrorAfterBlur";
import { WalletOperationTooLargeError } from "@bitcaster/client-sdk/walletOperationSize";
import { WalletUserError, walletOperationErrorMessage } from "@/lib/walletOperationError";
import {
  defaultCollateralUnit,
  formatMarketSubunits,
  normalizeMarketDivisibility,
  parseSatsToMsat,
  type MarketDivisibility,
} from "@bitcaster/client-sdk/marketUnits";

function awaitsFundingResult(progress: MarketFundingDeliveryProgress | null): boolean {
  switch (progress) {
    case "pending":
    case "received":
      return true;
    case "credited":
    case "rejected":
    case null:
      return false;
    default:
      return assertNever(progress);
  }
}

/** The payment keeps its state, so the same button continues it. Raw text names internals. */
function fundingErrorText(error: unknown, t: (key: string) => string): string {
  if (error instanceof WalletUserError || error instanceof WalletOperationTooLargeError)
    return walletOperationErrorMessage(error, t);
  console.warn("[funding] payment not confirmed", error);
  return t("marketCreation.ecashSubmitError");
}

function parseFundingAmount(value: string): number | null {
  if (value.trim() === "") return null;
  try {
    return parseSatsToMsat(value.trim());
  } catch {
    return null;
  }
}

function formatFundingInput(amountMsat: number): string {
  const wholeSats = Math.floor(amountMsat / 1_000);
  const fractionalMsat = amountMsat % 1_000;
  if (fractionalMsat === 0) return String(wholeSats);
  return `${wholeSats}.${String(fractionalMsat).padStart(3, "0").replace(/0+$/, "")}`;
}

interface DepositStepProps {
  /** The just-created market's condition id, returned by `createMarket`. */
  conditionId: string;
  /** Kept for wizard prop compatibility with older call sites. */
  defaultAmountSats: number;
  /** Outcome count controls the categorical AMM funding scale. */
  outcomeCount?: number;
  /** Market collateral unit. Legacy `*Sats` fields below are base subunits. */
  baseAsset?: MarketBaseAsset;
  /** Controls whether this component is the creation handoff or an embedded detail view. */
  presentation?: "creation" | "detail";
  /** Registered market divisibility. */
  divisibility: MarketDivisibility;
  /** Open the existing wallet setup chooser before a wallet-owned action. */
  onRequireWallet?: () => void;
  /** Refresh live market snapshots after this session confirms a funding credit. */
  onCredited?: () => void;
}

export function DepositStep({
  conditionId,
  baseAsset = "sat",
  presentation = "creation",
  divisibility: divisibilityInput,
  outcomeCount,
  onRequireWallet,
  onCredited,
}: DepositStepProps) {
  const { t } = useTranslation();
  // A language change replaces `t`. It must not restart the funding head read,
  // because that read resets the payment state and the success screen.
  const tRef = useRef(t);
  tRef.current = t;
  const navigate = useNavigate();
  const [fundingAmountSats, setFundingAmountSats] = useState("");
  const [refusedCapMsat, setRefusedCapMsat] = useState<number | null>(null);
  const [stage, setStage] = useState<"created" | "funding">(
    presentation === "detail" ? "funding" : "created",
  );
  const [deliveryProgress, setDeliveryProgress] = useState<MarketFundingDeliveryProgress | null>(
    null,
  );
  const [showCreditedNotice, setShowCreditedNotice] = useState(false);
  const [successRemainingMs, setSuccessRemainingMs] = useState(5_000);
  const [fundingBusy, setFundingBusy] = useState(false);
  const [headTransferId, setHeadTransferId] = useState<string | null>(null);
  // Another tab can store the refusal of this payment, or take its ecash back.
  const stored = useLiveQuery(
    () => (headTransferId ? readBrowserFundingRefusal(headTransferId).catch(() => null) : null),
    [headTransferId],
  );
  const refusal = stored?.transferId === headTransferId ? stored : null;
  const isRefused = refusal !== null;
  const fundingComplete = deliveryProgress === "credited" || refusal?.closed === true;
  const [headReady, setHeadReady] = useState(false);
  const [headReadRevision, setHeadReadRevision] = useState(0);
  const [refreshRequested, setRefreshRequested] = useState(false);
  const lastResync = useRef<string | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  // Keep callback identity changes out of receipt restoration after market refreshes.
  const onCreditedRef = useRef(onCredited);
  useEffect(() => {
    onCreditedRef.current = onCredited;
  }, [onCredited]);
  const [topUpStage, setTopUpStage] = useState<"closed" | "modal" | "overlay">("closed");
  const [error, setError] = useState<string | null>(null);
  const [marketWithShare, setMarketWithShare] = useState<string | null>(null);
  const cashuUnit = defaultCollateralUnit(baseAsset);
  const activeMintUrl = useWalletStore((state) => state.activeMintUrl);
  const walletMnemonic = useWalletStore((state) => state.mnemonic);
  const accountSubject = useSettingsStore(resolveCreatorPubkey);
  const balance = useBalance(activeMintUrl, { baseAsset });
  const divisibility = normalizeMarketDivisibility(divisibilityInput, baseAsset);
  const fundingAmountMsat = useMemo(
    () => parseFundingAmount(fundingAmountSats),
    [fundingAmountSats],
  );
  const fundingAmountRuleError =
    fundingAmountSats.trim() === ""
      ? null
      : fundingAmountMsat === null
        ? t("marketCreation.ammFundingAmountError")
        : fundingAmountMsat < 1
          ? t("marketCreation.ammFundingAmountPositive")
          : fundingAmountMsat % divisibility !== 0
            ? t("marketCreation.ammFundingDivisibilityError", { divisibility })
            : null;
  // "1." is a partial entry, so the format error waits until the user leaves the field.
  const { visibleError, onBlur } = useErrorAfterBlur(fundingAmountRuleError);
  const capError =
    refusedCapMsat !== null &&
    fundingAmountMsat !== null &&
    fundingAmountMsat > 0 &&
    exceedsMarketFundingCap(fundingAmountMsat, refusedCapMsat)
      ? t("marketCreation.ammFundingCapError", { cap: formatFundingInput(refusedCapMsat) })
      : null;
  const fundingAmountError = capError ?? visibleError;
  const validAmount =
    fundingAmountMsat !== null && fundingAmountRuleError === null && capError === null;
  const fundingAmountErrorId = useId();

  const applyFundingResult = useCallback(
    (result: BrowserMarketFundingDeliveryResult, showSuccess: boolean) => {
      setHeadTransferId(result.transfer.transferId);
      // A credited payment is complete. Leave the amount empty, so that the same
      // amount is not offered as a second payment.
      setFundingAmountSats(
        awaitsFundingResult(result.progress)
          ? formatFundingInput(Number(result.transfer.requestedAmount))
          : "",
      );
      setDeliveryProgress(result.progress);
      if (result.submissionFailed) setError(tRef.current("marketCreation.ecashSubmitError"));
      else if (result.progress !== "pending") setError(null);
      setShowCreditedNotice(showSuccess && result.progress === "credited");
    },
    [],
  );

  // The stored refusal also decides over an answer that arrives after it, before the user can press.
  useLayoutEffect(() => {
    if (!isRefused) return;
    setDeliveryProgress("rejected");
    setFundingAmountSats("");
  }, [isRefused, deliveryProgress]);

  useEffect(() => {
    const current = ++generation.current;
    let cancelled = false;
    setHeadReady(false);
    setRefusedCapMsat(null);
    setHeadTransferId(null);
    setDeliveryProgress(null);
    setShowCreditedNotice(false);
    setError(null);
    setRefreshRequested(false);
    lastResync.current = null;
    inFlight.current = false;
    if (!walletMnemonic.trim() || !accountSubject) {
      setHeadReady(true);
      setFundingBusy(false);
      return;
    }
    setFundingBusy(true);
    const common = {
      accountSubject,
      conditionId,
      mintUrl: activeMintUrl,
      unit: cashuUnit,
      divisibility,
    };
    void (async () => {
      try {
        const exactId = await readBrowserMarketFundingHeadId(common);
        if (cancelled || current !== generation.current) return;
        setHeadTransferId(exactId);
        if (exactId !== null) {
          const result = await executeBrowserMarketFundingDelivery({
            ...common,
            attempt: { kind: "resume", transferId: exactId },
          });
          if (cancelled || current !== generation.current) return;
          // Restoring a receipt must not announce an old payment as a new success.
          applyFundingResult(result, false);
          if (result.progress === "credited") onCreditedRef.current?.();
        }
        setHeadReady(true);
      } catch (err) {
        if (!cancelled && current === generation.current) {
          setError(fundingErrorText(err, tRef.current));
        }
      } finally {
        if (!cancelled && current === generation.current) setFundingBusy(false);
      }
    })();
    return () => {
      cancelled = true;
      generation.current += 1;
    };
  }, [
    accountSubject,
    activeMintUrl,
    walletMnemonic,
    conditionId,
    cashuUnit,
    divisibility,
    applyFundingResult,
    headReadRevision,
  ]);

  useEffect(() => {
    const read = new AbortController();
    new BitcasterEngineClient({ baseUrl: window.location.origin })
      .getMarketFunderShare(conditionId, read.signal)
      .then(
        ({ rateBps }) => {
          if (rateBps) setMarketWithShare(conditionId);
        },
        // Without the rate, the step does not promise a share.
        () => {},
      );
    return () => read.abort();
  }, [conditionId]);

  useEffect(() => {
    if (presentation === "detail") return undefined;
    const timer = window.setTimeout(() => setStage("funding"), 5_000);
    return () => window.clearTimeout(timer);
  }, [presentation]);

  const continueToMarket = useCallback(() => {
    if (presentation === "detail") return;
    navigate(`/markets/${conditionId}`, {
      state: { createdMarket: { conditionId, acknowledgedAt: Date.now() } },
    });
  }, [conditionId, navigate, presentation]);
  const continueToMarketRef = useRef(continueToMarket);
  continueToMarketRef.current = continueToMarket;

  useEffect(() => {
    if (presentation === "detail" || !showCreditedNotice || fundingBusy) return undefined;
    const current = generation.current;
    const startedAt = Date.now();
    const updateRemaining = () =>
      setSuccessRemainingMs(Math.max(0, 5_000 - (Date.now() - startedAt)));
    updateRemaining();
    const interval = window.setInterval(updateRemaining, 50);
    const timer = window.setTimeout(() => {
      if (current === generation.current) continueToMarketRef.current();
    }, 5_000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timer);
    };
  }, [
    showCreditedNotice,
    presentation,
    fundingBusy,
    conditionId,
    accountSubject,
    activeMintUrl,
    walletMnemonic,
  ]);

  async function submitMarketFunding(statusOnly = false) {
    if (fundingBusy || inFlight.current) return;
    const resuming = headTransferId !== null && !fundingComplete;
    if (statusOnly && !resuming) return;
    // The field shows the amount rule. Confirm stays disabled while the amount breaks it.
    if (!resuming && !validAmount) return;
    if (!walletMnemonic.trim()) {
      if (onRequireWallet) {
        onRequireWallet();
        return;
      }
      setError(t("marketCreation.ammFundingWalletRequired"));
      return;
    }
    if (!statusOnly) setError(null);
    if (!headReady) return;
    const current = generation.current;
    const attempt: BrowserMarketFundingDeliveryAttempt = resuming
      ? {
          kind: statusOnly ? "refresh" : "resume",
          transferId: headTransferId,
        }
      : {
          kind: "begin",
          expectedPreviousTransferId: headTransferId,
          newAttemptId: crypto.randomUUID(),
          requestedAmount: String(fundingAmountMsat),
        };
    inFlight.current = true;
    setFundingBusy(true);
    setShowCreditedNotice(false);
    try {
      if (!accountSubject) throw new Error("The active wallet identity is unavailable.");
      const request = {
        accountSubject,
        conditionId,
        mintUrl: activeMintUrl,
        unit: cashuUnit,
        divisibility,
        outcomeCount,
        attempt,
        availableAmount: balance,
      };
      const result = await executeBrowserMarketFundingDelivery(request).catch((err) => {
        if (!statusOnly || current !== generation.current) throw err;
        return executeBrowserMarketFundingDelivery(request);
      });
      if (current === generation.current) {
        applyFundingResult(result, true);
        if (result.progress === "credited") onCredited?.();
      }
    } catch (err) {
      if (current !== generation.current || statusOnly) return;
      if (err instanceof MarketFundingCapError) {
        setRefusedCapMsat(err.capMsat);
        return;
      }
      if (err instanceof BrowserMarketFundingInsufficientBalanceError) {
        setTopUpStage("modal");
        return;
      }
      setError(fundingErrorText(err, t));
    } finally {
      if (current === generation.current) {
        inFlight.current = false;
        setFundingBusy(false);
      }
    }
  }

  const submitMarketFundingRef = useRef(submitMarketFunding);
  submitMarketFundingRef.current = submitMarketFunding;

  const watching = headReady && headTransferId !== null && awaitsFundingResult(deliveryProgress);
  const refresh = () => setRefreshRequested(true);
  useOrderHub(
    watching,
    {
      // A credit can commit before the pending response or while the hub connects.
      onConnected: refresh,
      onReconnected: refresh,
      onResyncRequired: (token) => {
        if (lastResync.current === token) return;
        lastResync.current = token;
        refresh();
      },
    },
    accountSubject,
  );

  // Keep one follow-up if a notice races a status read or an explicit retry.
  useEffect(() => {
    if (!refreshRequested || fundingBusy) return;
    setRefreshRequested(false);
    if (watching) void submitMarketFundingRef.current(true);
  }, [refreshRequested, fundingBusy, watching]);

  const canSubmitFunding =
    headReady && !fundingBusy && ((headTransferId !== null && !fundingComplete) || validAmount);
  // The user takes the ecash of a refused payment back in the Portfolio first.
  const refused = isRefused && !fundingComplete;

  if (stage === "created") {
    return (
      <div className="w-full max-w-xl">
        <div className="mb-5 inline-flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-300">
          <Check className="h-5 w-5" strokeWidth={1.75} />
        </div>
        <h2 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white mb-6">
          {t("marketCreation.marketCreatedTitle")}
        </h2>
        <button
          type="button"
          onClick={() => setStage("funding")}
          className="rounded-lg bg-blue-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-500"
        >
          {t("marketCreation.attractTraders")}
        </button>
      </div>
    );
  }

  if (presentation === "creation" && showCreditedNotice && !fundingBusy) {
    const progressPercent = Math.max(0, Math.min(100, (successRemainingMs / 5_000) * 100));
    return (
      <div className="w-full max-w-xl text-center" data-testid="amm-funding-success">
        <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-emerald-500/20">
          <Check className="h-10 w-10 text-emerald-400" />
        </div>
        <h2
          className="mb-2 text-xl font-bold text-slate-900 dark:text-white sm:text-2xl"
          aria-live="polite"
        >
          {t("marketCreation.ammFundingComplete")}
        </h2>
        <p className="mt-4 text-sm text-slate-400">
          {t("marketCreation.fundingAutoAdvance", {
            seconds: Math.ceil(successRemainingMs / 1_000),
          })}
        </p>
        <div
          role="progressbar"
          aria-label={t("marketCreation.fundingAutoAdvanceProgress")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progressPercent)}
          className="mx-auto mt-4 h-1.5 w-48 overflow-hidden rounded-full bg-slate-800"
        >
          <div
            data-testid="amm-funding-success-progress"
            className="h-full rounded-full bg-emerald-400 transition-[width] duration-75 ease-linear"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      </div>
    );
  }

  const skipButton = presentation === "creation" && (
    <button
      data-testid="skip-amm-funding"
      type="button"
      onClick={continueToMarket}
      className="w-full rounded-lg border border-slate-300 px-4 py-3 font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:border-slate-500 dark:hover:bg-slate-800 sm:flex-1"
    >
      {t("marketCreation.skipFunding")}
    </button>
  );

  if (refused) {
    return (
      <div className="w-full max-w-2xl">
        <h2 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white mb-5">
          {t("marketCreation.ammFundingTitle")}
        </h2>
        <div className="mb-5 rounded-lg border border-slate-800 bg-slate-900 p-4 text-sm text-slate-100">
          <p role="status">{t("marketCreation.ammFundingRefused")}</p>
          <Link
            to="/portfolio?tab=closed"
            className="mt-2 inline-block text-blue-400 hover:underline"
          >
            {t("portfolio.title")}
          </Link>
        </div>
        {skipButton}
      </div>
    );
  }

  return (
    <div className="w-full max-w-2xl">
      <h2 className="text-xl sm:text-2xl font-bold text-slate-900 dark:text-white mb-5">
        {t("marketCreation.ammFundingTitle")}
      </h2>

      <div className="mb-5 rounded-lg border border-slate-800 bg-slate-900 p-4">
        <label className="block">
          <span className="mb-2 block text-sm font-semibold text-white">
            {t("marketCreation.ammFundingAmountLabel")}
          </span>
          <input
            data-testid="amm-funding-custom-budget"
            type="text"
            inputMode="decimal"
            aria-invalid={fundingAmountError !== null ? "true" : "false"}
            aria-describedby={fundingAmountError !== null ? fundingAmountErrorId : undefined}
            value={fundingAmountSats}
            disabled={fundingBusy || (headTransferId !== null && !fundingComplete)}
            onChange={(event) => setFundingAmountSats(event.target.value)}
            onBlur={onBlur}
            className={`w-full rounded-lg border bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-blue-400 ${
              fundingAmountError !== null ? "border-red-400" : "border-slate-700"
            }`}
          />
        </label>
        {fundingAmountError !== null && (
          <p
            id={fundingAmountErrorId}
            role="alert"
            data-testid="amm-funding-amount-error"
            className="mt-2 text-sm text-red-300"
          >
            {fundingAmountError}
          </p>
        )}
      </div>

      <div className="mb-4 flex gap-2 rounded-lg border border-slate-800 bg-slate-900 p-3 text-xs text-slate-300">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" strokeWidth={1.75} />
        <div>
          <p>{t("marketCreation.ammFundingDisclosure")}</p>
          {marketWithShare === conditionId && (
            <p className="mt-1">{t("marketCreation.ammFundingShare")}</p>
          )}
          {/* The user guide explains what funding buys and why it is not returned. */}
          <a
            href={t("marketCreation.ammFundingHelpUrl")}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-block text-blue-400 hover:underline"
          >
            {t("marketCreation.ammFundingHelp")}
          </a>
        </div>
      </div>

      {/* A new payment after a credit hides the old completion while it runs. The
          LIQUIDITY tab stays open to later makers, so it announces only a credit from
          this visit. The creation wizard shows a restored credit as the funded state. */}
      {deliveryProgress &&
        deliveryProgress !== "rejected" &&
        !(deliveryProgress === "credited" && fundingBusy) &&
        (deliveryProgress !== "credited" || presentation === "creation" || showCreditedNotice) && (
          <p
            className={`mb-4 rounded-lg border p-3 text-sm ${
              error && deliveryProgress === "pending"
                ? "border-slate-700 bg-slate-800 text-slate-300"
                : "border-emerald-400/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-100"
            }`}
          >
            {deliveryProgress === "credited"
              ? t("marketCreation.ammFundingComplete")
              : deliveryProgress === "received"
                ? t("marketCreation.statusPaymentReceived")
                : t("marketCreation.statusAwaitingPayment")}
          </p>
        )}

      <div className="flex flex-col gap-3 sm:flex-row-reverse">
        <button
          data-testid="confirm-amm-funding"
          type="button"
          onClick={() => void submitMarketFunding()}
          disabled={!canSubmitFunding}
          className="w-full rounded-lg bg-blue-600 px-4 py-3 font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400 sm:flex-1"
        >
          {fundingBusy ? (
            <span className="inline-flex items-center justify-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              {headReady && !watching ? t("marketCreation.payingFromWallet") : t("common.loading")}
            </span>
          ) : deliveryProgress === "pending" || deliveryProgress === "received" ? (
            t("marketCreation.retryWalletPayment")
          ) : (
            t("marketCreation.payWalletFunding", {
              amount: formatMarketSubunits(fundingAmountMsat ?? 0, baseAsset),
            })
          )}
        </button>
        {skipButton}
      </div>

      {error && (
        <div className="mt-3 rounded-lg border border-red-400/30 bg-red-500/10 p-3 text-sm text-red-800 dark:text-red-100">
          <p role="alert" data-testid="amm-funding-error">
            {error}
          </p>
          {!headReady && !fundingBusy && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setHeadReadRevision((value) => value + 1);
              }}
              className="mt-2 underline"
            >
              {t("marketCreation.retryWalletPayment")}
            </button>
          )}
        </div>
      )}

      {topUpStage === "modal" && (
        <InsufficientBalanceModal
          balance={balance}
          required={fundingAmountMsat ?? 0}
          title={t("marketCreation.depositWalletTopUpTitle")}
          requiredDescription={t("marketCreation.depositWalletTopUpRequiredDescription")}
          formatAmount={(amount) => formatMarketSubunits(amount, baseAsset)}
          onCancel={() => setTopUpStage("closed")}
          onTopUp={() => setTopUpStage("overlay")}
        />
      )}

      {topUpStage === "overlay" && (
        <TopUpOverlay
          deficit={Math.max((fundingAmountMsat ?? 0) - balance, 0)}
          baseAsset={baseAsset}
          proofUnit={cashuUnit}
          minimumErrorDescription={t("marketCreation.depositWalletTopUpMinimumError", {
            amount: formatMarketSubunits(
              Math.max((fundingAmountMsat ?? 0) - balance, 0),
              baseAsset,
            ),
          })}
          onSuccess={() => setTopUpStage("closed")}
          onCancel={() => setTopUpStage("closed")}
        />
      )}
    </div>
  );
}
