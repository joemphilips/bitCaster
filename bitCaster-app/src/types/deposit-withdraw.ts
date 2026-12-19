import type { ReactNode } from "react";
import type { OnchainDepositView } from "@/hooks/useOnchainDeposit";
import type { OnchainWithdrawalView } from "@/hooks/useOnchainWithdrawal";

// =============================================================================
// Deposit / Withdraw Types
// =============================================================================

export type DepositWithdrawMode = "deposit" | "withdraw";

export type MethodType = "ecash" | "lightning" | "onchain";

/**
 * Current view within the deposit/withdraw flow.
 * - 'chooser'           — bottom sheet with Ecash / Lightning options
 * - 'deposit-ecash'     — Deposit Ecash actions (Paste, Scan, Request)
 * - 'deposit-lightning'  — Deposit Lightning amount entry + CREATE INVOICE
 * - 'send-ecash'        — Send Ecash amount entry + SEND
 * - 'pay-lightning'     — Pay Lightning invoice/address entry
 * - 'pay-lightning-amount' — amount entry for a Lightning address or LNURL
 */
export type DepositWithdrawView =
  | "chooser"
  | "deposit-ecash"
  | "deposit-lightning"
  | "send-ecash"
  | "pay-lightning"
  | "pay-lightning-amount";

// =============================================================================
// Mint Types
// =============================================================================

export interface MintInfo {
  id: string;
  name: string;
  url: string;
  balanceMsat: number;
}

// =============================================================================
// Component Props
// =============================================================================

export interface DepositWithdrawProps {
  /** Whether this was opened from Deposit or Withdraw button */
  mode: DepositWithdrawMode;

  /** Current view in the flow */
  currentView: DepositWithdrawView;

  /** Status shown in normal flow above the active entry controls. */
  statusMessage?: ReactNode;

  /** Available mints to select from */
  mints: MintInfo[];

  /** Currently selected mint ID */
  selectedMintId: string;

  /** Current amount entered (in sats) */
  amountSats: number;
  amountLabel?: string;
  /** Error for a deposit amount outside the mint limits (deposit lightning). */
  depositAmountError?: string | null;
  /** The on-chain deposit method of the selected mint. Null when the mint has none. */
  onchainDeposit?: OnchainDepositView | null;

  /** Lightning address or invoice text entered by user */
  lightningInput: string;
  /** Error for a Lightning destination that cannot be paid (pay lightning). */
  lightningDestinationError?: string | null;
  /** Lightning address or LNURL of the amount step. */
  lightningAddress?: string | null;
  /** Error for an invoice or address amount outside a limit (pay lightning). */
  withdrawalInvoiceError?: string | null;
  /** The on-chain withdrawal method of the selected mint. Null when the mint has none. */
  onchainWithdrawal?: OnchainWithdrawalView | null;
  /** True while an address or quote request runs. */
  isLoading?: boolean;

  /** Called when user selects a method (ecash or lightning) from the chooser */
  onSelectMethod?: (method: MethodType) => void;

  /** Called when user taps a numpad key */
  onNumpadPress?: (key: string) => void;

  /** Called when user changes the selected mint */
  onMintChange?: (mintId: string) => void;

  /** Called when user taps "CREATE INVOICE" (deposit lightning) */
  onCreateInvoice?: () => void;

  requestPayment?: {
    mintUrl: string;
    amountMsat: number;
    fixed: boolean;
    published: boolean;
    pending?: boolean;
  } | null;
  /** Called when user taps "SEND" (send ecash) */
  onSendEcash?: () => void;
  /** Resume an explicit persisted bearer-token reclaim. */
  onReclaimEcash?: () => void;
  hasPendingBearerReclaim?: boolean;
  /** Amount of the retained token that the recipient has not redeemed, else null. */
  pendingTokenAmountMsat?: number | null;
  /** Show the retained token again. */
  onShowPendingToken?: () => void;
  /** Receive a token pasted into the field by hand (deposit ecash). */
  onReceiveEcashText?: (text: string) => void;

  /** Called when user taps "Paste" (deposit ecash or pay lightning) */
  onPaste?: () => void;

  /** Called when user taps "Scan" (deposit ecash) */
  onScan?: () => void;

  /** Called when user taps "Request" (deposit ecash) */
  onRequest?: () => void;

  /** Called when user taps "Scan QR Code" (pay lightning) */
  onScanQR?: () => void;

  /** Called when lightning input text changes */
  onLightningInputChange?: (value: string) => void;

  /** Called when the user leaves the Lightning field */
  onLightningInputBlur?: () => void;

  /** Called when user continues with a typed invoice, address, or LNURL */
  onContinueLightning?: () => void;

  /** Called when user confirms the amount for a Lightning address */
  onRequestAddressInvoice?: () => void;

  /** Called when user navigates back within the flow */
  onBack?: () => void;

  /** Called when user closes the entire modal */
  onClose?: () => void;
}
