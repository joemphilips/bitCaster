import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import {
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  hashToCurve,
  Mint,
  OutputData,
  pointFromHex,
  type Proof,
} from '@cashu/cashu-ts'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  cashOutFunderShare,
  type FunderShareScope,
  type FunderShareStore,
} from '../src/funderShareCashOut.ts'
import {
  BitcasterEngineClient,
  EngineClientError,
  EngineFetchError,
  type FunderSharePaymentResult,
} from '../src/engineClient.ts'
import type { components } from '../src/generated/api.ts'
import {
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyWalletId,
} from '../src/durableCustody.ts'
import { prepareDurableCustodyMintOperationAuthority } from '../src/durableCustodyMintResult.ts'
import { durableCustodyProofOperationSemanticKind } from '../src/durableCustodyProofOperation.ts'
import {
  decodeDurableWalletOperation,
  hydrateDurableWalletMintPreview,
  requireDurableWalletMintJournal,
  requireDurableWalletOperationFromCustody,
  runDurableWalletMintOperation,
  serializeDurableFunderShareOperation,
  toDurableCustodyProofOperationInput,
  verifyDurableWalletMintResult,
  type DurableFunderShareOperation,
} from '../src/durableWalletOperation.ts'
import {
  boundary,
  checkFunderShareSequences,
  type Share,
  type ShareWorld,
  type StoredShares,
} from './support/funderShareSequences.ts'
import { checkChangedSamples, mulberry32 } from './support/changedSample.ts'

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

/** The request of a client of the same seed whose cursor stands at this counter. */
function planAt(counter: number, id = first.id): Output[] {
  return [4, 2].map((amount, i) => {
    const { B_ } = OutputData.createSingleDeterministicData(
      amount,
      seed,
      counter + i,
      id,
    ).blindedMessage
    return { amount, id, B_ }
  })
}

function fixture(...answers: (string | Response)[]) {
  const plans: DurableFunderShareOperation[] = []
  const counters = new Map<string, number>()
  /** Each counter of each plan that was ever stored. */
  const saved: string[] = []
  const requests: Output[][] = []
  /** Requests that the engine accepted. Each of them can still commit at the mint. */
  const inFlight: Output[][] = []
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
      for (let i = 0; i < counterCount; i++) saved.push(`${keysetId}:${counterStart + i}`)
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
      completed = result.state
      plans.length = 0
      checkpoint()
    },
  }
  const keysets = () => [first, second].map((k) => ({ ...k, active: k === active }))
  const mint = {
    mintUrl,
    getKeySets: async () => ({ keysets: keysets() }),
    getKeys: async (id?: string) => ({ keysets: keysets().filter((k) => k.id === id) }),
    // An honest mint. Its empty answer before a late commit must not end a plan.
    restore: async ({ outputs }: { outputs: { B_: string }[] }) => ({
      outputs: outputs.filter(({ B_ }) => signed.has(B_)),
    }),
  }
  const signed = new Set<string>()
  let paid: Output[] | undefined
  /** The swap of this or another client reaches the mint, at most once for the account. */
  function commit(outputs: Output[]) {
    if (paid) return
    paid = outputs
    for (const { B_ } of outputs) signed.add(B_)
  }
  const engine = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: () => 'Nostr test',
    async fetchImpl(url, init) {
      assert.ok(String(url).endsWith('/' + conditionId + '/funder-share/payment'))
      const sent: Output[] = JSON.parse(String(init?.body)).outputs
      assert.deepEqual(sent, messages(plans.at(-1)!))
      requests.push(sent)
      const answer = answers.shift() ?? 'paid'
      if (typeof answer !== 'string') return answer
      if (['lost', 'in-flight', 'pending'].includes(answer)) inFlight.push(sent)
      if (answer === 'lost') commit(sent)
      if (answer === 'lost' || answer === 'in-flight') throw new EngineFetchError('lost answer')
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
      const outputs = source.map((o, i) =>
        sign(o, answer === 'wrong-key' || answer === 'wrong-key-' + i),
      )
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
      if (answer === 'other-keyset') for (const o of outputs) o.id = second.id
      if (answer === 'unknown-keyset') for (const o of outputs) o.id = '01' + 'e'.repeat(64)
      if (answer === 'two-keysets') outputs[1] = sign({ ...source[1], id: second.id })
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
        amountMsat: answer === 'amount' ? 7 : source.reduce((sum, o) => sum + o.amount, 0),
        outputs,
      })
    },
  })
  const input = { mintUrl, conditionId, accountSubject, seed, amountMsat: 6, store, mint, engine }
  return {
    input,
    plans,
    counters,
    answers,
    saved,
    requests,
    inFlight,
    commit,
    imported,
    mint,
    get winner() {
      return winner
    },
    stopAfter(n: number) {
      stop = calls + n
    },
    run: (amountMsat = 6) => cashOutFunderShare({ ...input, amountMsat }),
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

test('reject a short seed and invalid amounts before reading a paid share', async (t) => {
  const f = fixture()
  const load = t.mock.method(f.input.store, 'load', async () => ({ state: 'paid' }))
  await assert.rejects(cashOutFunderShare({ ...f.input, seed: seed.slice(0, 32) }))
  for (const amount of [0, -1, 0.5, 2 ** 53]) await assert.rejects(f.run(amount))
  assert.equal(load.mock.callCount(), 0)
})

test('reject intact plans from another scope or derivation before dispatch', async () => {
  const f = fixture('pending')
  await f.run()
  const { preview } = f.plans[0]
  for (const op of [
    serializeDurableFunderShareOperation('https://other.example', preview),
    ...[
      { walletId: deriveDurableCustodyWalletId(new Uint8Array(64)) },
      { accountSubject: 'c'.repeat(64) },
      { conditionId: 'd'.repeat(64) },
      { plan: { ...preview.plan, counterStart: 1 } },
    ].map((patch) => serializeDurableFunderShareOperation(mintUrl, { ...preview, ...patch })),
  ]) {
    f.plans[0] = op
    await assert.rejects(f.run())
    assert.equal(f.requests.length, 1)
  }
})

test('only uncertain failures leave a pending response, and only a conflict can replace', async () => {
  const f = fixture()
  const fail = (error: Error) =>
    cashOutFunderShare({
      ...f.input,
      engine: {
        async requestFunderSharePayment() {
          throw error
        },
      },
    })
  for (const error of [
    new TypeError(),
    new DOMException('', 'AbortError'),
    new DOMException('', 'TimeoutError'),
    new EngineClientError(500, ''),
  ])
    assert.equal(await fail(error), 'pending')
  for (const error of [
    new DOMException('', 'DataError'),
    Object.assign(new Error(), { status: 500 }),
    new EngineClientError(400, '', 'funder-share-new-outputs-required'),
    new EngineClientError(409, '', 'funder-share-unknown'),
  ])
    await assert.rejects(fail(error), (caught) => caught === error)
  assert.equal(f.plans.length, 1)
  assert.equal(f.counters.get(first.id), 2)
})

test('a custom engine cannot credit an unknown state or another condition', async () => {
  const f = fixture('pending')
  await f.run()
  const response = { conditionId, amountMsat: 6, outputs: f.requests[0].map((o) => sign(o)) }
  for (const result of [
    { state: 'unknown', response },
    { state: 'paid', response: { ...response, conditionId: accountSubject } },
  ]) {
    await assert.rejects(
      cashOutFunderShare({
        ...f.input,
        engine: { requestFunderSharePayment: async () => result as FunderSharePaymentResult },
      }),
    )
    assert.equal(f.plans.length, 1)
    assert.equal(f.imported.length, 0)
  }
})

test('exact greedy payment, no fee and no second import on repeat', async () => {
  const f = fixture()
  const lookup = f.mint.getKeys
  f.mint.getKeys = async (id) => {
    assert.equal(f.requests.length, 0, 'already verified keys remain usable after dispatch')
    return lookup(id)
  }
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

for (const answer of ['foreign', 'foreign-mixed', 'mixed', 'wrong-id', 'wrong-denom']) {
  test(answer + ' closes without credit, because it is not exactly one plan', async () => {
    const f = fixture('fresh', answer)
    assert.equal(await f.run(), 'paid-elsewhere')
    assert.equal(await f.run(), 'paid-elsewhere')
    assert.equal(f.requests.length, 2)
    assert.equal(f.plans.length, 0)
    assert.equal(f.imported.length, 0)
  })
}

test('two stored plans that share a counter are refused before a request', async () => {
  const f = fixture('pending')
  assert.equal(await f.run(), 'pending')
  f.plans.push(structuredClone(f.plans[0]))
  await assert.rejects(f.run(), /Overlapping funder share plans/)
  assert.equal(f.requests.length, 1)
})

test('the outputs of one plan in another order are its payment', async () => {
  const f = fixture('fresh', 'reverse')
  assert.equal(await f.run(), 'paid')
  assert.deepEqual(
    f.imported.map((p) => p.amount.toNumber()),
    [4, 2],
  )
})

for (const [name, cursor, replaced, payment] of [
  ['shares the last output of the plan', 0, false, 1],
  ['shares the first output of the plan', 1, false, 0],
  ['lies over two plans', 0, true, 1],
] as const) {
  test('a payment of the same seed that ' + name + ' ends only with valid signatures', async () => {
    const f = fixture()
    f.counters.set(first.id, cursor)
    f.answers.push(...(replaced ? ['fresh', 'in-flight'] : ['in-flight']))
    assert.equal(await f.run(), 'pending')
    const plans = structuredClone(f.plans)
    assert.equal(plans.length, replaced ? 2 : 1)
    f.commit(planAt(payment))
    for (const output of [0, 1]) {
      f.answers.push('wrong-key-' + output)
      await assert.rejects(f.run(), /Invalid foreign funder share DLEQ/)
      assert.deepEqual(f.plans, plans)
    }
    assert.equal(await f.run(), 'paid-elsewhere')
    assert.equal(f.plans.length, 0)
    assert.equal(f.imported.length, 0)
  })
}

test('a payment including the entire plan and one extra output cannot credit the plan', async () => {
  const f = fixture('in-flight')
  assert.equal(await f.run(), 'pending')
  f.commit([...f.requests[0], planAt(2)[0]])
  assert.equal(await f.run(), 'paid-elsewhere')
  assert.equal(f.imported.length, 0)
  assert.equal(f.plans.length, 0)
})

test('a payment of another amount ends the plan only with valid signatures', async () => {
  const f = fixture('in-flight')
  assert.equal(await f.run(), 'pending')
  const plans = structuredClone(f.plans)
  f.commit([planAt(0)[0]])
  f.answers.push('wrong-key')
  await assert.rejects(f.run(), /Invalid foreign funder share DLEQ/)
  assert.deepEqual(f.plans, plans)
  assert.equal(await f.run(), 'paid-elsewhere')
  assert.equal(f.plans.length, 0)
  assert.equal(f.imported.length, 0)
})

for (const answer of ['not-final', 'nothing-payable']) {
  test(answer + ' keeps a plan whose swap commits after it', async () => {
    const f = fixture('in-flight', answer)
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(f.plans.length, 1)
    f.commit(f.inFlight[0])
    assert.equal(await f.run(), 'paid')
    assert.equal(await f.run(), 'paid')
    assert.deepEqual(f.requests, Array(3).fill(f.requests[0]))
    assert.equal(f.imported.length, 2)
    assert.equal(f.counters.get(first.id), 2)
  })

  test(answer + ' keeps a plan whose swap committed before it', async () => {
    const f = fixture('lost', answer)
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'paid')
    assert.equal(f.imported.length, 2)
  })

  test(answer + ' as the first answer keeps the plan and its counters', async () => {
    const f = fixture(answer, answer)
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(f.plans.length, 1)
    assert.equal(f.counters.get(first.id), 2)
  })

  test(answer + ' keeps each replaced plan, and the oldest one can still win', async () => {
    const f = fixture('in-flight', 'rotate', answer, answer)
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(f.plans.length, 2)
    const oldest = f.plans[0].operationId
    f.commit(f.inFlight[0])
    assert.equal(await f.run(), 'paid')
    assert.equal(f.winner, oldest)
    assert.equal(f.imported.length, 2)
  })

  test('a foreign payment after ' + answer + ' ends the plan without credit', async () => {
    const f = fixture('in-flight', answer, 'foreign')
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'pending')
    assert.equal(await f.run(), 'paid-elsewhere')
    assert.equal(await f.run(), 'paid-elsewhere')
    assert.equal(f.requests.length, 3)
    assert.equal(f.imported.length, 0)
  })
}

const invalid = [
  'partial',
  'duplicate',
  'condition',
  'amount',
  'other-keyset',
  'unknown-keyset',
  'two-keysets',
  'wrong-key',
  'missing',
  'foreign-bad',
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
  const random = mulberry32(424)
  let adjacentLosses = 0
  for (let i = 0; i < 20; i++) {
    const answers = Array.from({ length: 6 }, () => choices[Math.floor(random() * choices.length)]!)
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
    const sent = answers.slice(0, f.requests.length)
    if (sent.some((a, j) => a === 'lost' && sent[j - 1] === 'lost')) adjacentLosses++
  }
  assert.ok(adjacentLosses > 0)

  const retry = fixture('lost', 'lost', 'paid')
  for (const state of ['pending', 'pending', 'paid', 'paid']) assert.equal(await retry.run(), state)
  assert.deepEqual(retry.requests, [retry.requests[0], retry.requests[0], retry.requests[0]])
  assert.deepEqual(
    retry.imported.map((p) => p.amount.toNumber()),
    [4, 2],
  )
})

/** The rules of the store, in memory. The clients run the same sequences on their real stores. */
function memoryWallet(world: ShareWorld) {
  const stored: StoredShares = { plans: [], counters: {}, proofs: [[]] }
  const rows = ({ conditionId, accountSubject }: FunderShareScope) =>
    stored.plans.filter((p) => p.conditionId === conditionId && p.accountSubject === accountSubject)
  const store: FunderShareStore = {
    load: (key) =>
      boundary('load', async () => {
        const plans = rows(key)
        const state = plans.find((p) => p.state === 'paid')?.state ?? plans[0]?.state ?? 'open'
        if (state !== 'open') return { state: state === 'paid' ? state : 'paid-elsewhere' }
        return { state, plans: structuredClone(plans.map((p) => p.row)) }
      }),
    readCounter: (_, id) => boundary('counter', async () => stored.counters[id] ?? null),
    append: (key, previousId, row, change) =>
      boundary('append', async () => {
        const plans = rows(key)
        const isStale = plans.some((p) => p.state !== 'open')
        if (isStale || (plans.at(-1)?.row.operationId ?? null) !== previousId) throw stale
        if ((stored.counters[change.keysetId] ?? null) !== change.expectedNextCounter) throw stale
        stored.counters[change.keysetId] = change.nextCounter
        const { conditionId, accountSubject } = key
        stored.plans.push({
          conditionId,
          accountSubject,
          state: 'open',
          outputs: messages(row),
          row,
        })
      }),
    close: (key, expected, result) =>
      boundary('close', async () => {
        const plans = rows(key).filter((p) => p.state === 'open')
        if (
          !plans.length ||
          !isDeepStrictEqual(
            plans.map((p) => p.row),
            expected,
          )
        )
          throw stale
        for (const plan of plans) {
          const isWinner = result.state === 'paid' && plan.row.operationId === result.operationId
          plan.state = isWinner ? 'paid' : 'ended'
        }
        if (result.state !== 'paid') return
        for (const { secret, amount, id, C } of result.proofs)
          stored.proofs[0].push({ secret, amount: Number(amount), id, C, row: null })
      }),
  }
  return {
    read: async () => structuredClone(stored),
    cashOut: (share: Share) =>
      cashOutFunderShare({
        ...share,
        seed,
        mintUrl,
        store,
        mint: new Mint(mintUrl),
        engine: new BitcasterEngineClient({
          baseUrl: 'https://engine.example',
          authorization: () => 'Nostr test',
          fetchImpl: world.fetch,
        }),
      }),
  }
}
const stale = new Error('stale store')

test('random sequences keep the rules of the store', async (t) => {
  let world: ShareWorld
  t.mock.method(globalThis, 'fetch', (...args: Parameters<typeof fetch>) => world.fetch(...args))
  await checkFunderShareSequences(
    {
      seed,
      accounts: [accountSubject, 'd'.repeat(64)],
      open: async (next) => memoryWallet((world = next)),
      conflicts: [stale.message],
    },
    [24, 44, 82],
  )
})

const changedLimits = { floor: 0.5, limit: 256 * 1024 }
type Fixture = ReturnType<typeof fixture>

function parse(bytes: Buffer, fatal = true) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal }).decode(bytes))
  } catch {
    return undefined
  }
}

/** The result, or undefined for a refusal. Its text must not show private material. */
async function resultOf(f: Fixture, plans = f.plans) {
  const secrets = plans.flatMap(({ preview }) =>
    preview.plan.outputs.flatMap((o) => [o.secret, o.blindingFactor]),
  )
  try {
    return await f.run()
  } catch (error) {
    if (!(error instanceof Error) || error instanceof assert.AssertionError) throw error
    assert.ok(!secrets.some((secret) => String(error).includes(secret)))
    return undefined
  }
}

/** The wallet has exactly the proofs of this stored plan, and the keys of the mint signed them. */
function assertCredit(f: Fixture, plan?: DurableFunderShareOperation) {
  assert.equal(f.winner, plan?.operationId)
  const outputs = (plan?.preview.plan.outputs ?? []).map((o) => OutputData.deserialize(o))
  const text = new TextDecoder()
  assert.deepEqual(
    f.imported.map(({ id, amount, secret }) => [id, amount.toNumber(), secret]),
    outputs.map((o) => [
      o.blindedMessage.id,
      Number(o.blindedMessage.amount),
      text.decode(o.secret),
    ]),
  )
  for (const { secret, C, id, amount } of f.imported) {
    const key = secp256k1.Point.Fn.fromBytes(
      privateKey(amount.toNumber() + (id === first.id ? 0 : 10)),
    )
    assert.equal(C, hashToCurve(new TextEncoder().encode(secret)).multiply(key).toHex(true))
  }
}

test('a changed engine answer pays exactly one stored plan, or changes nothing', async (t) => {
  const signatures = new Set<string>()
  function answer(outputs: Output[]) {
    const paid = outputs.map((output) => sign(output))
    for (const output of paid) signatures.add(JSON.stringify(output))
    return { conditionId, amountMsat: paid.reduce((sum, o) => sum + o.amount, 0), outputs: paid }
  }
  /** The true effect of the answer. A payment that is not one plan ends the plans without a credit. */
  function effectOf(f: Fixture, bytes: Buffer) {
    const value = bytes.length <= changedLimits.limit ? parse(bytes) : undefined
    try {
      if (status === 409) {
        assert.ok(refusals.includes(value.code))
        return { result: 'pending' }
      }
      const outputs: Output[] = value.outputs.map(({ amount, id, B_, C_, dleq: { e, s } }) => ({
        ...{ amount, id, B_, C_ },
        dleq: { e, s },
      }))
      const amountMsat = outputs.reduce((sum, o) => sum + o.amount, 0)
      assert.deepEqual(value, { conditionId, amountMsat, outputs })
      assert.ok(outputs.every((o) => signatures.has(JSON.stringify(o)) && o.id === outputs[0].id))
      assert.ok(outputs.length > 0)
      assert.equal(new Set(outputs.map((o) => o.B_)).size, outputs.length)
      const facts = (all: Output[]) => all.map((o) => `${o.id} ${o.amount} ${o.B_}`).sort()
      const paid = f.plans.find((op) => isDeepStrictEqual(facts(messages(op)), facts(outputs)))
      return { result: paid ? 'paid' : 'paid-elsewhere', paid }
    } catch {
      return { result: undefined }
    }
  }
  const refusals = ['nothing-payable', 'not-final', 'new-outputs-required'].map(
    (code) => 'funder-share-' + code,
  )
  let status = 200
  const [older, newer] = [planAt(0), planAt(2)]
  const payments = [
    newer,
    older,
    newer.map((o, i) => ({ ...o, amount: newer[1 - i].amount })),
    newer.map((o) => ({ ...o, id: second.id })),
    [newer[0], older[1]],
    [newer[0]],
  ].map(answer)
  const report = await checkChangedSamples(
    { examples: 9, cases: 12, ...changedLimits },
    (random, seed) => {
      const refused = refusals.map((code) => ({ status: 409, code, detail: 'No payment now.' }))
      status = (seed < 9 ? seed < 6 : random(4)) ? 200 : 409
      const answers: object[] = status === 200 ? payments : refused
      const valid = answers[seed < 9 ? seed % 6 : random(answers.length)]
      const other = answers[random(answers.length)]
      const repair = (value: any) => {
        value.amountMsat = value.outputs.reduce((sum: number, o: Output) => sum + o.amount, 0)
      }
      return { valid, other, repair }
    },
    async (bytes) => {
      const f = fixture('fresh', 'pending')
      assert.equal(await f.run(), 'pending')
      const plans = structuredClone(f.plans)
      const { result, paid } = effectOf(f, bytes)
      const replaced = result === 'pending' && parse(bytes).code === refusals[2]
      f.answers.push(new Response(bytes, { status }))
      if (replaced) f.answers.push('pending')
      assert.equal(await resultOf(f), result)
      assertCredit(f, paid)
      if (replaced) assert.equal(f.plans.pop()!.preview.plan.counterStart, 4)
      assert.deepEqual(f.plans, result?.startsWith('paid') ? [] : plans)
      return parse(bytes) !== undefined
    },
  )
  t.diagnostic(report)
})

test('a changed keyset answer of the mint never changes a plan or a credit', async (t) => {
  const entry = ({ keys: _, ...k }: typeof first, active: boolean) => ({ ...k, active })
  const honest = {
    keysets: { keysets: [entry(first, true), entry(second, false)] },
    keys: { keysets: [{ ...first, active: true }] },
  }
  const donor = {
    keysets: { keysets: [entry(second, true), entry(first, false)] },
    keys: { keysets: [{ ...second, active: true }] },
  }
  // A new keyset, no active one, one of another unit, and a key that does not belong to the ID of its keyset.
  const [{ keysets: rotated }, mixed] = [donor.keysets, { ...first.keys, 4: second.keys[4] }]
  const examples: { part: keyof typeof honest; keysets: object[]; expected?: string }[] = [
    { part: 'keysets', keysets: rotated, expected: 'pending' },
    { part: 'keysets', keysets: [entry(first, false)] },
    { part: 'keysets', keysets: [{ ...entry(first, true), unit: 'sat' }] },
    { part: 'keys', keysets: [{ ...first, active: true, keys: mixed }] },
  ]
  let example: (typeof examples)[number] | undefined
  let part: keyof typeof honest = 'keys'
  let stored = false
  let served: Buffer
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const asked = String(url).endsWith('/v1/keysets') ? 'keysets' : 'keys'
    if (asked === part) return new Response(served)
    return Response.json(String(url).endsWith(second.id) ? donor.keys : honest[asked])
  })
  const report = await checkChangedSamples(
    // A few random cases find little here, so they are only for a long run.
    { examples: 4, cases: 0, ...changedLimits },
    (random, seed) => {
      example = examples[seed]
      part = example?.part ?? (random(2) ? 'keys' : 'keysets')
      stored = example ? part === 'keys' : random(2) === 1
      const valid = example ? { keysets: example.keysets } : honest[part]
      return { valid, other: donor[part], repair: () => {} }
    },
    async (bytes) => {
      served = bytes
      const f = fixture('pending')
      if (stored) assert.equal(await f.run(), 'pending')
      const { getKeySets, getKeys } = f.mint
      const mint = new Mint(mintUrl)
      f.mint.getKeySets = () => mint.getKeySets()
      f.mint.getKeys = (id) => mint.getKeys(id)
      const plans = structuredClone(f.plans)
      const result = await resultOf(f)
      if (example) assert.equal(result, example.expected)
      // The mint client reads bytes that are not UTF-8 as replacement characters.
      const said = parse(bytes, false)
      if (!result) {
        assert.notEqual(bytes.toString(), JSON.stringify(honest[part]))
        assert.deepEqual(f.plans, plans)
        assert.equal(f.counters.size, plans.length)
        assertCredit(f)
      } else {
        assert.equal(result, stored ? 'paid' : 'pending')
        const { id } = f.requests[0][0]
        if (part === 'keysets' && !stored)
          assert.ok(said.keysets.some((k: any) => k.id === id && k.active === true))
        else assert.equal(id, first.id)
      }
      Object.assign(f.mint, { getKeySets, getKeys })
      // The next honest answers give the credit.
      f.answers.splice(0, Infinity, ...(result || stored ? [] : ['pending']))
      if (!result && !stored) assert.equal(await f.run(), 'pending')
      const plan = plans[0] ?? f.plans[0]
      assert.equal(await f.run(), 'paid')
      assertCredit(f, plan)
      return said !== undefined
    },
  )
  t.diagnostic(report)
})

test('a changed stored plan is refused before a request', async (t) => {
  /** The plan that this wallet makes for the same payment at this counter. */
  async function planOf(counter: number) {
    const wallet = fixture('pending')
    wallet.counters.set(first.id, counter)
    assert.equal(await wallet.run(), 'pending')
    return wallet.plans[0]
  }
  const examples = await Promise.all([0, 1, 4].map(planOf))
  const [valid, other] = examples
  const f = fixture()
  const report = await checkChangedSamples(
    { examples: 3, cases: 60, ...changedLimits },
    (_, seed) => ({
      valid: examples[seed] ?? valid,
      other,
      repair: (value) => {
        const artifact = { mintUrl: value.mintUrl, preview: value.preview }
        value.operationId = 'funder-share:' + deriveDurableCustodyArtifactFingerprint(artifact)
      },
    }),
    async (bytes) => {
      const stored = parse(bytes)
      if (stored === undefined) return false
      f.plans.splice(0, Infinity, stored)
      f.answers.splice(0, Infinity, 'pending')
      const requests = f.requests.length
      // A stored -0 is 0.
      const plain = JSON.parse(JSON.stringify(stored))
      const counter = plain?.preview?.plan?.counterStart
      const accepted =
        Number.isInteger(counter) &&
        isDeepStrictEqual(await planOf(counter).catch(() => undefined), plain)
      assert.equal(await resultOf(f, [valid]), accepted ? 'pending' : undefined)
      assert.equal(f.requests.length, requests + Number(accepted))
      return true
    },
  )
  t.diagnostic(report)
})

for (const field of ['e', 's', 'key'] as const) {
  test('foreign payment reads a single verification snapshot for ' + field, async () => {
    const f = fixture('pending')
    await f.run()
    const outputs = planAt(300).map((o) => sign(o))
    const { dleq } = outputs[0]
    let reads = 0
    if (field === 'key') {
      // Keep the real key during keyset validation. Switch only when verifying the payment.
      const keys = { ...first.keys }
      const { e } = dleq
      let challenges = 0
      Object.defineProperty(dleq, 'e', {
        get: () => {
          challenges++
          return e
        },
      })
      Object.defineProperty(keys, 4, {
        get: () => (challenges === 2 && ++reads === 1 ? second.keys[4] : first.keys[4]),
      })
      f.mint.getKeys = async () => ({ keysets: [{ ...first, active: true, keys }] })
    } else {
      const valid = dleq[field]
      Object.defineProperty(dleq, field, { get: () => (++reads <= 2 ? '01'.repeat(32) : valid) })
    }
    const run = () =>
      cashOutFunderShare({
        ...f.input,
        engine: {
          requestFunderSharePayment: async () => ({
            state: 'paid',
            response: { conditionId, amountMsat: 6, outputs },
          }),
        },
      })
    await assert.rejects(run(), /Invalid foreign funder share DLEQ/)
    if (field === 'key') assert.equal(reads, 1)
    else {
      assert.equal(reads, 2)
      outputs[0].dleq = { ...dleq, [field]: '01'.repeat(32) }
      await assert.rejects(run(), /Invalid foreign funder share DLEQ/)
    }
    assert.equal(f.plans.length, 1)
  })
}
