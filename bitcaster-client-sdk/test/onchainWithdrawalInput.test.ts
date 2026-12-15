import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bech32 } from '@scure/base'
import {
  checkOnchainMeltQuote,
  checkOnchainWithdrawal,
  incompleteOnchainDestination,
  parseOnchainWithdrawalDestination,
} from '../src/onchainWithdrawalInput.ts'

// BIP173 and BIP350 test vectors, and Bitcoin Wiki base58 examples.
const P2WPKH = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const P2TR = 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'
const TB_P2WSH = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7'
const TB_P2TR = 'tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c'
const P2PKH = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'
const P2SH = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy'
const TEST_P2PKH = 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn'
const TEST_P2SH = '2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc'
const BCRT_P2WPKH = bech32.encode('bcrt', [0, ...bech32.toWords(new Uint8Array(20).fill(7))])

function destination(
  input: string,
  network: Parameters<typeof checkOnchainWithdrawal>[1]['network'],
) {
  return parseOnchainWithdrawalDestination(input, network)
}

test('accepts each supported address type of its own network', () => {
  const cases = [
    [P2WPKH.toUpperCase(), 'bitcoin', P2WPKH, 'p2wpkh'],
    [P2TR, 'bitcoin', P2TR, 'p2tr'],
    [P2PKH, 'bitcoin', P2PKH, 'p2pkh'],
    [P2SH, 'bitcoin', P2SH, 'p2sh'],
    [TB_P2WSH, 'signet', TB_P2WSH, 'p2wsh'],
    [TB_P2TR, 'testnet', TB_P2TR, 'p2tr'],
    [TEST_P2PKH, 'regtest', TEST_P2PKH, 'p2pkh'],
    [TEST_P2SH, 'signet', TEST_P2SH, 'p2sh'],
    [BCRT_P2WPKH, 'regtest', BCRT_P2WPKH, 'p2wpkh'],
  ] as const
  for (const [input, network, address, addressType] of cases) {
    assert.deepEqual(destination(`  ${input}\n`, network), {
      ok: true,
      destination: { address, addressType, amountSat: null },
    })
  }
})

test('refuses an address of another network', () => {
  for (const [input, network] of [
    [P2WPKH, 'signet'],
    [TB_P2WSH, 'bitcoin'],
    [TB_P2WSH, 'regtest'],
    [BCRT_P2WPKH, 'testnet'],
    [P2PKH, 'signet'],
    [TEST_P2SH, 'bitcoin'],
    [`bitcoin:${TB_P2TR}?amount=0.001`, 'bitcoin'],
  ] as const) {
    assert.deepEqual(destination(input, network), { ok: false, problem: 'wrong-network' }, input)
  }
})

test('distinguishes incomplete addresses and amounts from malformed destinations', () => {
  for (let i = 1; i < TB_P2WSH.length; i++)
    assert.ok(incompleteOnchainDestination(TB_P2WSH.slice(0, i), 'testnet'))
  const p2wsh = 'bc1qkrhs6ar4upgx44ktsxul7c7patalwrztetfwgv2t706aq3ehum8qkvr4x5'
  for (const address of [
    P2TR,
    P2PKH,
    p2wsh,
    p2wsh.toUpperCase(),
    'bitcoin:' + P2WPKH + '?amount=0.1',
    `bitcoin:${P2WPKH}?amount=0.000%31`,
    `bitcoin:${P2WPKH}?amount=21000000.0`,
  ]) {
    assert.ok(destination(address, 'bitcoin').ok)
    for (let i = 1; i < address.length; i++) {
      const prefix = address.slice(0, i)
      assert.ok(
        destination(prefix, 'bitcoin').ok || incompleteOnchainDestination(prefix, 'bitcoin'),
        prefix,
      )
    }
  }
  for (const text of ['zz', 'bc1qi', 'tb1q', '10', P2PKH.slice(0, -1) + '3']) {
    assert.equal(incompleteOnchainDestination(text, 'bitcoin'), false, text)
  }
})

test('reports impossible decimal amounts and checksum endings while typing', () => {
  for (const amount of ['x', '%78', '1.2%2E', '1e-3', '%25']) {
    const uri = `bitcoin:${P2WPKH}?amount=${amount}`
    assert.equal(incompleteOnchainDestination(uri, 'bitcoin'), false, uri)
  }
  for (const address of [TB_P2WSH, TB_P2TR]) {
    const badPrefix = address.slice(0, -2) + 'q'
    assert.equal(incompleteOnchainDestination(badPrefix, 'testnet'), false, badPrefix)
    assert.equal(incompleteOnchainDestination(badPrefix + 'q', 'testnet'), false)
  }
})

test('refuses a malformed address', () => {
  for (const input of [
    '',
    'hello',
    `${P2WPKH.slice(0, -1)}5`, // bad checksum
    'tb1q0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq47Zagq', // mixed case
    'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd', // v1 with bech32
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh', // v0 with bech32m
    'BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P', // v0 with 16 bytes
    'bc1pw5dgrnzv', // 1-byte program
    'BC130XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ7ZWS8R', // version 17
    `${P2PKH.slice(0, -1)}3`, // bad base58 checksum
    bech32.encode('ltc', [0, ...bech32.toWords(new Uint8Array(20))]),
    'lnbc1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypq',
    'bitcoin:?lightning=lnbc1',
  ]) {
    assert.deepEqual(destination(input, 'bitcoin'), { ok: false, problem: 'malformed' }, input)
  }
})

test('refuses a valid address of an unsupported witness program', () => {
  for (const input of [
    'bc1sw50qgdz25j', // version 16
    'bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs', // version 2
    'bc1pfeessrawgf', // P2A: version 1, 2 bytes
    'bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y',
  ]) {
    assert.deepEqual(
      destination(input, 'bitcoin'),
      { ok: false, problem: 'unsupported-address' },
      input,
    )
  }
})

test('reads a BIP21 URI in either case and ignores optional parameters', () => {
  assert.deepEqual(destination(`BITCOIN:${P2WPKH.toUpperCase()}?AMOUNT=0.0005`, 'bitcoin'), {
    ok: true,
    destination: { address: P2WPKH, addressType: 'p2wpkh', amountSat: 50_000 },
  })
  assert.deepEqual(
    destination(
      `bitcoin:${P2SH}?label=Luke-Jr&message=Donation%20x&lightning=lnbc1&other=1`,
      'bitcoin',
    ),
    { ok: true, destination: { address: P2SH, addressType: 'p2sh', amountSat: null } },
  )
  assert.deepEqual(destination(`bitcoin:${P2TR}?amount=20999999.99999999`, 'bitcoin'), {
    ok: true,
    destination: { address: P2TR, addressType: 'p2tr', amountSat: 2_099_999_999_999_999 },
  })
})

test('refuses a BIP21 URI with a required parameter or a bad amount', () => {
  assert.deepEqual(destination(`bitcoin:${P2WPKH}?amount=0.001&req-pop=x`, 'bitcoin'), {
    ok: false,
    problem: 'unknown-required-parameter',
  })
  assert.deepEqual(destination(`bitcoin:${P2WPKH}?REQ-somethingyoudontunderstand=50`, 'bitcoin'), {
    ok: false,
    problem: 'unknown-required-parameter',
  })
  for (const amount of ['0', '1e-3', '0.000000001', '-1', '.5', '1.', '21000000.00000001', '']) {
    assert.deepEqual(
      destination(`bitcoin:${P2WPKH}?amount=${amount}`, 'bitcoin'),
      { ok: false, problem: 'malformed' },
      amount,
    )
  }
  assert.deepEqual(destination(`bitcoin:${P2WPKH}?amount=0.1&amount=0.1`, 'bitcoin'), {
    ok: false,
    problem: 'malformed',
  })
})

test('checks the entered amount against the URI before any quote', () => {
  const network = 'bitcoin'
  assert.deepEqual(
    checkOnchainWithdrawal(`bitcoin:${P2WPKH}?amount=0.0005`, { network, amountMsat: 50_000_000 }),
    {
      ok: true,
      address: P2WPKH,
      addressType: 'p2wpkh',
      amountMsat: 50_000_000,
    },
  )
  assert.deepEqual(checkOnchainWithdrawal(P2TR, { network, amountMsat: 12_000_000 }), {
    ok: true,
    address: P2TR,
    addressType: 'p2tr',
    amountMsat: 12_000_000,
  })
  assert.deepEqual(
    checkOnchainWithdrawal(`bitcoin:${P2WPKH}?amount=0.0005`, { network, amountMsat: 40_000_000 }),
    { ok: false, problem: 'amount-mismatch' },
  )
  for (const amountMsat of [0, -1_000, 50_000_500, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
    assert.deepEqual(
      checkOnchainWithdrawal(P2WPKH, { network, amountMsat }),
      { ok: false, problem: 'invalid-amount' },
      String(amountMsat),
    )
  }
  assert.deepEqual(checkOnchainWithdrawal(TB_P2WSH, { network, amountMsat: 50_000_000 }), {
    ok: false,
    problem: 'wrong-network',
  })
})

function onchainQuote(overrides: Record<string, unknown> = {}) {
  return {
    quote: 'quote-1',
    amount: 50_000_000,
    unit: 'msat',
    state: 'UNPAID',
    expiry: 1_800_000_000,
    request: P2WPKH,
    fee_options: [
      { fee_index: 0, fee_reserve: 2_000_000, estimated_blocks: 1 },
      { fee_index: 3, fee_reserve: 700_000, estimated_blocks: 6 },
    ],
    selected_fee_index: null,
    outpoint: null,
    ...overrides,
  } as unknown as Parameters<typeof checkOnchainMeltQuote>[0]
}

test('accepts an on-chain melt quote that echoes the withdrawal and offers the fee option', () => {
  const expected = { address: P2WPKH, amountMsat: 50_000_000, feeIndex: 3 }
  assert.deepEqual(checkOnchainMeltQuote(onchainQuote(), expected), {
    feeIndex: 3,
    feeReserveMsat: 700_000,
  })
})

test('refuses an on-chain melt quote that differs from the withdrawal', () => {
  const expected = { address: P2WPKH, amountMsat: 50_000_000, feeIndex: 0 }
  for (const overrides of [
    { request: P2TR },
    { amount: 50_001_000 },
    { unit: 'sat' },
    { state: 'PENDING' },
    { selected_fee_index: 0 },
    { fee_options: [{ fee_index: 1, fee_reserve: 1_000, estimated_blocks: 1 }] },
    { fee_options: [{ fee_index: 0, fee_reserve: -1, estimated_blocks: 1 }] },
    { fee_options: 'none' },
    {
      fee_options: [
        { fee_index: 0, fee_reserve: 2_000_000, estimated_blocks: 1 },
        { fee_index: 0, fee_reserve: 1_000, estimated_blocks: 1 },
      ],
    },
  ]) {
    assert.throws(
      () => checkOnchainMeltQuote(onchainQuote(overrides), expected),
      /on-chain melt quote/,
      JSON.stringify(overrides),
    )
  }
})
