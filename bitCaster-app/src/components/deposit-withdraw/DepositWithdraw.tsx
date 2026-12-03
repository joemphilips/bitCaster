import type { DepositWithdrawProps } from "@/types/deposit-withdraw";
import { MethodChooser } from "./MethodChooser";
import { DepositEcash } from "./DepositEcash";
import { DepositLightning } from "./DepositLightning";
import { SendEcash } from "./SendEcash";
import { PayLightning } from "./PayLightning";
import { PayLightningAmount } from "./PayLightningAmount";

export function DepositWithdraw(props: DepositWithdrawProps) {
  const { currentView } = props;
  const depositReminder = props.mode === "deposit" ? props.depositReminder : undefined;
  const statusMessage = props.statusMessage;

  switch (currentView) {
    case "chooser":
      return (
        <MethodChooser
          mode={props.mode}
          depositReminder={depositReminder}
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
          depositReminder={depositReminder}
          statusMessage={statusMessage}
          onMintChange={props.onMintChange}
          onPaste={props.onPaste}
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
          depositReminder={depositReminder}
          statusMessage={statusMessage}
          amountSats={props.amountSats}
          amountLabel={props.amountLabel}
          amountError={props.depositAmountError ?? null}
          onMintChange={props.onMintChange}
          onNumpadPress={props.onNumpadPress}
          onCreateInvoice={props.onCreateInvoice}
          onClose={props.onClose}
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
          onSendEcash={props.onSendEcash}
          onReclaimEcash={props.onReclaimEcash}
          hasPendingBearerReclaim={props.hasPendingBearerReclaim}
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
          invoiceError={props.withdrawalInvoiceError ?? null}
          lightningAddress={props.lightningAddress ?? null}
          isLoading={props.isLoading ?? false}
          onMintChange={props.onMintChange}
          onLightningInputChange={props.onLightningInputChange}
          onContinueAddress={props.onContinueAddress}
          onPaste={props.onPaste}
          onScanQR={props.onScanQR}
          onClose={props.onClose}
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
