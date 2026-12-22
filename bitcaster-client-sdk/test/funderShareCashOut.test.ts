import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  OutputData,
  pointFromHex,
  type Proof,
} from '@cashu/cashu-ts'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { cashOutFunderShare, type FunderShareStore } from '../src/funderShareCashOut.ts'
import { BitcasterEngineClient, EngineFetchError } from '../src/engineClient.ts'
import type { components } from '../src/generated/api.ts'
import { deriveDurableCustodyWalletId } from '../src/durableCustody.ts'
import { prepareDurableCustodyMintOperationAuthority } from '../src/durableCustodyMintResult.ts'
import { durableCustodyProofOperationSemanticKind } from '../src/durableCustodyProofOperation.ts'
import {
  decodeDurableWalletOperation,
  hydrateDurableWalletMintPreview,
  requireDurableWalletMintJournal,
  requireDurableWalletOperationFromCustody,
  runDurableWalletMintOperation,
  toDurableCustodyProofOperationInput,
  verifyDurableWalletMintResult,
  type DurableFunderShareOperation,
} from '../src/durableWalletOperation.ts'

type Output = components['schemas']['FunderShareBlindedOutput']
const mintUrl = 'https://mint.example'
const conditionId = 'a'.repeat(64)
const accountSubject = 'b'.repeat(64)
const seed = new Uint8Array(64).fill(17)
const scope = { walletId: deriveDurableCustodyWalletId(seed), mintUrl, conditionId, accountSubject }

function privateKey(n: number) {
  return Uint8Array.from([...new Uint8Array(31), n])
}
function keyset(offset: number) {
  const keys = Object.fromEntries(
    [1, 2, 4].map((n) => [n, bytesToHex(secp256k1.getPublicKey(privateKey(n + offset)))]),
  )
  const metadata = { unit: 'msat', input_fee_ppk: 1000 }
  return { ...metadata, keys, id: deriveKeysetId(keys, { ...metadata, versionByte: 1 }) }
}
const first = keyset(0)
const second = keyset(10)

function sign(output: Output, wrong = false) {
  const point = pointFromHex(output.B_)
  const key = privateKey(wrong ? 23 : output.amount + (output.id === first.id ? 0 : 10))
  const { e, s } = createDLEQProof(point, key)
  const C_ = createBlindSignature(point, key, output.id).C_.toHex(true)
  return { ...output, C_, dleq: { e: bytesToHex(e), s: bytesToHex(s) } }
}

function messages(op: DurableFunderShareOperation): Output[] {
  return op.preview.plan.outputs.map(({ blindedMessage: m }) => ({
    ...m,
    amount: Number(m.amount),
  }))
}

function fixture(...answers: string[]) {
  const plans: DurableFunderShareOperation[] = []
  const counters = new Map<string, number>()
  const requests: Output[][] = []
  const imported: Proof[] = []
  let active = first
  let completed: 'paid' | 'paid-elsewhere' | undefined
  let winner: string | undefined
  let calls = 0
  let stop = 0
  function checkpoint() {
    if (++calls === stop) throw new Error('stopped')
  }
  const store: FunderShareStore = {
    async load(key) {
      assert.deepEqual(key, scope)
      checkpoint()
      return completed ? { state: completed } : { state: 'open', plans: structuredClone(plans) }
    },
    async readCounter(key, id) {
      assert.deepEqual(key, scope)
      checkpoint()
      return counters.get(id) ?? null
    },
    async append(key, previousId, op, change) {
      assert.deepEqual(key, scope)
      assert.equal(previousId, plans.at(-1)?.operationId ?? null)
      const { keysetId, counterStart, counterCount } = op.preview.plan
      assert.deepEqual(change, {
        keysetId,
        expectedNextCounter: counters.get(keysetId) ?? null,
        nextCounter: counterStart + counterCount,
      })
      assert.equal(counterStart, counters.get(keysetId) ?? 0)
      counters.set(keysetId, change.nextCounter)
      plans.push(structuredClone(op))
      checkpoint()
    },
    async close(key, expected, result) {
      assert.deepEqual(key, scope)
      assert.deepEqual(expected, plans)
      assert.ok(plans.length && !completed)
      if (result.state === 'paid') {
        winner = result.operationId
        assert.ok(plans.some((op) => op.operationId === winner))
        imported.push(...result.proofs)
      }
      if (result.state !== 'not-payable') completed = result.state
      plans.length = 0
      checkpoint()
    },
  }
  const keysets = () => [first, second].map((k) => ({ ...k, active: k === active }))
  const mint = {
    mintUrl,
    getKeySets: async () => ({ keysets: keysets() }),
    getKeys: async (id?: string) => ({ keysets: keysets().filter((k) => k.id === id) }),
    restore: async ({ outputs }: { outputs: { B_: string }[] }) => ({
      outputs: outputs.filter(({ B_ }) => signed.has(B_)),
    }),
  }
  const signed = new Set<string>()
  let paid: Output[] | undefined
  const engine = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: () => 'Nostr test',
    async fetchImpl(url, init) {
      assert.ok(String(url).endsWith('/' + conditionId + '/funder-share/payment'))
      const sent: Output[] = JSON.parse(String(init?.body)).outputs
      assert.deepEqual(sent, messages(plans.at(-1)!))
      requests.push(sent)
      const answer = answers.shift() ?? 'paid'
      if (answer === 'lost') {
        paid = sent
        for (const { B_ } of sent) signed.add(B_)
        throw new EngineFetchError('lost 200')
      }
      if (answer === 'pending') return new Response(null, { status: 202 })
      if (answer === 'gateway') return new Response('Bad gateway', { status: 502 })
      if (answer === 'busy' || answer === 'limited')
        return Response.json(
          { code: 'funder-share-unavailable' },
          { status: answer === 'busy' ? 503 : 429 },
        )
      if (answer === 'rotate') active = second
      if (['fresh', 'rotate', 'not-final', 'nothing-payable', 'unknown'].includes(answer)) {
        const suffix = ['fresh', 'rotate'].includes(answer) ? 'new-outputs-required' : answer
        return Response.json({ code: 'funder-share-' + suffix }, { status: 409 })
      }
      const source = paid ?? (answer === 'older' ? requests[0] : sent)
      const outputs = source.map((o) => sign(o, answer === 'wrong-key'))
      if (answer === 'partial') outputs.pop()
      if (answer === 'reverse') outputs.reverse()
      if (answer === 'duplicate') outputs[1] = outputs[0]
      if (answer === 'mixed') outputs[0] = sign(requests[0][0])
      if (answer === 'wrong-id') {
        for (const [i, o] of source.entries()) outputs[i] = sign({ ...o, id: second.id })
      }
      if (answer === 'wrong-denom') {
        for (const [i, o] of source.entries())
          outputs[i] = sign({ ...o, amount: source[1 - i].amount })
      }
      if (answer === 'missing') delete outputs[0].dleq
      if (answer.startsWith('foreign')) {
        for (const [i, o] of outputs.entries()) {
          if (answer === 'foreign-mixed' && i === 1) break
          const data = OutputData.createSingleData(o.amount, o.id, 'other' + i, 8n)
          outputs[i] = sign({ ...o, B_: data.blindedMessage.B_ }, answer === 'foreign-bad')
        }
      }
      return Response.json({
        conditionId: answer === 'condition' ? accountSubject : conditionId,
        amountMsat: answer === 'amount' ? 7 : 6,
        outputs,
      })
    },
  })
  return {
    plans,
    counters,
    requests,
    imported,
    mint,
    signed,
    get winner() {
      return winner
    },
    stopAfter(n: number) {
      stop = n
    },
    run: (amountMsat = 6) =>
      cashOutFunderShare({
        mintUrl,
        conditionId,
        accountSubject,
        seed,
        amountMsat,
        store,
        mint,
        engine,
      }),
  }
}

test('funder-share round trips through custody as an output-only receive, excluded from mint recovery', async () => {
  const f = fixture('pending')
  await f.run()
  const op = f.plans[0]
  assert.equal(op.kind, 'funder-share')
  assert.deepEqual(decodeDurableWalletOperation(JSON.parse(JSON.stringify(op))), op)
  const custody = toDurableCustodyProofOperationInput(op)
  assert.deepEqual(requireDurableWalletOperationFromCustody(custody), op)
  assert.deepEqual(custody.inputs, [])
  assert.deepEqual(
    custody.outputs.receive.map((o) => o.blindedMessage),
    f.requests[0],
  )
  assert.equal(durableCustodyProofOperationSemanticKind(custody.kind), 'generic-receive')
  const { facts } = prepareDurableCustodyMintOperationAuthority({
    operation: custody,
    keysets: [
      {
        canonicalMintUrl: mintUrl,
        id: first.id,
        keys: first.keys,
        unit: 'msat',
        inputFeePpk: 1000,
        finalExpiry: null,
        identity: { kind: 'regular' },
      },
    ],
  })
  assert.equal(facts.binding.stage, 'receive')
  assert.throws(() => hydrateDurableWalletMintPreview(op), /not a mint/)
  assert.throws(() => verifyDurableWalletMintResult(op, []), /not a mint/)
  assert.throws(() => requireDurableWalletMintJournal({ ...custody, unit: 'msat' }), /not a mint/)
  await assert.rejects(
    runDurableWalletMintOperation({
      mode: 'recover',
      operationId: op.operationId,
      store: { loadOperation: async () => ({ operation: op, state: 'prepared', result: null }) },
    }),
    /not a mint/,
  )
})

test('strict operation and nested plan decoding, including exact private material and range', async () => {
  const f = fixture('pending')
  await f.run()
  const op = f.plans[0]
  const p = op.preview
  const plan = p.plan
  const [output, other] = plan.outputs
  const message = output.blindedMessage
  const replace = (patch: object) => ({ ...op, preview: { ...p, plan: { ...plan, ...patch } } })
  const invalid = [
    ...[
      { schemaVersion: 2 },
      { unit: 'sat' },
      { kind: 'wallet-mint' },
      { operationId: 'x' },
      { mintUrl: mintUrl + '/' },
      { inputs: [] },
    ].map((patch) => ({ ...op, ...patch })),
    ...[
      { conditionId: 'x' },
      { accountSubject: '' },
      { walletId: 'wallet' },
      { amountMsat: 7 },
      { amountMsat: 6.1 },
      { unknown: true },
    ].map((patch) => ({ ...op, preview: { ...p, ...patch } })),
    ...[
      { schemaVersion: 0 },
      { keysetId: second.id },
      { counterStart: -1 },
      { counterStart: 2 ** 31 - 1 },
      { counterCount: 1 },
      { outputs: [] },
      { outputs: [output, output] },
      { outputs: [other, output] },
    ].map(replace),
    ...[
      { secret: other.secret },
      { blindingFactor: '0' },
      { ephemeralE: message.B_ },
      { extra: 1 },
      ...[{ B_: 'bad' }, { amount: '0' }, { id: second.id }].map((m) => ({
        blindedMessage: { ...message, ...m },
      })),
    ].map((fields) => replace({ outputs: [{ ...output, ...fields }, other] })),
  ]
  for (const value of invalid) assert.throws(() => decodeDurableWalletOperation(value))
  for (const obj of [op, p, plan, output, message]) {
    for (const field of Object.keys(obj)) {
      const saved = obj[field]
      delete obj[field]
      assert.throws(() => decodeDurableWalletOperation(op), field)
      obj[field] = saved
    }
  }
})

test('exact greedy payment, no fee and no second import on repeat', async () => {
  const f = fixture()
  assert.equal(await f.run(), 'paid')
  assert.deepEqual(
    f.requests[0].map((o) => o.amount),
    [4, 2],
  )
  assert.deepEqual(
    f.imported.map((p) => p.amount.toNumber()),
    [4, 2],
  )
  assert.equal(await f.run(), 'paid')
  assert.equal(f.requests.length, 1)
  assert.equal(f.imported.length, 2)
})

for (const answer of ['lost', 'pending', 'busy', 'gateway', 'limited']) {
  test(answer + ' leaves the same plan for explicit retry', async () => {
    const f = fixture(answer)
    assert.equal(await f.run(), 'pending')
    await assert.rejects(f.run(7))
    assert.equal(f.requests.length, 1)
    assert.equal(await f.run(), 'paid')
    assert.deepEqual(f.requests[1], f.requests[0])
    assert.equal(f.counters.get(first.id), 2)
  })
}

test('replacement signs on the new keyset, or the original plan wins after rotation', async () => {
  for (const answer of ['paid', 'older']) {
    const f = fixture('rotate', answer)
    assert.equal(await f.run(), 'paid')
    assert.deepEqual(
      f.requests.map((r) => r[0].id),
      [first.id, second.id],
    )
    assert.equal(f.imported[0].id, answer === 'older' ? first.id : second.id)
  }
})

test('at most one replacement per call, then resend newest and accept oldest', async () => {
  const f = fixture('fresh', 'fresh', 'older')
  assert.equal(await f.run(), 'pending')
  assert.equal(f.plans.length, 2)
  const [a, b] = f.plans
  assert.notEqual(a.operationId, b.operationId)
  assert.equal(b.preview.plan.counterStart, 2)
  assert.equal(await f.run(), 'paid')
  assert.deepEqual(f.requests[2], f.requests[1])
  assert.equal(f.winner, a.operationId)
})

test('reload verifies the inactive original keyset and rejects substituted keys', async () => {
  const f = fixture('rotate', 'pending', 'older', 'older')
  assert.equal(await f.run(), 'pending')
  const lookup = f.mint.getKeys
  f.mint.getKeys = async () => ({ keysets: [{ ...first, active: false, keys: second.keys }] })
  await assert.rejects(f.run(), /invalid regular/)
  assert.equal(f.plans.length, 2)
  assert.equal(f.imported.length, 0)
  f.mint.getKeys = lookup
  assert.equal(await f.run(), 'paid')
  assert.equal(f.imported[0].id, first.id)
})

test('reject a foreign mint or inactive keyset before reserving or sending', async () => {
  const f = fixture()
  f.mint.mintUrl = 'https://other.example'
  await assert.rejects(f.run(), /wallet/)
  f.mint.mintUrl = mintUrl
  f.mint.getKeySets = async () => ({ keysets: [{ ...first, active: false }] })
  await assert.rejects(f.run(), /active regular/)
  assert.equal(f.requests.length, 0)
  assert.equal(f.counters.size, 0)
})

for (const answer of ['foreign', 'not-final', 'nothing-payable']) {
  test(answer + ' closes without credit', async () => {
    const f = fixture('fresh', answer)
    assert.equal(await f.run(), answer === 'foreign' ? 'paid-elsewhere' : 'not-payable')
    assert.equal(f.plans.length, 0)
    assert.equal(f.imported.length, 0)
  })
}

for (const answer of ['not-final', 'nothing-payable']) {
  test(answer + ' keeps a plan that the mint signed, and a later answer pays it', async () => {
    const f = fixture('lost', answer, 'paid')
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(f.plans.length, 1)
    assert.equal(await f.run(), 'paid')
    assert.equal(f.imported.length, 2)
  })

  test(answer + ' keeps an older signed plan and an unknown mint state', async () => {
    const f = fixture('fresh', 'pending', answer, answer, answer)
    assert.equal(await f.run(), 'pending')
    for (const { B_ } of f.requests[0]) f.signed.add(B_)
    assert.equal(await f.run(), 'pending')
    f.signed.clear()
    const { restore } = f.mint
    f.mint.restore = async () => {
      throw new Error('mint offline')
    }
    assert.equal(await f.run(), 'pending')
    assert.equal(f.plans.length, 2)
    // One signed output is not a swap: another use of the seed signed it.
    f.mint.restore = restore
    f.signed.add(f.requests[0][0].B_)
    assert.equal(await f.run(), 'not-payable')
    assert.equal(f.plans.length, 0)
    assert.equal(f.imported.length, 0)
  })
}

const invalid = [
  'partial',
  'reverse',
  'mixed',
  'duplicate',
  'condition',
  'amount',
  'wrong-id',
  'wrong-denom',
  'wrong-key',
  'missing',
  'foreign-bad',
  'foreign-mixed',
  'unknown',
]
for (const answer of invalid) {
  test(answer + ' cannot close any attempt', async () => {
    const f = fixture('fresh', answer)
    await assert.rejects(f.run())
    assert.equal(f.plans.length, 2)
    assert.equal(f.imported.length, 0)
  })
}

test('stop after each store call including atomic close, then resume', async () => {
  for (let n = 1; n <= 6; n++) {
    const f = fixture('fresh', 'paid')
    f.stopAfter(n)
    await assert.rejects(f.run(), /stopped/)
    assert.equal(await f.run(), 'paid')
    assert.equal(f.imported.length, 2)
    assert.equal(f.plans.length, 0)
  }
})

test('random answer sequences preserve durable dispatch and single exact credit', async () => {
  const choices = [
    'fresh',
    'rotate',
    'pending',
    'limited',
    'busy',
    'lost',
    'paid',
    'older',
    'foreign',
    'not-final',
    'partial',
    'wrong-key',
  ]
  let state = 421
  for (let i = 0; i < 20; i++) {
    const answers = Array.from({ length: 6 }, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return choices[state % choices.length]
    })
    const f = fixture(...answers)
    for (let j = 0; j <= answers.length; j++) {
      try {
        await f.run()
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error
        assert.match(String(error), /output|amount|DLEQ|plan|payment/i)
      }
      const total = f.imported.reduce((n, p) => n + p.amount.toNumber(), 0)
      assert.ok(total === 0 || total === 6)
      assert.equal(new Set(f.imported.map((p) => p.secret)).size, f.imported.length)
    }
  }
})
