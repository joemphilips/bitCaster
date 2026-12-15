import {
  decryptNip17PaymentRequestMessage,
  encodeNip17PaymentRequestNprofile,
} from '../src/nip17PaymentRequest.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nprofileEncode } from 'nostr-tools/nip19'
import { isDeepStrictEqual } from 'node:util'
import { Amount, getEncodedTokenV4, PaymentRequest } from '@cashu/cashu-ts'
import {
  payCashuPaymentRequest,
  reviewCashuPaymentRequest,
  createAmountlessCashuPaymentRequest,
  derivePaymentRequestReceiveKeyPair,
  readPendingCashuPaymentRequestMessage,
  type PendingCashuPaymentRequestBinding,
} from '../src/paymentRequest.ts'

// Public NUT-18 example transport.
const NPROFILE =
  'nprofile1qy28wumn8ghj7un9d3shjtnyv9kh2uewd9hsz9mhwden5te0wfjkccte9curxven9eehqctrv5hszrthwden5te0dehhxtnvdakqqgydaqy7curk439ykptkysv7udhdhu68sucm295akqefdehkf0d495cwunl5'
const pending: PendingCashuPaymentRequestBinding = {
  id: 'request-a',
  mintUrl: 'https://mint.example',
  walletScopeId: 'wallet-a',
}
const proof = { id: 'keyset', secret: 'fixture-proof', C: 'fixture-signature', amount: 42 }
const payload = { id: pending.id, mint: pending.mintUrl, unit: 'msat', proofs: [proof] }

function readMessage(
  content: string,
  binding: PendingCashuPaymentRequestBinding | undefined = pending,
) {
  return readPendingCashuPaymentRequestMessage({
    content,
    walletScopeId: 'wallet-a',
    readPending: () => binding,
  })
}

test('amountless NUT-18 request roundtrip keeps exact id, mint, msat, and NIP-17 transport', () => {
  const created = createAmountlessCashuPaymentRequest({
    id: pending.id,
    mintUrl: 'https://MINT.example/',
    nprofile: NPROFILE,
  })
  const decoded = PaymentRequest.fromEncodedRequest(created.encoded)
  assert.equal(decoded.id, pending.id)
  assert.equal(decoded.amount, undefined)
  assert.equal(decoded.unit, 'msat')
  assert.equal(decoded.singleUse, false)
  assert.ok(isDeepStrictEqual(decoded.mints, [pending.mintUrl]))
  assert.ok(
    isDeepStrictEqual(decoded.transport, [
      {
        type: 'nostr',
        target: NPROFILE,
        tags: [['n', '17']],
      },
    ]),
  )
})

test('receive identity uses only the first 32 bytes of the 64-byte wallet seed', () => {
  const seed = new Uint8Array(64).fill(1)
  const original = seed.slice()
  const first = derivePaymentRequestReceiveKeyPair(seed)
  seed.fill(2, 32)
  const second = derivePaymentRequestReceiveKeyPair(seed)
  assert.equal(first.publicKey, second.publicKey)
  assert.ok(isDeepStrictEqual(first.privateKey, original.slice(0, 32)), 'receive key changed')
  first.privateKey.fill(3)
  assert.ok(isDeepStrictEqual(seed.slice(0, 32), original.slice(0, 32)), 'seed was modified')
})

test('invalid receive seed fails with a constant error without private material', () => {
  assert.throws(() => derivePaymentRequestReceiveKeyPair(new Uint8Array(32)), {
    message: 'payment receive identity requires a 64-byte wallet seed',
  })
  assert.throws(() => derivePaymentRequestReceiveKeyPair(new Uint8Array(64)), {
    message: 'payment receive identity has an invalid private key',
  })
})

test('pending message accepts numeric amounts and real Cashu Amount JSON strings', () => {
  for (const amount of [42, Amount.from(42)]) {
    const content = JSON.stringify({
      ...payload,
      mint: 'https://MINT.example/',
      proofs: [{ ...proof, amount }],
    })
    const matched = readMessage(content)
    assert.ok(matched !== null, 'matching payment was ignored')
    assert.equal(matched.payload.id, pending.id)
    assert.equal(matched.normalizedMint, pending.mintUrl)
    assert.equal(matched.unit, 'msat')
  }
})

test('pending message refuses missing request, mismatched id, wallet scope, and mint', () => {
  const content = JSON.stringify(payload)
  for (const binding of [
    undefined,
    { ...pending, id: 'other-request' },
    { ...pending, walletScopeId: 'wallet-b' },
    { ...pending, mintUrl: 'https://other.example' },
  ]) {
    const matched = readPendingCashuPaymentRequestMessage({
      content,
      walletScopeId: 'wallet-a',
      readPending: () => binding,
    })
    assert.ok(matched === null, 'foreign pending binding was accepted')
  }
})

test('malformed or unrelated messages never escape validation or confer proof validity', () => {
  for (const content of [
    'not JSON',
    'null',
    '[]',
    '{}',
    JSON.stringify({ ...payload, id: 1 }),
    JSON.stringify({ ...payload, mint: {} }),
    JSON.stringify({ ...payload, proofs: {} }),
    JSON.stringify({ ...payload, proofs: [] }),
    JSON.stringify({ ...payload, proofs: [null] }),
    JSON.stringify({ ...payload, proofs: [{ ...proof, secret: {} }] }),
    JSON.stringify({ ...payload, proofs: [{ ...proof, amount: {} }] }),
    JSON.stringify({ ...payload, proofs: [{ ...proof, amount: Number.MAX_SAFE_INTEGER + 1 }] }),
    JSON.stringify({ ...payload, proofs: [{ ...proof, amount: 0 }] }),
    ...[
      '0x2a',
      '4.2e1',
      '+42',
      ' 42',
      '42 ',
      '042',
      '42.0',
      '0',
      '-42',
      '',
      '9007199254740992',
    ].map((amount) => JSON.stringify({ ...payload, proofs: [{ ...proof, amount }] })),
    JSON.stringify({ ...payload, unit: 'btc' }),
    JSON.stringify({ ...payload, unit: 'sat' }),
  ]) {
    assert.ok(readMessage(content) === null, 'malformed payment was accepted')
  }
  // These placeholder signatures pass only transport shape validation.
  // The caller must use its existing durable proof verification and credit path.
  assert.ok(readMessage(JSON.stringify(payload)) !== null)
})

const receiver = derivePaymentRequestReceiveKeyPair(new Uint8Array(64).fill(2))
const nprofile = encodeNip17PaymentRequestNprofile(receiver.publicKey, ['wss://relay.example'])
function requestInput(amount?: number) {
  const request = createAmountlessCashuPaymentRequest({ ...pending, nprofile }).request
  if (amount !== undefined) request.amount = Amount.from(amount)
  return { encoded: request.toEncodedRequest(), mintUrl: pending.mintUrl }
}
const keysetId = '01' + '11'.repeat(32)
const token = getEncodedTokenV4({
  mint: pending.mintUrl,
  unit: 'msat',
  proofs: [{ ...proof, amount: Amount.from(42), id: keysetId, C: '02' + '22'.repeat(32) }],
})

test('only explicit or fixed positive msat reach the durable send and the receiver can decrypt the payment', async (t) => {
  const wraps: unknown[] = []
  const urls: string[] = []
  class Relay {
    onopen?: () => void
    onmessage?: (message: { data: string }) => void
    constructor(url: string) {
      urls.push(url)
      queueMicrotask(() => this.onopen?.())
    }
    send(frame: string) {
      const [, wrap] = JSON.parse(frame)
      wraps.push(wrap)
      this.onmessage?.({ data: JSON.stringify(['OK', wrap.id, true, '']) })
    }
    close() {}
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = Relay as unknown as typeof WebSocket
  t.after(() => {
    globalThis.WebSocket = original
  })
  assert.equal(reviewCashuPaymentRequest(requestInput()).amountMsat, null)
  for (const input of [requestInput(42), { ...requestInput(), amountMsat: 42 }]) {
    const preview = { mintUrl: pending.mintUrl, unit: 'msat', amountMsat: 42 }
    assert.deepEqual(reviewCashuPaymentRequest(input), preview)
    await payCashuPaymentRequest(input, async (payment) => {
      assert.deepEqual(payment, preview)
      return { token, keysetIds: [keysetId] }
    })
    const message = decryptNip17PaymentRequestMessage({
      wrap: wraps.pop(),
      privateKey: receiver.privateKey,
    })
    assert.ok(message)
    const received = readMessage(message.content)
    assert.ok(received)
    assert.equal(received.payload.proofs[0].id, keysetId)
    assert.equal(Number(received.payload.proofs[0].amount), 42)
    assert.ok(received.payload.proofs[0].secret === proof.secret)
  }
  for (const keysetIds of [[], [keysetId.slice(0, 16)], [keysetId, keysetId.slice(0, -1) + '2']]) {
    await assert.rejects(
      payCashuPaymentRequest(requestInput(42), async () => ({ token, keysetIds })),
      { code: 'pending' },
    )
  }
  assert.deepEqual(urls, ['wss://relay.example', 'wss://relay.example'])
})

test('plain WebSocket hints need development permission and an exact loopback address', () => {
  const review = (relay: string, allowLoopbackRelay?: boolean) => {
    const nprofile = nprofileEncode({ pubkey: receiver.publicKey, relays: [relay] })
    const { encoded } = createAmountlessCashuPaymentRequest({ ...pending, nprofile })
    return reviewCashuPaymentRequest({ encoded, mintUrl: pending.mintUrl, allowLoopbackRelay })
  }
  assert.throws(() => review('ws://localhost:7777'), { code: 'transport' })
  assert.equal(review('ws://localhost:7777', true).unit, 'msat')
  assert.throws(() => review('ws://192.168.0.1', true), { code: 'transport' })
})

test('refuse wrong transport, mint, unit, lock or amount before wallet access with constant errors', async () => {
  const original = PaymentRequest.fromEncodedRequest(requestInput().encoded)
  const transport = original.transport![0]
  let sends = 0
  const send = async () => {
    sends++
    return { token, keysetIds: [keysetId] }
  }
  for (const [code, fields] of [
    ['transport', { transport: [] }],
    ['transport', { transport: [{ ...transport, type: 'post' }] }],
    ['transport', { transport: [transport, { ...transport, type: 'post' }] }],
    ['transport', { transport: [{ ...transport, tags: [['n', '4']] }] }],
    ['transport', { transport: [{ ...transport, target: 'nprofile1private' }] }],
    [
      'transport',
      {
        transport: [
          { ...transport, target: encodeNip17PaymentRequestNprofile(receiver.publicKey, []) },
        ],
      },
    ],
    ['mint', { mints: ['https://foreign.example'] }],
    ['mint', { mints: [pending.mintUrl, 'https://foreign.example'] }],
    ['mint', { mints: [pending.mintUrl + '?private'] }],
    ['unit', { unit: 'sat' }],
    ['invalid', { nut10: { kind: 'P2PK', data: 'private' } }],
    ['amount', { amount: Amount.from(0) }],
    ['amount', { amount: Amount.from('9007199254740992') }],
  ] as const) {
    const request = Object.assign(PaymentRequest.fromEncodedRequest(requestInput().encoded), fields)
    await assert.rejects(
      payCashuPaymentRequest(
        { ...requestInput(), encoded: request.toEncodedRequest(), amountMsat: 42 },
        send,
      ),
      { code },
    )
  }
  for (const input of [
    requestInput(),
    { ...requestInput(42), amountMsat: 43 },
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((amountMsat) => ({
      ...requestInput(),
      amountMsat,
    })),
  ]) {
    await assert.rejects(payCashuPaymentRequest(input, send), { code: 'amount' })
  }
  await assert.rejects(
    payCashuPaymentRequest({ ...requestInput(), encoded: 'creqAprivate' }, send),
    { code: 'invalid' },
  )
  assert.equal(sends, 0)
})

test('wallet refusal and indeterminate delivery do not expose diagnostics or submit substitute proofs', async () => {
  await assert.rejects(
    payCashuPaymentRequest(requestInput(42), async () => {
      throw new Error('private')
    }),
    { code: 'send', message: 'Cashu payment request: send' },
  )
  for (const result of ['private', token]) {
    await assert.rejects(
      payCashuPaymentRequest(requestInput(41), async () => ({
        token: result,
        keysetIds: [keysetId],
      })),
      { code: 'pending', message: 'Cashu payment request: pending' },
    )
  }
})

test('a relay rejection keeps the original transfer pending and does not expose the relay message', async (t) => {
  let sends = 0
  let closed = false
  class RejectingRelay {
    onopen?: () => void
    onmessage?: (message: { data: string }) => void
    constructor() {
      queueMicrotask(() => this.onopen?.())
    }
    send(frame: string) {
      this.onmessage?.({ data: JSON.stringify(['OK', 'wrong-id', true, '']) })
      this.onmessage?.({
        data: JSON.stringify(['OK', JSON.parse(frame)[1].id, false, 'private-marker']),
      })
    }
    close() {
      closed = true
    }
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = RejectingRelay as unknown as typeof WebSocket
  t.after(() => {
    globalThis.WebSocket = original
  })
  await assert.rejects(
    payCashuPaymentRequest(requestInput(42), async () => {
      sends++
      return { token, keysetIds: [keysetId] }
    }),
    { code: 'pending', message: 'Cashu payment request: pending' },
  )
  assert.equal(sends, 1)
  assert.ok(closed)
})
