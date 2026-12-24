import type { Wallet as CashuWallet } from "@cashu/cashu-ts";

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
