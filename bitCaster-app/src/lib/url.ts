import { normalizePaymentRequestMintUrl } from "@bitcaster/client-sdk/paymentRequest";

/** Normalize a URL for equality checks and path joining. */
export function normalizeUrl(url: string | undefined): string {
  return url ? normalizePaymentRequestMintUrl(url) : "";
}

/** Add `https://` to text without a URL scheme, such as a bare mint host. */
export function withDefaultHttps(text: string): string {
  return /^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`;
}

/** Return a hostname without throwing for a malformed URL. */
export function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
