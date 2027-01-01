import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { walletOperationIssue, type WalletOperationWait } from "@/lib/walletOperationError";
import { InvoiceDisplay } from "@/components/deposit-withdraw/InvoiceDisplay";
import { DepositOnchain } from "@/components/deposit-withdraw/DepositOnchain";
import { HelpTip } from "@/components/shared/HelpTip";
import { NativeDialog } from "@/components/shared/NativeDialog";
import {
  createBrowserDurableBolt11MintQuote,
  hideBrowserDurableBolt11MintQuote,
  subscribeActiveBrowserDurableBolt11MintQuote,
} from "@/lib/browserDurableBolt11MintQuote";
import { decodeWalletIngressToken, ingressReceiveCashuToken } from "@/lib/walletOps";
import { openPaymentWallet, paymentWalletReady, useWalletStore } from "@/stores/wallet";
import type { DurableBolt11MintQuote } from "@bitcaster/client-sdk/durableBolt11MintQuote";
import {
  formatAmount,
  bufferSubunits,
  defaultCollateralUnit,
  normalizeMarketBaseAsset,
  type CashuProofUnit,
} from "@bitcaster/client-sdk/marketUnits";
import { validateTopUpEcashToken, type TopUpPasteValidationError } from "./topUpPasteValidation";
import { isMintAmountOutsideLimitError } from "@bitcaster/client-sdk/mintPaymentLimits";
import { useMintPaymentAmountLimit } from "@/hooks/useMintPaymentAmountLimit";
import { useErrorAfterBlur } from "@/hooks/useErrorAfterBlur";
import { useOnchainDeposit } from "@/hooks/useOnchainDeposit";

type View = "amount" | "invoice";
type InvoiceStatus = "pending" | "paid" | "expired";
type TopUpMethod = "lightning" | "onchain" | "ecash";

/** A top-up starts with at least this amount, enough for a few small trades. */
const DEFAULT_TOP_UP_SATS = 1_000;

function displayInputAmount(
  amountSubunits: number,
  baseAsset: "sat",
  proofUnit: CashuProofUnit,
): number {
  if (baseAsset !== "sat") throw new Error(`unsupported base asset: ${String(baseAsset)}`);
  return proofUnit === "sat" ? amountSubunits : amountSubunits / 1000;
}

function displayInputStep(baseAsset: "sat"): number {
  if (baseAsset !== "sat") throw new Error(`unsupported base asset: ${String(baseAsset)}`);
  return 1;
}

function inputAmountToSubunits(
  displayAmount: number,
  baseAsset: "sat",
  proofUnit: CashuProofUnit,
): number {
  if (!Number.isFinite(displayAmount)) return 0;
  if (baseAsset !== "sat") throw new Error(`unsupported base asset: ${String(baseAsset)}`);
  return proofUnit === "sat" ? Math.round(displayAmount) : Math.round(displayAmount * 1000);
}

/** The msat amount of one top-up, or null when the input has no safe positive amount. */
function topUpAmountMsat(amountSubunits: number, proofUnit: CashuProofUnit): number | null {
  if (!Number.isSafeInteger(amountSubunits) || amountSubunits <= 0) return null;
  switch (proofUnit) {
    case "sat":
      return Number.isSafeInteger(amountSubunits * 1_000) ? amountSubunits * 1_000 : null;
    case "msat":
      return amountSubunits;
    default:
      return assertNeverProofUnit(proofUnit);
  }
}

/** The mint maximum in proof subunits. The SDK reports it in whole sats. */
function maxTopUpSubunits(maxMsat: number | null, proofUnit: CashuProofUnit): number | null {
  if (maxMsat === null) return null;
  switch (proofUnit) {
    case "sat":
      return Math.floor(maxMsat / 1_000);
    case "msat":
      return maxMsat;
    default:
      return assertNeverProofUnit(proofUnit);
  }
}

function assertNeverProofUnit(unit: never): never {
  throw new Error(`unsupported proof unit: ${String(unit)}`);
}

function topUpAmountLabel(baseAsset: "sat", t: (key: string) => string): string {
  if (baseAsset !== "sat") throw new Error(`unsupported base asset: ${String(baseAsset)}`);
  return t("topUp.amountSats");
}

function topUpBuffer(baseAsset: "sat", deficit: number, proofUnit: CashuProofUnit): number {
  if (baseAsset === "sat" && proofUnit === "sat") {
    return Math.max(Math.ceil(deficit * 0.2), 10);
  }
  return bufferSubunits(baseAsset, deficit);
}

/** Round up to a whole sat, so the amount field never starts with a fraction of a sat. */
function wholeSatSubunits(amountSubunits: number, proofUnit: CashuProofUnit): number {
  switch (proofUnit) {
    case "sat":
      return Math.ceil(amountSubunits);
    case "msat":
      return Math.ceil(amountSubunits / 1_000) * 1_000;
    default:
      return assertNeverProofUnit(proofUnit);
  }
}

function formatTopUpAmount(amount: number, baseAsset: "sat", proofUnit: CashuProofUnit): string {
  if (baseAsset === "sat" && proofUnit === "sat") {
    return `${amount.toLocaleString()} sats`;
  }
  return formatAmount(amount, baseAsset);
}

function topUpPasteValidationErrorMessage(
  error: TopUpPasteValidationError,
  t: (key: string, values?: Record<string, string | number>) => string,
): string {
  switch (error.code) {
    case "too_large":
      return t("topUp.ecash.errorTooLarge", error.values);
    case "decode_failed":
      return t("topUp.ecash.errorDecode");
    case "mint_mismatch":
      return t("topUp.ecash.errorMintMismatch", error.values);
    case "unit_invalid":
      return t("topUp.ecash.errorUnitInvalid", error.values);
    case "unit_mismatch":
      return t("topUp.ecash.errorUnitMismatch", error.values);
    case "amount_too_low":
      return t("topUp.ecash.errorAmountTooLow", error.values);
    default:
      return assertNeverTopUpPasteError(error.code);
  }
}

function assertNeverTopUpPasteError(code: never): never {
  throw new Error(`unhandled top-up paste validation error: ${code}`);
}

/** Not every mint accepts on-chain deposits. */
function topUpMethods(onchain: boolean): readonly { method: TopUpMethod; label: string }[] {
  return [
    { method: "lightning", label: "topUp.methodLightning" },
    ...(onchain ? [{ method: "onchain" as const, label: "topUp.methodOnchain" }] : []),
    { method: "ecash", label: "topUp.methodEcash" },
  ];
}

interface TopUpOverlayProps {
  /** Known minimum top-up in subunits. Zero means no exact minimum is known. */
  deficit: number;
  /** Full registration fee for market-creation top-ups. Omit for trade top-ups. */
  feeSubunits?: number;
  /** Current user balance for market-creation top-ups. Omit for trade top-ups. */
  balanceSubunits?: number;
  baseAsset: "sat";
  proofUnit?: CashuProofUnit | null;
  /** Error for an amount below `deficit`. The default names the trade. */
  minimumErrorDescription?: string;
  /** A help control shown beside the minimum error, outside the alert text. */
  minimumErrorHelp?: ReactNode;
  /** Called after proofs have landed in the store. */
  onSuccess: () => void;
  /** User aborted the top-up. */
  onCancel: () => void;
}

/**
 * Self-contained Lightning top-up flow mirroring
 * `useDepositWithdrawState.onCreateInvoice` but scoped to the trade context:
 * user picks an amount (prefilled with the deficit plus a unit-aware buffer,
 * and at least a small default),
 * sees a bolt11, and the overlay tears itself down once proofs are stored.
 */
export function TopUpOverlay({
  deficit,
  feeSubunits,
  balanceSubunits,
  baseAsset: baseAssetInput,
  proofUnit: proofUnitInput,
  minimumErrorDescription,
  minimumErrorHelp,
  onSuccess,
  onCancel,
}: TopUpOverlayProps) {
  const { t } = useTranslation();
  const activeMintUrl = useWalletStore((s) => s.activeMintUrl);
  const baseAsset = normalizeMarketBaseAsset(baseAssetInput);
  const proofUnit = proofUnitInput ?? defaultCollateralUnit(baseAsset);
  const prefill = Math.max(
    deficit > 0
      ? wholeSatSubunits(deficit + topUpBuffer(baseAsset, deficit, proofUnit), proofUnit)
      : 0,
    inputAmountToSubunits(DEFAULT_TOP_UP_SATS, baseAsset, proofUnit),
  );
  const inputStep = displayInputStep(baseAsset);
  const showFeeSummary = feeSubunits !== undefined && balanceSubunits !== undefined;

  const [view, setView] = useState<View>("amount");
  const [method, setMethod] = useState<TopUpMethod>("lightning");
  const [amount, setAmount] = useState(prefill);
  const [ecashToken, setEcashToken] = useState("");
  const [bolt11, setBolt11] = useState("");
  const [expiresAtSec, setExpiresAtSec] = useState<number | undefined>();
  const [status, setStatus] = useState<InvoiceStatus>("pending");
  const [issue, setError] = useState<string | WalletOperationWait | null>(null);
  const error = typeof issue === "string" ? issue : null;
  // A failed status check of the shown invoice. The next successful check clears it.
  const [invoiceCheckFailing, setInvoiceCheckFailing] = useState(false);
  const [loading, setLoading] = useState(false);

  const amountEditedRef = useRef(false);
  const amountMsat = topUpAmountMsat(amount, proofUnit);
  const walletMnemonic = useWalletStore((s) => s.mnemonic);
  const walletReady = useMemo(() => paymentWalletReady(), [walletMnemonic]);
  const onchain = useOnchainDeposit({
    mintUrl: activeMintUrl && walletReady ? activeMintUrl : null,
    onMinted: () => onSuccess(),
  });
  const methods = topUpMethods(onchain !== null);
  const selectMethod = (next: TopUpMethod) => {
    setMethod(next);
    setError(null);
    onchain?.onMethodChange(next === "onchain" ? "onchain" : "lightning");
  };
  const depositLimit = useMintPaymentAmountLimit({
    mintUrl: activeMintUrl && walletReady ? activeMintUrl : null,
    direction: "deposit",
    unit: proofUnit,
    amountMsat,
  });
  const recordDepositRefusal = depositLimit.recordMintRefusal;
  const amountLimitError = depositLimit.error;
  const maxSubunits = maxTopUpSubunits(depositLimit.maxMsat, proofUnit);
  // A shortfall above the mint maximum is paid in parts. The owner flow computes
  // the remaining shortfall again after each deposit.
  const minimumSubunits = maxSubunits !== null && deficit > maxSubunits ? 0 : deficit;
  const displayMin = displayInputAmount(minimumSubunits, baseAsset, proofUnit);
  const belowMinimum = amount < minimumSubunits;
  const minimumError = useErrorAfterBlur(
    belowMinimum
      ? (minimumErrorDescription ??
          t("topUp.minimumError", { amount: formatTopUpAmount(deficit, baseAsset, proofUnit) }))
      : null,
  );
  // One error element serves the field. The mint limits come first: they hold for every flow.
  const amountError = amountLimitError ?? minimumError.visibleError;
  const amountFieldId = useId();
  const amountErrorId = useId();

  // Prefill at most the mint maximum. Keep an amount that the user entered.
  useEffect(() => {
    if (maxSubunits === null || amountEditedRef.current) return;
    setAmount((current) => Math.min(current, maxSubunits));
  }, [maxSubunits]);

  const unsubRef = useRef<(() => void) | null>(null);
  const activeQuoteRef = useRef<DurableBolt11MintQuote | null>(null);
  const quoteCleanupPromiseRef = useRef<Promise<void> | null>(null);
  const dismissPromiseRef = useRef<Promise<void> | null>(null);
  const quotePresentationGenerationRef = useRef(0);
  // Synchronous guard against double-submits — React's `loading` state is set
  // one render later, so a rapid second click would otherwise start a second
  // quote and leak the first's polling subscription.
  const inflightRef = useRef(false);
  // Signals both cleanup and late-arriving async callbacks to bail out. Flips
  // to true when the component unmounts.
  const cancelledRef = useRef(false);
  // onSuccess is invoked from an async callback whose closure would otherwise
  // capture a stale function; route through a ref so callers don't have to
  // worry about memoisation.
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  useEffect(() => {
    // StrictMode in dev runs this effect mount → cleanup → mount on the same
    // fiber (refs survive), so the cleanup below would otherwise leave
    // cancelledRef stuck at `true` and make every async callback in
    // `startInvoice` think the component unmounted — producing the
    // subscribe/immediate-unsubscribe you'd see on the mint WS.
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      quotePresentationGenerationRef.current += 1;
      unsubRef.current?.();
      unsubRef.current = null;
      const quote = activeQuoteRef.current;
      activeQuoteRef.current = null;
      if (quote) void hideBrowserDurableBolt11MintQuote(quote.quoteRecordId);
    };
  }, []);

  const stopActiveQuote = useCallback((): Promise<void> => {
    const activeCleanup = quoteCleanupPromiseRef.current;
    if (activeCleanup !== null) return activeCleanup;

    quotePresentationGenerationRef.current += 1;
    setInvoiceCheckFailing(false);
    unsubRef.current?.();
    unsubRef.current = null;
    const quote = activeQuoteRef.current;
    activeQuoteRef.current = null;
    const cleanup = (async () => {
      if (quote) await hideBrowserDurableBolt11MintQuote(quote.quoteRecordId);
    })();
    quoteCleanupPromiseRef.current = cleanup;
    const clearCleanup = () => {
      if (quoteCleanupPromiseRef.current === cleanup) quoteCleanupPromiseRef.current = null;
    };
    void cleanup.then(clearCleanup, clearCleanup);
    return cleanup;
  }, []);

  const handleWaitResult = useCallback(
    (quoteRecordId: string, result: { status: string; error?: Error }) => {
      if (cancelledRef.current || activeQuoteRef.current?.quoteRecordId !== quoteRecordId) return;
      switch (result.status) {
        case "PAID":
          setStatus("paid");
          setTimeout(() => {
            if (!cancelledRef.current && activeQuoteRef.current?.quoteRecordId === quoteRecordId) {
              onSuccessRef.current();
            }
          }, 800);
          return;
        case "EXPIRED":
          setStatus("expired");
          setError(t("deposit.invoiceExpiredBeforePayment"));
          void stopActiveQuote();
          return;
        // The invoice is paid, but this browser could not add the ecash yet.
        case "ERROR":
          setStatus("paid");
          setError(t("deposit.invoiceRecoveryFailed"));
          return;
        default:
          throw new Error("Unhandled BOLT11 mint quote result");
      }
    },
    [stopActiveQuote, t],
  );

  const startInvoice = useCallback(async () => {
    // The field shows the amount error. Continue stays disabled while the amount breaks a rule.
    if (inflightRef.current || amountLimitError !== null) return;
    if (amount <= 0 || belowMinimum || !paymentWalletReady(setError)) return;
    const presentationGeneration = quotePresentationGenerationRef.current;
    inflightRef.current = true;
    setError(null);
    setStatus("pending");
    setLoading(true);
    try {
      if (!(await openPaymentWallet(setError))) {
        inflightRef.current = false;
        return;
      }
      if (presentationGeneration !== quotePresentationGenerationRef.current) return;
      const created = await createBrowserDurableBolt11MintQuote({
        amount,
        mintUrl: activeMintUrl,
        unit: proofUnit,
      });
      if (
        cancelledRef.current ||
        presentationGeneration !== quotePresentationGenerationRef.current
      ) {
        await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
        return;
      }
      activeQuoteRef.current = created.quote;
      setBolt11(created.invoiceRequest);
      setExpiresAtSec(created.quote.expiryUnixSeconds ?? undefined);
      setView("invoice");
      const unsub = await subscribeActiveBrowserDurableBolt11MintQuote({
        quote: created.quote,
        onResult: (result) => handleWaitResult(created.quote.quoteRecordId, result),
        options: {
          // A status check failure is transient. Its transport text is not shown.
          onTransientError: () => {
            if (
              !cancelledRef.current &&
              activeQuoteRef.current?.quoteRecordId === created.quote.quoteRecordId
            ) {
              setInvoiceCheckFailing(true);
            }
          },
          onCheckSucceeded: () => {
            if (activeQuoteRef.current?.quoteRecordId === created.quote.quoteRecordId) {
              setInvoiceCheckFailing(false);
            }
          },
        },
      });
      if (
        cancelledRef.current ||
        presentationGeneration !== quotePresentationGenerationRef.current
      ) {
        unsub();
        await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
      } else {
        unsubRef.current = unsub;
      }
    } catch (e) {
      if (!cancelledRef.current) {
        if (isMintAmountOutsideLimitError(e) && amountMsat !== null) {
          // The field shows the mint limits read again after this refusal.
          recordDepositRefusal(amountMsat);
        } else {
          setView("amount");
          setError(walletOperationIssue(e, t));
        }
      }
      inflightRef.current = false;
    } finally {
      if (!cancelledRef.current) setLoading(false);
    }
  }, [
    activeMintUrl,
    amount,
    amountLimitError,
    amountMsat,
    belowMinimum,
    handleWaitResult,
    proofUnit,
    recordDepositRefusal,
    t,
  ]);

  const submitEcashToken = useCallback(async () => {
    if (inflightRef.current) return;
    const trimmed = ecashToken.trim();
    if (!trimmed) {
      setError(t("topUp.ecash.errorRequired"));
      return;
    }
    if (!paymentWalletReady(setError)) return;
    const mnemonic = useWalletStore.getState().mnemonic;
    inflightRef.current = true;
    setLoading(true);
    setError(null);
    try {
      if (!(await openPaymentWallet(setError)) || cancelledRef.current) return;
      const validation = await validateTopUpEcashToken(trimmed, {
        activeMintUrl,
        baseAsset,
        proofUnit: proofUnitInput ?? undefined,
        deficit: Math.max(deficit, 1),
        decodeCashuToken: decodeWalletIngressToken,
      });
      if (!validation.ok) {
        setError(topUpPasteValidationErrorMessage(validation, t));
        return;
      }

      if (cancelledRef.current) return;
      if (useWalletStore.getState().mnemonic !== mnemonic || !paymentWalletReady()) {
        setError(t("wallet.unavailable"));
        return;
      }
      await ingressReceiveCashuToken(trimmed, "paste", {
        mintUrl: validation.mintUrl,
      });
      if (!cancelledRef.current) onSuccessRef.current();
    } catch (e) {
      if (!cancelledRef.current) setError(walletOperationIssue(e, t));
    } finally {
      inflightRef.current = false;
      if (!cancelledRef.current) setLoading(false);
    }
  }, [activeMintUrl, baseAsset, deficit, ecashToken, proofUnitInput, t]);

  const regenerateInvoice = useCallback(() => {
    void stopActiveQuote().finally(() => {
      inflightRef.current = false;
      setError(null);
      setStatus("pending");
      setView("amount");
    });
  }, [stopActiveQuote]);

  const cancelTopUp = useCallback(() => {
    if (dismissPromiseRef.current !== null) return;
    dismissPromiseRef.current = stopActiveQuote().finally(onCancel);
  }, [onCancel, stopActiveQuote]);

  return (
    <NativeDialog ariaLabel={t("topUp.title")} onDismiss={cancelTopUp}>
      {(dismiss) =>
        view === "invoice" ? (
          <InvoiceDisplay
            bolt11={bolt11}
            amountSats={displayInputAmount(amount, baseAsset, proofUnit)}
            amountLabel={formatTopUpAmount(amount, baseAsset, proofUnit)}
            status={status}
            expiresAtSec={expiresAtSec}
            errorMessage={
              error ?? (invoiceCheckFailing ? t("deposit.invoiceStatusRetrying") : null)
            }
            onClose={dismiss}
            onRegenerate={regenerateInvoice}
          />
        ) : (
          <div
            data-testid="top-up-dialog-backdrop"
            className="flex min-h-full items-center justify-center"
            onClick={(event) => {
              if (event.target === event.currentTarget) dismiss();
            }}
          >
            <div
              data-testid="top-up-dialog-panel"
              className="relative mx-4 max-h-[calc(100vh-2rem)] w-full max-w-sm animate-enter-scale overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-700 dark:bg-slate-800"
            >
              <div className="flex items-center justify-between mb-4">
                <h2 className="flex items-center gap-2 text-lg font-bold text-slate-900 dark:text-white">
                  {t("topUp.title")}
                  <HelpTip
                    label={t("topUp.helpLabel")}
                    content={t("topUp.help")}
                    testId="top-up-help"
                  />
                </h2>
                <button
                  data-testid="top-up-close"
                  onClick={dismiss}
                  aria-label={t("common.close")}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {showFeeSummary && (
                <dl className="mb-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/60 p-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <dt className="text-slate-500 dark:text-slate-400">
                      {t("topUp.registrationFee")}
                    </dt>
                    <dd className="font-mono font-semibold text-slate-900 dark:text-white">
                      {formatAmount(feeSubunits, baseAsset)}
                    </dd>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-3">
                    <dt className="text-slate-500 dark:text-slate-400">{t("topUp.yourBalance")}</dt>
                    <dd className="font-mono text-slate-700 dark:text-slate-200">
                      {formatAmount(balanceSubunits, baseAsset)}
                    </dd>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-700 pt-2">
                    <dt className="font-medium text-slate-700 dark:text-slate-200">
                      {t("topUp.topUpNeeded")}
                    </dt>
                    <dd className="font-mono font-semibold text-[#f7931a]">
                      {formatAmount(deficit, baseAsset)}
                    </dd>
                  </div>
                </dl>
              )}

              <div className="mb-4 flex gap-2 rounded-xl bg-slate-100 p-1 dark:bg-slate-900">
                {methods.map(({ method: option, label }) => (
                  <button
                    key={option}
                    type="button"
                    data-testid={`top-up-method-${option}`}
                    aria-pressed={method === option}
                    onClick={() => selectMethod(option)}
                    className={`flex-1 rounded-lg px-2 py-2 text-sm font-semibold transition-colors ${method === option ? "bg-white text-slate-900 shadow-sm dark:bg-slate-700 dark:text-white" : "text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"}`}
                  >
                    {t(label)}
                  </button>
                ))}
              </div>

              {method === "onchain" && onchain !== null && (
                <div className="-mx-6 -mb-6 rounded-b-2xl bg-slate-900 pb-6">
                  <DepositOnchain onchain={onchain} />
                </div>
              )}

              {method === "lightning" && (
                <>
                  <label
                    className="block text-xs text-slate-400 dark:text-slate-500 mb-1"
                    htmlFor={amountFieldId}
                  >
                    {topUpAmountLabel(baseAsset, t)}
                  </label>
                  <input
                    id={amountFieldId}
                    data-testid="top-up-amount-input"
                    type="number"
                    min={displayMin}
                    step={inputStep}
                    value={amount === 0 ? "" : displayInputAmount(amount, baseAsset, proofUnit)}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      if (Number.isFinite(next)) {
                        amountEditedRef.current = true;
                        setAmount(inputAmountToSubunits(next, baseAsset, proofUnit));
                      }
                    }}
                    onBlur={minimumError.onBlur}
                    aria-invalid={amountError !== null ? "true" : "false"}
                    aria-describedby={amountError !== null ? amountErrorId : undefined}
                    className={`w-full bg-slate-50 dark:bg-slate-900 border rounded-lg px-3 py-2 text-slate-900 dark:text-white font-mono focus:outline-none focus:ring-2 focus:ring-[#f7931a] ${
                      amountError !== null
                        ? "border-red-400"
                        : "border-slate-200 dark:border-slate-700"
                    }`}
                  />
                  {amountError !== null && (
                    <div className="mt-2 flex items-center gap-2">
                      <p
                        id={amountErrorId}
                        role="alert"
                        data-testid="top-up-amount-error"
                        className="text-xs text-red-500 dark:text-red-400"
                      >
                        {amountError}
                      </p>
                      {amountLimitError === null && minimumErrorHelp}
                    </div>
                  )}
                </>
              )}
              {method === "ecash" && (
                <>
                  <label
                    className="block text-xs text-slate-400 dark:text-slate-500 mb-1"
                    htmlFor="top-up-ecash-input"
                  >
                    {t("topUp.ecash.label")}
                  </label>
                  <textarea
                    id="top-up-ecash-input"
                    data-testid="top-up-ecash-input"
                    value={ecashToken}
                    onChange={(e) => setEcashToken(e.target.value)}
                    placeholder={t("topUp.ecash.placeholder")}
                    rows={5}
                    className="w-full resize-y bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2 text-slate-900 dark:text-white font-mono text-sm focus:outline-none focus:ring-2 focus:ring-[#f7931a]"
                  />
                </>
              )}

              {issue && typeof issue === "object" && (
                <div role="status" className="mt-3 text-sm text-slate-700 dark:text-slate-200">
                  {t(issue.key)}
                </div>
              )}
              {error && <div className="mt-3 text-xs text-red-500 dark:text-red-400">{error}</div>}

              {method === "lightning" && (
                <button
                  data-testid="top-up-continue"
                  onClick={startInvoice}
                  disabled={loading || amount <= 0 || belowMinimum || amountLimitError !== null}
                  className="mt-6 w-full py-2.5 rounded-xl bg-[#f7931a] hover:bg-[#e8850f] disabled:bg-slate-300 dark:disabled:bg-slate-700 disabled:cursor-not-allowed text-white font-semibold transition-colors"
                >
                  {loading ? t("topUp.requesting") : t("common.continue")}
                </button>
              )}
              {method === "ecash" && (
                <button
                  data-testid="top-up-ecash-submit"
                  onClick={submitEcashToken}
                  disabled={loading || ecashToken.trim().length === 0}
                  className="mt-6 w-full py-2.5 rounded-xl bg-[#f7931a] hover:bg-[#e8850f] disabled:bg-slate-300 dark:disabled:bg-slate-700 disabled:cursor-not-allowed text-white font-semibold transition-colors"
                >
                  {loading ? t("topUp.ecash.adding") : t("topUp.ecash.addFunds")}
                </button>
              )}
            </div>
          </div>
        )
      }
    </NativeDialog>
  );
}
