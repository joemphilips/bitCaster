import { bytesToHex } from '@noble/hashes/utils.js'
import { HDKey } from '@scure/bip32'

// NUT-20 "Deterministic quote locking key derivation" (upstream nuts 48b6fc26,
// ADR-055): m/129373'/20'/0'/0'/{counter}. The counter is a non-hardened child
// index and is independent of the NUT-13 keyset counters.
const NUT20_QUOTE_KEY_PARENT_PATH = "m/129373'/20'/0'/0'"
const BIP39_SEED_BYTES = 64

/** The largest non-hardened BIP-32 child index. */
export const NUT20_QUOTE_KEY_COUNTER_MAX = 0x7fff_ffff

export interface Nut20QuoteKey {
  readonly counter: number
  /** Private key hex for the NUT-20 mint request signature. Never persist or log it. */
  readonly privateKey: string
  /** Compressed secp256k1 public key hex: the quote `pubkey`. */
  readonly pubkey: string
}

/** Derive the shared parent once. The result derives the key of each counter. */
export function createNut20QuoteKeyDeriver(seed: Uint8Array): (counter: number) => Nut20QuoteKey {
  if (!(seed instanceof Uint8Array) || seed.byteLength !== BIP39_SEED_BYTES) {
    throw new Error('NUT-20 quote key seed must be a 64-byte BIP-39 seed')
  }
  const parent = HDKey.fromMasterSeed(seed).derive(NUT20_QUOTE_KEY_PARENT_PATH)
  return (counter) => {
    requireNut20QuoteKeyCounter(counter)
    const child = parent.deriveChild(counter)
    if (child.privateKey === null || child.publicKey === null) {
      throw new Error('NUT-20 quote key derivation failed')
    }
    return {
      counter,
      privateKey: bytesToHex(child.privateKey),
      pubkey: bytesToHex(child.publicKey),
    }
  }
}

export function deriveNut20QuoteKey(seed: Uint8Array, counter: number): Nut20QuoteKey {
  return createNut20QuoteKeyDeriver(seed)(counter)
}

export function requireNut20QuoteKeyCounter(value: unknown): asserts value is number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > NUT20_QUOTE_KEY_COUNTER_MAX
  ) {
    throw new Error('NUT-20 quote key counter is invalid')
  }
}
