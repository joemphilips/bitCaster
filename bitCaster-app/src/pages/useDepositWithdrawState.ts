import { useState, useCallback, useRef, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { isMintUnavailableError, walletOperationErrorMessage } from "@/lib/walletOperationError";
import type {
  DepositWithdrawMode,
  DepositWithdrawView,
  MethodType,
  MintInfo,
} from "@/types/deposit-withdraw";
import type { MeltQuoteResponse } from "@cashu/cashu-ts";
import { useWalletStore } from "@/stores/wallet";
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
import {
  DurableWalletMeltUnsettledError,
  type DurableWalletMeltUnpaidReason,
} from "@bitcaster/client-sdk/durableWalletMelt";
import {
  LnurlPayError,
  parseLnurlPayTarget,
  requestLnurlPayInvoice,
  resolveLnurlPay,
  type LnurlPayRequest,
  type LnurlPayTarget,
} from "@bitcaster/client-sdk/lnurlPay";
import { useMintPaymentAmountLimit } from "@/hooks/useMintPaymentAmountLimit";
import { assertNever } from "@/lib/enumDiscipline";

export type ExtendedView =
  | DepositWithdrawView
  | "invoice-display"
  | "token-display"
  | "melt-confirm"
  | "scanner"
  | "payment-request-display"
  | "success";

const MELT_UNPAID_KEYS = {
  "mint-limit": "mintLimits.withdrawal.limitReached",
  "payment-failed": "deposit.meltFailed",
} as const satisfies Record<DurableWalletMeltUnpaidReason, string>;

// The production mint pays mainnet invoices. A Lightning address service
// must return an invoice for this network.
const LIGHTNING_ADDRESS_NETWORK = "bitcoin" as const;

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
  lightningInput: string;
  /** The Lightning address or LNURL of the input or of the amount step, else null. */
  lightningAddress: string | null;
  /** Error next to the invoice or address amount when it is outside a limit. */
  withdrawalInvoiceError: string | null;
  isLoading: boolean;
  error: string | null;

  // Result state
  bolt11: string | null;
  invoiceStatus: InvoiceStatus;
  /** Bolt11 expiry as unix-seconds. Drives the live countdown in the UI. */
  invoiceExpiresAtSec: number | undefined;
  ecashToken: string | null;
  bearerWithdrawal: DurableOutgoingCashuTransfer | null;
  meltQuote: MeltQuoteResponse | null;
  meltIsPaying: boolean;
  /** The mint has not confirmed the payment result. The funds stay reserved. */
  meltPending: boolean;

  // Payment request state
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
  onPaste: () => void;
  onScan: () => void;
  onRequest: () => void;
  onScanQR: () => void;
  onScanResult: (data: string) => void;
  onLightningInputChange: (value: string) => void;
  /** Read the typed Lightning address and open its amount step. */
  onContinueAddress: () => void;
  /** Request, verify, and quote the address invoice for the entered amount. */
  onRequestAddressInvoice: () => void;
  onConfirmMelt: () => void;
  onBack: () => void;
  onClose: () => void;
}

function activeWalletId(): string | null {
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
function toastNewMintIfAdded(result: IngressReceiveCashuTokenResult): void {
  if (!result.added) return;
  useToastStore.getState().addToast({
    message: `Added new mint: ${safeHostname(result.mintUrl)}`,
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
    balanceSats: balancesByMint[m.url] ?? 0,
  }));

  const [currentView, setCurrentView] = useState<ExtendedView>("chooser");
  const [selectedMintId, setSelectedMintId] = useState(activeMintUrl);
  const [amountString, setAmountString] = useState("");
  const [lightningInput, setLightningInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Result state
  const [bolt11, setBolt11] = useState<string | null>(null);
  const [invoiceStatus, setInvoiceStatus] = useState<InvoiceStatus>("pending");
  const [invoiceExpiresAtSec, setInvoiceExpiresAtSec] = useState<number | undefined>();
  const [ecashToken, setEcashToken] = useState<string | null>(null);
  const [bearerWithdrawal, setBearerWithdrawal] = useState<DurableOutgoingCashuTransfer | null>(
    null,
  );
  const [meltQuote, setMeltQuote] = useState<MeltQuoteResponse | null>(null);
  const [meltInvoice, setMeltInvoice] = useState<string | null>(null);
  const [meltIsPaying, setMeltIsPaying] = useState(false);
  const [meltPending, setMeltPending] = useState(false);
  const [resolvedAddress, setResolvedAddress] = useState<ResolvedLightningAddress | null>(null);

  // Payment request state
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
  const depositLimit = useMintPaymentAmountLimit({
    mintUrl: mode === "deposit" && selectedMintId ? selectedMintId : null,
    direction: "deposit",
    unit: defaultCollateralUnit("sat"),
    amountMsat: amountMsat > 0 ? amountMsat : null,
  });
  const onAddressAmountStep = currentView === "pay-lightning-amount" && resolvedAddress !== null;
  const withdrawalLimit = useMintPaymentAmountLimit({
    mintUrl: mode === "withdraw" && selectedMintId ? selectedMintId : null,
    direction: "withdrawal",
    unit: "msat",
    amountMsat: onAddressAmountStep
      ? amountMsat > 0
        ? amountMsat
        : null
      : lightningInvoiceAmountMsat(lightningInput),
  });
  const addressAmountError =
    onAddressAmountStep && amountMsat > 0 && !addressAccepts(resolvedAddress.request, amountMsat)
      ? t("deposit.lnurlAmountRange", {
          min: formatMsatAsSats(resolvedAddress.request.minSendableMsat),
          max: formatMsatAsSats(resolvedAddress.request.maxSendableMsat),
        })
      : null;
  const withdrawalInvoiceError = addressAmountError ?? withdrawalLimit.error;
  const lightningAddress = onAddressAmountStep
    ? resolvedAddress.target.display
    : lightningAddressOf(lightningInput);
  const rejectsWithdrawalAmount = withdrawalLimit.rejects;
  const recordWithdrawalRefusal = withdrawalLimit.recordMintRefusal;
  const recordDepositRefusal = depositLimit.recordMintRefusal;
  const depositAmountError = depositLimit.error;

  const onSelectMethod = useCallback(
    (method: MethodType) => {
      if (mode === "deposit") {
        setCurrentView(method === "ecash" ? "deposit-ecash" : "deposit-lightning");
      } else {
        setCurrentView(method === "ecash" ? "send-ecash" : "pay-lightning");
        if (method === "ecash") {
          const presentationGeneration = ++bearerPresentationGenerationRef.current;
          const requestedMintId = selectedMintId;
          const walletId = activeWalletId();
          if (walletId === null || !isWalletScopeActive(walletId)) return;
          void resumeBrowserBearerWithdrawal(selectedMintId)
            .then(async (transfer) => {
              if (
                presentationGeneration !== bearerPresentationGenerationRef.current ||
                !isWalletScopeActive(walletId) ||
                transfer?.mintUrl !== requestedMintId
              ) {
                return;
              }
              if (transfer?.token === null || transfer === null) return;
              if (transfer.deliveryState === "reclaim-prepared") {
                setBearerWithdrawal(transfer);
                setEcashToken(null);
                const disclosure = browserBearerReclaimFeeDisclosure(transfer);
                setError(
                  disclosure === null
                    ? t("deposit.reclaimPrepared")
                    : t("deposit.reclaimFeeDisclosure", disclosure),
                );
                return;
              }
              const classified = await classifyBrowserBearerWithdrawal({ transfer });
              if (
                presentationGeneration !== bearerPresentationGenerationRef.current ||
                !isWalletScopeActive(walletId)
              ) {
                return;
              }
              setBearerWithdrawal(classified);
              switch (classified.deliveryState) {
                case "delivery-pending":
                  const token = classified.token;
                  if (
                    token === null ||
                    token.unspentProofs === null ||
                    token.unspentProofs.length !== token.proofs.length
                  ) {
                    setEcashToken(null);
                    setError(t("deposit.reclaimOriginalHidden"));
                    return;
                  }
                  setEcashToken(token.encodedToken);
                  setAmountString(String(Number(classified.requestedAmount) / 1_000));
                  setCurrentView("token-display");
                  return;
                case "bearer-partial":
                  setEcashToken(null);
                  setError(t("deposit.reclaimOriginalHidden"));
                  return;
                default:
                  return;
              }
            })
            .catch((reason: Error) => {
              if (
                presentationGeneration === bearerPresentationGenerationRef.current &&
                isWalletScopeActive(walletId)
              ) {
                setError(reason.message);
              }
            });
        }
      }
    },
    [mode, selectedMintId, t],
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

  const onMintChange = useCallback((mintId: string) => {
    userSelectedMintRef.current = true;
    bearerPresentationGenerationRef.current += 1;
    setSelectedMintId(mintId);
  }, []);

  const stopActiveMintQuote = useCallback(async () => {
    mintQuotePresentationGenerationRef.current += 1;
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
          setError("The Lightning invoice expired before payment arrived.");
          void stopActiveMintQuote();
          return;
        case "ERROR":
          if (!isWalletScopeActive(walletId)) return;
          setInvoiceStatus("error");
          setError(r.error?.message ?? "Mint quote recovery failed.");
          return;
        default:
          throw new Error("Unhandled BOLT11 mint quote result");
      }
    },
    [handlePaidInvoice, stopActiveMintQuote],
  );

  const onCreateInvoice = useCallback(async () => {
    if (amountSats <= 0) return;
    if (depositAmountError !== null) return;
    if (inflightRef.current) return;
    inflightRef.current = true;
    setIsLoading(true);
    setError(null);
    setInvoiceStatus("pending");
    const initialWalletId = activeWalletId();
    let operationWalletId = initialWalletId;
    const mintUrl = selectedMintId;
    const baseAsset = "sat" as const;
    const presentationGeneration = mintQuotePresentationGenerationRef.current;
    try {
      const quoteAmount = parseSatsToMsat(amountString);
      await useWalletStore.getState().ensureImplicitWallet();
      const walletId = activeWalletId();
      if (walletId === null) throw new Error("The active wallet is unavailable.");
      operationWalletId = walletId;
      if (initialWalletId !== null && !isWalletScopeActive(initialWalletId)) {
        inflightRef.current = false;
        return;
      }
      if (!isWalletScopeActive(walletId)) {
        inflightRef.current = false;
        return;
      }
      if (
        mintQuoteDisposedRef.current ||
        presentationGeneration !== mintQuotePresentationGenerationRef.current
      ) {
        return;
      }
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
          onTransientError: (error) => {
            if (
              isWalletScopeActive(walletId) &&
              !mintQuoteDisposedRef.current &&
              mintQuoteRef.current?.quoteRecordId === created.quote.quoteRecordId
            ) {
              setError(error.message);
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
        (operationWalletId === null
          ? activeWalletId() === null
          : isWalletScopeActive(operationWalletId)) &&
        !mintQuoteDisposedRef.current &&
        presentationGeneration === mintQuotePresentationGenerationRef.current
      ) {
        if (isMintAmountOutsideLimitError(e)) {
          // The amount field shows the mint limits read again after this refusal,
          // also when a re-quote started from the invoice view.
          recordDepositRefusal(amountMsat);
          setCurrentView("deposit-lightning");
        } else {
          setInvoiceStatus("error");
          setError(walletOperationErrorMessage(e, t));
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
    async (invoice: string): Promise<MeltQuoteResponse | null> => {
      const invoiceAmountMsat = lightningInvoiceAmountMsat(invoice);
      if (invoiceAmountMsat !== null && rejectsWithdrawalAmount(invoiceAmountMsat)) return null;
      try {
        return await createMeltQuote(invoice, selectedMintId);
      } catch (error) {
        if (!isMintAmountOutsideLimitError(error)) throw error;
        if (invoiceAmountMsat === null || mode !== "withdraw") {
          throw new Error(t("mintLimits.withdrawal.refused"));
        }
        recordWithdrawalRefusal(invoiceAmountMsat);
        return null;
      }
    },
    [mode, recordWithdrawalRefusal, rejectsWithdrawalAmount, selectedMintId, t],
  );

  const presentMeltQuote = useCallback((quote: MeltQuoteResponse, invoice: string) => {
    setMeltQuote(quote);
    setMeltInvoice(invoice);
    setMeltPending(false);
    setCurrentView("melt-confirm");
  }, []);

  /** Read the pay request of an address or LNURL and open its amount step. */
  const openAddressAmountStep = useCallback(
    async (text: string, walletId: string | null): Promise<void> => {
      setIsLoading(true);
      setError(null);
      try {
        const target = parseLnurlPayTarget(text);
        if (target === null) return;
        const request = await resolveLnurlPay(target);
        if (walletId !== null && !isWalletScopeActive(walletId)) return;
        setResolvedAddress({ target, request });
        // A service with one allowed amount fixes the amount.
        setAmountString(
          request.minSendableMsat === request.maxSendableMsat
            ? String(request.minSendableMsat / 1_000)
            : "",
        );
        setCurrentView("pay-lightning-amount");
      } catch (e) {
        if (walletId === null || isWalletScopeActive(walletId)) setError(lnurlErrorMessage(e, t));
      } finally {
        setIsLoading(false);
      }
    },
    [t],
  );

  const onContinueAddress = useCallback(() => {
    const walletId = activeWalletId();
    if (walletId !== null && !isWalletScopeActive(walletId)) return;
    void openAddressAmountStep(lightningInput, walletId);
  }, [lightningInput, openAddressAmountStep]);

  const onRequestAddressInvoice = useCallback(async () => {
    if (resolvedAddress === null || amountMsat <= 0 || withdrawalInvoiceError !== null) return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) return;
    setIsLoading(true);
    setError(null);
    try {
      const invoice = await requestLnurlPayInvoice(resolvedAddress.request, amountMsat, {
        network: LIGHTNING_ADDRESS_NETWORK,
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

  const onPaste = useCallback(async () => {
    const walletId = activeWalletId();
    setError(null);
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      if (walletId !== null && !isWalletScopeActive(walletId)) return;

      // Detect if it's an ecash token or a lightning invoice
      if (currentView === "deposit-ecash") {
        if (walletId === null) throw new Error("The active wallet is unavailable.");
        setIsLoading(true);
        const received = await ingressReceiveCashuToken(text, "paste");
        const receivedBaseAsset = received.baseAsset;
        useActivityLogStore.getState().addActivity({
          walletId,
          type: "deposit",
          baseAsset: receivedBaseAsset,
          amountSubunits: received.amountSubunits,
          status: "completed",
        });
        if (!isWalletScopeActive(walletId)) return;
        toastNewMintIfAdded(received);
        setIsLoading(false);
        setSuccessAmountMsat(received.amountSubunits);
        setSuccessBaseAsset(receivedBaseAsset);
        setCurrentView("success");
      } else if (currentView === "pay-lightning") {
        setLightningInput(text);
        // Auto-create melt quote if it looks like a bolt11 invoice
        if (text.toLowerCase().startsWith("lnbc") || text.toLowerCase().startsWith("lntb")) {
          if (walletId === null) throw new Error("The active wallet is unavailable.");
          setIsLoading(true);
          const quote = await quoteWithdrawalInvoice(text);
          if (!isWalletScopeActive(walletId) || quote === null) return;
          presentMeltQuote(quote, text);
          setIsLoading(false);
        } else {
          await openAddressAmountStep(text, walletId);
        }
      }
    } catch (e) {
      if (walletId === null || isWalletScopeActive(walletId)) {
        setError(
          currentView === "pay-lightning" ? withdrawalErrorMessage(e, t) : (e as Error).message,
        );
      }
      setIsLoading(false);
    } finally {
      setIsLoading(false);
    }
  }, [currentView, openAddressAmountStep, presentMeltQuote, quoteWithdrawalInvoice, t]);

  const onSendEcash = useCallback(async () => {
    if (amountSats <= 0) return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) {
      setError("The active wallet is unavailable.");
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const transfer = await executeBrowserBearerWithdrawal({
        amountMsat: parseSatsToMsat(amountString),
        mintUrl: selectedMintId,
      });
      if (transfer.token === null) throw new Error("Withdrawal token was not durably admitted");
      if (!isWalletScopeActive(walletId)) return;
      setBearerWithdrawal(transfer);
      setEcashToken(transfer.token.encodedToken);
      setCurrentView("token-display");
    } catch (e) {
      if (isWalletScopeActive(walletId)) setError((e as Error).message);
    } finally {
      setIsLoading(false);
    }
  }, [amountSats, amountString, selectedMintId]);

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
    if (walletId === null || !isWalletScopeActive(walletId)) return;
    setEcashToken(null);
    setCurrentView("send-ecash");
    setIsLoading(true);
    try {
      const classified = await reclaimBrowserBearerWithdrawal({ transfer: bearerWithdrawal });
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
      setError((reason as Error).message);
    } finally {
      setIsLoading(false);
    }
  }, [bearerWithdrawal, t]);

  const onLightningInputChange = useCallback(
    async (value: string) => {
      const walletId = activeWalletId();
      if (walletId !== null && !isWalletScopeActive(walletId)) return;
      setLightningInput(value);
      // Auto-create melt quote when a bolt11 invoice is detected
      const trimmed = value.trim().toLowerCase();
      if (trimmed.startsWith("lnbc") || trimmed.startsWith("lntb")) {
        if (walletId === null) {
          setError("The active wallet is unavailable.");
          return;
        }
        setIsLoading(true);
        setError(null);
        try {
          const quote = await quoteWithdrawalInvoice(value.trim());
          if (!isWalletScopeActive(walletId) || quote === null) return;
          presentMeltQuote(quote, value.trim());
        } catch (e) {
          if (isWalletScopeActive(walletId)) setError(withdrawalErrorMessage(e, t));
        } finally {
          setIsLoading(false);
        }
      }
    },
    [presentMeltQuote, quoteWithdrawalInvoice, t],
  );

  const onConfirmMelt = useCallback(async () => {
    if (!meltQuote || meltPending) return;
    const walletId = activeWalletId();
    if (walletId === null || !isWalletScopeActive(walletId)) return;
    setMeltIsPaying(true);
    setError(null);
    try {
      const melt = await meltProofs(meltQuote, selectedMintId, {
        onPending: () => {
          if (isWalletScopeActive(walletId)) setMeltPending(true);
        },
      });

      if (!melt.paid) {
        if (isWalletScopeActive(walletId)) {
          setMeltPending(false);
          setError(t(MELT_UNPAID_KEYS[melt.unpaidReason]));
        }
        return;
      }

      const amountMsat = amountToNumber(meltQuote.amount);
      useActivityLogStore.getState().addActivity({
        walletId,
        type: "withdrawal",
        baseAsset: "sat",
        amountSubunits: amountMsat,
        status: "completed",
        lightningInvoice: meltInvoice ?? lightningInput,
      });
      if (!isWalletScopeActive(walletId)) return;
      setSuccessAmountMsat(amountMsat);
      setSuccessBaseAsset("sat");
      setCurrentView("success");
    } catch (e) {
      if (!isWalletScopeActive(walletId)) return;
      // The payment was sent without a final mint answer. Recovery keeps the
      // funds reserved until the mint reports the quote paid or unpaid.
      if (e instanceof DurableWalletMeltUnsettledError) setMeltPending(true);
      else setError(withdrawalErrorMessage(e, t));
    } finally {
      setMeltIsPaying(false);
    }
  }, [lightningInput, meltInvoice, meltPending, meltQuote, selectedMintId, t]);

  const onScan = useCallback(() => {
    scanReturnViewRef.current = currentView;
    setCurrentView("scanner");
  }, [currentView]);

  const onScanResult = useCallback(
    async (data: string) => {
      setError(null);
      const trimmed = data.trim();

      // Detect cashu token
      if (trimmed.toLowerCase().startsWith("cashu")) {
        const walletId = activeWalletId();
        if (walletId === null || !isWalletScopeActive(walletId)) {
          setError("The active wallet is unavailable.");
          return;
        }
        setIsLoading(true);
        try {
          const received = await ingressReceiveCashuToken(trimmed, "scan");
          const receivedBaseAsset = received.baseAsset;
          useActivityLogStore.getState().addActivity({
            walletId,
            type: "deposit",
            baseAsset: receivedBaseAsset,
            amountSubunits: received.amountSubunits,
            status: "completed",
          });
          if (!isWalletScopeActive(walletId)) return;
          toastNewMintIfAdded(received);
          setSuccessAmountMsat(received.amountSubunits);
          setSuccessBaseAsset(receivedBaseAsset);
          setCurrentView("success");
        } catch (e) {
          if (isWalletScopeActive(walletId)) {
            setError((e as Error).message);
            setCurrentView(scanReturnViewRef.current);
          }
        } finally {
          setIsLoading(false);
        }
        return;
      }

      // Detect bolt11 invoice
      if (trimmed.toLowerCase().startsWith("lnbc") || trimmed.toLowerCase().startsWith("lntb")) {
        const walletId = activeWalletId();
        if (walletId === null || !isWalletScopeActive(walletId)) {
          setError("The active wallet is unavailable.");
          return;
        }
        setIsLoading(true);
        try {
          const quote = await quoteWithdrawalInvoice(trimmed);
          if (!isWalletScopeActive(walletId)) return;
          setLightningInput(trimmed);
          if (quote === null) {
            setCurrentView(scanReturnViewRef.current);
            return;
          }
          presentMeltQuote(quote, trimmed);
        } catch (e) {
          if (isWalletScopeActive(walletId)) {
            setError(withdrawalErrorMessage(e, t));
            setCurrentView(scanReturnViewRef.current);
          }
        } finally {
          setIsLoading(false);
        }
        return;
      }

      // Detect payment request
      if (trimmed.toLowerCase().startsWith("creq")) {
        // TODO: handle paying a scanned payment request
        setError("Paying payment requests from scan is not yet supported");
        setCurrentView(scanReturnViewRef.current);
        return;
      }

      // Detect a Lightning address or LNURL
      if (lightningAddressOf(trimmed) !== null) {
        setLightningInput(trimmed);
        setCurrentView(scanReturnViewRef.current);
        await openAddressAmountStep(trimmed, activeWalletId());
        return;
      }

      // Unknown format
      setError("Unrecognized QR code format");
      setCurrentView(scanReturnViewRef.current);
    },
    [openAddressAmountStep, presentMeltQuote, quoteWithdrawalInvoice, t],
  );

  const onRequest = useCallback(async () => {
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
      setError((e as Error).message);
    }
  }, [selectedMintId]);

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
    lightningInput,
    lightningAddress,
    withdrawalInvoiceError,
    isLoading,
    error,
    bolt11,
    invoiceStatus,
    invoiceExpiresAtSec,
    ecashToken,
    bearerWithdrawal,
    meltQuote,
    meltIsPaying,
    meltPending,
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
    onPaste,
    onScan,
    onRequest,
    onScanQR: onScan,
    onScanResult,
    onLightningInputChange,
    onContinueAddress,
    onRequestAddressInvoice,
    onConfirmMelt,
    onBack,
    onClose,
  };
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

/** The msat amount of a BOLT11 invoice, or null when the text has no readable amount. */
function lightningInvoiceAmountMsat(text: string): number | null {
  const invoice = text.trim();
  if (!/^ln(bc|tb)/i.test(invoice)) return null;
  try {
    return bolt11InvoiceAmountMsat(invoice);
  } catch {
    // The mint validates the invoice when it quotes the payment.
    return null;
  }
}

function addressAccepts(request: LnurlPayRequest, amountMsat: number): boolean {
  return amountMsat >= request.minSendableMsat && amountMsat <= request.maxSendableMsat;
}

function formatMsatAsSats(amountMsat: number): string {
  return (amountMsat / 1_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
}

/** The display text of a Lightning address or LNURL, or null for other text. */
function lightningAddressOf(text: string): string | null {
  try {
    return parseLnurlPayTarget(text)?.display ?? null;
  } catch {
    // An invalid address shows its error when the user continues.
    return text.trim() === "" ? null : text.trim();
  }
}

/** A withdrawal error before the payment is sent. Transport text is not shown. */
function withdrawalErrorMessage(error: unknown, t: (key: string) => string): string {
  return isMintUnavailableError(error)
    ? t("deposit.mintUnavailable")
    : walletOperationErrorMessage(error, t);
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
