import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  hashToCurve,
  pointFromHex,
} from '@cashu/cashu-ts'
import { bytesToHex } from '@noble/hashes/utils.js'
import { mintDenominationKeys, mintDenominationPrivateKey } from './mintDenominationKeys.ts'

/**
 * Random sequences of funder share cash-outs on the store of a real client. This module has the
 * engine, the mint, the actions and the checks. Each client gives its store as a `ShareClient`.
 *
 * No sequence reaches these: a spent proof, a request to the mint that fails, and a second
 * rotation of the mint. All clients of one process must have the same seed.
 */

/** What the engine does with the next request. */
const ANSWERS = [
  'paid', // It pays now, or repeats the payment.
  'lost', // The same, but the answer is lost.
  'in-flight', // The payment can commit later. The connection ends.
  'pending', // The same with status 202.
  'not-final', // An old read.
  'nothing-payable', // An old read.
  'taken', // Another client of the seed used one of the outputs before.
  'rotated', // The mint has a new keyset.
] as const
type Answer = (typeof ANSWERS)[number]

/** What a transaction or a request is for, and how often one cash-out can do it in any client. */
const STEPS = { load: 1, counter: 3, append: 2, payment: 2, mint: 16, lease: 3, close: 1 }
type Step = keyof typeof STEPS
const EACH_STEP = Object.keys(STEPS) as Step[]

type Output = { amount: number; id: string; B_: string }
export interface Share {
  readonly conditionId: string
  readonly accountSubject: string
  readonly amountMsat: number
}
interface StoredPlan extends Omit<Share, 'amountMsat'> {
  state: 'open' | 'paid' | 'ended'
  outputs: Output[]
  row: unknown
}
type StoredProof = { secret: string; amount: number; id: string; C: string; row: unknown }
/** The rows of one store. The oldest plan of a share is first. */
export interface StoredShares {
  plans: StoredPlan[]
  counters: Record<string, number>
  /** All proofs, from each place that has them. */
  proofs: StoredProof[][]
}
/** Both clients keep the plan in the metadata of an operation. */
export function storedPlan(metadata: any, state: StoredPlan['state'], row: unknown): StoredPlan {
  const { conditionId, accountSubject, plan } = metadata.durableWalletOperation.preview
  const outputs = plan.outputs.map((output: any) => {
    const { amount, id, B_ } = output.blindedMessage
    return { amount: Number(amount), id, B_ }
  })
  return { conditionId, accountSubject, state, outputs, row }
}
export interface ShareWallet {
  /** Read the rows on another connection, without the code of the store. */
  read(): Promise<StoredShares>
  cashOut(share: Share, tab: number): Promise<string>
  /** Open the store again, as a new process or a reload does. */
  restart?(tab: number): Promise<unknown>
  /** The seed recovery of the client. It returns the keysets that it completed. */
  recover?(tab: number): Promise<string[]>
}
export interface ShareClient {
  readonly seed: Uint8Array
  /** The account of the actions, and another one. */
  readonly accounts: readonly [string, string]
  /** Wallet 0 and wallet 1 have the same seed. Each has its own empty store. */
  open(world: ShareWorld, wallet: number): Promise<ShareWallet>
  /** The exact errors of a call when another call on the same store was faster. */
  readonly conflicts: readonly string[]
  /** Whether an open plan postpones the seed recovery of a keyset. A store in memory has none. */
  postpones?(plan: Output[], keysetId: string, isSigned: (output: Output) => boolean): boolean
}

interface Task {
  wallet: number
  tab: number
  fresh: boolean
  share: number | null // Null is a seed recovery.
  answers: Answer[]
  stop: string // The process ends here, for example 'after append 2'.
  late: number // Before this request, the mint commits a payment of the share. 0 is no commit.
}
type Action = { commit: number } | { order: number; tasks: Task[] }
interface Sequence {
  earlier: Answer[] // First, wallet 0 has cash-outs of the last two shares.
  recover: boolean // Wallet 0 has ecash of a seed recovery, and runs one at the end.
  actions: Action[]
  ends: string[] // Where the first of the last cash-outs of each wallet and share stops.
}

function generator(seed: number) {
  let state = Math.imul(seed, 2654435761) >>> 0
  const random = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return (state >>> 8) % n
  }
  return { random, oneIn: (n: number) => random(n) === 0 }
}

function generate(seed: number, hasRecovery: boolean): Sequence {
  const { random, oneIn } = generator(seed)
  const one = <T>(values: readonly T[]) => values[random(values.length)]
  // Many stops are at a point that the cash-out does not reach.
  const stop = (steps: readonly Step[]) => {
    const step = one(steps)
    return `${one(['before', 'after'])} ${step} ${1 + random(STEPS[step])}`
  }
  // Half of the cash-outs need new outputs. These are the difficult ones.
  const answers = (): Answer[] => {
    if (oneIn(4)) return [one(['in-flight', 'pending'] as const)]
    if (oneIn(3)) return [one(ANSWERS), one(ANSWERS)]
    return [
      one(['taken', 'rotated'] as const),
      one(['lost', 'lost', 'in-flight', 'pending'] as const),
    ]
  }
  const task = (wallet: number, tab: number, share: number | null, steps?: Step[]): Task => ({
    wallet,
    tab,
    share,
    answers: answers(),
    fresh: hasRecovery && oneIn(4),
    stop: steps ? stop(steps) : oneIn(3) ? stop(['append', 'payment', 'close']) : '',
    late: oneIn(5) ? 1 + random(4) : 0,
  })
  const tasks = () => {
    const wallet = oneIn(4) ? 1 : 0
    const share = oneIn(3) ? 0 : 1
    if (hasRecovery && oneIn(20)) return [task(wallet, 0, null)]
    if (hasRecovery && oneIn(20)) return [task(wallet, 0, null), task(wallet, 1, share)]
    if (oneIn(6)) return [task(wallet, 0, share, EACH_STEP)]
    return [task(wallet, 0, share), task(wallet, 1, oneIn(6) ? 1 - share : share)]
  }
  const actions = Array.from({ length: 3 + random(8) }, () =>
    oneIn(4) ? { commit: random(100) } : { order: random(1 << 20), tasks: tasks() },
  )
  return {
    earlier: oneIn(3) ? [] : ['paid', 'in-flight'],
    recover: hasRecovery && oneIn(5),
    ends: [0, 1, 2, 3].map(() => stop(oneIn(2) ? EACH_STEP : ['payment', 'close'])),
    actions: [{ order: 0, tasks: [task(0, 0, 1, EACH_STEP)] }, ...actions],
  }
}

/** The actions use the first two. The others must not change after the start. */
const sharesOf = ([own, other]: readonly string[]): readonly Share[] => [
  { conditionId: 'a'.repeat(64), accountSubject: own, amountMsat: 3 },
  { conditionId: 'b'.repeat(64), accountSubject: own, amountMsat: 4 },
  { conditionId: 'c'.repeat(64), accountSubject: own, amountMsat: 1 },
  { conditionId: 'a'.repeat(64), accountSubject: other, amountMsat: 1 },
]
const nameOf = (share: Omit<Share, 'amountMsat'>) => share.accountSubject + share.conditionId
const isSame = (a: readonly Output[], b: readonly Output[]) =>
  a.length === b.length && a.every((o, i) => o.B_ === b[i].B_ && o.amount === b[i].amount)

const keysets = [1, 2].map((n) => {
  const root = new Uint8Array(32).fill(n)
  const keys = mintDenominationKeys(root, ['1', '2', '4'])
  return { id: deriveKeysetId(keys, { unit: 'msat', versionByte: 1 }), keys, root }
})
export const SEQUENCE_KEYSET_IDS = keysets.map(({ id }) => id)

/** The counter and the secret of each message come from the seed, not from a stored plan. */
const derived = new Map<string, { counter: number; secret: string }>()
const counters = new Map<string, number>()
function locate(seed: Uint8Array, { id, B_ }: Output) {
  while (!derived.has(B_)) {
    const counter = counters.get(id) ?? 0
    assert.ok(counter < 300, 'a blinded message is not from the seed')
    counters.set(id, counter + 1)
    const { blindedMessage, secret } = OutputData.createSingleDeterministicData(
      0,
      seed,
      counter,
      id,
    )
    derived.set(blindedMessage.B_, { counter, secret: new TextDecoder().decode(secret) })
  }
  return derived.get(B_)!
}

function sign(seed: Uint8Array, { amount, id, B_ }: Output) {
  const { root } = keysets.find((keyset) => keyset.id === id)!
  const key = mintDenominationPrivateKey(root, String(amount))
  const { secret } = locate(seed, { amount, id, B_ })
  const point = pointFromHex(B_)
  const { e, s } = createDLEQProof(point, key)
  const signOf = (p: typeof point) => createBlindSignature(p, key, id).C_.toHex(true)
  const dleq = { e: bytesToHex(e), s: bytesToHex(s) }
  const C = signOf(hashToCurve(new TextEncoder().encode(secret)))
  return { amount, id, B_, secret, C, signature: { amount, id, C_: signOf(point), dleq } }
}
type Signed = ReturnType<typeof sign>

const seen = new Map<string, number>()
const count = (state: string) => void seen.set(state, (seen.get(state) ?? 0) + 1)

interface Run {
  readonly task: Task
  readonly share?: Share
  readonly isAlone: boolean
  readonly answers: Answer[]
  readonly passed: Map<string, number> // How often the task was at each point.
  requests: number
  stopped?: boolean
  blocked?: boolean
  done?: boolean
  paid?: boolean // The wallet has an answer with the payment.
  result?: string
  recovered?: string[]
  failure?: unknown
  at?: string
  resume?: () => void
  changed?: () => void
}
const current = new AsyncLocalStorage<Run | undefined>()
export const runningTask = () => current.getStore()?.task

/** A transaction or a request. The process can stop before and after it, and tasks take turns. */
export async function boundary<T>(step: Step | 'start', action: () => T | Promise<T>): Promise<T> {
  const run = current.getStore()
  if (!run) return action()
  async function pass(run: Run, point: string) {
    const times = (run.passed.get(point) ?? 0) + 1
    run.passed.set(point, times)
    if (!run.stopped && run.task.stop === `${point} ${times}`) {
      run.stopped = true
      count('stop ' + run.task.stop)
    }
    // A stopped process does nothing more, also not in its error handlers.
    if (run.stopped) throw new Error('stopped')
    run.at = point
    await new Promise<void>((resolve) => {
      // One task can send two requests at the same time.
      const other = run.resume
      run.resume = () => {
        other?.()
        resolve()
      }
      run.changed?.()
    })
  }
  await pass(run, 'before ' + step)
  const result = await action()
  await pass(run, 'after ' + step)
  return result
}

/** Get a lock of the client. A task that still waits after a moment does not take a turn. */
export function waitForLock<T>(
  request: (action: () => Promise<T>) => Promise<T>,
  action: () => Promise<T>,
) {
  const run = current.getStore()
  if (!run) return request(action)
  run.blocked = true
  setImmediate(() => run.changed?.())
  return request(() => {
    run.blocked = false
    return current.run(run, action)
  })
}

/** Run the tasks at the same time. At each boundary, `order` says which one goes on. */
async function takeTurns(runs: Run[], start: (run: Run) => Promise<void>, order: number) {
  const { random, oneIn } = generator(order)
  let wake = () => {}
  for (const run of runs) {
    run.changed = () => wake()
    void current
      .run(run, () => start(run))
      .finally(() => {
        run.done = true
        wake()
      })
  }
  let last: Run | undefined
  for (;;) {
    const live = runs.filter((run) => !run.done)
    if (!live.length) break
    const ready = live.filter((run) => run.resume)
    if (!ready.length || live.some((run) => !run.resume && !run.blocked)) {
      await new Promise<void>((resolve) => (wake = resolve))
      continue
    }
    // In each second order the first task has slow requests: the other one does all its steps before.
    const isSlow = (run: Run) => run === runs[0] && run.at === 'before payment'
    const some = order % 2 && ready.length > 1 ? ready.filter((run) => !isSlow(run)) : ready
    if (oneIn(2) || !last || !some.includes(last)) last = some[random(some.length)]
    // Sometimes all go on, so that their transactions are open together.
    const next = oneIn(6) ? some : [last]
    if (next.length > 1) count('two tasks at once')
    for (const run of next) {
      const { resume } = run
      run.resume = undefined
      resume!()
    }
  }
}

/** The attempts that the engine still has. Each of them can commit until one does. */
type Payment = { attempts: Output[][]; paid?: Output[] }

/** The engine and the mint at the network. The mint keeps its own record of what it signed. */
export class ShareWorld {
  readonly signed = new Map<string, Signed>()
  readonly payments = new Map<string, Payment>()
  readonly wallets: Observed[] = []
  #active = 0
  readonly client: ShareClient
  readonly shares: readonly Share[]
  constructor(client: ShareClient) {
    this.client = client
    this.shares = sharesOf(client.accounts)
  }

  /** The mint shows a keyset only from its first use on. */
  get keysets() {
    return keysets.slice(0, this.#active + 1)
  }

  sign = (output: Output) => void this.signed.set(output.B_, sign(this.client.seed, output))
  isSigned = ({ B_ }: Output) => this.signed.has(B_)
  /** The mint takes a new swap only with its active keyset. */
  #canStart = (outputs: Output[]) =>
    !outputs.some(this.isSigned) && outputs[0].id === keysets[this.#active].id

  #commit(payment: Payment, outputs: Output[]) {
    for (const output of outputs) this.sign(output)
    payment.paid = outputs
  }

  /** A swap can commit long after its request: the mint commits an attempt that it already has. */
  commitLate(pick: number, share?: Share) {
    const late = [...this.payments].flatMap(([name, payment]) => {
      if (payment.paid || (share && name !== nameOf(share))) return []
      const live = payment.attempts.filter((sent) => !sent.some(this.isSigned))
      return live.map((outputs) => ({ payment, outputs }))
    })
    if (!late.length) return
    const { payment, outputs } = late[pick % late.length]
    this.#commit(payment, outputs)
    count(share ? 'late commit in a cash-out' : 'late commit')
  }

  /** Take these outputs for the payment, if the engine can. */
  #assign(payment: Payment, sent: Output[]) {
    const latest = payment.attempts.at(-1)
    if (latest && this.#canStart(latest)) return true
    // A single attempt ends when another client used one of its outputs. The engine keeps two or
    // more attempts, and then a new one must have other outputs.
    if (payment.attempts.length === 1 && latest!.some(this.isSigned)) payment.attempts = []
    const kept = new Set(payment.attempts.flat().map(({ B_ }) => B_))
    if (sent.some(({ B_ }) => kept.has(B_)) || !this.#canStart(sent)) return false
    payment.attempts.push(sent)
    return true
  }

  #pay(run: Run, sent: Output[]): Response {
    const { conditionId, amountMsat } = run.share!
    const reply = (name: string, response?: Response) => {
      count('answer ' + name)
      if (response) return response
      throw new TypeError('lost connection')
    }
    const refuse = (code: string) =>
      reply(code, Response.json({ code: 'funder-share-' + code }, { status: 409 }))
    const payment = this.payments.get(nameOf(run.share!)) ?? { attempts: [] }
    this.payments.set(nameOf(run.share!), payment)
    const answer = run.answers.shift() ?? 'paid'
    if (answer === 'not-final' || answer === 'nothing-payable') return refuse(answer)
    if (answer === 'taken' && !sent.some(this.isSigned)) {
      this.sign({ ...sent.at(-1)!, amount: 1 })
      count('an output is taken')
    }
    if (answer === 'rotated' && this.keysets.length < keysets.length) {
      // The mint already has this request, and it can still commit it.
      if (!payment.paid) this.#assign(payment, sent)
      this.#active++
      count('a new keyset')
    }
    if (!payment.paid) {
      if (!this.#assign(payment, sent)) return refuse('new-outputs-required')
      if (answer === 'in-flight') return reply(answer)
      if (answer === 'pending') return reply(answer, new Response(null, { status: 202 }))
      this.#commit(payment, payment.attempts.at(-1)!)
    }
    if (answer === 'lost') return reply(answer)
    const outputs = payment.paid!.map(({ B_ }) => ({ B_, ...this.signed.get(B_)!.signature }))
    return reply('paid', Response.json({ conditionId, amountMsat, outputs }))
  }

  #mint(path: string, body: { outputs?: Output[]; Ys?: string[] }) {
    const listed = this.keysets.map(({ id, keys }, i) => {
      return { id, unit: 'msat', active: i === this.#active, input_fee_ppk: 0, keys }
    })
    if (path === '/v1/info') return { name: 'mint', version: 'test/1', nuts: {} }
    if (path === '/v1/keysets')
      return { keysets: listed.map((keyset) => ({ ...keyset, keys: undefined })) }
    if (path === '/v1/keys') return { keysets: listed.filter(({ active }) => active) }
    if (path.startsWith('/v1/keys/')) return { keysets: listed.filter((k) => path.endsWith(k.id)) }
    if (path === '/v1/checkstate')
      return { states: body.Ys!.map((Y) => ({ Y, state: 'UNSPENT', witness: null })) }
    assert.equal(path, '/v1/restore')
    const outputs = body.outputs!.filter(this.isSigned)
    return { outputs, signatures: outputs.map(({ B_ }) => this.signed.get(B_)!.signature) }
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input))
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    const run = current.getStore()
    if (run?.share && ++run.requests === run.task.late) this.commitLate(0, run.share)
    if (!run?.share || !pathname.endsWith('/funder-share/payment'))
      return boundary('mint', () => Response.json(this.#mint(pathname, body)))
    const wallet = this.wallets[run.task.wallet]
    const response = await boundary('payment', async () => {
      // The client can hide an error of a request. A failed check must not get lost there.
      await wallet
        .checkRequest(run.share!, body.outputs)
        .catch((error) => void (run.failure ??= error))
      return this.#pay(run, body.outputs)
    })
    // The wallet has the answer only from here on.
    if (response.status === 200) {
      run.paid = true
      wallet.answered.add(nameOf(run.share))
    } else if ((await response.clone().text()).includes('new-outputs-required'))
      wallet.refused.add(body.outputs[0].B_)
    return response
  }
}

/** One wallet, as its store and its answers show it. */
class Observed {
  before: StoredShares = { plans: [], counters: {}, proofs: [] }
  /** The outputs of each payment request, by share. They do not come from the store. */
  readonly sent = new Map<string, Output[][]>()
  readonly answered = new Set<string>() // The shares whose payment the wallet has seen.
  /** The first message of each request after which the engine asked for new outputs. */
  readonly refused = new Set<string>()
  readonly wallet: ShareWallet
  readonly world: ShareWorld
  constructor(wallet: ShareWallet, world: ShareWorld) {
    this.wallet = wallet
    this.world = world
  }

  read = () => current.run(undefined, () => this.wallet.read())
  counterOf = (output: Output) => locate(this.world.client.seed, output).counter

  isEnded(share: Share) {
    const own = this.before.plans.filter((plan) => nameOf(plan) === nameOf(share))
    return own.length > 0 && own.every(({ state }) => state !== 'open')
  }

  /** After a stop here, only the store knows the plan and the counter. */
  async checkRequest(share: Share, sent: Output[]) {
    this.sent.set(nameOf(share), [...(this.sent.get(nameOf(share)) ?? []), sent])
    const { plans, counters } = await this.read()
    const plan = plans.find((p) => nameOf(p) === nameOf(share) && isSame(p.outputs, sent))
    assert.ok(plan, 'a request left before its plan was in the store')
    const isCounted = sent.every((output) => this.counterOf(output) < counters[output.id])
    assert.ok(isCounted, 'a request left before its counter was in the store')
  }

  /** Compare the store with the mint and with the state before these tasks. */
  async check(runs: readonly Run[]) {
    const now = await this.read()
    for (const [id, counter] of Object.entries(this.before.counters))
      assert.ok(now.counters[id] >= counter, 'a counter went back')
    this.#checkPlans(now, runs)
    const proofs = this.#checkProofs(now)
    this.#checkCredits(now, proofs)
    for (const run of runs) {
      if (run.recovered && run.isAlone) this.#checkRecovery(now, proofs, run.recovered)
      if (run.result === 'pending')
        assert.ok(!run.paid && !this.isEnded(run.share!), 'a cash-out does not see the payment')
      else if (run.result)
        assert.equal(run.result, this.#endOf(run.share!), 'a cash-out has the wrong result')
    }
    this.before = now
  }

  #checkPlans(now: StoredShares, runs: readonly Run[]) {
    const newest = new Map<string, StoredPlan>()
    const messages = now.plans.flatMap(({ outputs }) => outputs)
    const isOnce = new Set(messages.map(({ B_ }) => B_)).size === messages.length
    assert.ok(isOnce, 'two plans have the same blinded message')
    const isCounted = messages.every((o) => this.counterOf(o) < now.counters[o.id])
    assert.ok(isCounted, 'the counter of a plan is free')
    for (const plan of now.plans) {
      const replaced = newest.get(nameOf(plan))?.outputs[0].B_
      newest.set(nameOf(plan), plan)
      assert.ok(!replaced || this.refused.has(replaced), 'the engine did not ask for this plan')
      // Until the wallet sees the payment, the mint can still commit each request.
      if (plan.state !== 'open')
        assert.ok(this.answered.has(nameOf(plan)), 'a plan ended before the wallet saw a payment')
    }
    const planOf = (outputs: Output[]) => now.plans.find((plan) => isSame(plan.outputs, outputs))
    for (const sent of [...this.sent.values()].flat())
      assert.ok(planOf(sent), 'a sent plan is lost')
    for (const plan of this.before.plans) {
      const kept = planOf(plan.outputs)
      assert.ok(kept, 'a plan is lost')
      if (plan.state !== 'open' || !runs.some((r) => r.share && nameOf(r.share) === nameOf(plan)))
        assert.deepEqual(kept, plan, 'the plan of another or of an ended share changed')
    }
  }

  #checkProofs(now: StoredShares) {
    const signed = new Map([...this.world.signed.values()].map((s) => [s.secret, s]))
    const [first, ...others] = now.proofs.map((stored, place) => {
      const proofs = new Map(stored.map((proof) => [proof.secret, proof]))
      assert.equal(proofs.size, stored.length, 'a proof is in the store two times')
      for (const [secret, { amount, id, C }] of proofs) {
        const right = signed.get(secret)
        const isValid = amount === right?.amount && id === right.id && C === right.C
        assert.ok(isValid, 'a proof is not valid')
      }
      for (const proof of this.before.proofs[place] ?? [])
        assert.deepEqual(proofs.get(proof.secret), proof, 'a stored proof changed')
      return proofs
    })
    for (const other of others)
      assert.deepEqual(new Set(other.keys()), new Set(first.keys()), 'a proof is not in each place')
    return first
  }

  /** Where the payment of a share went, from the requests of the wallet and the record of the mint. */
  #endOf(share: Share) {
    const paid = this.world.payments.get(nameOf(share))?.paid
    if (!paid) return 'pending'
    const sent = this.sent.get(nameOf(share)) ?? []
    if (sent.some((outputs) => isSame(outputs, paid))) {
      if (!isSame(sent.at(-1)!, paid)) count('an older plan is paid')
      return 'paid'
    }
    if (sent.flat().some(({ B_ }) => paid.some((output) => output.B_ === B_)))
      count('a part of a plan is paid')
    return 'paid-elsewhere'
  }

  /** The credit and the end of all plans of a share are one step. */
  #checkCredits({ plans }: StoredShares, proofs: ReadonlyMap<string, StoredProof>) {
    const { signed, payments, shares } = this.world
    for (const share of shares) {
      const own = plans.filter((plan) => nameOf(plan) === nameOf(share))
      const isOpen = own.every(({ state }) => state === 'open')
      const paid = payments.get(nameOf(share))?.paid ?? []
      for (const { outputs, state } of own) {
        const right = isOpen ? 'open' : isSame(outputs, paid) ? 'paid' : 'ended'
        assert.equal(state, right, 'a plan has the wrong state')
        const held = outputs.map(({ B_ }) => proofs.get(signed.get(B_)?.secret ?? '')?.amount ?? 0)
        const credit = held.reduce((sum, amount) => sum + amount)
        if (state === 'open')
          assert.equal(credit, 0, 'a proof is in the store, but its plan is open')
        if (state === 'paid') assert.equal(credit, share.amountMsat, 'the credit is not the share')
      }
    }
  }

  #checkRecovery(now: StoredShares, proofs: ReadonlyMap<string, StoredProof>, recovered: string[]) {
    const { client, signed, isSigned, keysets } = this.world
    const open = this.before.plans.filter(({ state }) => state === 'open')
    const right = new Set(keysets.map(({ id }) => id))
    for (const id of right)
      if (open.some(({ outputs }) => client.postpones!(outputs, id, isSigned))) right.delete(id)
    assert.deepEqual(new Set(recovered), right, 'the seed recovery has the wrong keysets')
    for (const output of signed.values()) {
      if (!right.has(output.id)) continue
      assert.ok(proofs.has(output.secret), 'the seed recovery did not find a proof')
      assert.ok(this.counterOf(output) < now.counters[output.id], 'a used counter is free')
    }
    count(right.size ? 'seed recovery' : 'seed recovery postponed')
    if (proofs.size > (this.before.proofs[0]?.length ?? 0)) count('seed recovery finds ecash')
  }
}

const NO_ACTIVE_KEYSET = 'Mint did not return exact active regular msat keyset'

async function play(client: ShareClient, sequence: Sequence) {
  const world = new ShareWorld(client)
  const { shares, wallets } = world
  for (const i of [0, 1]) wallets.push(new Observed(await client.open(world, i), world))

  async function start(run: Run) {
    const { wallet } = wallets[run.task.wallet]
    const { tab, fresh } = run.task
    const listed = world.keysets.length
    try {
      await boundary('start', () => (fresh ? wallet.restart!(tab) : undefined))
      const result = await (run.share ? wallet.cashOut(run.share, tab) : wallet.recover!(tab))
      // The end of a stopped process means nothing, also not when the client hides the stop.
      if (run.stopped) return
      if (typeof result === 'string') count((run.result = result))
      else run.recovered = result
    } catch (error) {
      if (run.stopped) return
      const { message } = error as Error
      // The mint can also change its keyset between two reads of one cash-out.
      if (world.keysets.length > listed && message.startsWith(NO_ACTIVE_KEYSET))
        count('rotation between two reads')
      else if (!run.isAlone && client.conflicts.includes(message)) count('conflict')
      else run.failure ??= error
    }
  }

  async function act(tasks: readonly Task[], order = 0) {
    const runs = tasks.map((task): Run => {
      const share = shares[task.share ?? -1]
      const isAlone = tasks.length === 1
      return { task, share, isAlone, answers: [...task.answers], passed: new Map(), requests: 0 }
    })
    await takeTurns(runs, start, order)
    for (const { failure } of runs) if (failure) throw failure
    for (const [i, wallet] of wallets.entries())
      await wallet.check(runs.filter(({ task }) => task.wallet === i))
  }

  const last = { wallet: 0, tab: 0, fresh: false, share: null, answers: [], stop: '', late: 0 }
  if (sequence.recover) {
    const [{ id }] = keysets
    const { blindedMessage } = OutputData.createSingleDeterministicData(4, client.seed, 0, id)
    world.sign({ amount: 4, id, B_: blindedMessage.B_ })
    await act([last])
  }
  for (const [i, answer] of sequence.earlier.entries())
    await act([{ ...last, share: 3 - i, answers: [answer] }])
  for (const action of sequence.actions) {
    if ('tasks' in action) await act(action.tasks, action.order)
    else world.commitLate(action.commit)
  }
  // From here on each answer is right. So each cash-out must end.
  for (const [i, stop] of sequence.ends.entries()) {
    const [wallet, share] = [i >> 1, i & 1]
    for (let calls = 0; !wallets[wallet].isEnded(shares[share]); calls++) {
      // A further call is only for an output that the mint or an attempt already has.
      const used = [...world.payments.values()].flatMap(({ attempts }) => attempts.flat())
      assert.ok(calls < world.signed.size + used.length + 3, 'a cash-out does not end')
      await act([{ ...last, wallet, share, stop: calls ? '' : stop }])
    }
    await act([{ ...last, wallet, share }])
  }
  if (sequence.recover) await act([last])
}

const failureOf = (client: ShareClient, sequence: Sequence) =>
  play(client, sequence).then(
    () => undefined,
    (error: Error) => error,
  )

/** Remove actions and tasks as long as the same check fails, for about a minute. */
async function shorten(client: ShareClient, sequence: Sequence, failure: Error) {
  const checkOf = (error?: Error) => error?.message.split('\n')[0]
  const end = performance.now() + 60_000
  for (let i = 0; i < sequence.actions.length && performance.now() < end; ) {
    const { actions } = sequence
    const action = actions[i]
    const tasks = 'tasks' in action && action.tasks.length > 1 ? action.tasks : []
    let next: Sequence | undefined
    for (const by of [[], ...tasks.map((task) => [{ order: 0, tasks: [task] }])]) {
      const smaller = { ...sequence, actions: actions.flatMap((old, j) => (j === i ? by : [old])) }
      if (!next && checkOf(await failureOf(client, smaller)) === checkOf(failure)) next = smaller
    }
    if (next) sequence = next
    else i++
  }
  return sequence
}

const REACHED = [
  ...['paid', 'paid-elsewhere', 'an older plan is paid', 'a part of a plan is paid', 'pending'],
  ...['late commit', 'late commit in a cash-out', 'conflict', 'two tasks at once'],
  ...['an output is taken', 'a new keyset'],
  ...['paid', 'lost', 'in-flight', 'pending', 'not-final', 'nothing-payable'].map(
    (answer) => 'answer ' + answer,
  ),
  ...['before append 2', 'after append 2', 'before close 1', 'after close 1'].map(
    (at) => 'stop ' + at,
  ),
]
const REACHED_BY_RECOVERY = ['', ' postponed', ' finds ecash'].map((s) => 'seed recovery' + s)

/**
 * Run the sequences of these seeds. Together they must reach each important state.
 * FUNDER_SHARE_SEED runs only this one, and FUNDER_SHARE_RUNS runs so many others from there on.
 */
export async function checkFunderShareSequences(client: ShareClient, seeds: readonly number[]) {
  const { FUNDER_SHARE_SEED: seed, FUNDER_SHARE_RUNS: runs } = process.env
  const [first, length] = [Number(seed ?? 1), Number(runs ?? 1)]
  const chosen = seed || runs ? Array.from({ length }, (_, i) => first + i) : seeds
  seen.clear()
  for (const n of chosen) {
    const sequence = generate(n, Boolean(client.postpones))
    const failure = await failureOf(client, sequence)
    if (!failure) continue
    const { actions, ...rest } = await shorten(client, sequence, failure)
    const lines = [rest, ...actions].map((part) => JSON.stringify(part))
    const message = `FUNDER_SHARE_SEED=${n}: ${failure.message}\n${lines.join('\n')}`
    throw new Error(message, { cause: failure })
  }
  if (seed || runs) return console.log(JSON.stringify(Object.fromEntries([...seen].sort())))
  for (const state of [...REACHED, ...(client.postpones ? REACHED_BY_RECOVERY : [])])
    assert.ok(seen.has(state), 'never reached: ' + state)
}
