import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CheckStateEnum,
  MintOperationError,
  OutputData,
  hashToCurve,
  type CounterRange,
  type CounterSource,
  type MintKeys,
  type OutputDataLike,
  type Proof,
  type ProofState,
} from '@cashu/cashu-ts'
import {
  buildKeysetRedeemOperationId,
  classifyPreparedDurableCtfRedeemInputs,
  executePreparedDurableCtfRedeem,
  prepareDurableCtfRedeemOperation,
  readPreparedDurableCtfRedeemRequest,
  redeemOutcomeLegWithOperation,
  restorePreparedDurableCtfRedeemOutputs,
  UneconomicCtfRedeemError,
  type RedeemWallet,
} from '../src/ctfRedeem.ts'
import type { CtfNumericResult } from '../src/ctfNumericPayout.ts'
import { amountToNumber } from '../src/proofSelection.ts'
import {
  serializeOutputDataArray,
  type CtfPrepareProofOperationInput,
  type CtfProofOperationCompletion,
  type CtfProofOperationRecord,
  type CtfProofOperationStore,
} from '../src/ctfSplit.ts'

const MINT = 'https://mint.example'
const CONDITION = 'aa'.repeat(32)
const CTF_KEYSET_ID = `01${'bb'.repeat(32)}`
const REGULAR_KEYSET_ID = `01${'cc'.repeat(32)}`
const SEED = Uint8Array.from({ length: 64 }, (_, index) => index + 1)
const FEE_PPK = 600
const RESULT: CtfNumericResult = {
  attestedValue: 2_222_222,
  loBound: 2_000_000,
  hiBound: 2_444_445,
}
/** Three inputs of 1000 in total. Their input fee is 2. */
const AMOUNTS = [512, 256, 232]
const CASES = [
  // HI pays floor(1000 x 222222 / 444445) = 499, LO pays floor(1000 x 222223 / 444445) = 500.
  { name: 'HI', side: 'HI', outcome: '2222222', numericResult: RESULT, net: 497 },
  { name: 'LO', side: 'LO', outcome: '2222222', numericResult: RESULT, net: 498 },
  { name: 'enum', side: 'YES', outcome: 'YES', numericResult: undefined, net: 998 },
] as const
/** The request of one side: the collection, the result name and the numeric facts. */
interface Scenario {
  readonly name: string
  readonly side: string
  readonly outcome: string
  readonly numericResult: CtfNumericResult | undefined
}

function regularKeyset(): MintKeys {
  return {
    id: REGULAR_KEYSET_ID,
    unit: 'msat',
    active: true,
    input_fee_ppk: 0,
    keys: Object.fromEntries(Array.from({ length: 21 }, (_, bit) => [2 ** bit, '02'.repeat(33)])),
  } as unknown as MintKeys
}

function inputs(amounts: readonly number[] = AMOUNTS): Proof[] {
  return amounts.map(
    (amount, index) =>
      ({ id: CTF_KEYSET_ID, amount, secret: `input-${index}`, C: '02' }) as unknown as Proof,
  )
}

function outputAmount(outputs: readonly { blindedMessage: { amount: unknown } }[]): number {
  return outputs.reduce((sum, output) => sum + amountToNumber(output.blindedMessage.amount), 0)
}

/**
 * A mint with the redemption rule of NUT-CTF: it signs only outputs of exactly
 * the payout minus the input fee, and it spends each input once.
 */
class RuleMint implements RedeemWallet {
  readonly spent = new Set<string>()
  readonly signed = new Map<string, Proof>()
  readonly requests: string[][] = []
  paid = 0
  stop: 'before the mint' | 'after the mint' | null = null
  private readonly rule: Pick<Scenario, 'side' | 'numericResult'>

  constructor(rule: Pick<Scenario, 'side' | 'numericResult'>) {
    this.rule = rule
  }

  async loadMint(): Promise<void> {}

  async redeemOutcomeProofs(options: {
    inputs: Proof[]
    outputs: OutputDataLike[]
  }): Promise<Proof[]> {
    this.requests.push(options.outputs.map((output) => output.blindedMessage.B_))
    if (this.stop === 'before the mint') throw new Error('stop before the mint')
    if (options.inputs.some(({ secret }) => this.spent.has(secret)))
      throw new MintOperationError(11001, 'Token is already spent')
    const face = options.inputs.reduce((sum, input) => sum + amountToNumber(input.amount), 0)
    const fee = Math.floor((options.inputs.length * FEE_PPK + 999) / 1000)
    let payout = face
    const result = this.rule.numericResult
    if (result !== undefined) {
      const value = Math.min(Math.max(result.attestedValue, result.loBound), result.hiBound)
      const part = this.rule.side === 'HI' ? value - result.loBound : result.hiBound - value
      payout = Number((BigInt(face) * BigInt(part)) / BigInt(result.hiBound - result.loBound))
    }
    if (outputAmount(options.outputs) !== payout - fee)
      throw new MintOperationError(11005, 'Transaction unbalanced')
    for (const { secret } of options.inputs) this.spent.add(secret)
    const proofs = options.outputs.map(({ blindedMessage }) => {
      const proof = {
        id: blindedMessage.id,
        amount: amountToNumber(blindedMessage.amount),
        secret: `signed:${blindedMessage.B_}`,
        C: '02',
      } as unknown as Proof
      this.signed.set(blindedMessage.B_, proof)
      return proof
    })
    this.paid += payout - fee
    if (this.stop === 'after the mint') throw new Error('stop after the mint')
    return proofs
  }

  async checkProofsStates(proofs: Array<Pick<Proof, 'secret'>>): Promise<ProofState[]> {
    return proofs.map(({ secret }) => ({
      Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
      state: this.spent.has(secret) ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT,
      witness: null,
    }))
  }

  /** NUT-09: the mint gives again each signature that it made. */
  readonly restore = async (
    _mintUrl: string,
    outputs: CtfProofOperationRecord['outputs'],
  ): Promise<Record<string, Proof[]>> => ({
    regular: (outputs.regular ?? []).flatMap(
      ({ blindedMessage }) => this.signed.get(blindedMessage.B_) ?? [],
    ),
  })
}

/** A store that keeps each record as JSON text, as a database does. */
class TextStore implements CtfProofOperationStore {
  readonly rows = new Map<string, string>()
  stop: 'before the record' | 'before the completion' | null = null

  async getProofOperation(operationId: string): Promise<CtfProofOperationRecord | null> {
    const row = this.rows.get(operationId)
    return row === undefined ? null : (JSON.parse(row) as CtfProofOperationRecord)
  }

  async prepareProofOperation(
    input: CtfPrepareProofOperationInput,
  ): Promise<CtfProofOperationRecord> {
    if (this.stop === 'before the record') throw new Error('stop before the record')
    const record = { ...input, state: 'prepared', createdAt: 1, updatedAt: 1 }
    this.rows.set(input.operationId, JSON.stringify(record))
    return (await this.getProofOperation(input.operationId))!
  }

  async markProofOperationCompleted(
    operationId: string,
    completion: CtfProofOperationCompletion,
  ): Promise<CtfProofOperationRecord> {
    if (this.stop === 'before the completion') throw new Error('stop before the completion')
    const existing = (await this.getProofOperation(operationId))!
    this.rows.set(
      operationId,
      JSON.stringify({ ...existing, state: 'completed', resultProofs: completion.resultProofs }),
    )
    return (await this.getProofOperation(operationId))!
  }

  async markProofOperationFailed(): Promise<CtfProofOperationRecord> {
    throw new Error('a redeem by ratio has no losing answer')
  }
}

class MemoryCounterSource implements CounterSource {
  readonly ranges: CounterRange[] = []
  next = 0

  async reserve(_keysetId: string, count: number): Promise<CounterRange> {
    const range = { start: this.next, count }
    this.next += count
    this.ranges.push(range)
    return range
  }

  async advanceToAtLeast(_keysetId: string, minNext: number): Promise<void> {
    this.next = Math.max(this.next, minNext)
  }
}

function legRequest(
  scenario: Scenario,
  store: TextStore,
  mint: RuleMint,
  change: Partial<Parameters<typeof redeemOutcomeLegWithOperation>[0]> = {},
) {
  return redeemOutcomeLegWithOperation({
    mintUrl: MINT,
    operationId: `redeem:${scenario.name}`,
    wallet: mint,
    proofOperationStore: store,
    conditionId: CONDITION,
    outcome: scenario.outcome,
    outcomeSetId: scenario.side,
    unit: 'msat',
    oracleWitness: '',
    numericResult: scenario.numericResult,
    proofs: inputs(),
    outcomeKeyset: { ...regularKeyset(), id: CTF_KEYSET_ID, input_fee_ppk: FEE_PPK },
    regularKeyset: regularKeyset(),
    restoreOutputGroups: mint.restore,
    ...change,
  })
}

function total(proofs: readonly Proof[]): number {
  return proofs.reduce((sum, proof) => sum + amountToNumber(proof.amount), 0)
}

for (const scenario of CASES) {
  test(`a redeem operation pays ${scenario.name} once after a stop at each step`, async () => {
    const operationId = `redeem:${scenario.name}`
    const stops = [
      'before the record',
      'before the mint',
      'after the mint',
      'before the completion',
      'after the completion',
    ] as const
    for (const stop of stops) {
      const store = new TextStore()
      const mint = new RuleMint(scenario)
      const source = new MemoryCounterSource()
      const deterministicPreparation = { seed: SEED, counterSource: source }
      if (stop === 'before the record' || stop === 'before the completion') store.stop = stop
      if (stop === 'before the mint' || stop === 'after the mint') mint.stop = stop
      const first = legRequest(scenario, store, mint, { deterministicPreparation })
      if (stop === 'after the completion') assert.equal(total((await first).proofs), scenario.net)
      else await assert.rejects(first, new RegExp(`stop ${stop}`))

      const saved = await store.getProofOperation(operationId)
      if (stop === 'before the record') {
        assert.equal(saved, null)
        assert.equal(mint.requests.length, 0)
      } else {
        assert.equal(saved?.state, stop === 'after the completion' ? 'completed' : 'prepared')
        assert.equal(saved?.metadata.netOutputSubunits, scenario.net)
        assert.deepEqual(saved?.metadata.numericResult, scenario.numericResult)
        assert.equal(outputAmount(saved!.outputs.regular!), scenario.net)
      }
      assert.equal(
        mint.paid,
        stop === 'before the record' || stop === 'before the mint' ? 0 : scenario.net,
      )

      store.stop = null
      mint.stop = null
      const requestsBefore = mint.requests.length
      const retried = await legRequest(scenario, store, mint, { deterministicPreparation })
      assert.equal(retried.losing, false)
      assert.equal(total(retried.proofs), scenario.net, stop)
      // The mint paid once. A request after the stop repeats the saved outputs.
      assert.equal(mint.paid, scenario.net, stop)
      assert.equal(mint.signed.size, retried.proofs.length)
      assert.deepEqual(
        retried.proofs.map(({ secret }) => secret).sort(),
        [...mint.signed.values()].map(({ secret }) => secret).sort(),
      )
      assert.equal(
        mint.requests.length - requestsBefore,
        stop === 'before the record' || stop === 'before the mint' ? 1 : 0,
        stop,
      )
      if (stop === 'before the mint') assert.deepEqual(mint.requests[1], mint.requests[0])
      assert.equal((await store.getProofOperation(operationId))?.state, 'completed')
      // A record that was not saved leaves its counters unused. No counter is given twice.
      assert.equal(source.ranges.length, stop === 'before the record' ? 2 : 1)
      for (const [index, range] of source.ranges.entries())
        assert.equal(
          range.start,
          source.ranges.slice(0, index).reduce((sum, { count }) => sum + count, 0),
        )
    }
  })
}

test('a saved redeem by ratio refuses a request with other facts before the mint', async () => {
  const [hi, lo, named] = CASES
  for (const scenario of [hi, named]) {
    const store = new TextStore()
    const mint = new RuleMint(scenario)
    mint.stop = 'before the mint'
    await assert.rejects(legRequest(scenario, store, mint), /stop before the mint/)
    mint.stop = null
    for (const numericResult of [
      { ...RESULT, attestedValue: RESULT.attestedValue + 1 },
      { ...RESULT, loBound: RESULT.loBound - 1 },
      { ...RESULT, hiBound: RESULT.hiBound + 1 },
      scenario.numericResult === undefined ? RESULT : undefined,
    ])
      await assert.rejects(
        legRequest(scenario, store, mint, { numericResult }),
        /does not match the current request/,
      )
    await assert.rejects(
      legRequest(scenario, store, mint, { outcomeSetId: scenario.side === 'HI' ? 'LO' : 'NO' }),
      /does not match the current request/,
    )
    assert.equal(mint.requests.length, 1)
    assert.equal(mint.paid, 0)
  }

  // A saved record whose amount is not the payout of its own facts is refused.
  for (const change of [
    { numericResult: undefined },
    { numericResult: { ...RESULT, attestedValue: RESULT.hiBound } },
    { numericResult: { ...RESULT, attestedValue: '2222222' } },
    { numericResult: { attestedValue: RESULT.attestedValue } },
    { outcomeSetId: 'LO' },
    { netOutputSubunits: 998 },
  ]) {
    const store = new TextStore()
    const mint = new RuleMint(hi)
    mint.stop = 'before the mint'
    await assert.rejects(legRequest(hi, store, mint), /stop before the mint/)
    mint.stop = null
    const record = (await store.getProofOperation('redeem:HI'))!
    store.rows.set(
      'redeem:HI',
      JSON.stringify({ ...record, metadata: { ...record.metadata, ...change } }),
    )
    await assert.rejects(
      legRequest(
        hi,
        store,
        mint,
        'numericResult' in change
          ? { numericResult: change.numericResult as CtfNumericResult | undefined }
          : 'outcomeSetId' in change
            ? { outcomeSetId: 'LO' }
            : {},
      ),
      /invalid persisted CTF redeem net output|CTF numeric payout input is invalid/,
      JSON.stringify(change),
    )
    assert.equal(mint.requests.length, 1)
  }
  assert.equal(lo.net, 498)
})

test('a request whose payout is not larger than its fee is refused before anything is saved', async () => {
  const at = (attestedValue: number) => ({ ...RESULT, attestedValue })
  for (const [side, numericResult, amounts, payout, fee] of [
    // The other side has everything.
    ['HI', at(RESULT.loBound), AMOUNTS, 0, 2],
    ['LO', at(RESULT.hiBound), AMOUNTS, 0, 2],
    ['HI', at(1_999_999), AMOUNTS, 0, 2],
    // floor(2 x 222222 / 444445) = 0: a small page of a side with a payout pays nothing.
    ['HI', RESULT, [2], 0, 1],
    // floor(3 x 222222 / 444445) = 1 is the fee of one proof.
    ['HI', RESULT, [2, 1], 1, 2],
    ['LO', RESULT, [2], 1, 1],
  ] as const) {
    const store = new TextStore()
    const mint = new RuleMint({ side, numericResult })
    const source = new MemoryCounterSource()
    await assert.rejects(
      legRequest({ name: side, side, outcome: '0', numericResult }, store, mint, {
        proofs: inputs(amounts),
        deterministicPreparation: { seed: SEED, counterSource: source },
      }),
      (error) =>
        error instanceof UneconomicCtfRedeemError &&
        error.payoutSubunits === payout &&
        error.inputFeeSubunits === fee &&
        error.grossInputSubunits === amounts.reduce((sum, amount) => sum + amount, 0) &&
        /payout of the selected proof page is not larger than its input fee/.test(error.message),
    )
    assert.equal(store.rows.size, 0)
    assert.equal(mint.requests.length, 0)
    assert.equal(source.ranges.length, 0)
    await assert.rejects(
      prepareDurableCtfRedeemOperation(preparation({ side, numericResult }, source, amounts)),
      (error) => error instanceof UneconomicCtfRedeemError && error.payoutSubunits === payout,
    )
    assert.equal(source.ranges.length, 0)
  }
  // One more unit of payout than the fee is redeemed.
  const store = new TextStore()
  const mint = new RuleMint({ side: 'LO', numericResult: RESULT })
  const paid = await legRequest(
    { name: 'LO', side: 'LO', outcome: '2222222', numericResult: RESULT },
    store,
    mint,
    { proofs: inputs([4]) },
  )
  assert.equal(total(paid.proofs), 1)
})

test('a record of release 10 has no numeric result and resumes with its full amount', async () => {
  const outputs = [
    OutputData.createSingleRandomData(2, REGULAR_KEYSET_ID),
    OutputData.createSingleRandomData(1, REGULAR_KEYSET_ID),
  ]
  const record = {
    operationId: 'redeem:release-10',
    kind: 'ctf-redeem',
    mintUrl: MINT,
    state: 'prepared',
    createdAt: 1,
    updatedAt: 1,
    inputs: inputs([2, 3]),
    outputs: { regular: serializeOutputDataArray(outputs) },
    // The fields that release 10 wrote.
    metadata: {
      conditionId: CONDITION,
      outcome: 'YES',
      outcomeSetId: 'YES',
      grossInputSubunits: 5,
      inputFeeSubunits: 2,
      netOutputSubunits: 3,
      outcomeInputFeePpk: FEE_PPK,
      outcomeKeysetId: CTF_KEYSET_ID,
      regularKeysetId: REGULAR_KEYSET_ID,
      unit: 'msat',
      oracleWitness: 'witness',
    },
  }
  const request = {
    name: 'release-10',
    side: 'YES',
    outcome: 'YES',
    numericResult: undefined,
  } as const
  for (const state of ['inputs unspent', 'inputs spent'] as const) {
    const store = new TextStore()
    store.rows.set(record.operationId, JSON.stringify(record))
    const mint = new RuleMint(request)
    if (state === 'inputs spent') {
      // The mint signed the saved outputs, and its answer was lost.
      mint.stop = 'after the mint'
      await assert.rejects(
        mint.redeemOutcomeProofs({ inputs: inputs([2, 3]), outputs }),
        /stop after the mint/,
      )
      mint.stop = null
    }
    const change = { proofs: inputs([2, 3]), oracleWitness: 'witness' }
    // A request of this release that names a numeric result does not match the old record.
    await assert.rejects(
      legRequest(request, store, mint, { ...change, numericResult: RESULT }),
      /does not match the current request/,
    )
    const result = await legRequest(request, store, mint, change)
    assert.equal(total(result.proofs), 3)
    assert.equal(mint.paid, 3)
    assert.equal(mint.requests.length, 1)
    assert.equal((await store.getProofOperation(record.operationId))?.state, 'completed')
  }
})

function preparation(
  scenario: Pick<Scenario, 'side' | 'numericResult'>,
  source: CounterSource,
  amounts: readonly number[] = AMOUNTS,
) {
  return {
    operationId: buildKeysetRedeemOperationId({
      mintUrl: MINT,
      unit: 'msat',
      conditionId: CONDITION,
      keysetId: CTF_KEYSET_ID,
      proofs: inputs(amounts),
    }),
    mintUrl: MINT,
    conditionId: CONDITION,
    outcomeCollection: scenario.side,
    inputKeyset: { id: CTF_KEYSET_ID, unit: 'msat', input_fee_ppk: FEE_PPK },
    regularKeyset: regularKeyset(),
    inputs: inputs(amounts),
    oracleWitness: '',
    numericResult: scenario.numericResult,
    seed: SEED,
    counterSource: source,
  }
}

for (const scenario of CASES) {
  test(`a prepared redeem of ${scenario.name} is read again from its text and paid once`, async () => {
    const source = new MemoryCounterSource()
    const prepared = await prepareDurableCtfRedeemOperation(preparation(scenario, source))
    assert.equal(prepared.operation.metadata?.netOutputSubunits, scenario.net)
    assert.deepEqual(prepared.operation.metadata?.numericResult, scenario.numericResult)
    // An enum record has exactly the fields of release 10.
    assert.deepEqual(Object.keys(prepared.operation.metadata!), [
      'unit',
      'conditionId',
      'outcomeCollection',
      'outcomeKeysetId',
      'regularKeysetId',
      'grossInputSubunits',
      'inputFeeSubunits',
      'netOutputSubunits',
      'outcomeInputFeePpk',
      'oracleWitness',
      ...(scenario.numericResult === undefined ? [] : ['numericResult']),
      'seedOutputPlan',
    ])
    // The identity of the operation is the identity of release 10: the result is not a part of it.
    assert.equal(
      prepared.operation.operationId,
      (await prepareDurableCtfRedeemOperation(preparation(CASES[2], new MemoryCounterSource())))
        .operation.operationId,
    )
    // A second preparation takes new counters.
    const second = await prepareDurableCtfRedeemOperation(preparation(scenario, source))
    assert.deepEqual(
      source.ranges.map(({ start }) => start),
      [0, source.ranges[0]!.count],
    )
    assert.notEqual(
      second.outputData[0]?.blindedMessage.B_,
      prepared.outputData[0]?.blindedMessage.B_,
    )

    const operation = JSON.parse(JSON.stringify(prepared.operation)) as typeof prepared.operation
    const stored = { operation, seed: SEED, regularKeyset: regularKeyset() }
    const request = readPreparedDurableCtfRedeemRequest(stored)
    assert.equal(outputAmount(request.outputs), scenario.net)
    assert.deepEqual(
      request.outputs.map((output) => output.blindedMessage.B_),
      prepared.outputData.map((output) => output.blindedMessage.B_),
    )

    const mint = new RuleMint(scenario)
    // A stop before the mint: the inputs are unspent, and the same request goes out again.
    mint.stop = 'before the mint'
    await assert.rejects(
      executePreparedDurableCtfRedeem({ ...stored, wallet: mint }),
      /stop before the mint/,
    )
    assert.equal(
      await classifyPreparedDurableCtfRedeemInputs({ operation, wallet: mint }),
      'unspent',
    )
    // A stop after the mint: the inputs are spent, and the saved outputs are restored.
    mint.stop = 'after the mint'
    await assert.rejects(
      executePreparedDurableCtfRedeem({ ...stored, wallet: mint }),
      /stop after the mint/,
    )
    assert.deepEqual(mint.requests[1], mint.requests[0])
    assert.equal(await classifyPreparedDurableCtfRedeemInputs({ operation, wallet: mint }), 'spent')
    const restored = await restorePreparedDurableCtfRedeemOutputs({
      ...stored,
      restoreOutputGroups: mint.restore,
    })
    assert.equal(total(restored), scenario.net)
    assert.equal(mint.paid, scenario.net)
    mint.stop = null
    await assert.rejects(
      executePreparedDurableCtfRedeem({ ...stored, wallet: mint }),
      /already spent/,
    )
    assert.equal(mint.paid, scenario.net)

    // Without a stop the mint answers the proofs of the request.
    const direct = new RuleMint(scenario)
    const result = await executePreparedDurableCtfRedeem({ ...stored, wallet: direct })
    assert.equal(result.kind, 'redeemed')
    assert.equal(result.kind === 'redeemed' && total(result.proofs), scenario.net)
  })
}

test('a prepared redeem by ratio refuses a text whose facts give another amount', async () => {
  const prepared = await prepareDurableCtfRedeemOperation(
    preparation(CASES[0], new MemoryCounterSource()),
  )
  const read = (change: Record<string, unknown>, remove: readonly string[] = []) => {
    const operation = JSON.parse(JSON.stringify(prepared.operation)) as typeof prepared.operation
    const metadata = { ...operation.metadata, ...change } as Record<string, unknown>
    for (const key of remove) delete metadata[key]
    return readPreparedDurableCtfRedeemRequest({
      operation: { ...operation, metadata } as typeof operation,
      seed: SEED,
      regularKeyset: regularKeyset(),
    })
  }
  assert.equal(outputAmount(read({}).outputs), 497)
  assert.throws(() => read({}, ['numericResult']), /amounts conflict with exact inputs/)
  for (const numericResult of [
    { ...RESULT, attestedValue: RESULT.attestedValue + 3 },
    { ...RESULT, loBound: RESULT.loBound - 10 },
    { ...RESULT, hiBound: RESULT.hiBound + 2_000 },
  ])
    assert.throws(() => read({ numericResult }), /amounts conflict with exact inputs/)
  for (const numericResult of [null, 'HI', { ...RESULT, attestedValue: '2222222' }, {}])
    assert.throws(() => read({ numericResult }), /CTF numeric payout input is invalid/)
  // The record codec refuses a number that is not an integer.
  assert.throws(() => read({ numericResult: { ...RESULT, attestedValue: 0.5 } }), /is invalid/)
  assert.throws(() => read({ outcomeCollection: 'LO' }), /conflict with operation authority/)
  // An enum record that gains a numeric result has no numeric side.
  const named = await prepareDurableCtfRedeemOperation(
    preparation(CASES[2], new MemoryCounterSource()),
  )
  assert.throws(
    () =>
      readPreparedDurableCtfRedeemRequest({
        operation: {
          ...named.operation,
          metadata: { ...named.operation.metadata, numericResult: RESULT },
        } as typeof named.operation,
        seed: SEED,
        regularKeyset: regularKeyset(),
      }),
    /CTF numeric payout input is invalid/,
  )
})
