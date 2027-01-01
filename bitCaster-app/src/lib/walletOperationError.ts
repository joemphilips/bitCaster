import { HttpResponseError, isMintOperationError, NetworkError } from "@cashu/cashu-ts";
import {
  TokenImportValidationError,
  type TokenImportValidationErrorCode,
} from "@bitcaster/client-sdk/tokenImportValidation";
import { WalletOperationTooLargeError } from "@bitcaster/client-sdk/walletOperationSize";
import { BrowserWalletCounterError } from "@/stores/browser-wallet-counter-db";

/** Every fixed user message that wallet code can raise. */
export type WalletUserMessageKey =
  | "trade.feeConsentRequired"
  | "trade.noteSigningFailed"
  | "wallet.unavailable"
  | "wallet.clipboardDenied"
  | "wallet.withdrawalBalanceInsufficient"
  | "wallet.withdrawalRecoveryUnavailable"
  | "wallet.previousTokenPending"
  | "wallet.previousSendUnfinished"
  | "wallet.usedInAnotherBrowser"
  | "deposit.tooManyProofsAmount"
  | "deposit.tooManyProofsFixed"
  | "deposit.onchainWithdrawal.feeChanged"
  | "mintLimits.withdrawal.refused";

/** A wallet refusal with a fixed, translated user message. */
export class WalletUserError extends Error {
  readonly messageKey: WalletUserMessageKey;
  constructor(messageKey: WalletUserMessageKey) {
    super(messageKey);
    this.name = "WalletUserError";
    this.messageKey = messageKey;
  }
}

/** The payment needs a higher input fee than the user saw. The view shows it and asks again. */
export class WalletInputFeeChangedError extends WalletUserError {
  readonly inputFeeMsat: number;
  constructor(inputFeeMsat: number) {
    super("trade.feeConsentRequired");
    this.inputFeeMsat = inputFeeMsat;
  }
}

/** Cashu NUT error code of a spent proof. */
const MINT_TOKEN_SPENT = 11001;

export type WalletOperationWait =
  | { kind: "contention"; key: "wallet.tabContention" }
  | { kind: "recovery"; key: "wallet.withdrawalRecoveryUnavailable" };

export function walletOperationWait(error: unknown): WalletOperationWait | null {
  if (error instanceof BrowserWalletCounterError && error.code === "recovery_incomplete") {
    return { kind: "recovery", key: "wallet.withdrawalRecoveryUnavailable" };
  }
  if (
    error instanceof Error &&
    error.name === "Error" &&
    error.message === "custody scope is already owned"
  ) {
    return { kind: "contention", key: "wallet.tabContention" };
  }
  return null;
}

/**
 * The translated message of a failed wallet operation. Raw error text names
 * transport or wallet internals, so it is never shown.
 */
export function walletOperationErrorMessage(
  error: unknown,
  translate: (key: string) => string,
): string {
  const issue = walletOperationIssue(error, translate);
  return typeof issue === "string" ? issue : translate(issue.key);
}

export function walletOperationIssue(
  error: unknown,
  translate: (key: string) => string,
): WalletOperationWait | string {
  const wait = walletOperationWait(error);
  if (wait) return wait;
  if (error instanceof WalletUserError) return translate(error.messageKey);
  // An operation with its own advice translates this refusal where it is raised.
  // The save-time check before the first effect keeps the SDK text.
  if (error instanceof WalletOperationTooLargeError) {
    return error.message === new WalletOperationTooLargeError().message
      ? translate("wallet.operationTooLarge")
      : error.message;
  }
  if (error instanceof TokenImportValidationError) {
    return translate(tokenImportMessageKey(error.code));
  }
  if (isMintUnavailableError(error)) return translate("wallet.mintUnavailable");
  if (isMintOperationError(error)) {
    return translate(error.code === MINT_TOKEN_SPENT ? "wallet.tokenSpent" : "wallet.mintRefused");
  }
  console.warn("[wallet] operation failed", error);
  return translate("wallet.operationFailed");
}

function tokenImportMessageKey(code: TokenImportValidationErrorCode): string {
  switch (code) {
    case "invalid_token":
      return "topUp.ecash.errorDecode";
    case "locked_token":
      return "wallet.tokenLocked";
    case "encoded_too_large":
    case "proof_limit_exceeded":
    case "mint_limit_exceeded":
    case "keyset_limit_exceeded":
    case "resolver_response_too_large":
      return "wallet.tokenTooLarge";
    case "unsupported_unit":
    case "unit_mismatch":
    case "source_mismatch":
      return "wallet.tokenUnitUnsupported";
    case "mint_mismatch":
    case "insecure_mint_url":
    case "private_mint_url":
      return "wallet.tokenMintRefused";
    case "invalid_bounds":
    case "stale_keyset_metadata":
    case "keyset_resolution_indeterminate":
    case "unknown_keyset":
    case "ambiguous_keyset":
    case "spoofed_keyset_metadata":
      return "wallet.tokenKeysetUnverified";
    default:
      return assertNeverCode(code);
  }
}

function assertNeverCode(code: never): never {
  throw new Error(`unhandled token import error: ${String(code)}`);
}

/**
 * True when the mint gave no protocol answer: the request failed in transport,
 * timed out, or got a non-protocol HTTP error. Such text names transport
 * internals, so the GUI shows its own copy instead.
 */
export function isMintUnavailableError(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    (error instanceof HttpResponseError && !isMintOperationError(error))
  );
}

/** Read the clipboard. A denied or absent clipboard is a translated refusal. */
export async function readClipboardText(): Promise<string> {
  try {
    return await navigator.clipboard.readText();
  } catch {
    throw new WalletUserError("wallet.clipboardDenied");
  }
}
