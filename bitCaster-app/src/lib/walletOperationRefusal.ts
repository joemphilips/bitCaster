import { WalletOperationTooLargeError } from "@bitcaster/client-sdk/walletOperationSize";
import i18n from "@/i18n";
import { WalletUserError } from "@/lib/walletOperationError";

const ADVICE_KEYS = {
  /** The user chose the amount for this payment. */
  "smaller-amount": "deposit.tooManyProofsAmount",
  /** The amount is fixed, so only fewer proofs help. */
  "combine-proofs": "deposit.tooManyProofsFixed",
} as const;

export type WalletOperationAdvice = keyof typeof ADVICE_KEYS;

/** Localize the fixed refusals. Every other error stays as it is. */
export function localizedWalletOperationRefusal(
  error: unknown,
  advice: WalletOperationAdvice,
): unknown {
  // The amount fits the balance, but the mint fee does not. cashu-ts gives only text.
  if (error instanceof Error && error.message.startsWith("Not enough funds available"))
    return new WalletUserError("wallet.withdrawalBalanceInsufficient");
  return error instanceof WalletOperationTooLargeError
    ? new WalletOperationTooLargeError(i18n.t(ADVICE_KEYS[advice]))
    : error;
}
