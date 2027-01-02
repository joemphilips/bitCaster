import type { Roll } from '@bitcaster-market/client-sdk/numericRoll'
import { createHash } from 'node:crypto'
import type { TestContext } from 'node:test'
import {
  Amount,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  hashToCurve,
  parseCtfPayToUnlockCondition,
  pointFromHex,
  selectCtfRangeAmounts,
  validateCtfPoolPolicyTotals,
  type MintKeys,
  type Proof,
  type SerializedBlindedMessage,
} from '@cashu/cashu-ts'
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
} from '@bitcaster-market/client-sdk'
import {
  deriveDurableRecipientTupleFingerprint,
  type DurableRecipientDeliverySubmission,
} from '@bitcaster-market/client-sdk/durableRecipientDelivery'
import {
  decodeSettlementCapabilityArtifactBytes,
  deriveSettlementCapabilityArtifactDigest,
  type PoolSettlementCapabilityArtifact,
} from '@bitcaster-market/client-sdk/settlementCapabilityArtifact'
import {
  HI_KEYSET_ID,
  LO_KEYSET_ID,
  NUMERIC_CONDITION_ID,
  NUMERIC_D,
  NUMERIC_KEYSET_KEYS,
  NUMERIC_MINT_URL,
  REGULAR_KEYSET_ID,
  numericMint,
  numericRegistration,
  pricedNumericPreview,
} from '../../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import { mintDenominationPrivateKey } from '../../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts'
import { DaemonCtfRangeOrderCoordinator } from '../../src/ctfRangeOrderCoordinator.ts'
import { createCustodyProofSqliteRow } from '../../src/custodyProofSqliteRow.ts'
import { DurableCustodySqliteStore } from '../../src/durableCustodySqliteStore.ts'
import { createAuthenticatedBitcasterEngineClient } from '../../src/engineClient.ts'
import { bootstrapFreshDaemonProfile } from '../../src/profileBootstrap.ts'
import { claimCustodyScopeLease, type CustodyScopeFence } from '../../src/profileFencing.ts'
import type { DaemonCommand, DaemonResponse } from '../../src/protocol.ts'
import { dispatch } from '../../src/server.ts'
import { emptyDaemonState, readState, writeState, type StoredProofAsset } from '../../src/state.ts'
import { openDaemonStateSqlite } from '../../src/stateSqlite.ts'
import { withTestDataDir } from '../dataDirTestSetup.ts'

export const ENGINE_URL = 'https://engine.example'
export const HI_MARKET_ID = `${NUMERIC_CONDITION_ID}-HI`
export const LO_MARKET_ID = `${NUMERIC_CONDITION_ID}-LO`
export const ORDER_ID = '22222222-2222-4222-8222-222222222222'
/** A time before the end of the market in the test vectors. */
const START_MS = 1_800_000_000_000
const SEED_HEX = '11'.repeat(64)
const ROOT = Uint8Array.from([...new Uint8Array(31), 1])
const COORDINATOR_PUBLIC_KEY = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'
const REFERENCE = {
  artifactId: '11111111-1111-4111-8111-111111111111',
  bindingDigest: 'ef'.repeat(32),
}
const NEVER = new Promise<never>(() => {})

type Json = Record<string, unknown>
type Output = SerializedBlindedMessage
export type Artifact = PoolSettlementCapabilityArtifact

export type OrderAnswer =
  /** The engine takes the order and settles it at the price of the market. */
  | 'accept'
  /** The engine takes the order. The wallet does not get the answer. */
  | 'accept-silently'
  /** The request does not reach the engine, and no answer comes. */
  | 'no-answer'
  | { readonly status: number; readonly code: string }

/** The proofs of one asset that the wallet holds now, in msat. */
export interface Holdings {
  readonly cash: number
  readonly HI: number
  readonly LO: number
}

const cashAsset: StoredProofAsset = { kind: 'sats', baseAsset: 'sat', unit: 'msat' }
const sideAsset = (side: 'HI' | 'LO'): StoredProofAsset => ({
  kind: 'Outcome',
  conditionId: NUMERIC_CONDITION_ID,
  outcomeSetId: side,
  baseAsset: 'sat',
  unit: 'msat',
})

/** A mint with one numeric condition. It checks the locks and the sums of each swap. */
class NumericMint {
  readonly spent = new Set<string>()
  readonly signed = new Map<string, Json>()
  /** The unspent value of each keyset. The test wallet is the only wallet of this mint. */
  readonly unspent = new Map<string, number>()
  readonly requests: string[] = []

  async answer(method: string, url: URL, body: Json | undefined): Promise<Response> {
    const metadata = numericMint()
    const path = url.pathname
    this.requests.push(`${method} ${path}`)
    if (path === '/v1/info')
      return Response.json({
        name: 'test',
        pubkey: `02${'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'}`,
        version: 'test',
        contact: [],
        ...(await metadata.getInfo()),
      })
    if (path === '/v1/keysets') return Response.json(await metadata.getKeySets())
    if (path === '/v1/keys' || path.startsWith('/v1/keys/'))
      return Response.json({ keysets: [mintKeyset(path.slice(9) || REGULAR_KEYSET_ID)] })
    if (path === '/v1/conditional_keysets')
      return Response.json(await metadata.getConditionalKeysets())
    if (path.startsWith('/v1/conditions/'))
      return Response.json(await metadata.getCtfCondition(NUMERIC_CONDITION_ID))
    if (path === '/v1/checkstate')
      return Response.json({
        states: (body!.Ys as string[]).map((Y) => ({
          Y,
          state: this.spent.has(Y) ? 'SPENT' : 'UNSPENT',
          witness: null,
        })),
      })
    if (path === '/v1/restore') {
      const outputs = (body!.outputs as SerializedBlindedMessage[]).filter(({ B_ }) =>
        this.signed.has(B_),
      )
      return Response.json({ outputs, signatures: outputs.map(({ B_ }) => this.signed.get(B_)) })
    }
    if (path === '/v1/swap' && method === 'POST')
      return this.swap({ '': body!.inputs as Proof[] }, { '': body!.outputs as Output[] }, (all) =>
        Response.json({ signatures: all[''] }),
      )
    if (path === '/v1/ctf/convert' && method === 'POST')
      return this.swap(
        body!.inputs as Record<string, Proof[]>,
        body!.outputs as Record<string, Output[]>,
        (signatures) => Response.json({ signatures }),
      )
    throw new Error(`the test mint has no ${method} ${path}`)
  }

  /** Each group keeps its value and its keyset. The group with the lowest key pays the fee. */
  private swap(
    inputs: Record<string, Proof[]>,
    outputs: Record<string, Output[]>,
    answer: (signatures: Record<string, Json[]>) => Response,
  ): Response {
    const refuse = (code: number, detail: string) =>
      Response.json({ code, detail }, { status: 400 })
    const allInputs = Object.values(inputs).flat()
    if (allInputs.some((proof) => this.spent.has(proofY(proof))))
      return refuse(11001, 'Token already spent')
    const now = BigInt(Math.floor(Date.now() / 1_000))
    for (const { secret } of allInputs)
      if (secret.startsWith('[') && parseCtfPayToUnlockCondition(secret).expiry > now)
        return refuse(13_000, 'the authorization is not expired')
    const groups = Object.keys(inputs).sort()
    for (const [index, group] of groups.entries()) {
      const fee = index === 0 ? feeOf(allInputs.length) : 0
      if (total(inputs[group]!) - fee !== total(outputs[group] ?? []))
        return refuse(11002, 'Transaction unbalanced')
      if (outputs[group]!.some(({ id }) => id !== inputs[group]![0]!.id))
        return refuse(11010, 'another keyset')
    }
    this.spend(allInputs)
    return answer(
      Object.fromEntries(
        Object.entries(outputs).map(([group, all]) => [group, all.map((item) => this.sign(item))]),
      ),
    )
  }

  /** Count proofs of the wallet that this mint made before the test. */
  issue(id: string, amount: number): void {
    this.unspent.set(id, (this.unspent.get(id) ?? 0) + amount)
  }

  private spend(inputs: readonly Pick<Proof, 'id' | 'secret' | 'amount'>[]): void {
    for (const proof of inputs) {
      const Y = proofY(proof)
      if (this.spent.has(Y)) throw new Error('the proof is spent')
      this.spent.add(Y)
      this.issue(proof.id, -Number(proof.amount))
    }
  }

  private sign(output: SerializedBlindedMessage): Json {
    if (this.signed.has(output.B_)) throw new Error('the output has a signature')
    this.issue(output.id, Number(output.amount))
    const signature = signBlinded(output)
    this.signed.set(output.B_, signature)
    return signature
  }

  /** The settlement of one authorization, by the rules of the mint. It refuses what the policy refuses. */
  settle(artifact: Artifact, receive: bigint, debit: bigint) {
    const { policy } = artifact
    const input = BigInt(total(artifact.inputs))
    validateCtfPoolPolicyTotals(
      {
        rateN: BigInt(policy.rateN),
        rateD: BigInt(policy.rateD),
        minReceive: BigInt(policy.minReceive),
        maxDebit: BigInt(policy.maxDebit),
      },
      input,
      receive,
      input - debit,
    )
    const selected = selectCtfRangeAmounts(artifact.manifest.entries, receive, input - debit)
    this.spend(artifact.inputs as never)
    return {
      selection: selected.selection,
      signatures: selected.outputs.map((output) => this.sign(output)),
    }
  }
}

/** The routes of the engine that an order of a numeric market uses. */
class NumericEngine {
  score = 1_000_000
  private purchasedScore = 1_000_000
  /** The amounts of the Score payments, in msat. */
  readonly scorePayments: string[] = []
  /** The Score that a penalty takes during the next payment. */
  penaltyDuringPayment = 0
  registration: Json | null = numericRegistration()
  /** The price of one share, in msat. */
  price = 502_400
  /** A preview with a refusal, in place of the price. */
  refusedPreview: unknown = null
  /** The next reads of the Score that lose the connection. */
  lostScoreReads = 0
  /** The answers to the next order requests. The last one stays. */
  answers: OrderAnswer[] = ['accept']
  /** The settlement of the order. Absent: the whole order at `price`. */
  settlement: ((artifact: Artifact) => { receive: bigint; debit: bigint }) | null = null
  /** Each request, without the condition. */
  readonly requests: string[] = []
  readonly previews: Json[] = []
  readonly orders: Json[] = []
  accepted: { admission: Json; artifact: Artifact; result: Json | null } | null = null
  private readonly mint: NumericMint

  constructor(mint: NumericMint) {
    this.mint = mint
  }

  async answer(method: string, url: URL, body: Json | undefined): Promise<Response> {
    const path = url.pathname
    this.requests.push(`${method} ${path.replace(NUMERIC_CONDITION_ID, '{condition}')}`)
    if (path === '/api/v1/settlement-capabilities/policy')
      return Response.json({ coordinatorPubkey: COORDINATOR_PUBLIC_KEY })
    if (path === '/api/v1/markets/query') return Response.json({ markets: [] })
    if (path === `/api/v1/markets/${NUMERIC_CONDITION_ID}/registration`)
      return this.registration === null ? problem(404, null) : Response.json(this.registration)
    if (path === '/api/v1/participation-score')
      return Response.json({
        pubkey: 'a'.repeat(64),
        balance: this.score,
        purchasedTotal: this.purchasedScore,
        consumedTotal: this.purchasedScore - this.score,
        enabled: true,
      })
    if (path.includes('/cashu-deliveries/') && method === 'POST')
      return this.sellScore(body as never)
    if (path === '/api/v1/orders/preview') {
      this.previews.push(body!)
      return Response.json(this.refusedPreview ?? pricedNumericPreview(body as never, this.price))
    }
    const [, marketId, route] = path.match(/^\/api\/v1\/([0-9a-f]{64}-(?:HI|LO))\/(.*)$/) ?? []
    if (route === 'orderbook') return Response.json({ bids: [], asks: [], spread: 0, sequence: 0 })
    if (route === 'orders') return this.order(body!)
    if (route === `orders/${ORDER_ID}`)
      return this.accepted?.admission.marketId === marketId
        ? Response.json(this.status())
        : problem(404, null)
    if (path.endsWith('/orders/by-client-order-id')) {
      if (this.accepted?.admission.clientOrderId !== url.searchParams.get('clientOrderId'))
        return problem(404, 'order-not-found')
      const { orderId, marketId, artifactDigest } = this.capability()
      return Response.json({
        orderId,
        marketId,
        status: 'accepted',
        settlementCapability: REFERENCE,
        artifactDigest,
      })
    }
    if (path === '/api/v1/settlement-capability-results/by-operation')
      return this.accepted?.result == null
        ? problem(404, null)
        : Response.json(this.accepted.result)
    if (path.endsWith('/acknowledgement')) {
      Object.assign(this.accepted!.result!, {
        acknowledgedAt: new Date(Date.now()).toISOString(),
        version: 2,
      })
      return Response.json(this.accepted!.result)
    }
    return problem(404, null)
  }

  private sellScore(submission: DurableRecipientDeliverySubmission): Response {
    const { token: _token, ...delivery } = submission
    const at = new Date(Date.now()).toISOString()
    this.scorePayments.push(submission.requestedAmount)
    this.purchasedScore += Number(submission.requestedAmount) / 1_000
    this.score += Number(submission.requestedAmount) / 1_000 - this.penaltyDuringPayment
    this.penaltyDuringPayment = 0
    return Response.json({
      delivery,
      tupleFingerprint: deriveDurableRecipientTupleFingerprint(submission),
      state: 'credited',
      result: {
        creditedAmount: submission.requestedAmount,
        receiveFee: '0',
        creditVerification: submission.creditPolicy,
        receiveOperationId: 'receive-1',
        receivedAt: at,
        businessEventId: 'event-1',
        businessEventAt: at,
      },
    })
  }

  private order(body: Json): Response | Promise<Response> {
    this.orders.push(body)
    const answer = this.answers.length > 1 ? this.answers.shift()! : this.answers[0]!
    if (typeof answer === 'object') return problem(answer.status, answer.code)
    if (answer === 'no-answer') return Promise.reject(new TypeError('fetch failed'))
    if (this.accepted !== null) throw new Error('the engine got a second order')
    const admission = body.settlementCapabilityAdmission as Json
    const artifact = decodeSettlementCapabilityArtifactBytes(
      Buffer.from(admission.artifact as string, 'base64'),
    ) as Artifact
    this.accepted = { admission, artifact, result: null }
    this.settle()
    if (answer === 'accept-silently') return Promise.reject(new TypeError('fetch failed'))
    return Response.json({
      orderId: ORDER_ID,
      status: 'filled',
      remainingAmountSubunits: 0,
      fills: [],
      baseAsset: 'sat',
      divisibility: NUMERIC_D,
      activeSettlementGroup: null,
      settlementCapability: this.capability(),
    })
  }

  private settle(): void {
    const { artifact, admission } = this.accepted!
    const intent = admission.orderIntent as { side: string; amountSubunits: number }
    const face = BigInt(intent.amountSubunits)
    const payment = (face / BigInt(NUMERIC_D)) * BigInt(this.price)
    const fee = BigInt(feeOf(artifact.inputs.length))
    const { receive, debit } =
      this.settlement?.(artifact) ??
      (intent.side === 'Buy'
        ? { receive: face, debit: payment + fee }
        : { receive: payment - fee, debit: face })
    const envelope = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        operationId: artifact.operationId,
        authorizationId: artifact.authorizationId,
        requestDigest: 'ef'.repeat(32),
        ...this.mint.settle(artifact, receive, debit),
      }),
    )
    this.accepted!.result = {
      resultId: '33333333-3333-4333-8333-333333333333',
      reference: REFERENCE,
      operationId: artifact.operationId,
      requestDigest: 'ef'.repeat(32),
      envelopeDigest: createHash('sha256').update(envelope).digest('hex'),
      envelope: envelope.toString('base64'),
      createdAt: new Date(Date.now()).toISOString(),
      acknowledgedAt: null,
      version: 1,
      settlementGroup: {
        groupId: '44444444-4444-4444-8444-444444444444',
        status: 'Confirmed',
        revision: 1,
        coalescingDeadline: new Date(Date.now()).toISOString(),
        frozenAt: new Date(Date.now()).toISOString(),
      },
    }
  }

  private capability() {
    const { admission, artifact } = this.accepted!
    return {
      reference: REFERENCE,
      orderId: ORDER_ID,
      clientOrderId: admission.clientOrderId,
      marketId: admission.marketId,
      artifactDigest: deriveSettlementCapabilityArtifactDigest(artifact),
      state: 'bound',
      version: 1,
      authorizationExpiresAt: new Date(Number(artifact.expiry) * 1_000).toISOString(),
      stageExpiresAt: new Date(Number(artifact.expiry) * 1_000).toISOString(),
      settlementGroup: null,
    }
  }

  private status(): Json {
    const { marketId, orderIntent } = this.accepted!.admission
    const intent = orderIntent as Json
    return {
      orderId: ORDER_ID,
      marketId,
      status: 'filled',
      remainingAmountSubunits: 0,
      filledAmountSubunits: intent.amountSubunits,
      fills: [],
      amountSubunits: intent.amountSubunits,
      outcomeId: intent.outcomeId,
      side: intent.side,
      price: intent.price,
      placedAt: new Date(Date.now()).toISOString(),
      timeInForce: 'FOK',
      tokenSide: 'Outcome',
      baseAsset: 'sat',
      divisibility: NUMERIC_D,
      activeSettlementGroup: null,
    }
  }
}

export interface StopPoint {
  /** The method and the end of the path of the network request. */
  readonly request: string
  /** The number of this request, from 1. */
  readonly nth?: number
  /** `before`: the request does not arrive. `after`: it arrives, and its answer does not. */
  readonly when: 'before' | 'after'
}

export type NumericOrderBench = Awaited<ReturnType<typeof openBench>>

/**
 * A daemon with a real profile, journal and order coordinator, and with the
 * real clients of the engine and the mint. Only `fetch` and the clocks are not
 * real.
 */
export async function withNumericOrderBench(
  t: TestContext,
  held: Partial<Record<keyof Holdings, readonly number[]>>,
  run: (bench: NumericOrderBench) => Promise<void>,
): Promise<void> {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START_MS })
  t.mock.method(performance, 'now', () => Date.now() - START_MS)
  try {
    await withTestDataDir('bitcaster-numeric-order-', async (directory) =>
      run(await openBench(t, directory, held)),
    )
  } finally {
    t.mock.timers.reset()
    t.mock.restoreAll()
  }
}

async function openBench(
  t: TestContext,
  directory: string,
  held: Partial<Record<keyof Holdings, readonly number[]>>,
) {
  await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: ENGINE_URL,
    mintUrl: NUMERIC_MINT_URL,
    walletSeedHex: SEED_HEX,
    nostrSecretKeyHex: '22'.repeat(32),
    initializedAtMs: START_MS,
  })
  await writeState(emptyDaemonState())
  const mint = new NumericMint()
  for (const [asset, amounts] of Object.entries(held)) {
    await hold(directory, asset as keyof Holdings, amounts!)
    mint.issue(KEYSET_IDS[asset as keyof Holdings], total(amounts!.map((amount) => ({ amount }))))
  }
  const engine = new NumericEngine(mint)
  let stopPoint: StopPoint | null = null
  let stopped = () => {}
  let isStopped = false
  let matches = 0
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const [stopMethod, stopPath] = stopPoint?.request.split(' ') ?? []
    const matched =
      stopPath !== undefined && method === stopMethod && url.pathname.endsWith(stopPath)
    if (matched) matches += 1
    const stopHere = (when: StopPoint['when']) => {
      if (!matched || matches !== (stopPoint!.nth ?? 1) || stopPoint!.when !== when) return
      isStopped = true
      stopped()
    }
    stopHere('before')
    if (isStopped) return NEVER
    if (url.pathname.endsWith('/participation-score') && engine.lostScoreReads > 0) {
      engine.lostScoreReads -= 1
      setImmediate(() => t.mock.timers.tick(1_000))
      throw new TypeError('fetch failed')
    }
    // The daemon reads the score as the last step before the order request.
    if (url.pathname.endsWith('/participation-score'))
      t.mock.timers.setTime(Date.now() + bench.preparationMs)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : undefined
    const server = url.host === new URL(ENGINE_URL).host ? engine : mint
    const answer = await server.answer(method, url, body)
    stopHere('after')
    return isStopped ? NEVER : answer
  })

  let runs = 0
  let fence: CustodyScopeFence
  let coordinator: DaemonCtfRangeOrderCoordinator
  const start = async () => {
    runs += 1
    fence = await claimCustodyScopeLease(directory, {
      scopeId: scopeId(),
      incarnationId: `numeric-order-daemon-${runs}`,
      observedAtMs: Date.now(),
    })
    coordinator = new DaemonCtfRangeOrderCoordinator(directory, () => fence)
  }
  await start()

  const bench = {
    directory,
    mint,
    engine,
    /** The recovery requests of the order commands. */
    recoveryWakes: 0,
    /** The time that passes in the preparation of an order. */
    preparationMs: 0,
    /** The time that passes in each wait before the next attempt of an order request. */
    waitMs: 2_000,
    roll: undefined as Roll | undefined,
    wait: (id: string, signal?: AbortSignal) => coordinator.waitForRollOrder(id, signal),
    result: (row: Roll) => coordinator.rollResult(SEED_HEX, row, row.orders[0]!),
    send(command: DaemonCommand): Promise<DaemonResponse> {
      return dispatch(command, {
        createEngineClient: createAuthenticatedBitcasterEngineClient,
        getCustodyFence: () => fence,
        isCustodyReady: () => true,
        rollCoordinator: coordinator,
        prepareSettlementCapability: (request, ...rest) =>
          coordinator.prepare({ ...request, roll: bench.roll ?? request.roll }, ...rest),
        previewSettlementCapabilityFees: (...input) => coordinator.previewFeeFacts(...input),
        triggerSettlementRecovery: () => {
          bench.recoveryWakes += 1
        },
        // The wait for the next attempt starts after this call.
        onOrderQuotesRefreshing: () => {
          setImmediate(() => t.mock.timers.tick(bench.waitMs))
        },
      })
    },
    /** Run until the network request `at`. The daemon does nothing more after it. */
    async stopAt(at: StopPoint, run: () => Promise<unknown>): Promise<'stopped' | 'finished'> {
      stopPoint = at
      matches = 0
      const stop = new Promise<'stopped'>((resolve) => {
        stopped = () => resolve('stopped')
      })
      return Promise.race([stop, run().then(() => 'finished' as const)])
    },
    /** A new daemon process with the same profile, after the lease of the old one. */
    async restart(): Promise<void> {
      stopPoint = null
      isStopped = false
      t.mock.timers.setTime(Date.now() + 61_000)
      await start()
    },
    async recover() {
      return coordinator.recover(SEED_HEX, createAuthenticatedBitcasterEngineClient(CLIENT))
    },
    /** Recover until no order is pending. Each pass runs at the time that the recovery names. */
    async recoverAll(): Promise<void> {
      let last: unknown
      for (let pass = 0; pass < 40; pass += 1) {
        const { pending } = await bench.recover()
        if (pending.length === 0) return
        last = pending
        const at = Math.min(...pending.map(({ retryAtMs }) => retryAtMs ?? Date.now() + 5_000))
        t.mock.timers.setTime(Math.max(at, Date.now() + 1_000))
        if (Date.now() >= fence.leaseExpiresAtMs) await start()
      }
      throw new Error(`the recovery does not end: ${JSON.stringify(last)}`)
    },
    /** The stored steps of all orders, in the order of their creation. */
    async journal(): Promise<string[]> {
      const database = await openDaemonStateSqlite(directory)
      try {
        const rows = database
          .prepare('SELECT lifecycle_state AS state FROM daemon_ctf_range_preparations')
          .all() as Array<{ state: string }>
        return rows.map(({ state }) => state)
      } finally {
        database.close()
      }
    },
    /** What the wallet can spend now, and the rest of its value at the mint. */
    async holdings(): Promise<{ available: Holdings; locked: Holdings }> {
      const available = { cash: 0, HI: 0, LO: 0 }
      for (const { state, asset, proof } of (await readState())!.wallet.proofs)
        if (state === 'available')
          available[asset.kind === 'sats' ? 'cash' : (asset.outcomeSetId as 'HI' | 'LO')] += Number(
            proof.amount,
          )
      const locked = (asset: keyof Holdings) =>
        (mint.unspent.get(KEYSET_IDS[asset]) ?? 0) - available[asset]
      return { available, locked: { cash: locked('cash'), HI: locked('HI'), LO: locked('LO') } }
    },
  }
  return bench
}

const KEYSET_IDS: Record<keyof Holdings, string> = {
  cash: REGULAR_KEYSET_ID,
  HI: HI_KEYSET_ID,
  LO: LO_KEYSET_ID,
}
const CLIENT = { baseUrl: ENGINE_URL, nostrSecretKeyHex: '22'.repeat(32) }

function scopeId(): string {
  return deriveDurableCustodyScopeId({
    scopeKind: 'wallet',
    walletId: deriveDurableCustodyWalletId(Buffer.from(SEED_HEX, 'hex')),
  })
}

async function hold(
  directory: string,
  held: keyof Holdings,
  amounts: readonly number[],
): Promise<void> {
  const asset = held === 'cash' ? cashAsset : sideAsset(held)
  const keyset = mintKeyset(KEYSET_IDS[held]) as unknown as MintKeys
  const proofs = amounts.flatMap((amount) =>
    OutputData.createRandomData(Amount.from(amount), keyset).map((output) =>
      output.toProof(
        {
          ...signBlinded(output.blindedMessage),
          amount: output.blindedMessage.amount,
        } as never,
        keyset,
      ),
    ),
  )
  const state = (await readState())!
  const at = new Date(START_MS).toISOString()
  state.wallet.proofs.push(
    ...proofs.map((proof) => ({
      proof,
      mintUrl: NUMERIC_MINT_URL,
      state: 'available' as const,
      asset,
      createdAt: at,
      updatedAt: at,
    })),
  )
  await writeState(state)
  const database = await openDaemonStateSqlite(directory)
  try {
    const custody = new DurableCustodySqliteStore(database)
    for (const proof of proofs)
      custody.putProofCas(
        createCustodyProofSqliteRow({
          scopeId: scopeId(),
          normalizedMint: NUMERIC_MINT_URL,
          unit: 'msat',
          proof: { ...proof, dleq: proof.dleq ?? null, witness: null, p2pkE: null },
          baseAsset: 'sat',
          conditionId: asset.kind === 'Outcome' ? asset.conditionId : null,
          outcomeSetId: asset.kind === 'Outcome' ? asset.outcomeSetId : null,
          productBinding: null,
          signatureVerified: true,
          dleqState: 'verified',
          nut07State: 'UNSPENT',
          selectability: 'selectable',
          storageClass: 'pinned-operation-bound-deterministic',
          reservationOperationId: null,
          revision: 0,
          nowMs: START_MS,
        }),
        null,
      )
  } finally {
    database.close()
  }
}

function mintKeyset(id: string) {
  return {
    id,
    unit: 'msat',
    active: true,
    input_fee_ppk: 100,
    final_expiry: 2_000_000_000,
    keys: NUMERIC_KEYSET_KEYS,
  }
}

function signBlinded(output: SerializedBlindedMessage): Json {
  const key = mintDenominationPrivateKey(ROOT, output.amount.toString())
  const signature = createBlindSignature(pointFromHex(output.B_), key, output.id)
  const dleq = createDLEQProof(pointFromHex(output.B_), key)
  return {
    id: output.id,
    amount: output.amount.toString(),
    C_: signature.C_.toHex(true),
    dleq: { e: Buffer.from(dleq.e).toString('hex'), s: Buffer.from(dleq.s).toString('hex') },
  }
}

export function feeOf(inputs: number): number {
  return Math.ceil((inputs * 100) / 1_000)
}

function total(items: ReadonlyArray<{ readonly amount: unknown }>): number {
  return items.reduce((sum, { amount }) => sum + Number(amount), 0)
}

function proofY({ secret }: Pick<Proof, 'secret'>): string {
  return hashToCurve(new TextEncoder().encode(secret)).toHex(true)
}

function problem(status: number, code: string | null): Response {
  return new Response(
    JSON.stringify({
      type: `/errors/${code ?? 'unknown'}`,
      title: 'refused',
      status,
      ...(code === null ? {} : { code }),
      detail: 'refused',
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  )
}
