import { readPublicMintInfo } from "@bitcaster/client-sdk/mintMetadata";
import {
  parseMintPaymentLimits,
  parseOnchainDepositConfirmations,
  type MintPaymentLimits,
  type MintPaymentSelection,
} from "@bitcaster/client-sdk/mintPaymentLimits";
import { onchainQuoteCheckBatchSize } from "@bitcaster/client-sdk/onchainDeposit";
import { assertNever } from "@/lib/enumDiscipline";
import { normalizeUrl } from "@/lib/url";

/** The NUT-04 `onchain` / `msat` settings of a mint that accepts on-chain deposits. */
export interface BrowserOnchainDepositSettings {
  readonly limits: Extract<MintPaymentLimits, { readonly state: "enabled" }>;
  /** The confirmation count before the mint credits a payment. Null when the mint gives none. */
  readonly confirmations: number | null;
  /** The NUT-29 batch size of the start check. Null reads each quote alone. */
  readonly batchSize: number | null;
}

/** A mint can change its limits, so an open tab reads them again after this age. */
const MINT_INFO_MAX_AGE_MS = 5 * 60 * 1000;

/** One public mint info read per mint URL serves the deposit and withdrawal limits. */
const mintInfoByUrl = new Map<string, { read: Promise<unknown>; readAt: number }>();

function readCachedMintInfo(mintUrl: string): Promise<unknown> {
  const cached = mintInfoByUrl.get(mintUrl);
  if (cached !== undefined && Date.now() - cached.readAt < MINT_INFO_MAX_AGE_MS) return cached.read;
  const read = readPublicMintInfo(mintUrl);
  mintInfoByUrl.set(mintUrl, { read, readAt: Date.now() });
  // A failed read is not cached, so the next payment screen asks the mint again.
  read.catch(() => {
    if (mintInfoByUrl.get(mintUrl)?.read === read) mintInfoByUrl.delete(mintUrl);
  });
  return read;
}

/**
 * Read the payment limits of one mint. Resolves to null when the limits are
 * unavailable; the mint then enforces its limits alone.
 */
export async function readBrowserMintPaymentLimits(
  mintUrl: string,
  selection: MintPaymentSelection,
): Promise<MintPaymentLimits | null> {
  try {
    return parseMintPaymentLimits(await readCachedMintInfo(normalizeUrl(mintUrl)), selection);
  } catch {
    return null;
  }
}

/**
 * Read the on-chain deposit settings of one mint. Resolves to null when NUT-04
 * has no enabled `onchain` / `msat` entry, or when the mint info is unavailable
 * or malformed: the wallet then offers no on-chain deposit.
 */
export async function readBrowserOnchainDepositSettings(
  mintUrl: string,
): Promise<BrowserOnchainDepositSettings | null> {
  try {
    const info = await readCachedMintInfo(normalizeUrl(mintUrl));
    const limits = parseMintPaymentLimits(info, {
      direction: "deposit",
      method: "onchain",
      unit: "msat",
    });
    switch (limits.state) {
      case "disabled":
      case "unsupported":
        return null;
      case "enabled":
        return {
          limits,
          confirmations: parseOnchainDepositConfirmations(info, "msat"),
          batchSize: onchainQuoteCheckBatchSize(info),
        };
      default:
        return assertNever(limits);
    }
  } catch {
    return null;
  }
}

/** Forget the cached mint info, so that the next read asks the mint again. */
export function forgetBrowserMintPaymentLimits(mintUrl: string): void {
  mintInfoByUrl.delete(normalizeUrl(mintUrl));
}
