import type { Keyset, MintKeys } from "@cashu/cashu-ts";
import * as scan from "@bitcaster/client-sdk/seedCounterGapScan";
import { createSpeculativeCounterTranscript } from "@bitcaster/client-sdk/speculativeCounterTranscript";
import type { ActiveCtfRangeMintKeyset } from "@bitcaster/client-sdk/ctfRangeOrderPreparation";
import type * as db from "../stores/browser-wallet-counter-db";
import { browserSeedCounterRestoreClient } from "./browserCtfRangeOrderOutputCheck";
import { browserWalletScope } from "./browserCtfRangeOrderSource";
import { normalizeUrl } from "./url";

export async function planCounters(
  seed: Uint8Array,
  store: db.BrowserWalletCounterDexieStore,
  context: db.BrowserWalletCounterContext,
  selected: Pick<Keyset, "id" | "keys" | "fee" | "expiry"> | ActiveCtfRangeMintKeyset | MintKeys,
  mint: scan.SeedCounterRestoreClient = browserSeedCounterRestoreClient(context.mintUrl),
) {
  const { mintUrl, unit } = context;
  const { id, keys } = selected;
  const read = () => store.readSnapshotInContext(context, id);
  const snapshot = await read();
  if (unit !== "msat") return createSpeculativeCounterTranscript([snapshot]);
  return createSpeculativeCounterTranscript([snapshot], async (range) => {
    const skip = await scan.checkSeedCounterRange(mint, seed, range);
    if (!skip) return null;
    const keyset =
      "inputFeePpk" in selected
        ? selected
        : {
            canonicalMintUrl: normalizeUrl(mintUrl),
            unit: "msat" as const,
            active: true as const,
            id,
            keys,
            inputFeePpk: "fee" in selected ? selected.fee : (selected.input_fee_ppk ?? 0),
            finalExpiry: ("expiry" in selected ? selected.expiry : selected.final_expiry) ?? null,
            ...("conditional" in selected ? selected.conditional : {}),
          };
    const { advanceWalletKeysetCounterPastSignedOutputs: advance } = await import("./cashu");
    const { conditionId, outcomeCollection } = keyset as typeof keyset &
      Partial<NonNullable<typeof context.conditional>>;
    const conditionalAsset =
      conditionId && outcomeCollection ? { conditionId, outcomeCollection } : context.conditional;
    const { scopeId } = browserWalletScope(seed);
    await advance({ ...skip, scopeId, mintUrl, unit, keyset, conditionalAsset });
    return (await read()).nextCounter ?? -1;
  });
}
