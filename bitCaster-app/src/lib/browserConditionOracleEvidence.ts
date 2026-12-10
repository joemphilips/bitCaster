import type { Mint } from "@cashu/cashu-ts";
import type { RedeemWallet } from "@bitcaster/client-sdk/ctfRedeem";
import {
  conditionClaimResult,
  readMintConditionResolution,
  type ConditionClaimResult,
  type ConditionResolution,
} from "@bitcaster/client-sdk/conditionResolution";
import { isLoopbackHttpUrl } from "@bitcaster/client-sdk/engineUrlSecurity";
import type { ManagedConditionInventoryBinding } from "@bitcaster/client-sdk/managedConditionInventory";

/** One read of a mint condition record cannot hold its caller longer than this. */
const MINT_CONDITION_READ_TIMEOUT_MS = 5_000;

/**
 * The verified mint record of one condition: NUT-CTF
 * `GET /v1/conditions/{condition_id}?include_oracle_sigs=true`. A recorded
 * result counts only when its oracle signatures verify against the registered
 * announcements.
 */
export async function readBrowserMintConditionRecord(input: {
  readonly mintUrl: string;
  readonly conditionId: string;
  readonly mint: { readonly getCtfCondition?: Mint["getCtfCondition"] } | undefined;
}): Promise<ConditionResolution> {
  const getCondition = input.mint?.getCtfCondition;
  if (getCondition === undefined) throw new Error("Mint condition records are unavailable.");
  const condition = await getCondition.call(input.mint, input.conditionId, undefined, {
    include_oracle_sigs: true,
    signal: AbortSignal.timeout(MINT_CONDITION_READ_TIMEOUT_MS),
  });
  return readMintConditionResolution({
    condition,
    mintUrl: input.mintUrl,
    conditionId: input.conditionId,
    allowInsecureLoopbackHttp: isLoopbackHttpUrl(input.mintUrl),
  });
}

/**
 * The mint record of a claim. The mint redeems only by its record, so a claim
 * saves a new redeem operation only for a `recorded` result.
 */
export async function readBrowserConditionClaimResult(input: {
  readonly binding: ManagedConditionInventoryBinding;
  readonly outcomeCollection: string;
  readonly wallet: RedeemWallet;
}): Promise<ConditionClaimResult> {
  return conditionClaimResult({
    binding: input.binding,
    outcomeCollection: input.outcomeCollection,
    record: await readBrowserMintConditionRecord({
      mintUrl: input.binding.normalizedMint,
      conditionId: input.binding.conditionId,
      mint: input.wallet.mint,
    }),
  });
}
