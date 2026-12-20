import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  readClipboardText,
  walletOperationIssue,
  walletOperationWait,
  type WalletOperationWait,
  WalletUserError,
} from "@/lib/walletOperationError";
import type {
  DepositWithdrawMode,
  DepositWithdrawProps,
  DepositWithdrawView,
  MethodType,
  MintInfo,
} from "@/types/deposit-withdraw";
import type { BrowserMeltQuote } from "@/lib/cashu";
import {
  CashuRequestError,
  reviewCashuPaymentRequest,
  payCashuPaymentRequest,
} from "@bitcaster/client-sdk/paymentRequest";
import { openPaymentWallet, paymentWalletReady, useWalletStore } from "@/stores/wallet";
import { useActivityLogStore } from "@/stores/activity-log";
import { useLiveQuery } from "dexie-react-hooks";
import { createMeltQuote, meltProofs } from "@/lib/cashu";
import {
  executeBrowserBearerWithdrawal,
  browserBearerReclaimFeeDisclosure,
  classifyBrowserBearerWithdrawal,
  reclaimBrowserBearerWithdrawal,
  resumeBrowserBearerWithdrawal,
} from "@/lib/browserBearerWithdrawal";
import type { DurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import {
  createBrowserDurableBolt11MintQuote,
  hideBrowserDurableBolt11MintQuote,
  subscribeActiveBrowserDurableBolt11MintQuote,
} from "@/lib/browserDurableBolt11MintQuote";
import type { DurableBolt11MintQuote } from "@bitcaster/client-sdk/durableBolt11MintQuote";
import {
  ingressReceiveCashuToken,
  isLocalDevelopmentOrigin,
  userCreatePaymentRequest,
  type IngressReceiveCashuTokenResult,
} from "@/lib/walletOps";
import { useToastStore } from "@/stores/toast";
import { getCanonicalSelectableProofs, isCtfProof } from "@/stores/proof-db";
import {
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
  isActiveBrowserWalletId,
} from "@/lib/browserWalletProfile";
import { usePaymentRequestInbox } from "@/stores/paymentRequestInbox";
import { safeHostname } from "@/lib/url";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import {
  cashuAmountToMarketSubunits,
  defaultCollateralUnit,
  parseSatsToMsat,
  type MarketBaseAsset,
} from "@bitcaster/client-sdk/marketUnits";
import {
  bolt11InvoiceAmountMsat,
  isMintAmountOutsideLimitError,
} from "@bitcaster/client-sdk/mintPaymentLimits";
import { DurableWalletMeltUnsettledError } from "@bitcaster/client-sdk/durableWalletMelt";
import {
  checkLightningDestination,
  incompleteLightningDestination,
  type LightningDestination,
  type LightningDestinationCheck,
  type LightningDestinationProblem,
} from "@bitcaster/client-sdk/lightningPaymentInput";
import {
  LnurlPayError,
  requestLnurlPayInvoice,
  resolveLnurlPay,
  type LnurlPayRequest,
  type LnurlPayTarget,
} from "@bitcaster/client-sdk/lnurlPay";
import { useMintPaymentAmountLimit } from "@/hooks/useMintPaymentAmountLimit";
import { useOnchainDeposit, type OnchainDepositView } from "@/hooks/useOnchainDeposit";
import {
  MELT_UNPAID_KEYS,
  useOnchainWithdrawal,
  withdrawalErrorMessage,
  type OnchainWithdrawalView,
} from "@/hooks/useOnchainWithdrawal";
import { assertNever } from "@/lib/enumDiscipline";
import { configuredLightningNetwork } from "@/lib/lightningNetwork";
import { recordBearerWithdrawalActivity } from "@/lib/withdrawalActivity";

export type ExtendedView =
  | DepositWithdrawView
  | "invoice-display"
  | "token-display"
  | "melt-confirm"
  | "scanner"
  | "payment-request-display"
  | "success";

/** The views that show or offer an on-chain withdrawal. */
const ONCHAIN_WITHDRAWAL_VIEWS: ReadonlySet<ExtendedView> = new Set([
  "chooser",
  "pay-lightning",
  "melt-confirm",
]);

interface ResolvedLightningAddress {
  readonly target: LnurlPayTarget;
  readonly request: LnurlPayRequest;
}

export type InvoiceStatus = "pending" | "paid" | "expired" | "error";

export interface DepositWithdrawState {
  mode: DepositWithdrawMode;
  currentView: ExtendedView;
  mints: MintInfo[];
  selectedMintId: string;
  amountSats: number;
  amountLabel: string;
  /** Error next to the deposit amount when the mint does not accept it. */
  depositAmountError: string | null;
  /** The on-chain deposit method of the selected mint, else null. */
  onchainDeposit: OnchainDepositView | null;
  lightningInput: string;
  /** Error next to the Lightning field for a destination that cannot be paid. */
  lightningDestinationError: string | null;
  /** The Lightning address or LNURL of the amount step, else null. */
  lightningAddress: string | null;
  /** Error next to the invoice or address amount when it is outside a limit. */
  withdrawalInvoiceError: string | null;
  /** The on-chain withdrawal method of the selected mint, else null. */
  onchainWithdrawal: OnchainWithdrawalView | null;
  /** Pay the amount of a failed Lightning withdrawal on-chain, else null. */
  onUseOnchain: (() => void) | null;
  isLoading: boolean;
  error: string | null;
  walletWait: WalletOperationWait | null;

  // Result state
  bolt11: string | null;
  invoiceStatus: InvoiceStatus;
  /** Bolt11 expiry as unix-seconds. Drives the live countdown in the UI. */
  invoiceExpiresAtSec: number | undefined;
  ecashToken: string | null;
  bearerWithdrawal: DurableOutgoingCashuTransfer | null;
  meltQuote: BrowserMeltQuote | null;
  /** The normalized invoice that the melt quote pays. */
  meltInvoice: string | null;
  meltIsPaying: boolean;
  /** The mint has not confirmed the payment result. The funds stay reserved. */
  meltPending: boolean;

  // Payment request state
  requestPayment: DepositWithdrawProps["requestPayment"];
  paymentRequestEncoded: string | null;
  paymentRequestStatus: "waiting" | "received";

  // Success state
  /** Successful product amount in native msat subunits. */
  successAmountMsat: number;
  /** Product base asset of the displayed success amount. */
  successBaseAsset: MarketBaseAsset;

  // Handlers
  onSelectMethod: (method: MethodType) => void;
  onNumpadPress: (key: string) => void;
  onMintChange: (mintId: string) => void;
  onCreateInvoice: () => void;
  /** Discard the active mint quote and immediately request a fresh one for the
   *  same amount/mint/unit (one-click re-quote after expiry / failure). */
  onRegenerateInvoice: () => void;
  onSendEcash: () => void;
  onReclaimEcash: () => void;
  onAcknowledgeEcashHandoff: () => void;
  /** Show the retained token that the recipient has not redeemed yet. */
  onShowPendingToken: () => void;
  onPaste: () => void;
  /** Receive a token that the user pasted into the field by hand. */
  onReceiveEcashText: (text: string) => void;
  onScan: () => void;
  onRequest: () => void;
  onScanQR: () => void;
  onScanResult: (data: string) => void;
  onLightningInputChange: (value: string) => void;
  /** The user left the Lightning field. Its incomplete text can now show an error. */
  onLightningInputBlur: () => void;
  /** Read the typed invoice, address, or LNURL and open its next step. */
  onContinueLightning: () => void;
  /** Request, verify, and quote the address invoice for the entered amount. */
  onRequestAddressInvoice: () => void;
  onConfirmMelt: () => void;
  onBack: () => void;
  onClose: () => void;
}

function activeWalletId(onError?: (message: string) => void): string | null {
  if (!paymentWalletReady(onError)) return null;
  return browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic);
}

function isWalletScopeActive(walletId: string): boolean {
  return isActiveBrowserWalletId(walletId, useWalletStore.getState().mnemonic);
}

/**
 * Surface a toast when ingress had to register an unknown mint before redeeming.
 * The actual wallet mutation lives in walletOps so untrusted input cannot call
 * the user-facing add-and-activate mint path by accident.
 */
function toastNewMintIfAdded(
  result: IngressReceiveCashuTokenResult,
  t: (key: string, values: Record<string, string>) => string,
): void {
  if (!result.added) return;
  useToastStore.getState().addToast({
    message: t("wallet.mintAdded", { host: safeHostname(result.mintUrl) }),
    type: "info",
  });
}

export function useDepositWithdrawState(
  mode: DepositWithdrawMode,
  onDismiss: () => void,
): DepositWithdrawState {
  const { t } = useTranslation();
  const storeMints = useWalletStore((s) => s.mints);
  const activeMintUrl = useWalletStore((s) => s.activeMintUrl);
  const walletMnemonic = useWalletStore((s) => s.mnemonic);

  // Reactive balances for all mints via a single live query
  const mintUrls = storeMints.map((m) => m.url);
  const balancesByMint = useLiveQuery(
    async () => {
      const scopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
      if (scopeId === null) return {};
      const proofs = await getCanonicalSelectableProofs(scopeId);
      if (proofs === null) throw new Error("Canonical wallet custody is unavailable");
      const map: Record<string, number> = {};
      for (const p of proofs.filter((proof) => !isCtfProof(proof))) {
        if (p.unit !== "msat") continue;
        map[p.mintUrl] =
          (map[p.mintUrl] ?? 0) + cashuAmountToMarketSubunits(amountToNumber(p.amount), "msat");
      }
      return map;
    },
    [mintUrls.join(","), walletMnemonic],
    {} as Record<string, number>,
  );

  // Build MintInfo[] from store mints with live balances
  const mintsWithBalance: MintInfo[] = storeMints.map((m) => ({
    id: m.url,
    name: ((m.info as Record<string, unknown>)?.name as string) ?? safeHostname(m.url),
    url: m.url,
    balanceMsat: balancesByMint[m.url] ?? 0,
  }));

  const [currentView, setCurrentView] = useState<ExtendedView>("chooser");
  const [selectedMintId, setSelectedMintId] = useState(activeMintUrl);
  const [amountString, setAmountString] = useState("");
  const [lightningInput, setLightningInput] = useState("");
  // True after the user left the field, pasted, or scanned: the text is then complete.
  const [destinationEntered, setDestinationEntered] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [issue, setError] = useState<string | WalletOperationWait | null>(null);
  const error = typeof issue === "string" ? issue : null;
  // A failed status check of the shown invoice. The next successful check clears it.
  const [invoiceCheckFailing, setInvoiceCheckFailing] = useState(false);

  // Result state
  const [bolt11, setBolt11] = useState<string | null>(null);
  const [invoiceStatus, setInvoiceStatus] = useState<InvoiceStatus>("pending");
  const [invoiceExpiresAtSec, setInvoiceExpiresAtSec] = useState<number | undefined>();
  const [ecashToken, setEcashToken] = useState<string | null>(null);
  const [bearerWithdrawal, setBearerWithdrawal] = useState<DurableOutgoingCashuTransfer | null>(
    null,
  );
  const [meltQuote, setMeltQuote] = useState<BrowserMeltQuote | null>(null);
  const [meltInvoice, setMeltInvoice] = useState<string | null>(null);
  const [meltIsPaying, setMeltIsPaying] = useState(false);
  const [meltPending, setMeltPending] = useState(false);
  const [resolvedAddress, setResolvedAddress] = useState<ResolvedLightningAddress | null>(null);
  // The msat amount of a Lightning withdrawal that failed. The mint can pay it on-chain.
  const [lightningFailedMsat, setLightningFailedMsat] = useState<number | null>(null);

  // Payment request state
  const [outgoingRequest, setOutgoingRequest] = useState<{
    encoded: string;
    walletId: string;
    mintUrl: string;
    amountMsat: number | null;
    state: "review" | "published" | "pending";
  } | null>(null);
  const [paymentRequestEncoded, setPaymentRequestEncoded] = useState<string | null>(null);
  const [paymentRequestStatus, setPaymentRequestStatus] = useState<"waiting" | "received">(
    "waiting",
  );

  // Success state
  const [successAmountMsat, setSuccessAmountMsat] = useState(0);
  const [successBaseAsset, setSuccessBaseAsset] = useState<MarketBaseAsset>("sat");

  // Track which view opened the scanner so we can process results correctly
  const scanReturnViewRef = useRef<ExtendedView>("deposit-ecash");

  const mintQuoteRef = useRef<DurableBolt11MintQuote | null>(null);
  // Synchronous double-click guard. `setIsLoading(true)` is one render late;
  // a rapid second click would otherwise create a second quote & leak the
  // first's polling subscription.
  const inflightRef = useRef(false);
  // One tap on Send creates at most one bearer token.
  const sendInflightRef = useRef(false);
  const unsubRef = useRef<(() => void) | null>(null);
  const mintQuotePresentationGenerationRef = useRef(0);
  const bearerPresentationGenerationRef = useRef(0);
  const mintQuoteDisposedRef = useRef(false);
  const userSelectedMintRef = useRef(false);

  // PaymentRequest id of the request currently displayed in the
  // "Waiting for payment…" view. A non-null value subscribes us to the
  // global inbox store so we react the moment a matching DM is redeemed —
  // even if the DM arrives before this hook mounted.
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const inboxEntry = usePaymentRequestInbox((s) =>
    pendingRequestId ? s.entries[pendingRequestId] : undefined,
  );

  // Cleanup WebSocket/polling on unmount. The NIP-17 listener is
  // global (see App.tsx::startNip17Listener) so we do NOT stop it here.
  useEffect(() => {
    mintQuoteDisposedRef.current = false;
    return () => {
      mintQuoteDisposedRef.current = true;
      mintQuotePresentationGenerationRef.current += 1;
      unsubRef.current?.();
      unsubRef.current = null;
      const quote = mintQuoteRef.current;
      mintQuoteRef.current = null;
      if (quote) void hideBrowserDurableBolt11MintQuote(quote.quoteRecordId);
    };
  }, []);

  useEffect(() => {
    if (!activeMintUrl) return;
    const userChoseMint = userSelectedMintRef.current;
    const selectedMintStillExists =
      !!selectedMintId && storeMints.some((mint) => mint.url === selectedMintId);
    if (!userChoseMint || !selectedMintStillExists) {
      userSelectedMintRef.current = false;
      if (selectedMintId !== activeMintUrl) {
        setSelectedMintId(activeMintUrl);
      }
    }
  }, [activeMintUrl, selectedMintId, storeMints]);

  // React to the global inbox flipping our pending request to "received".
  useEffect(() => {
    if (
      !pendingRequestId ||
      !inboxEntry ||
      inboxEntry.walletScopeId !==
        browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic)
    )
      return;
    setPaymentRequestStatus("received");
    setSuccessAmountMsat(inboxEntry.amountSubunits);
    setSuccessBaseAsset(inboxEntry.baseAsset);
    setCurrentView("success");
    usePaymentRequestInbox.getState().clear(pendingRequestId);
    setPendingRequestId(null);
  }, [pendingRequestId, inboxEntry]);

  const amountMsat = parseDisplayAmountMsat(amountString);
  const amountSats = amountMsat / 1_000;
  const amountLabel = `${amountSats.toLocaleString(undefined, { maximumFractionDigits: 3 })} sats`;
  const walletReady = useMemo(() => paymentWalletReady(), [walletMnemonic]);
  const readyMint = selectedMintId && walletReady ? selectedMintId : null;
  const depositMint = mode === "deposit" ? readyMint : null;
  const withdrawalMint = mode === "withdraw" ? readyMint : null;
  const depositLimit = useMintPaymentAmountLimit({
    mintUrl: depositMint,
    direction: "deposit",
    unit: defaultCollateralUnit("sat"),
    amountMsat: amountMsat > 0 ? amountMsat : null,
  });
  const onAddressAmountStep = currentView === "pay-lightning-amount" && resolvedAddress !== null;
  const handleOnchainWithdrawn = useCallback((withdrawnMsat: number) => {
    setSuccessAmountMsat(withdrawnMsat);
    setSuccessBaseAsset("sat");
    setCurrentView("success");
  }, []);
  const onchainWithdrawal = useOnchainWithdrawal({
    mintUrl: ONCHAIN_WITHDRAWAL_VIEWS.has(currentView) ? withdrawalMint : null,
    chooser: currentView === "chooser",
    onPaid: handleOnchainWithdrawn,
  });
  const lightningDestination = useMemo(
    () =>
      lightningInput.trim() === ""
        ? null
        : checkLightningDestination(lightningInput, configuredLightningNetwork()),
    [lightningInput],
  );
  const destinationProblem =
    lightningDestination === null || lightningDestination.ok ? null : lightningDestination.problem;
  const lightningDestinationError =
    destinationProblem !== null &&
    (destinationEntered ||
      DESTINATION_PROBLEMS[destinationProblem].whileTyping ||
      !incompleteLightningDestination(lightningInput, configuredLightningNetwork()))
      ? // A mint that pays on-chain has a separate method for a Bitcoin address.
        t(
          destinationProblem === "on-chain" && onchainWithdrawal !== null
            ? "deposit.onchainWithdrawal.useOnchainMethod"
            : DESTINATION_PROBLEMS[destinationProblem].key,
        )
      : null;
  const withdrawalLimit = useMintPaymentAmountLimit({
    mintUrl: withdrawalMint,
    direction: "withdrawal",
    unit: "msat",
    amountMsat: onAddressAmountStep
      ? amountMsat > 0
        ? amountMsat
        : null
      : destinationInvoiceAmountMsat(lightningDestination),
  });
  const addressAmountError =
    onAddressAmountStep && amountMsat > 0 && !addressAccepts(resolvedAddress.request, amountMsat)
      ? t("deposit.lnurlAmountRange", {
          min: formatMsatAsSats(resolvedAddress.request.minSendableMsat),
          max: formatMsatAsSats(resolvedAddress.request.maxSendableMsat),
        })
      : null;
  const withdrawalInvoiceError = addressAmountError ?? withdrawalLimit.error;
  const lightningAddress = onAddressAmountStep ? resolvedAddress.target.display : null;
  const rejectsWithdrawalAmount = withdrawalLimit.rejects;
  const recordWithdrawalRefusal = withdrawalLimit.recordMintRefusal;
  const recordDepositRefusal = depositLimit.recordMintRefusal;
  const depositAmountError = depositLimit.error;
  const handleOnchainMinted = useCallback((mintedMsat: number) => {
    setSuccessAmountMsat(mintedMsat);
    setSuccessBaseAsset("sat");
    setCurrentView("success");
  }, []);
  const onchainDeposit = useOnchainDeposit({
    mintUrl: currentView === "chooser" || currentView === "deposit-lightning" ? depositMint : null,
    chooser: currentView === "chooser",
    onMinted: handleOnchainMinted,
  });

  /**
   * Resume the retained token of one mint. The resumed transfer is set before
   * the NUT-07 check, so a failed check still leaves Show token and Reclaim.
   */
  const presentRetainedBearerToken = useCallback(
    (requestedMintId: string) => {
      const presentationGeneration = ++bearerPresentationGenerationRef.current;
      setBearerWithdrawal(null);
      setEcashToken(null);
      const walletId = activeWalletId();
      if (walletId === null || !isWalletScopeActive(walletId)) {
        setError(t("wallet.unavailable"));
        return;
      }
      const isCurrent = () =>
        presentationGeneration === bearerPresentationGenerationRef.current &&
        isWalletScopeActive(walletId);
      void (async () => {
        if (!(await openPaymentWallet(setError)) || !isCurrent()) return;
        const transfer = await resumeBrowserBearerWithdrawal(requestedMintId);
        if (!isCurrent() || transfer?.mintUrl !== requestedMintId || transfer.token === null) {
          return;
        }
        setBearerWithdrawal(transfer);
        if (transfer.deliveryState === "reclaim-prepared") {
          const disclosure = browserBearerReclaimFeeDisclosure(transfer);
          setError(
            disclosure === null
              ? t("deposit.reclaimPrepared")
              : t("deposit.reclaimFeeDisclosure", disclosure),
          );
          return;
        }
        const classified = await classifyBrowserBearerWithdrawal({ transfer });
        if (!isCurrent()) return;
        setBearerWithdrawal(classified);
        recordBearerWithdrawalActivity(walletId, classified);
        switch (classified.deliveryState) {
          case "delivery-pending":
            // The amount pad stays open. The retained token stays reachable
            // through its pending entry, so a new Send never hands out this
            // token again.
            if (!isCompleteBearerToken(classified)) {
              setError(t("deposit.reclaimOriginalHidden"));
            }
            return;
          case "bearer-partial":
            setError(t("deposit.reclaimOriginalHidden"));
            return;
          default:
            return;
        }
      })().catch((reason: unknown) => {
        if (isCurrent()) setError(walletOperationIssue(reason, t));
      });
    },
    [t],
  );

  const onSelectMethod = useCallback(
    (method: MethodType) => {
      if (method !== "ecash") {
        (mode === "deposit" ? onchainDeposit : onchainWithdrawal)?.onMethodChange(method);
      }
      if (mode === "deposit") {
        setCurrentView(method === "ecash" ? "deposit-ecash" : "deposit-lightning");
      } else {
        setCurrentView(method === "ecash" ? "send-ecash" : "pay-lightning");
        if (method === "ecash") presentRetainedBearerToken(selectedMintId);
      }
    },
    [mode, onchainDeposit, onchainWithdrawal, presentRetainedBearerToken, selectedMintId],
  );

  const onNumpadPress = useCallback((key: string) => {
    setAmountString((prev) => {
      if (key === "backspace") {
        return prev.length <= 1 ? "" : prev.slice(0, -1);
      }

      if (key === ".") {
        if (prev === "") return "0.";
        return prev.includes(".") ? prev : `${prev}.`;
      }

      if (!/^\d$/.test(key)) return prev;
      const decimalIndex = prev.indexOf(".");
      if (decimalIndex >= 0 && prev.length - decimalIndex - 1 >= 3) return prev;

      // Prevent leading zeros
      if (prev === "" && key === "0") return "";
      return prev + key;
    });
  }, []);

  const onMintChange = useCallback(
    (mintId: string) => {
      userSelectedMintRef.current = true;
      setSelectedMintId(mintId);
      if (currentView === "send-ecash") {
        setError(null);
        presentRetainedBearerToken(mintId);
      } else {
        bearerPresentationGenerationRef.current += 1;
        setBearerWithdrawal(null);
      }
    },
    [currentView, presentRetainedBearerToken],
  );

  const stopActiveMintQuote = useCallback(async () => {
    mintQuotePresentationGenerationRef.current += 1;
    setInvoiceCheckFailing(false);
    unsubRef.current?.();
    unsubRef.current = null;
    const quote = mintQuoteRef.current;
    mintQuoteRef.current = null;
    if (quote) await hideBrowserDurableBolt11MintQuote(quote.quoteRecordId);
  }, []);

  const handlePaidInvoice = useCallback(
    (requestedMsat: number, baseAsset: MarketBaseAsset, walletId: string) => {
      // The durable completion records the deposit activity once.
      if (!isWalletScopeActive(walletId)) return;
      setInvoiceStatus("paid");
      setSuccessAmountMsat(requestedMsat);
      setSuccessBaseAsset(baseAsset);
      setCurrentView("success");
    },
    [],
  );

  const handleInvoiceWaitResult = useCallback(
    (
      r: { status: string; error?: Error },
      quote: DurableBolt11MintQuote,
      requestedMsat: number,
      baseAsset: MarketBaseAsset,
      walletId: string,
    ) => {
      if (mintQuoteRef.current?.quoteRecordId !== quote.quoteRecordId) return;
      switch (r.status) {
        case "PAID":
          handlePaidInvoice(requestedMsat, baseAsset, walletId);
          return;
        case "EXPIRED":
          if (!isWalletScopeActive(walletId)) return;
          setInvoiceStatus("expired");
          setError(t("deposit.invoiceExpiredBeforePayment"));
          void stopActiveMintQuote();
          return;
        case "ERROR":
          if (!isWalletScopeActive(walletId)) return;
          setInvoiceStatus("error");
          setError(t("deposit.invoiceRecoveryFailed"));
          return;
        default:
          throw new Error("Unhandled BOLT11 mint quote result");
      }
    },
    [handlePaidInvoice, stopActiveMintQuote, t],
  );

  const onCreateInvoice = useCallback(async () => {
    if (amountSats <= 0) return;
    if (depositAmountError !== null) return;
    if (inflightRef.current || mintQuoteDisposedRef.current) return;
    const walletId = activeWalletId(setError);
    if (!walletId) return;
    inflightRef.current = true;
    setIsLoading(true);
    setError(null);
    setInvoiceStatus("pending");
    const mintUrl = selectedMintId;
    const baseAsset = "sat" as const;
    const presentationGeneration = mintQuotePresentationGenerationRef.current;
    try {
      if (!(await openPaymentWallet(setError))) {
        inflightRef.current = false;
        return;
      }
      if (presentationGeneration !== mintQuotePresentationGenerationRef.current) return;
      const quoteAmount = parseSatsToMsat(amountString);
      const created = await createBrowserDurableBolt11MintQuote({
        amount: quoteAmount,
        mintUrl,
        unit: defaultCollateralUnit(baseAsset),
      });
      if (!isWalletScopeActive(walletId)) {
        await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
        inflightRef.current = false;
        return;
      }
      if (
        mintQuoteDisposedRef.current ||
        presentationGeneration !== mintQuotePresentationGenerationRef.current
      ) {
        await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
        return;
      }
      mintQuoteRef.current = created.quote;
      setBolt11(created.invoiceRequest);
      setInvoiceExpiresAtSec(created.quote.expiryUnixSeconds ?? undefined);
      setCurrentView("invoice-display");
      const unsub = await subscribeActiveBrowserDurableBolt11MintQuote({
        quote: created.quote,
        onResult: (result) =>
          handleInvoiceWaitResult(result, created.quote, quoteAmount, baseAsset, walletId),
        options: {
          // A status check failure is transient. Its transport text is not shown.
          onTransientError: () => {
            if (
              isWalletScopeActive(walletId) &&
              !mintQuoteDisposedRef.current &&
              mintQuoteRef.current?.quoteRecordId === created.quote.quoteRecordId
            ) {
              setInvoiceCheckFailing(true);
            }
          },
          onCheckSucceeded: () => {
            if (mintQuoteRef.current?.quoteRecordId === created.quote.quoteRecordId) {
              setInvoiceCheckFailing(false);
            }
          },
        },
      });
      if (
        !isWalletScopeActive(walletId) ||
        mintQuoteDisposedRef.current ||
        presentationGeneration !== mintQuotePresentationGenerationRef.current
      ) {
        unsub();
        await hideBrowserDurableBolt11MintQuote(created.quote.quoteRecordId);
        inflightRef.current = false;
        return;
      }
      unsubRef.current = unsub;
    } catch (e) {
      if (
        isWalletScopeActive(walletId) &&
        !mintQuoteDisposedRef.current &&
        presentationGeneration === mintQuotePresentationGenerationRef.current
      ) {
        if (isMintAmountOutsideLimitError(e)) {
          // The amount field shows the mint limits read again after this refusal,
          // also when a re-quote started from the invoice view.
          recordDepositRefusal(amountMsat);
          setCurrentView("deposit-lightning");
        } else {
          const issue = walletOperationIssue(e, t);
          if (typeof issue === "string") setInvoiceStatus("error");
          else setCurrentView("deposit-lightning");
          setError(issue);
        }
      }
      inflightRef.current = false;
    } finally {
      if (
        !mintQuoteDisposedRef.current &&
        presentationGeneration === mintQuotePresentationGenerationRef.current
      ) {
        setIsLoading(false);
      }
    }
  }, [
    amountMsat,
    amountSats,
    amountString,
    depositAmountError,
    selectedMintId,
    handleInvoiceWaitResult,
    recordDepositRefusal,
    t,
  ]);

  /**
   * Ask the mint for a melt quote unless the known limits refuse the invoice
   * amount. Returns null when the invoice field shows a limit error instead.
   */
  const quoteWithdrawalInvoice = useCallback(
    async (invoice: string): Promise<BrowserMeltQuote | null> => {
      const invoiceAmountMsat = readInvoiceAmountMsat(invoice);
      if (invoiceAmountMsat !== null && rejectsWithdrawalAmount(invoiceAmountMsat)) return null;
      try {
        return await createMeltQuote(invoice, selectedMintId);
      } catch (error) {
        if (!isMintAmountOutsideLimitError(error)) throw error;
        if (invoiceAmountMsat === null || mode !== "withdraw") {
          throw new WalletUserError("mintLimits.withdrawal.refused");
        }
        recordWithdrawalRefusal(invoiceAmountMsat);
        return null;
      }
    },
    [mode, recordWithdrawalRefusal, rejectsWithdrawalAmount, selectedMintId],
  );

  const presentMeltQuote = useCallback((quote: BrowserMeltQuote, invoice: string) => {
    setMeltQuote(quote);
    setMeltInvoice(invoice);
    setMeltPending(false);
    setLightningFailedMsat(null);
    setCurrentView("melt-confirm");
  }, []);

  /** Read the pay request of an address or LNURL and open its amount step. */
  const openAddressAmountStep = useCallback(
    async (target: LnurlPayTarget, walletId: string): Promise<boolean> => {
      setIsLoading(true);
      setError(null);
      try {
        const request = await resolveLnurlPay(target);
        if (!isWalletScopeActive(walletId)) return false;
        setResolvedAddress({ target, request });
        // A service with one allowed amount fixes the amount.
        setAmountString(
          request.minSendableMsat === request.maxSendableMsat
            ? String(request.minSendableMsat / 1_000)
            : "",
        );
        setCurrentView("pay-lightning-amount");
        return true;
      } catch (e) {
        if (isWalletScopeActive(walletId)) setError(lnurlErrorMessage(e, t));
        return false;
      } finally {
        setIsLoading(false);
      }
    },
    [t],
  );

  /**
   * Open the next step of a checked scanned, pasted, or typed destination.
   * Returns false when an error shows instead.
   */
  const openLightningPayment = useCallback(
    async (destination: LightningDestination, walletId: string): Promise<boolean> => {
      setError(null);
      if (!(await openPaymentWallet(setError))) return false;
      switch (destination.kind) {
        case "bolt11":
          setIsLoading(true);
          try {
            const quote = await quoteWithdrawalInvoice(destination.invoice);
            if (!isWalletScopeActive(walletId) || quote === null) return false;
            presentMeltQuote(quote, destination.invoice);
            return true;
          } catch (e) {
            if (isWalletScopeActive(walletId)) setError(withdrawalErrorMessage(e, t));
            return false;
          } finally {
            setIsLoading(false);
          }
        case "lnurl-pay":
          return openAddressAmountStep(destination.target, walletId);
        default:
          return assertNever(destination);
      }
    },
    [openAddressAmountStep, presentMeltQuote, quoteWithdrawalInvoice, t],
  );

  const onContinueLightning = useCallback(async () => {
    if (lightningDestination === null) return;
    // A tap on Continue shows the problem next to the field and does not proceed.
    if (!lightningDestination.ok) {
      setDestinationEntered(true);
      return;
    }
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) {
      setError(t("wallet.unavailable"));
      return;
    }
    await openLightningPayment(lightningDestination.destination, walletId);
  }, [lightningDestination, openLightningPayment, t]);

  const onRequestAddressInvoice = useCallback(async () => {
    if (resolvedAddress === null || amountMsat <= 0 || withdrawalInvoiceError !== null) return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) {
      setError(t("wallet.unavailable"));
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      if (!(await openPaymentWallet(setError))) return;
      const invoice = await requestLnurlPayInvoice(resolvedAddress.request, amountMsat, {
        network: configuredLightningNetwork(),
      });
      if (!isWalletScopeActive(walletId)) return;
      const quote = await quoteWithdrawalInvoice(invoice);
      if (!isWalletScopeActive(walletId) || quote === null) return;
      // The mint quote must pay the verified amount, not only the verified invoice text.
      if (amountToNumber(quote.amount) !== amountMsat) throw new LnurlPayError("invoice-mismatch");
      presentMeltQuote(quote, invoice);
    } catch (e) {
      if (isWalletScopeActive(walletId)) setError(lnurlErrorMessage(e, t));
    } finally {
      setIsLoading(false);
    }
  }, [
    amountMsat,
    presentMeltQuote,
    quoteWithdrawalInvoice,
    resolvedAddress,
    t,
    withdrawalInvoiceError,
  ]);

  const onRegenerateInvoice = useCallback(() => {
    void stopActiveMintQuote().finally(() => {
      inflightRef.current = false;
      setBolt11(null);
      setInvoiceExpiresAtSec(undefined);
      setInvoiceStatus("pending");
      setError(null);
      void onCreateInvoice();
    });
  }, [onCreateInvoice, stopActiveMintQuote]);

  /** Receive a scanned, pasted, or typed Cashu token. Returns false on an error. */
  const receiveEcash = useCallback(
    async (text: string, source: "paste" | "scan"): Promise<boolean> => {
      const walletId = activeWalletId(setError);
      if (!walletId) return false;
      setError(null);
      setIsLoading(true);
      try {
        if (!(await openPaymentWallet(setError))) return false;
        const received = await ingressReceiveCashuToken(text.trim(), source);
        useActivityLogStore.getState().addActivity({
          walletId,
          type: "deposit",
          baseAsset: received.baseAsset,
          amountSubunits: received.amountSubunits,
          status: "completed",
        });
        if (!isWalletScopeActive(walletId)) return false;
        toastNewMintIfAdded(received, t);
        setSuccessAmountMsat(received.amountSubunits);
        setSuccessBaseAsset(received.baseAsset);
        setCurrentView("success");
        return true;
      } catch (e) {
        if (isWalletScopeActive(walletId)) setError(walletOperationIssue(e, t));
        return false;
      } finally {
        setIsLoading(false);
      }
    },
    [t],
  );

  const openCashuRequest = useCallback(
    async (text: string) => {
      if (sendInflightRef.current) return false;
      setError(null);
      setAmountString("");
      try {
        const walletId = activeWalletId();
        if (
          !walletId ||
          !isWalletScopeActive(walletId) ||
          !storeMints.some((m) => m.url === selectedMintId)
        ) {
          setError(t("wallet.unavailable"));
          return false;
        }
        if (!(await openPaymentWallet(setError))) return false;
        const review = reviewCashuPaymentRequest({
          encoded: text,
          mintUrl: selectedMintId,
          allowLoopbackRelay: isLocalDevelopmentOrigin(),
        });
        bearerPresentationGenerationRef.current++;
        setOutgoingRequest({ ...review, encoded: text, walletId, state: "review" });
        setCurrentView("send-ecash");
        return true;
      } catch (error) {
        setError(
          t(`deposit.cashuRequest.${error instanceof CashuRequestError ? error.code : "invalid"}`),
        );
        return false;
      }
    },
    [storeMints, selectedMintId, t],
  );

  const onReceiveEcashText = useCallback(
    (text: string) => {
      if (/^creq/i.test(text.trim())) void openCashuRequest(text);
      else if (text.trim() !== "") void receiveEcash(text, "paste");
    },
    [receiveEcash, openCashuRequest],
  );

  const onPaste = useCallback(async () => {
    setError(null);
    let text: string;
    try {
      text = await readClipboardText();
    } catch (e) {
      setError(walletOperationIssue(e, t));
      return;
    }
    if (!text) return;
    if (currentView === "send-ecash" || /^creq/i.test(text.trim())) {
      await openCashuRequest(text);
    } else if (currentView === "deposit-ecash") {
      await receiveEcash(text, "paste");
    } else if (currentView === "pay-lightning") {
      setLightningInput(text);
      // Pasted text is complete. Its problem shows next to the field, and nothing is asked.
      setDestinationEntered(true);
      const checked = checkLightningDestination(text, configuredLightningNetwork());
      if (!checked.ok) return;
      const walletId = activeWalletId();
      if (walletId === null || !isWalletScopeActive(walletId)) {
        setError(t("wallet.unavailable"));
        return;
      }
      await openLightningPayment(checked.destination, walletId);
    }
  }, [currentView, openLightningPayment, receiveEcash, openCashuRequest, t]);

  const onSendEcash = useCallback(async () => {
    const paymentAmount = outgoingRequest?.amountMsat ?? amountMsat;
    if (
      paymentAmount <= 0 ||
      sendInflightRef.current ||
      (outgoingRequest && outgoingRequest.state !== "review")
    )
      return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) {
      setError(t("wallet.unavailable"));
      return;
    }
    sendInflightRef.current = true;
    setIsLoading(true);
    setError(null);
    try {
      if (!(await openPaymentWallet(setError))) return;
      const withdraw = async ({ amountMsat, mintUrl }: { amountMsat: number; mintUrl: string }) => {
        const transfer = await executeBrowserBearerWithdrawal({ amountMsat, mintUrl });
        if (transfer.token === null) throw new Error("Withdrawal token was not durably admitted");
        recordBearerWithdrawalActivity(walletId, transfer);
        return {
          transfer,
          encoded: transfer.token.encodedToken,
          keysetIds: transfer.token.proofs.map((p) => p.id),
        };
      };
      const payment = { mintUrl: selectedMintId, amountMsat: paymentAmount };
      if (outgoingRequest) {
        if (
          outgoingRequest.walletId !== walletId ||
          outgoingRequest.mintUrl !== selectedMintId ||
          !useWalletStore.getState().mints.some((m) => m.url === selectedMintId)
        ) {
          setError(t("wallet.unavailable"));
          return;
        }
        await deliverRequest({ ...payment, encoded: outgoingRequest.encoded }, withdraw);
        if (isWalletScopeActive(walletId))
          setOutgoingRequest({ ...outgoingRequest, state: "published" });
        return;
      }
      const { transfer, encoded } = await withdraw(payment);
      if (!isWalletScopeActive(walletId)) return;
      // A resume started by a mint change during the send must not replace
      // the token that this send shows.
      bearerPresentationGenerationRef.current += 1;
      setBearerWithdrawal(transfer);
      setEcashToken(encoded);
      setCurrentView("token-display");
    } catch (e) {
      if (!isWalletScopeActive(walletId)) return;
      if (e instanceof CashuRequestError) {
        if (outgoingRequest && (e.code === "pending" || e.code === "send"))
          setOutgoingRequest({ ...outgoingRequest, state: "pending" });
        setError(t(`deposit.cashuRequest.${e.code}`));
        return;
      }
      // An earlier token can come from another tab or an interrupted send.
      // Resume it so that Show token and Reclaim reach it.
      if (e instanceof WalletUserError && e.messageKey === "wallet.previousTokenPending") {
        if (outgoingRequest) {
          setOutgoingRequest(null);
          setAmountString("");
        }
        presentRetainedBearerToken(selectedMintId);
      }
      setError(walletOperationIssue(e, t));
    } finally {
      sendInflightRef.current = false;
      setIsLoading(false);
    }
  }, [amountMsat, outgoingRequest, presentRetainedBearerToken, selectedMintId, t]);

  const onShowPendingToken = useCallback(() => {
    if (bearerWithdrawal === null || !isPresentableBearerToken(bearerWithdrawal)) return;
    setEcashToken(bearerWithdrawal.token!.encodedToken);
    setCurrentView("token-display");
  }, [bearerWithdrawal]);

  const onAcknowledgeEcashHandoff = useCallback(() => {
    if (bearerWithdrawal?.token == null || currentView !== "token-display") return;
    if (
      bearerWithdrawal.walletScopeId !==
      browserWalletScopeIdFromMnemonic(useWalletStore.getState().mnemonic)
    )
      return;
    setSuccessAmountMsat(
      cashuAmountToMarketSubunits(
        amountToNumber(bearerWithdrawal.requestedAmount),
        bearerWithdrawal.unit,
      ),
    );
    setSuccessBaseAsset("sat");
    setCurrentView("success");
  }, [bearerWithdrawal, currentView]);

  const onReclaimEcash = useCallback(async () => {
    if (bearerWithdrawal === null) return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) {
      setError(t("wallet.unavailable"));
      return;
    }
    setEcashToken(null);
    setCurrentView("send-ecash");
    setIsLoading(true);
    try {
      if (!(await openPaymentWallet(setError))) return;
      const classified = await reclaimBrowserBearerWithdrawal({ transfer: bearerWithdrawal });
      recordBearerWithdrawalActivity(walletId, classified);
      if (!isWalletScopeActive(walletId)) return;
      setBearerWithdrawal(classified);
      switch (classified.deliveryState) {
        case "bearer-spent":
          setEcashToken(null);
          setError(t("deposit.reclaimSpent"));
          setCurrentView("send-ecash");
          return;
        case "bearer-partial":
          setEcashToken(null);
          setError(t("deposit.reclaimOriginalHidden"));
          setCurrentView("send-ecash");
          return;
        case "delivery-pending":
          setError(t("deposit.reclaimUncertain"));
          return;
        case "reclaim-prepared": {
          const disclosure = browserBearerReclaimFeeDisclosure(classified);
          setError(
            disclosure === null
              ? t("deposit.reclaimPrepared")
              : t("deposit.reclaimFeeDisclosure", disclosure),
          );
          return;
        }
        case "reclaimed":
          setEcashToken(null);
          setCurrentView("send-ecash");
          return;
        default:
          setError(t("deposit.reclaimUnavailable"));
      }
    } catch (reason) {
      if (!isWalletScopeActive(walletId)) return;
      const persisted = await resumeBrowserBearerWithdrawal(bearerWithdrawal.mintUrl).catch(
        () => null,
      );
      if (!isWalletScopeActive(walletId)) return;
      if (persisted?.transferId === bearerWithdrawal.transferId) {
        setBearerWithdrawal(persisted);
        if (persisted.deliveryState !== "delivery-pending") setEcashToken(null);
      }
      setError(walletOperationIssue(reason, t));
    } finally {
      setIsLoading(false);
    }
  }, [bearerWithdrawal, t]);

  // Typed text is read only on Continue. A quote per keystroke would show
  // mint errors for an incomplete invoice.
  const onLightningInputChange = useCallback((value: string) => {
    setLightningInput(value);
    // Text that the user is typing can be incomplete. Leaving the field, paste, scan, or
    // Continue shows its error again.
    setDestinationEntered(false);
    setError(null);
  }, []);

  const onLightningInputBlur = useCallback(() => {
    if (lightningInput.trim() !== "") setDestinationEntered(true);
  }, [lightningInput]);

  const onConfirmMelt = useCallback(async () => {
    if (!meltQuote || meltPending) return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) {
      setError(t("wallet.unavailable"));
      return;
    }
    setMeltIsPaying(true);
    setError(null);
    setLightningFailedMsat(null);
    try {
      if (!(await openPaymentWallet(setError))) return;
      const melt = await meltProofs(meltQuote, selectedMintId, {
        onPending: () => {
          if (isWalletScopeActive(walletId)) setMeltPending(true);
        },
      });

      if (!melt.paid) {
        if (isWalletScopeActive(walletId)) {
          setMeltPending(false);
          setError(t(MELT_UNPAID_KEYS[melt.unpaidReason]));
          if (melt.unpaidReason === "payment-failed") {
            setLightningFailedMsat(amountToNumber(meltQuote.amount));
          }
        }
        return;
      }

      // The durable melt records the withdrawal activity once, also after recovery.
      const amountMsat = amountToNumber(meltQuote.amount);
      if (!isWalletScopeActive(walletId)) return;
      setSuccessAmountMsat(amountMsat);
      setSuccessBaseAsset("sat");
      setCurrentView("success");
    } catch (e) {
      if (!isWalletScopeActive(walletId)) return;
      // The payment was sent without a final mint answer. Recovery keeps the
      // funds reserved until the mint reports the quote paid or unpaid.
      if (e instanceof DurableWalletMeltUnsettledError) setMeltPending(true);
      else setError(walletOperationWait(e) ?? withdrawalErrorMessage(e, t));
    } finally {
      setMeltIsPaying(false);
    }
  }, [meltPending, meltQuote, selectedMintId, t]);

  const onScan = useCallback(() => {
    scanReturnViewRef.current = currentView;
    setCurrentView("scanner");
  }, [currentView]);

  const onScanResult = useCallback(
    async (data: string) => {
      setError(null);
      const trimmed = data.trim();
      const returnToScanSource = () => setCurrentView(scanReturnViewRef.current);
      if (trimmed.toLowerCase().startsWith("cashu")) {
        if (!(await receiveEcash(trimmed, "scan"))) returnToScanSource();
        return;
      }
      if (trimmed.toLowerCase().startsWith("creq")) {
        if (!(await openCashuRequest(trimmed))) returnToScanSource();
        return;
      }
      const checked = checkLightningDestination(trimmed, configuredLightningNetwork());
      if (!checked.ok && checked.problem === "unrecognized") {
        setError(t("deposit.unrecognizedQr"));
        returnToScanSource();
        return;
      }
      if (!checked.ok) {
        setLightningInput(trimmed);
        setDestinationEntered(true);
        // The Lightning form shows the problem next to its field. Another view states it above.
        const formShowsProblem = scanReturnViewRef.current === "pay-lightning";
        if (!formShowsProblem) setError(t(DESTINATION_PROBLEMS[checked.problem].key));
        returnToScanSource();
        return;
      }
      const walletId = activeWalletId();
      if (walletId === null || !isWalletScopeActive(walletId)) {
        setError(t("wallet.unavailable"));
        returnToScanSource();
        return;
      }
      setLightningInput(trimmed);
      // The scanner shows its loading state until the next step opens.
      if (
        !(await openLightningPayment(checked.destination, walletId)) &&
        isWalletScopeActive(walletId)
      ) {
        returnToScanSource();
      }
    },
    [openLightningPayment, receiveEcash, openCashuRequest, t],
  );

  const onRequest = useCallback(async () => {
    if (!paymentWalletReady(setError) || !(await openPaymentWallet(setError))) return;
    setError(null);

    try {
      const paymentRequest = userCreatePaymentRequest(selectedMintId);

      setPaymentRequestEncoded(paymentRequest.encoded);
      setPaymentRequestStatus("waiting");
      setCurrentView("payment-request-display");
      // Hand receive-detection off to the continuous listener. The
      // useEffect above flips status to 'received' when the global inbox
      // gets an entry keyed by this id.
      setPendingRequestId(paymentRequest.id);
    } catch (e) {
      setError(walletOperationIssue(e, t));
    }
  }, [selectedMintId, t]);

  const onBack = useCallback(() => {
    if (currentView === "scanner") {
      setCurrentView(scanReturnViewRef.current);
    } else if (currentView === "payment-request-display") {
      setPendingRequestId(null);
      setCurrentView("deposit-ecash");
    } else if (currentView === "pay-lightning-amount") {
      setResolvedAddress(null);
      setCurrentView("pay-lightning");
    } else {
      setCurrentView("chooser");
    }
    setError(null);
  }, [currentView]);

  const onUseOnchain =
    currentView === "melt-confirm" &&
    lightningFailedMsat !== null &&
    onchainWithdrawal !== null &&
    onchainWithdrawal.accepts(lightningFailedMsat)
      ? () => {
          onchainWithdrawal.startWithAmount(lightningFailedMsat);
          setLightningFailedMsat(null);
          setError(null);
          setCurrentView("pay-lightning");
        }
      : null;

  const onClose = useCallback(() => {
    setPendingRequestId(null);
    void stopActiveMintQuote().finally(onDismiss);
  }, [onDismiss, stopActiveMintQuote]);

  return {
    mode,
    currentView,
    mints: mintsWithBalance,
    selectedMintId,
    amountSats,
    amountLabel,
    depositAmountError,
    onchainDeposit,
    lightningInput,
    lightningDestinationError,
    lightningAddress,
    withdrawalInvoiceError,
    onchainWithdrawal,
    onUseOnchain,
    isLoading,
    walletWait: typeof issue === "object" ? issue : null,
    error: error ?? (invoiceCheckFailing ? t("deposit.invoiceStatusRetrying") : null),
    bolt11,
    invoiceStatus,
    invoiceExpiresAtSec,
    ecashToken,
    bearerWithdrawal,
    meltQuote,
    meltInvoice,
    meltIsPaying,
    meltPending,
    requestPayment: outgoingRequest
      ? {
          mintUrl: outgoingRequest.mintUrl,
          amountMsat: outgoingRequest.amountMsat ?? amountMsat,
          fixed: outgoingRequest.amountMsat !== null,
          published: outgoingRequest.state === "published",
          pending: outgoingRequest.state === "pending",
        }
      : null,
    paymentRequestEncoded,
    paymentRequestStatus,
    successAmountMsat,
    successBaseAsset,
    onSelectMethod,
    onNumpadPress,
    onMintChange,
    onCreateInvoice,
    onRegenerateInvoice,
    onSendEcash,
    onReclaimEcash,
    onAcknowledgeEcashHandoff,
    onShowPendingToken,
    onPaste,
    onReceiveEcashText,
    onScan,
    onRequest,
    onScanQR: onScan,
    onScanResult,
    onLightningInputChange,
    onLightningInputBlur,
    onContinueLightning,
    onRequestAddressInvoice,
    onConfirmMelt,
    onBack,
    onClose,
  };
}

/** Preserve the wallet's localized refusal and recovery messages. Suppress raw adapter errors. */
async function deliverRequest(
  input: { encoded: string; amountMsat: number; mintUrl: string },
  withdraw: (payment: {
    amountMsat: number;
    mintUrl: string;
  }) => Promise<{ encoded: string; keysetIds: string[] }>,
) {
  let walletError: unknown;
  const request = { ...input, allowLoopbackRelay: isLocalDevelopmentOrigin() };
  try {
    await payCashuPaymentRequest(request, async (payment) => {
      try {
        const { encoded, keysetIds } = await withdraw(payment);
        return { token: encoded, keysetIds };
      } catch (error) {
        walletError = error;
        throw error;
      }
    });
  } catch (error) {
    if (walletError instanceof WalletUserError || walletOperationWait(walletError))
      throw walletError;
    throw error;
  }
}

function parseDisplayAmountMsat(value: string): number {
  if (value === "") return 0;
  try {
    return parseSatsToMsat(value);
  } catch {
    // Keep action buttons disabled while the user has entered an incomplete
    // decimal such as "1.". The shared parser remains authoritative at send.
    return 0;
  }
}

/**
 * A problem that more typed text cannot fix shows at once. Other text can be
 * incomplete while typed, so its problem shows after the user leaves the field.
 */
const DESTINATION_PROBLEMS: Readonly<
  Record<LightningDestinationProblem, { readonly key: string; readonly whileTyping: boolean }>
> = {
  "wrong-network": { key: "deposit.lightningInvoiceWrongNetwork", whileTyping: true },
  "on-chain": { key: "deposit.onchainNotSupported", whileTyping: false },
  "invalid-invoice": { key: "deposit.lightningInvoiceInvalid", whileTyping: false },
  "invalid-address": { key: "deposit.lnurlInvalidAddress", whileTyping: false },
  unrecognized: { key: "deposit.unrecognizedPaymentInput", whileTyping: false },
};

/** The msat amount of a checked invoice, or null for another destination or no readable amount. */
function destinationInvoiceAmountMsat(check: LightningDestinationCheck | null): number | null {
  if (check === null || !check.ok) return null;
  switch (check.destination.kind) {
    case "bolt11":
      return readInvoiceAmountMsat(check.destination.invoice);
    case "lnurl-pay":
      return null;
    default:
      return assertNever(check.destination);
  }
}

/** The msat amount of a normalized BOLT11 invoice, or null when it has no readable amount. */
function readInvoiceAmountMsat(invoice: string): number | null {
  try {
    return bolt11InvoiceAmountMsat(invoice);
  } catch {
    // The mint validates the invoice when it quotes the payment.
    return null;
  }
}

/** True when every proof of the retained bearer token is still unspent. */
/**
 * A token can be shown again while it is complete. A token that no NUT-07
 * check has narrowed yet is the same token that Send showed first.
 */
function isPresentableBearerToken(transfer: DurableOutgoingCashuTransfer): boolean {
  if (transfer.deliveryState !== "delivery-pending" || transfer.token === null) return false;
  return transfer.token.unspentProofs === null || isCompleteBearerToken(transfer);
}

function isCompleteBearerToken(transfer: DurableOutgoingCashuTransfer): boolean {
  const token = transfer.token;
  return (
    token !== null &&
    token.unspentProofs !== null &&
    token.unspentProofs.length === token.proofs.length
  );
}

function addressAccepts(request: LnurlPayRequest, amountMsat: number): boolean {
  return amountMsat >= request.minSendableMsat && amountMsat <= request.maxSendableMsat;
}

function formatMsatAsSats(amountMsat: number): string {
  return (amountMsat / 1_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
}

function lnurlErrorMessage(error: unknown, t: (key: string) => string): string {
  if (!(error instanceof LnurlPayError)) return withdrawalErrorMessage(error, t);
  switch (error.code) {
    case "invalid-address":
      return t("deposit.lnurlInvalidAddress");
    case "unreachable":
      return t("deposit.lnurlUnreachable");
    case "invalid-response":
    case "amount-out-of-range":
      return t("deposit.lnurlInvalidResponse");
    case "invoice-mismatch":
      return t("deposit.lnurlInvoiceMismatch");
    default:
      return assertNever(error.code);
  }
}
