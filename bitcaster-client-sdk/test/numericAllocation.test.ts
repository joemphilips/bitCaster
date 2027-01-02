import assert from 'node:assert/strict'
import test from 'node:test'
import { BitcasterEngineClient } from '../src/engineClient.ts'

const conditionId = 'a'.repeat(64)
const page = 1
const pending = { conditionId, state: 'receiving', paidMsat: 1000 }
const open = { ...pending, state: 'returning', page, amountMsat: 1000 }
const end = {
  ...pending,
  state: 'returned',
  creditedMsat: 999,
  returnedMsat: 900,
  keptMsat: 1,
  completedAt: '2026-12-28T00:00:00.0000000+00:00',
}
const output = { amount: 1000, id: '01' + '1'.repeat(64), B_: '02' + '2'.repeat(64) }
const receipt = {
  conditionId,
  page,
  amountMsat: 1000,
  outputs: [{ ...output, C_: output.B_, dleq: { e: conditionId, s: conditionId } }],
}
const positive = { page, outputs: [output] }
const empty = { page, outputs: [] }
function client(body: unknown, status = 200) {
  let signed: unknown
  return new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: ({ url, method, bodyText }) => {
      signed = { url, method, bodyText }
      return 'Nostr test'
    },
    fetchImpl: async (url, init) => {
      const method = init?.method ?? 'GET'
      assert.deepEqual(signed, { url: String(url), method, bodyText: init?.body })
      assert.equal(
        String(url),
        'https://engine.example/api/v1/markets/' +
          conditionId +
          '/allocation' +
          (method === 'GET' ? '' : '/return'),
      )
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Nostr test')
      return body === undefined ? new Response(null, { status }) : Response.json(body, { status })
    },
  })
}
test('allocation reads strict states and binds both routes to the signer', async () => {
  for (const allocation of [
    { conditionId, state: 'none' },
    pending,
    { ...pending, state: 'live' },
    { ...pending, state: 'closing' },
    open,
    end,
  ]) {
    assert.deepEqual(await client(allocation).getNumericAllocation(conditionId), allocation)
    assert.deepEqual(await client(allocation).returnNumericAllocation(conditionId, empty), {
      state: 'allocation',
      allocation,
    })
  }
  assert.equal(await client(undefined, 404).getNumericAllocation(conditionId), null)
  assert.deepEqual(
    await client(receipt).returnNumericAllocation(conditionId, { page, outputs: [output] }),
    { state: 'paid', response: receipt },
  )
  assert.deepEqual(await client(undefined, 202).returnNumericAllocation(conditionId, positive), {
    state: 'pending',
  })
  assert.deepEqual(await client(pending, 202).returnNumericAllocation(conditionId, empty), {
    state: 'allocation',
    allocation: pending,
  })
})

test('allocation rejects wrong states, fields, amounts, dates and pages', async () => {
  for (const body of [
    null,
    {},
    { ...open, conditionId: 'b'.repeat(64) },
    { ...pending, state: 'Live' },
    { ...pending, paidMsat: 0 },
    { ...pending, paidMsat: 2 ** 53 },
    { ...open, page: 0 },
    { ...open, page: 2 ** 31 },
    { ...open, page: 1.5 },
    { ...open, amountMsat: -1 },
    { ...open, amountMsat: '1' },
    { ...open, extra: 0 },
    { ...pending, page: 1 },
    { conditionId, state: 'none', paidMsat: 1 },
    { ...end, creditedMsat: 1001 },
    { ...end, creditedMsat: 0 },
    { ...end, keptMsat: -1 },
    { ...end, returnedMsat: -1 },
    { ...end, completedAt: 'Sunday' },
    { ...end, completedAt: '2026-12-28T10:00:00.000' },
    { ...end, completedAt: '2026-02-30T00:00:00Z' },
    { ...end, completedAt: '2026-12-28 14:00:00 UTC' },
  ]) {
    await assert.rejects(client(body).getNumericAllocation(conditionId))
  }
  await assert.rejects(client(open, 202).getNumericAllocation(conditionId))
  await assert.rejects(client(open, 202).returnNumericAllocation(conditionId, empty))
  await assert.rejects(client(receipt, 201).returnNumericAllocation(conditionId, empty))
  await assert.rejects(client(open).getNumericAllocation('a'))
})
test('allocation rejects bad receipt or request', async () => {
  const [o] = receipt.outputs
  for (const body of [
    { ...receipt, page: 2 },
    { ...receipt, conditionId: 'b'.repeat(64) },
    { ...receipt, amountMsat: 999, outputs: [{ ...o, amount: 999 }] },
    { ...receipt, amountMsat: 1001 },
    { ...receipt, amountMsat: 2000, outputs: [o, o] },
    { ...receipt, outputs: [] },
    { ...receipt, outputs: [{ ...o, dleq: null }] },
    { ...receipt, extra: 1 },
  ])
    await assert.rejects(client(body).returnNumericAllocation(conditionId, empty))
  for (const bad of [
    { ...empty, page: 0 },
    { ...empty, page: 1.2 },
    { ...empty, amountMsat: 1000 },
    { page, outputs: [output, output] },
    { page, outputs: null },
    { page, outputs: [{ ...output, id: 'bad' }] },
    {
      page,
      outputs: Array.from({ length: 257 }, (_, i) => ({
        ...output,
        B_: '02' + i.toString(16).padStart(64, '0'),
      })),
    },
  ])
    await assert.rejects(client(open).returnNumericAllocation(conditionId, bad))
})
test('allocation conflict codes distinguish a release from a stale page', async () => {
  for (const code of [
    'allocation-none',
    'allocation-not-final',
    'allocation-new-outputs-required',
  ]) {
    assert.deepEqual(await client({ code }, 409).returnNumericAllocation(conditionId, positive), {
      state: 'conflict',
      code,
    })
    await assert.rejects(
      client({ code, allocation: end }, 409).returnNumericAllocation(conditionId, empty),
    )
  }
  const code = 'allocation-wrong-page'
  for (const allocation of [open, end])
    assert.deepEqual(
      await client({ code, allocation }, 409).returnNumericAllocation(conditionId, empty),
      { state: 'conflict', code, allocation },
    )
  for (const body of [
    {},
    { code: 'wrong' },
    { Code: 'allocation-none' },
    { code },
    { code, allocation: pending },
    { code, allocation: { ...open, page: -1 } },
  ])
    await assert.rejects(client(body, 409).returnNumericAllocation(conditionId, empty))
})

test('numeric allocation enforces request-specific responses', async () => {
  for (const [status, body, request] of [
    [202, undefined, empty],
    [202, pending, positive],
    [202, pending, { ...empty, page: 2 }],
    [200, open, positive],
    [409, { code: 'allocation-new-outputs-required' }, empty],
  ])
    await assert.rejects(client(body, status).returnNumericAllocation(conditionId, request))
})
test('numeric allocation checks the minimum on every open page', async () => {
  for (const amountMsat of [1, 999]) {
    const allocation = { ...open, amountMsat }
    await assert.rejects(client(allocation).getNumericAllocation(conditionId))
    await assert.rejects(client(allocation).returnNumericAllocation(conditionId, empty))
    await assert.rejects(
      client({ code: 'allocation-wrong-page', allocation }, 409).returnNumericAllocation(
        conditionId,
        { ...empty, page: 2 },
      ),
    )
  }
  const zero = { ...open, amountMsat: 0 }
  assert.deepEqual(await client(zero).getNumericAllocation(conditionId), zero)
})
