import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bech32 } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  LnurlPayError,
  MAX_LNURL_RESPONSE_BYTES,
  parseLnurlPayTarget,
  requestLnurlPayInvoice,
  resolveLnurlPay,
  verifyLnurlPayInvoice,
  type LnurlPayFetchOptions,
  type LnurlPayRequest,
} from '../src/lnurlPay.ts'

const METADATA = '[["text/plain","Pay alice"],["text/identifier","alice@pay.example"]]'
const PAY_REQUEST = {
  tag: 'payRequest',
  callback: 'https://pay.example/lnurlp/alice/callback?token=t1',
  minSendable: 1_000,
  maxSendable: 50_000_000,
  metadata: METADATA,
}
// BOLT11 spec style vector: 2000 sat (2_000_000 msat), mainnet, description tag only.
const REAL_INVOICE_2000_SAT =
  'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567'

function fakeFetch(respond: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return respond(String(input), init ?? {})
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' },
    ...init,
  })

/** A BOLT11 string with the given HRP and tagged fields. The signature words are filler. */
function invoice(hrp: string, tags: readonly (readonly [number, readonly number[]])[]): string {
  const words: number[] = [0, 0, 0, 0, 0, 0, 1]
  for (const [type, data] of tags) words.push(type, data.length >> 5, data.length & 31, ...data)
  words.push(...new Array<number>(104).fill(7))
  return bech32.encode(hrp, words, 4_096)
}

const H_TAG = 23
const hashTag = (text: string) =>
  [H_TAG, bech32.toWords(sha256(new TextEncoder().encode(text)))] as const
const D_TAG = 13
const descriptionTag = (text: string) =>
  [D_TAG, bech32.toWords(new TextEncoder().encode(text))] as const

/**
 * The field set of a Wallet of Satoshi invoice: payment hash `p`, secret `s`,
 * plain description `d`, expiry `x`, CLTV delta `c`, and features `9`. No `h`.
 */
function walletOfSatoshiShape(hrp: string): string {
  const filler32 = bech32.toWords(new Uint8Array(32).fill(9))
  return invoice(hrp, [
    [1, filler32],
    [16, filler32],
    descriptionTag('Pay to Wallet of Satoshi user'),
    [6, [1, 28]],
    [24, [2, 16]],
    [5, [16, 0, 0]],
  ])
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LnurlPayError, String(error))
    assert.equal(error.code, code)
    return true
  })
}

function throwsWith(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof LnurlPayError, String(error))
    assert.equal(error.code, code)
    return true
  })
}

test('a Lightning address resolves to its LUD-16 well-known HTTPS URL', () => {
  assert.deepEqual(parseLnurlPayTarget('  Alice@Pay.Example '), {
    url: 'https://pay.example/.well-known/lnurlp/alice',
    display: 'alice@pay.example',
  })
  assert.deepEqual(parseLnurlPayTarget('lightning:bob+tips@pay.example'), {
    url: 'https://pay.example/.well-known/lnurlp/bob%2Btips',
    display: 'bob+tips@pay.example',
  })
})

test('a bech32 LNURL decodes to its HTTPS URL, also with a lightning: prefix', () => {
  const url = 'https://pay.example/lnurlp/alice'
  const encoded = bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2_000)
  assert.deepEqual(parseLnurlPayTarget(encoded.toUpperCase()), { url, display: encoded })
  assert.deepEqual(parseLnurlPayTarget(`LIGHTNING:${encoded}`), { url, display: encoded })
})

test('text that is not an address or LNURL is not a target', () => {
  for (const text of ['', 'lnbc20u1p3y0x3h', 'cashuBtoken', 'alice', 'https://pay.example/x']) {
    assert.equal(parseLnurlPayTarget(text), null, text)
  }
})

test('an LNURL or address that is not a public HTTPS endpoint is refused', () => {
  const lnurl = (url: string) =>
    bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 2_000)
  for (const text of [
    lnurl('http://pay.example/lnurlp/alice'),
    lnurl('https://127.0.0.1/lnurlp/alice'),
    lnurl('https://pay.example:8443/lnurlp/alice'),
    lnurl('https://user:secret@pay.example/lnurlp/alice'),
    'alice@localhost',
    'alice@10.0.0.1',
    'alice@pay.onion',
    'lnurl1qqqqqqq',
  ]) {
    throwsWith(() => parseLnurlPayTarget(text), 'invalid-address')
  }
})

test('resolves a pay request with a bounded, credential-free GET', async () => {
  const { fetch, calls } = fakeFetch(() => json(PAY_REQUEST))
  const target = parseLnurlPayTarget('alice@pay.example')!

  const request = await resolveLnurlPay(target, { fetch })

  assert.deepEqual(request, {
    callback: PAY_REQUEST.callback,
    minSendableMsat: 1_000,
    maxSendableMsat: 50_000_000,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, 'https://pay.example/.well-known/lnurlp/alice')
  assert.equal(calls[0]!.init.credentials, 'omit')
  assert.equal(calls[0]!.init.redirect, 'error')
})

test('a malformed pay request is an invalid response', async () => {
  const target = parseLnurlPayTarget('alice@pay.example')!
  const bodies: unknown[] = [
    { ...PAY_REQUEST, tag: 'withdrawRequest' },
    { ...PAY_REQUEST, callback: 'http://pay.example/callback' },
    { ...PAY_REQUEST, callback: 'https://192.168.1.2/callback' },
    { ...PAY_REQUEST, minSendable: 0 },
    { ...PAY_REQUEST, minSendable: 2_000, maxSendable: 1_000 },
    { ...PAY_REQUEST, maxSendable: '50000000' },
    { ...PAY_REQUEST, minSendable: 1.5 },
    { ...PAY_REQUEST, metadata: '[["text/identifier","alice@pay.example"]]' },
    { ...PAY_REQUEST, metadata: 'not json' },
    { status: 'ERROR', reason: 'no such user' },
    [PAY_REQUEST],
    'payRequest',
  ]
  for (const body of bodies) {
    const { fetch } = fakeFetch(() => json(body))
    await rejectsWith(resolveLnurlPay(target, { fetch }), 'invalid-response')
  }
})

test('an unavailable service is unreachable', async () => {
  const target = parseLnurlPayTarget('alice@pay.example')!
  await rejectsWith(
    resolveLnurlPay(target, { fetch: fakeFetch(() => json(PAY_REQUEST, { status: 404 })).fetch }),
    'unreachable',
  )
  await rejectsWith(
    resolveLnurlPay(target, {
      fetch: fakeFetch(() => Promise.reject(new TypeError('Failed to fetch'))).fetch,
    }),
    'unreachable',
  )
})

test('an oversize response is refused before it is parsed', async () => {
  const target = parseLnurlPayTarget('alice@pay.example')!
  const padded = { ...PAY_REQUEST, padding: 'x'.repeat(MAX_LNURL_RESPONSE_BYTES) }
  await rejectsWith(
    resolveLnurlPay(target, { fetch: fakeFetch(() => json(padded)).fetch }),
    'invalid-response',
  )
})

test('a service that does not answer in time is unreachable', async () => {
  const target = parseLnurlPayTarget('alice@pay.example')!
  let fire: (() => void) | null = null
  let started!: () => void
  const fetchStarted = new Promise<void>((resolve) => (started = resolve))
  const options: LnurlPayFetchOptions = {
    fetch: fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')))
          started()
        }),
    ).fetch,
    timeoutMs: 5_000,
    setTimer: (callback, ms) => {
      assert.equal(ms, 5_000)
      fire = callback
      return 1
    },
    clearTimer: () => undefined,
  }

  const resolving = resolveLnurlPay(target, options)
  await fetchStarted
  fire!()

  await rejectsWith(resolving, 'unreachable')
})

const REQUEST: LnurlPayRequest = {
  callback: PAY_REQUEST.callback,
  minSendableMsat: 1_000,
  maxSendableMsat: 50_000_000,
}

test('requests the invoice for the amount in msat and returns it after verification', async () => {
  const pr = invoice('lnbc21u', [hashTag(METADATA)])
  const { fetch, calls } = fakeFetch(() => json({ pr, routes: [] }))

  assert.equal(await requestLnurlPayInvoice(REQUEST, 2_100_000, { fetch, network: 'bitcoin' }), pr)

  const url = new URL(calls[0]!.url)
  assert.equal(url.origin + url.pathname, 'https://pay.example/lnurlp/alice/callback')
  assert.equal(url.searchParams.get('token'), 't1')
  assert.equal(url.searchParams.get('amount'), '2100000')
})

test('an amount outside the service range is refused before any request', async () => {
  const { fetch, calls } = fakeFetch(() => json({ pr: 'unused' }))
  for (const amountMsat of [999, 50_000_001, 1_500.5, Number.NaN]) {
    await rejectsWith(
      requestLnurlPayInvoice(REQUEST, amountMsat, { fetch, network: 'bitcoin' }),
      'amount-out-of-range',
    )
  }
  assert.equal(calls.length, 0)
})

test('a returned invoice with another amount or network, or that does not decode, is refused', async () => {
  const returned = [
    invoice('lnbc22u', [hashTag(METADATA)]),
    invoice('lnbc', [hashTag(METADATA)]),
    invoice('lntb21u', [hashTag(METADATA)]),
    invoice('lnbcrt21u', [hashTag(METADATA)]),
    invoice('lnbc22u', [descriptionTag('Pay alice')]),
    invoice('lnbc', [descriptionTag('Pay alice')]),
    invoice('lntbs21u', [descriptionTag('Pay alice')]),
    // Valid bech32, but no room for the timestamp and the signature.
    bech32.encode('lnbc21u', [0, 0, 0, 0, 0, 0, 1], 4_096),
    'lnbc21u1notbech32',
  ]
  for (const pr of returned) {
    const { fetch } = fakeFetch(() => json({ pr }))
    await rejectsWith(
      requestLnurlPayInvoice(REQUEST, 2_100_000, { fetch, network: 'bitcoin' }),
      'invoice-mismatch',
    )
  }
})

test('an invoice with a plain description and no description hash is paid (Wallet of Satoshi shape)', async () => {
  // LUD-06 asks the wallet to check only the amount. Some services send a `d` field and no `h` field.
  const pr = walletOfSatoshiShape('lnbc21u')
  const { fetch } = fakeFetch(() => json({ pr, routes: [] }))

  assert.equal(await requestLnurlPayInvoice(REQUEST, 2_100_000, { fetch, network: 'bitcoin' }), pr)
})

test('the returned invoice is the checked text: trimmed and in lower case', async () => {
  const checked = walletOfSatoshiShape('lnbc21u')
  const separator = checked.lastIndexOf('1')
  const returned = [
    ` ${checked.toUpperCase()}\n`,
    `\t${checked.slice(0, separator).toUpperCase()}${checked.slice(separator)} `,
  ]
  for (const pr of returned) {
    assert.equal(verifyLnurlPayInvoice(pr, { amountMsat: 2_100_000, network: 'bitcoin' }), checked)
    const { fetch } = fakeFetch(() => json({ pr }))
    assert.equal(
      await requestLnurlPayInvoice(REQUEST, 2_100_000, { fetch, network: 'bitcoin' }),
      checked,
    )
  }
})

test('the description hash of the invoice is not checked', () => {
  const expected = { amountMsat: 2_100_000, network: 'bitcoin' } as const
  verifyLnurlPayInvoice(invoice('lnbc21u', [hashTag(METADATA)]), expected)
  verifyLnurlPayInvoice(invoice('lnbc21u', [hashTag(`${METADATA} `)]), expected)
  verifyLnurlPayInvoice(invoice('lnbc21u', []), expected)
})

test('a callback error or a missing invoice is an invalid response', async () => {
  for (const body of [{ status: 'ERROR', reason: 'amount too low' }, { routes: [] }, { pr: 7 }]) {
    const { fetch } = fakeFetch(() => json(body))
    await rejectsWith(
      requestLnurlPayInvoice(REQUEST, 2_100_000, { fetch, network: 'bitcoin' }),
      'invalid-response',
    )
  }
})

test('a spec invoice with only a plain description is accepted for its exact amount', () => {
  verifyLnurlPayInvoice(REAL_INVOICE_2000_SAT, { amountMsat: 2_000_000, network: 'bitcoin' })
  throwsWith(
    () =>
      verifyLnurlPayInvoice(REAL_INVOICE_2000_SAT, { amountMsat: 2_000_001, network: 'bitcoin' }),
    'invoice-mismatch',
  )
  throwsWith(
    () =>
      verifyLnurlPayInvoice(REAL_INVOICE_2000_SAT, { amountMsat: 2_000_000, network: 'signet' }),
    'invoice-mismatch',
  )
})

test('the network of the invoice prefix is exact', () => {
  verifyLnurlPayInvoice(invoice('lntbs21u', [hashTag(METADATA)]), {
    amountMsat: 2_100_000,
    network: 'signet',
  })
  verifyLnurlPayInvoice(invoice('lnbcrt21u', [hashTag(METADATA)]), {
    amountMsat: 2_100_000,
    network: 'regtest',
  })
  throwsWith(
    () =>
      verifyLnurlPayInvoice(invoice('lntbs21u', [hashTag(METADATA)]), {
        amountMsat: 2_100_000,
        network: 'testnet',
      }),
    'invoice-mismatch',
  )
})
