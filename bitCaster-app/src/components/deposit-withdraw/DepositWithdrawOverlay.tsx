import type { ReactNode } from "react";
import type { DepositWithdrawMode } from "@/types/deposit-withdraw";
import { useTranslation } from "react-i18next";
import { useDepositWithdrawState } from "@/pages/useDepositWithdrawState";
import { DepositWithdraw } from "./DepositWithdraw";
import { InvoiceDisplay } from "./InvoiceDisplay";
import { TokenDisplay } from "./TokenDisplay";
import { MeltConfirmation } from "./MeltConfirmation";
import { OnchainMeltConfirmation } from "./OnchainMeltConfirmation";
import { QrScannerView } from "./QrScanner";
import { PaymentRequestDisplay } from "./PaymentRequestDisplay";
import { SuccessView } from "./SuccessView";
import { amountToNumber } from "@bitcaster/client-sdk/proofSelection";
import { formatAmount } from "@/lib/formatAmount";
import { NativeDialog } from "@/components/shared/NativeDialog";

interface DepositWithdrawOverlayProps {
  mode: DepositWithdrawMode;
  onClose: () => void;
}

export function DepositWithdrawOverlay({ mode, onClose }: DepositWithdrawOverlayProps) {
  const { t } = useTranslation();
  const state = useDepositWithdrawState(mode, onClose);
  // A melt request in flight keeps the dialog open.
  const canDismiss =
    (state.currentView !== "melt-confirm" || !state.meltIsPaying) &&
    !(state.requestPayment && state.isLoading) &&
    state.onchainWithdrawal?.paying !== true;
  const dialog = (children: (dismiss: () => void) => ReactNode) => (
    <NativeDialog
      ariaLabel={mode === "deposit" ? t("deposit.title") : t("deposit.withdrawal")}
      canDismiss={canDismiss}
      onDismiss={state.onClose}
    >
      {children}
    </NativeDialog>
  );

  const waitMessage = state.walletWait ? (
    <div
      role="status"
      className="rounded-xl bg-slate-800 px-4 py-2 text-center text-sm text-slate-100"
    >
      {t(state.walletWait.key)}
    </div>
  ) : null;
  const fixedErrorBanner = waitMessage ? (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[80] max-w-sm">{waitMessage}</div>
  ) : state.error ? (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[80] bg-red-900/90 border border-red-700 text-red-200 text-sm px-4 py-2 rounded-xl max-w-sm text-center">
      {state.error}
    </div>
  ) : null;

  const statusMessage = state.error ? (
    <div
      data-testid="deposit-status-message"
      className="rounded-xl border border-red-700 bg-red-900/90 px-4 py-2 text-center text-sm text-red-200"
    >
      {state.error}
    </div>
  ) : null;

  if (state.currentView === "success") {
    return dialog((dismiss) => (
      <SuccessView
        amountMsat={state.successAmountMsat}
        baseAsset={state.successBaseAsset}
        amountLabel={formatAmount(state.successAmountMsat, state.successBaseAsset)}
        onClose={dismiss}
      />
    ));
  }

  if (state.currentView === "scanner") {
    return dialog(() => (
      <>
        {fixedErrorBanner}
        <QrScannerView onDecode={state.onScanResult} onClose={state.onBack} />
      </>
    ));
  }

  const paymentRequestEncoded = state.paymentRequestEncoded;
  if (state.currentView === "payment-request-display" && paymentRequestEncoded) {
    return dialog((dismiss) => (
      <>
        {fixedErrorBanner}
        <PaymentRequestDisplay
          paymentRequestEncoded={paymentRequestEncoded}
          status={state.paymentRequestStatus}
          amountSats={state.amountSats}
          onClose={dismiss}
        />
      </>
    ));
  }

  const bolt11 = state.bolt11;
  if (state.currentView === "invoice-display" && bolt11) {
    return dialog((dismiss) => (
      <>
        {fixedErrorBanner}
        <InvoiceDisplay
          bolt11={bolt11}
          amountSats={state.amountSats}
          amountLabel={state.amountLabel}
          status={state.invoiceStatus}
          expiresAtSec={state.invoiceExpiresAtSec}
          errorMessage={state.error}
          onClose={dismiss}
          onRegenerate={state.onRegenerateInvoice}
        />
      </>
    ));
  }

  const bearerWithdrawal = state.bearerWithdrawal;
  const ecashToken = state.ecashToken;
  const bearerToken = bearerWithdrawal?.token;
  if (state.currentView === "token-display" && ecashToken && bearerWithdrawal && bearerToken) {
    return dialog((dismiss) => (
      <>
        {fixedErrorBanner}
        <TokenDisplay
          token={ecashToken}
          amountSats={Number(bearerWithdrawal.requestedAmount) / 1_000}
          proofCount={bearerToken.proofs.length}
          onClose={dismiss}
          onReclaim={state.onReclaimEcash}
          onAcknowledgeHandoff={state.onAcknowledgeEcashHandoff}
        />
      </>
    ));
  }

  const onchainConfirmation =
    state.currentView === "pay-lightning" ? (state.onchainWithdrawal?.confirmation ?? null) : null;
  if (onchainConfirmation !== null) {
    return dialog((dismiss) => (
      <>
        {fixedErrorBanner}
        <OnchainMeltConfirmation confirmation={onchainConfirmation} onClose={dismiss} />
      </>
    ));
  }

  const meltQuote = state.meltQuote;
  if (state.currentView === "melt-confirm" && meltQuote) {
    return dialog((dismiss) => (
      <>
        {fixedErrorBanner}
        <MeltConfirmation
          amountSats={amountToNumber(meltQuote.amount) / 1_000}
          inputFeeMsat={meltQuote.inputFeeMsat}
          feeSats={amountToNumber(meltQuote.fee_reserve) / 1_000}
          invoice={state.meltInvoice ?? state.lightningInput}
          isPaying={state.meltIsPaying}
          pending={state.meltPending}
          onConfirm={state.onConfirmMelt}
          onClose={dismiss}
          onUseOnchain={state.onUseOnchain ?? undefined}
        />
      </>
    ));
  }

  return dialog((dismiss) => (
    <>
      <DepositWithdraw
        mode={state.mode}
        currentView={state.currentView as Parameters<typeof DepositWithdraw>[0]["currentView"]}
        statusMessage={waitMessage ?? statusMessage}
        mints={state.mints}
        selectedMintId={state.selectedMintId}
        amountSats={state.amountSats}
        amountLabel={state.amountLabel}
        depositAmountError={state.depositAmountError}
        onchainDeposit={state.onchainDeposit}
        lightningInput={state.lightningInput}
        lightningDestinationError={state.lightningDestinationError}
        lightningAddress={state.lightningAddress}
        withdrawalInvoiceError={state.withdrawalInvoiceError}
        onchainWithdrawal={state.onchainWithdrawal}
        isLoading={state.isLoading}
        onSelectMethod={state.onSelectMethod}
        onNumpadPress={state.onNumpadPress}
        onMintChange={state.onMintChange}
        onCreateInvoice={state.onCreateInvoice}
        requestPayment={state.requestPayment}
        onSendEcash={state.onSendEcash}
        onReclaimEcash={state.onReclaimEcash}
        hasPendingBearerReclaim={
          state.bearerWithdrawal?.deliveryState === "delivery-pending" ||
          state.bearerWithdrawal?.deliveryState === "bearer-partial" ||
          state.bearerWithdrawal?.deliveryState === "reclaim-prepared"
        }
        pendingTokenAmountMsat={
          state.bearerWithdrawal?.deliveryState === "delivery-pending"
            ? Number(state.bearerWithdrawal.requestedAmount)
            : null
        }
        onShowPendingToken={state.onShowPendingToken}
        onPaste={state.onPaste}
        onReceiveEcashText={state.onReceiveEcashText}
        onScan={state.onScan}
        onRequest={state.onRequest}
        onScanQR={state.onScanQR}
        onLightningInputChange={state.onLightningInputChange}
        onLightningInputBlur={state.onLightningInputBlur}
        onContinueLightning={state.onContinueLightning}
        onRequestAddressInvoice={state.onRequestAddressInvoice}
        onBack={state.onBack}
        onClose={dismiss}
      />
    </>
  ));
}
