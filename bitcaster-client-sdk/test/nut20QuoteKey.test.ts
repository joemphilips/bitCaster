import assert from 'node:assert/strict'
import test from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { mnemonicToSeedSync } from '@scure/bip39'
import {
  createNut20QuoteKeyDeriver,
  deriveNut20QuoteKey,
  NUT20_QUOTE_KEY_COUNTER_MAX,
} from '../src/nut20QuoteKey.ts'

// Upstream cashubtc/nuts 48b6fc26, file tests/20-test.md, section "Deterministic quote locking
// key derivation" (the mnemonic and the keys of m/129373'/20'/0'/0'/0 to /4). The cdk test
// `quote_locking_key_derivation_matches_test_vectors` in crates/cashu/src/nuts/nut20.rs has the
// same values.
const UPSTREAM_MNEMONIC =
  'half depart obvious quality work element tank gorilla view sugar picture humble'
const UPSTREAM_PUBKEYS = [
  '03062837166e56114b59a4d1fd3a5a812bf7aadc1dde758428cf943d80acd41539',
  '02b47d9d41725f5ce6f08c874835cef25376cb1e95f6cb073fef52ca8fd986cf15',
  '029acbd3a46fd75bc05ba0226d0b4d909b2fb6e96c80544a094a1a3567737e44d3',
  '0373e4a42fbe0a4e18aadb57cf500b655f2446b4071ee579121d2ed8905bcc49c2',
  '02b8709bfce17c10f1864f5218844533ae60930d52089669b317d8b5f474eec071',
]

test('derives the upstream NUT-20 golden vector of the quote key path', () => {
  const seed = mnemonicToSeedSync(UPSTREAM_MNEMONIC)
  const derive = createNut20QuoteKeyDeriver(seed)

  for (const [counter, pubkey] of UPSTREAM_PUBKEYS.entries()) {
    const key = derive(counter)
    assert.equal(key.counter, counter)
    assert.equal(key.pubkey, pubkey)
    // The private key must be the key of the quote pubkey, or the mint refuses the signature.
    assert.equal(bytesToHex(secp256k1.getPublicKey(hexToBytes(key.privateKey), true)), pubkey)
    assert.deepEqual(deriveNut20QuoteKey(seed, counter), key)
  }
})

test('accepts only non-hardened child counters', () => {
  const derive = createNut20QuoteKeyDeriver(new Uint8Array(64).fill(1))

  assert.equal(NUT20_QUOTE_KEY_COUNTER_MAX, 2 ** 31 - 1)
  assert.doesNotThrow(() => derive(NUT20_QUOTE_KEY_COUNTER_MAX))
  for (const counter of [-1, 2 ** 31, 1.5, Number.NaN]) {
    assert.throws(() => derive(counter), /NUT-20 quote key counter is invalid/)
  }
})

test('accepts only a 64-byte BIP-39 seed', () => {
  for (const seed of [new Uint8Array(32), new Uint8Array(65)]) {
    assert.throws(() => createNut20QuoteKeyDeriver(seed), /64-byte BIP-39 seed/)
  }
})
