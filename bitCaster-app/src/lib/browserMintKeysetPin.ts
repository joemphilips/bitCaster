import { KeyChain, Wallet as CashuWallet } from "@cashu/cashu-ts";
import { activeBrowserWalletScopeId } from "./browserWalletProfile";
import { isWalletCounterRecoveryComplete } from "../stores/proof-db";
import type { WalletKeysetCounterReadinessLock } from "./cashu";

/** Only for new outputs. Never reselect the keyset of a saved operation. */
export async function refreshPlanKeyset(
  wallet: { getKeyset(): { id: string } },
  scopeId: string,
  lock: WalletKeysetCounterReadinessLock = { profileLockHeld: true, custodyOwner: null },
) {
  if (!(wallet instanceof CashuWallet)) return;
  const { mintUrl } = wallet.mint;
  const { unit } = wallet;
  const { keysets } = await wallet.mint.getKeySets();
  const active = new Set(keysets.filter((k) => k.active && k.unit === unit).map((k) => k.id));
  const cached = wallet.keyChain.getKeysets().filter((k) => k.isActive && k.hasKeys);
  if (cached.length !== active.size || cached.some((k) => !active.has(k.id))) {
    // Stage the new listing and active keys together. NUT-02 omits the CTF registry.
    const keys = await wallet.mint.getKeys();
    const cache = KeyChain.mintToCacheDTO(mintUrl, keysets, keys.keysets);
    KeyChain.fromCache(wallet.mint, unit, cache).getCheapestKeyset();
    cache.keysets.push(...wallet.keyChain.cache.keysets.filter((k) => k.conditional));
    wallet.loadMintFromCache(wallet.getMintInfo().cache, cache);
  }
  const selected = wallet.getKeyset();
  if (!selected.isActive || selected.conditional || !selected.verify())
    throw new Error("Invalid active mint keyset");
  const isCurrentProfile = () => activeBrowserWalletScopeId() === scopeId;
  if (unit !== "msat" || !isCurrentProfile()) return;
  const keysetId = selected.id;
  if (
    !(await isWalletCounterRecoveryComplete({ scopeId, mintUrl, unit, keysetId, isCurrentProfile }))
  ) {
    // A rotation can introduce a counter range after the startup scan.
    const { recoverKeysetCountersForMint } = await import("./cashu");
    await recoverKeysetCountersForMint(mintUrl, { unit, keysetId, ...lock });
  }
}

/** A copy of the active keyset when a mint preparation starts. */
export interface PinnedMintKeyset {
  readonly id: string;
  readonly unit: string;
  readonly fee: number;
  readonly expiry: number | undefined;
  readonly keys: Record<string, string>;
}

/**
 * Pin the active keyset of `wallet`. It must be a verified, unconditional v2 keyset of `unit`.
 * `label` names the flow in the error message.
 */
export function pinMintKeyset(wallet: CashuWallet, unit: string, label: string): PinnedMintKeyset {
  const selected = wallet.getKeyset();
  if (
    !selected ||
    !/^01[0-9a-f]{64}$/.test(selected.id) ||
    selected.unit !== unit ||
    selected.conditional !== undefined ||
    selected.verify() !== true
  ) {
    throw new Error(`${label} output keyset is invalid`);
  }
  return {
    id: selected.id,
    unit: selected.unit,
    fee: selected.fee,
    expiry: selected.expiry,
    keys: { ...selected.keys },
  };
}

/** The draft wallet must sign with the pinned keyset, with the same keys and fee. */
export function requirePinnedMintKeyset(
  draft: CashuWallet,
  pinned: PinnedMintKeyset,
  label: string,
): void {
  const keyset = draft.getKeyset(pinned.id);
  if (
    keyset.id !== pinned.id ||
    keyset.unit !== pinned.unit ||
    keyset.fee !== pinned.fee ||
    keyset.expiry !== pinned.expiry ||
    keyset.conditional !== undefined ||
    keyset.verify() !== true ||
    JSON.stringify(Object.entries(keyset.keys).sort()) !==
      JSON.stringify(Object.entries(pinned.keys).sort())
  ) {
    throw new Error(`${label} pinned keyset changed`);
  }
}
