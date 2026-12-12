import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bech32 } from '@scure/base'
import {
  checkLightningDestination,
  incompleteLightningDestination,
  normalizeLightningPaymentInput,
} from '../src/lightningPaymentInput.ts'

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

test('separates incomplete targets from malformed invoices and addresses', () => {
  for (const target of ['alice@pay.example', 'lightning:' + MAINNET, LNURL]) {
    for (let i = 1; i < target.length; i++)
      assert.ok(incompleteLightningDestination(target.slice(0, i)), target.slice(0, i))
  }
  for (const text of ['alice@@', 'nonsense:', 'lnbc1b', MAINNET.slice(0, -1) + 'q']) {
    assert.equal(incompleteLightningDestination(text), false, text)
  }
})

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

/** The spec invoice with another human-readable part and a valid checksum. */
function withPrefix(hrp: string): string {
  const { words } = bech32.decode(MAINNET as `${string}1${string}`, 2_048)
  return bech32.encode(hrp, words, 2_048)
}

test('a destination check accepts an invoice of the expected network, an address, and an LNURL', () => {
  assert.deepEqual(checkLightningDestination(MAINNET, 'bitcoin'), {
    ok: true,
    destination: { kind: 'bolt11', invoice: MAINNET },
  })
  const signet = withPrefix('lntbs25u')
  assert.deepEqual(checkLightningDestination(`lightning:${signet.toUpperCase()}`, 'signet'), {
    ok: true,
    destination: { kind: 'bolt11', invoice: signet },
  })
  assert.deepEqual(checkLightningDestination(' Alice@Pay.Example ', 'bitcoin'), {
    ok: true,
    destination: {
      kind: 'lnurl-pay',
      target: { url: 'https://pay.example/.well-known/lnurlp/alice', display: 'alice@pay.example' },
    },
  })
  assert.deepEqual(checkLightningDestination(LNURL, 'signet'), {
    ok: true,
    destination: {
      kind: 'lnurl-pay',
      target: { url: 'https://pay.example/lnurlp/alice', display: LNURL },
    },
  })
})

test('a destination check refuses an invoice of another network', () => {
  const wrongNetwork = { ok: false, problem: 'wrong-network' }
  assert.deepEqual(checkLightningDestination(MAINNET, 'signet'), wrongNetwork)
  assert.deepEqual(checkLightningDestination(withPrefix('lntbs25u'), 'bitcoin'), wrongNetwork)
  assert.deepEqual(checkLightningDestination(withPrefix('lntb25u'), 'signet'), wrongNetwork)
  assert.deepEqual(checkLightningDestination(withPrefix('lnbcrt25u'), 'bitcoin'), wrongNetwork)
})

test('a destination check refuses an invoice that does not decode', () => {
  const invalid = { ok: false, problem: 'invalid-invoice' }
  // One changed character breaks the bech32 checksum.
  const typo = `${MAINNET.slice(0, -1)}${MAINNET.endsWith('q') ? 'p' : 'q'}`
  for (const text of [
    typo,
    MAINNET.slice(0, 40),
    'lnbc1qqqq',
    bech32.encode('lnbc25u', [1, 2, 3]),
  ]) {
    assert.deepEqual(checkLightningDestination(text, 'bitcoin'), invalid, text.slice(0, 12))
  }
})

test('a destination check names an invalid address, an on-chain target, and other text', () => {
  assert.deepEqual(checkLightningDestination('alice@localhost', 'bitcoin'), {
    ok: false,
    problem: 'invalid-address',
  })
  assert.deepEqual(
    checkLightningDestination('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', 'bitcoin'),
    {
      ok: false,
      problem: 'on-chain',
    },
  )
  for (const text of ['', 'alice', 'alice@', 'cashuBo2F0']) {
    assert.deepEqual(checkLightningDestination(text, 'bitcoin'), {
      ok: false,
      problem: 'unrecognized',
    })
  }
})
