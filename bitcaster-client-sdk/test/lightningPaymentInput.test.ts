import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bech32 } from '@scure/base'
import {
  checkLightningDestination,
  incompleteLightningDestination,
  normalizeLightningPaymentInput,
} from '../src/lightningPaymentInput.ts'

// BOLT11 specification example: mainnet, 2500 µBTC. The example has no payment
// secret, which BOLT11 now requires, so the test adds an `s` field.
const MAINNET = withPaymentSecret(
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp',
)
const REGTEST = `lnbcrt1u1${MAINNET.slice('lnbc2500u1'.length)}`
const TESTNET = `lntb1u1${MAINNET.slice('lnbc2500u1'.length)}`
const SIGNET = `lntbs1u1${MAINNET.slice('lnbc2500u1'.length)}`
const LNURL = bech32.encode(
  'lnurl',
  bech32.toWords(new TextEncoder().encode('https://pay.example/lnurlp/alice')),
  2_048,
)

test('separates incomplete targets from malformed invoices and addresses', () => {
  const lnurl = 'lnurl1dp68gurn8ghj7urp0yhx27rpd4cxcef0xserstmvde6hymrs9askc6trv5j6uj9p'
  for (const target of [
    'alice@pay.example',
    'lnbc1bob@pay.example',
    'lnurl1bob@pay.example',
    'lightning:' + MAINNET,
    LNURL,
    lnurl,
    lnurl.toUpperCase(),
    'lnbc20u1p3u27nppp5pm074ffk6m42lvae8c6847z7xuvhyknwgkk7pzdce47grf2ksqwsdpv2phhwetjv4jzqcneypqyc6t8dp6xu6twva2xjuzzda6qcqzpgxqyz5vqsp5sw6n7cztudpl5m5jv3z6dtqpt2zhd3q6dwgftey9qxv09w82rgjq9qyyssqhtfl8wv7scwp5flqvmgjjh20nf6utvv5daw5h43h69yqfwjch7wnra3cn94qkscgewa33wvfh7guz76rzsfg9pwlk8mqd27wavf2udsq3yeuju',
    'lnbc10n1pn449a7pp5eh3jn9p8hlcq0c0ppcfem2hg9ehptqr9hjk5gst6c0c9qfmrrvgsdq4gdshx6r4ypqkgerjv4ehxcqzpuxqr8pqsp539s9559pdth06j37kexk9zq2pusl4yvy97ruf36jqgyskawlls3s9p4gqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpqysgqy00qa3xgn03jtwrtpu93rqrp806czmpftj8g97cm0r3d2x4rsvlhp5vzgjyzzazl9xf4gpgd35gmys998tlfu8j5zrk7sf3n2nh3t3gpyul75t',
  ]) {
    assert.ok(checkLightningDestination(target, 'bitcoin').ok, target)
    for (let i = 1; i < target.length; i++)
      assert.ok(incompleteLightningDestination(target.slice(0, i), 'bitcoin'), target.slice(0, i))
  }
  assert.ok(incompleteLightningDestination(MAINNET.slice(0, -1) + 'q'))
  assert.ok(incompleteLightningDestination(TESTNET.slice(0, 64), 'bitcoin'))
  assert.equal(incompleteLightningDestination(TESTNET.slice(0, 65), 'bitcoin'), false)
  for (const text of ['alice@@', 'nonsense:', MAINNET.slice(0, 80) + 'b', lnurl + 'i']) {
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

/** Add a 256-bit `s` field after the timestamp and encode a new checksum. */
function withPaymentSecret(invoice: string): string {
  const { prefix, words } = bech32.decode(invoice as `${string}1${string}`, 2_048)
  const secret = [16, 1, 20, ...new Array<number>(52).fill(0)]
  return bech32.encode(prefix, [...words.slice(0, 7), ...secret, ...words.slice(7)], 2_048)
}

const FIELD_TYPE = { p: 1, s: 16, d: 13, h: 23 } as const
type Field = readonly [type: keyof typeof FIELD_TYPE, length: number, dataWords?: number]

/**
 * A BOLT11 text with these tagged fields, a zero timestamp, zero field data and
 * a zero signature. Only the checksum is valid. `dataWords` can be smaller
 * than the declared `length`.
 */
function invoiceWith(hrp: string, fields: readonly Field[]): string {
  const words = new Array<number>(7).fill(0)
  for (const [type, length, dataWords = length] of fields) {
    words.push(FIELD_TYPE[type], length >> 5, length & 31, ...new Array<number>(dataWords).fill(0))
  }
  words.push(...new Array<number>(104).fill(0))
  return bech32.encode(hrp, words, 2_048)
}

const REQUIRED: readonly Field[] = [
  ['p', 52],
  ['s', 52],
  ['d', 1],
]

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

test('a destination check accepts an invoice with each mandatory field once', () => {
  for (const description of [['d', 1] as const, ['d', 0] as const, ['h', 52] as const]) {
    const invoice = invoiceWith('lnbc25u', [['p', 52], ['s', 52], description])
    assert.deepEqual(checkLightningDestination(invoice, 'bitcoin'), {
      ok: true,
      destination: { kind: 'bolt11', invoice },
    })
  }
})

test('a destination check refuses an invoice without each mandatory field', () => {
  const invalid = { ok: false, problem: 'invalid-invoice' }
  const cases: Readonly<Record<string, readonly Field[]>> = {
    'no payment hash': [
      ['s', 52],
      ['d', 1],
    ],
    'no payment secret': [
      ['p', 52],
      ['d', 1],
    ],
    'no description': [
      ['p', 52],
      ['s', 52],
    ],
    'two descriptions': [...REQUIRED, ['h', 52]],
    'two payment hashes': [...REQUIRED, ['p', 52]],
    'two payment secrets': [...REQUIRED, ['s', 52]],
    // A reader skips a `p`, `s` or `h` field of another length.
    'a short payment hash': [
      ['p', 51],
      ['s', 52],
      ['d', 1],
    ],
    'a short payment secret': [
      ['p', 52],
      ['s', 53],
      ['d', 1],
    ],
    'a short description hash': [
      ['p', 52],
      ['s', 52],
      ['h', 51],
    ],
    'a field that runs into the signature': [
      ['p', 52],
      ['s', 52],
      ['d', 200, 10],
    ],
  }
  for (const [label, fields] of Object.entries(cases)) {
    assert.deepEqual(
      checkLightningDestination(invoiceWith('lnbc25u', fields), 'bitcoin'),
      invalid,
      label,
    )
  }
})

test('a destination check refuses an amount that is not a whole msat', () => {
  assert.ok(checkLightningDestination(invoiceWith('lnbc20p', REQUIRED), 'bitcoin').ok)
  for (const hrp of ['lnbc25p', 'lnbc1p', 'lnbc025u', 'lnbc0u']) {
    assert.deepEqual(
      checkLightningDestination(invoiceWith(hrp, REQUIRED), 'bitcoin'),
      { ok: false, problem: 'invalid-invoice' },
      hrp,
    )
  }
})

test('a destination check refuses an invoice or an LNURL in mixed case', () => {
  const separator = MAINNET.lastIndexOf('1')
  for (const text of [
    `${MAINNET.slice(0, separator).toUpperCase()}${MAINNET.slice(separator)}`,
    `${MAINNET.slice(0, -1)}${MAINNET.slice(-1).toUpperCase()}`,
    `lightning:${MAINNET.slice(0, 1).toUpperCase()}${MAINNET.slice(1)}`,
    `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?lightning=Ln${MAINNET.slice(2)}`,
  ]) {
    assert.deepEqual(checkLightningDestination(text, 'bitcoin'), {
      ok: false,
      problem: 'invalid-invoice',
    })
  }
  assert.deepEqual(checkLightningDestination(`L${LNURL.slice(1)}`, 'bitcoin'), {
    ok: false,
    problem: 'invalid-address',
  })
  // The scheme and the text after it can use different cases.
  assert.ok(checkLightningDestination(`Lightning:${MAINNET.toUpperCase()}`, 'bitcoin').ok)
  assert.ok(checkLightningDestination(LNURL.toUpperCase(), 'bitcoin').ok)
  // A Lightning address is not bech32: its letter case is free.
  assert.deepEqual(normalizeLightningPaymentInput('lnurl1bob@Pay.Example'), {
    kind: 'lnurl-pay',
    target: {
      url: 'https://pay.example/.well-known/lnurlp/lnurl1bob',
      display: 'lnurl1bob@pay.example',
    },
  })
})

test('a BIP21 URI with a req- parameter is refused, also without Lightning', () => {
  const address = 'bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
  for (const text of [
    `${address}?req-pop=callback&lightning=${MAINNET}`,
    `${address}?lightning=${MAINNET}&REQ-Expiry=1`,
    `${address}?amount=0.1&req-pop=callback`,
  ]) {
    assert.deepEqual(normalizeLightningPaymentInput(text), { kind: 'unrecognized' }, text)
    assert.deepEqual(checkLightningDestination(text, 'bitcoin'), {
      ok: false,
      problem: 'unrecognized',
    })
  }
  // A parameter that only contains `req` is optional and is ignored.
  assert.ok(checkLightningDestination(`${address}?request=1&lightning=${MAINNET}`, 'bitcoin').ok)
})
