import type { DepositWithdrawProps } from "@/types/deposit-withdraw";
import { MethodChooser } from "./MethodChooser";
import { DepositEcash } from "./DepositEcash";
import { DepositLightning } from "./DepositLightning";
import { SendEcash } from "./SendEcash";
import { PayLightning } from "./PayLightning";
import { PayLightningAmount } from "./PayLightningAmount";

export function DepositWithdraw(props: DepositWithdrawProps) {
  const { currentView } = props;
  const statusMessage = props.statusMessage;

  switch (currentView) {
    case "chooser":
      return (
        <MethodChooser
          onchain={!!(props.mode === "deposit" ? props.onchainDeposit : props.onchainWithdrawal)}
          mode={props.mode}
          statusMessage={statusMessage}
          onSelectMethod={props.onSelectMethod}
          onClose={props.onClose}
        />
      );

    case "deposit-ecash":
      return (
        <DepositEcash
          mints={props.mints}
          selectedMintId={props.selectedMintId}
          statusMessage={statusMessage}
          onMintChange={props.onMintChange}
          isLoading={props.isLoading ?? false}
          onPaste={props.onPaste}
          onReceiveEcashText={props.onReceiveEcashText}
          onScan={props.onScan}
          onRequest={props.onRequest}
          onBack={props.onBack}
        />
      );

    case "deposit-lightning":
      return (
        <DepositLightning
          mints={props.mints}
          selectedMintId={props.selectedMintId}
          statusMessage={statusMessage}
          amountSats={props.amountSats}
          amountLabel={props.amountLabel}
          amountError={props.depositAmountError ?? null}
          onMintChange={props.onMintChange}
          onNumpadPress={props.onNumpadPress}
          onCreateInvoice={props.onCreateInvoice}
          onClose={props.onClose}
          onchain={props.onchainDeposit ?? null}
        />
      );

    case "send-ecash":
      return (
        <SendEcash
          mints={props.mints}
          selectedMintId={props.selectedMintId}
          statusMessage={statusMessage}
          amountSats={props.amountSats}
          onMintChange={props.onMintChange}
          onNumpadPress={props.onNumpadPress}
          isLoading={props.isLoading ?? false}
          requestPayment={props.requestPayment}
          onScan={props.onScan}
          onPaste={props.onPaste}
          onReceiveEcashText={props.onReceiveEcashText}
          onSendEcash={props.onSendEcash}
          onReclaimEcash={props.onReclaimEcash}
          hasPendingBearerReclaim={props.hasPendingBearerReclaim}
          pendingTokenAmountMsat={props.pendingTokenAmountMsat ?? null}
          onShowPendingToken={props.onShowPendingToken}
          onClose={props.onClose}
        />
      );

    case "pay-lightning":
      return (
        <PayLightning
          mints={props.mints}
          selectedMintId={props.selectedMintId}
          statusMessage={statusMessage}
          lightningInput={props.lightningInput}
          destinationError={props.lightningDestinationError ?? null}
          invoiceError={props.withdrawalInvoiceError ?? null}
          isLoading={props.isLoading ?? false}
          onMintChange={props.onMintChange}
          onLightningInputChange={props.onLightningInputChange}
          onLightningInputBlur={props.onLightningInputBlur}
          onContinueLightning={props.onContinueLightning}
          onPaste={props.onPaste}
          onScanQR={props.onScanQR}
          onClose={props.onClose}
          onchain={props.onchainWithdrawal ?? null}
        />
      );

    case "pay-lightning-amount":
      return (
        <PayLightningAmount
          mints={props.mints}
          selectedMintId={props.selectedMintId}
          statusMessage={statusMessage}
          address={props.lightningAddress ?? ""}
          amountSats={props.amountSats}
          amountLabel={props.amountLabel}
          amountError={props.withdrawalInvoiceError ?? null}
          isLoading={props.isLoading ?? false}
          onMintChange={props.onMintChange}
          onNumpadPress={props.onNumpadPress}
          onContinue={props.onRequestAddressInvoice}
          onBack={props.onBack}
        />
      );

    default:
      return null;
  }
}
