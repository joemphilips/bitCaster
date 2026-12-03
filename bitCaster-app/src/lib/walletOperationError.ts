import { HttpResponseError, isMintOperationError, NetworkError } from "@cashu/cashu-ts";

/** The message of a wallet operation that could not start. */
export function walletOperationErrorMessage(
  error: unknown,
  translate: (key: string) => string,
): string {
  return error instanceof Error ? error.message : translate("wallet.operationFailed");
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
