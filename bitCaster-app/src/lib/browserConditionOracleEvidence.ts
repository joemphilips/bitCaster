import type { Mint } from "@cashu/cashu-ts";
import type { RedeemWallet } from "@bitcaster/client-sdk/ctfRedeem";
import {
  conditionClaimResult,
  readMintConditionResolution,
  readMintNumericConditionResolution,
} from "@bitcaster/client-sdk/conditionResolution";
import { isLoopbackHttpUrl } from "@bitcaster/client-sdk/engineUrlSecurity";
import {
  verifyNumericConditionResolution,
  type ManagedConditionInventoryBinding,
} from "@bitcaster/client-sdk/managedConditionInventory";

/** One read of a mint condition record cannot hold its caller longer than this. */
const MINT_CONDITION_READ_TIMEOUT_MS = 5_000;

/**
 * The verified mint record of one condition: NUT-CTF
 * `GET /v1/conditions/{condition_id}?include_oracle_sigs=true`. A recorded
 * result counts only when its oracle signatures verify against the registered
 * announcements.
 */
async function mintRecord(input: {
  readonly mintUrl: string;
  readonly conditionId: string;
  readonly mint: { readonly getCtfCondition?: Mint["getCtfCondition"] } | undefined;
}) {
  const getCondition = input.mint?.getCtfCondition;
  if (getCondition === undefined) throw new Error("Mint condition records are unavailable.");
  const condition = await getCondition.call(input.mint, input.conditionId, undefined, {
    include_oracle_sigs: true,
    signal: AbortSignal.timeout(MINT_CONDITION_READ_TIMEOUT_MS),
  });
  return {
    condition,
    mintUrl: input.mintUrl,
    conditionId: input.conditionId,
    allowInsecureLoopbackHttp: isLoopbackHttpUrl(input.mintUrl),
  };
}

export async function readBrowserMintConditionRecord(input: Parameters<typeof mintRecord>[0]) {
  return readMintConditionResolution(await mintRecord(input));
}

/**
 * The mint record of a claim. The mint redeems only by its record, so a claim
 * saves a new redeem operation only for a `recorded` result.
 */
export async function readBrowserConditionClaimResult(input: {
  readonly binding: ManagedConditionInventoryBinding;
  readonly outcomeCollection: string;
  readonly wallet: RedeemWallet;
}) {
  const { binding, outcomeCollection } = input;
  const record = await mintRecord({
    mintUrl: binding.normalizedMint,
    conditionId: binding.conditionId,
    mint: input.wallet.mint,
  });
  if (record.condition.condition_type === "numeric") {
    const { numeric, state } = readMintNumericConditionResolution(record);
    if (state.status !== "resolved") return { status: "unrecorded" } as const;
    const { numericResult } = verifyNumericConditionResolution(
      binding,
      numeric,
      state.oracleWitness.oracle_sigs,
    );
    return { numericResult };
  }
  return conditionClaimResult({
    binding,
    outcomeCollection,
    record: readMintConditionResolution(record),
  });
}
