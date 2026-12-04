import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bech32 } from '@scure/base'
import { normalizeLightningPaymentInput } from '../src/lightningPaymentInput.ts'

// BOLT11 specification example: mainnet, 2500 µBTC.
const MAINNET =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp'
const REGTEST = `lnbcrt1u1${MAINNET.slice('lnbc2500u1'.length)}`
const TESTNET = `lntb1u1${MAINNET.slice('lnbc2500u1'.length)}`
const SIGNET = `lntbs1u1${MAINNET.slice('lnbc2500u1'.length)}`
const LNURL = bech32.encode(
  'lnurl',
  bech32.toWords(new TextEncoder().encode('https://pay.example/lnurlp/alice')),
  2_048,
)

test('reads a BOLT11 invoice of every supported network', () => {
  for (const invoice of [MAINNET, REGTEST, TESTNET, SIGNET]) {
    assert.deepEqual(normalizeLightningPaymentInput(invoice), { kind: 'bolt11', invoice })
  }
})

test('reads an upper-case invoice and a lightning: prefix in either case', () => {
  const expected = { kind: 'bolt11', invoice: MAINNET }
  assert.deepEqual(normalizeLightningPaymentInput(MAINNET.toUpperCase()), expected)
  assert.deepEqual(normalizeLightningPaymentInput(`lightning:${MAINNET}`), expected)
  assert.deepEqual(normalizeLightningPaymentInput(`LIGHTNING:${MAINNET.toUpperCase()}`), expected)
  assert.deepEqual(normalizeLightningPaymentInput(`  ${MAINNET}\n`), expected)
})

test('reads the lightning parameter of a BIP21 URI', () => {
  assert.deepEqual(
    normalizeLightningPaymentInput(
      `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.000025&lightning=${MAINNET}`,
    ),
    { kind: 'bolt11', invoice: MAINNET },
  )
  assert.deepEqual(
    normalizeLightningPaymentInput(
      `BITCOIN:BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ?LIGHTNING=${SIGNET.toUpperCase()}`,
    ),
    { kind: 'bolt11', invoice: SIGNET },
  )
})

test('reports a BIP21 URI or address without Lightning as on-chain', () => {
  for (const text of [
    'bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?amount=0.1',
    'bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
    'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
  ]) {
    assert.deepEqual(normalizeLightningPaymentInput(text), { kind: 'on-chain' })
  }
})

test('reads a Lightning address and an LNURL, also with a prefix', () => {
  assert.deepEqual(normalizeLightningPaymentInput('Alice@Pay.Example'), {
    kind: 'lnurl-pay',
    target: { url: 'https://pay.example/.well-known/lnurlp/alice', display: 'alice@pay.example' },
  })
  const lnurl = { url: 'https://pay.example/lnurlp/alice', display: LNURL }
  assert.deepEqual(normalizeLightningPaymentInput(LNURL.toUpperCase()), {
    kind: 'lnurl-pay',
    target: lnurl,
  })
  assert.deepEqual(normalizeLightningPaymentInput(`lightning:${LNURL}`), {
    kind: 'lnurl-pay',
    target: lnurl,
  })
})

test('reports an address of a non-public host as an invalid address', () => {
  assert.deepEqual(normalizeLightningPaymentInput('alice@localhost'), { kind: 'invalid-address' })
})

test('reports other text as unrecognized', () => {
  for (const text of ['', '   ', 'hello', 'lnbc', 'cashuBo2F0', 'bitcoin:?lightning=hello']) {
    assert.deepEqual(normalizeLightningPaymentInput(text), { kind: 'unrecognized' })
  }
})
