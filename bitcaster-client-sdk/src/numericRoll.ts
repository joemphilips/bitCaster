import {
  runOrderQuoteRefreshRetry,
  OrderQuoteRefreshWaitStopped,
} from './orderQuoteRefreshRetry.ts'
import {
  orderScoreDeposit,
  PARTICIPATION_SCORE_TARGET_BALANCE,
  planParticipationScoreTopUp,
  type ParticipationScoreLike,
} from './participationScore.ts'
import { EngineClientError, retryEngineRead } from './engineClient.ts'
import { ctfNumericConditionId, type NumericOutcome } from './ctfNumericCondition.ts'
import type { CtfRangeOrderFeeFacts } from './ctfRangeOrderFeeComposition.ts'
import type { PreviewFokOrderRequest, PreviewNumericOrderResponse } from './fokOrderPreview.ts'
import { discoveryLimitPrice } from './fokOrderPreview.ts'
import { NUMERIC_MARKET_DIVISIBILITY as face } from './marketUnits.ts'
import type { readNumericMarketEntry } from './numericMarket.ts'
import { buildNumericTradeTicket, type TradeTicket } from './tradeTicket.ts'

type Market = NonNullable<ReturnType<typeof readNumericMarketEntry>>
type Terms = Market['numeric']
export type RollStop =
  | 'market'
  | 'price'
  | 'refused'
  | 'failed'
  | 'too-small'
  | 'interrupted'
  | 'funds'
  | 'score'
export type RollLink = { operationId: string; kind: 'sale' | 'purchase' }
export interface Roll {
  rollId: string
  mint: string
  sourceConditionId: string
  side: NumericOutcome
  targetConditionId: string
  shares: number
  orders: RollLink[]
  stopReason: RollStop | 'done' | null
  createdAtMs: number
  revision: number
}

export type RollResult = 'pending' | 'released' | { shares: number; cash: number }

function count(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid roll amount')
  return n
}

export function rollGoal(sold: number, source: Terms, target: Terms) {
  const width = BigInt(source.upper - source.lower)
  const next = BigInt(target.upper - target.lower)
  if (width <= 0n || next <= 0n) throw new Error('Invalid roll range')
  return count(Number((BigInt(count(sold)) * next + width - 1n) / width))
}

/** Receive is net of settlement fees. Purchase change includes unused fee reserves. */
export function appliedRollResult(
  link: RollLink,
  amount: number,
  inputs: number,
  receive: number,
  change: number,
  fees: CtfRangeOrderFeeFacts,
) {
  const regular = fees.sourcePreparationAsset.kind === 'regular'
  const source = regular ? count(Number(fees.sourcePreparationFeeSubunits)) : 0
  const cost = source + count(Number(fees.consolidationFeeSubunits))
  const cash = link.kind === 'sale' ? receive - cost : inputs - change + cost
  return { shares: count(amount / face), cash: count(cash) }
}

/** The wallet fees of a released order (some msat) are not part of the cash. */
export function rollTotals(row: Roll, results: RollResult[], source: Terms, target: Terms) {
  let sold = 0,
    bought = 0,
    cash = 0,
    recovering = false
  const seen = new Set<string>()
  for (const [i, { kind, operationId }] of row.orders.entries()) {
    const result = results[i]
    if (!result || recovering || seen.has(operationId)) throw new Error('Invalid roll history')
    seen.add(operationId)
    if (result === 'pending') recovering = true
    else if (result !== 'released') {
      if (!count(result.shares)) throw new Error('Empty fill')
      if (kind === 'sale') {
        sold = count(sold + result.shares)
        cash = count(cash + count(result.cash))
      } else if (kind === 'purchase') {
        bought = count(bought + result.shares)
        cash = count(cash - count(result.cash))
      } else throw new Error('Invalid roll order')
      if (sold > row.shares || bought > rollGoal(sold, source, target))
        throw new Error('Roll exceeds goal')
    }
  }
  return { sold, bought, cash, recovering, goal: rollGoal(sold, source, target) }
}

export function rollPriceAllowed(
  market: Terms,
  side: NumericOutcome,
  action: PreviewFokOrderRequest['side'],
  { numeric, worstPrice }: PreviewNumericOrderResponse,
) {
  const { readingIndex, readingTime, carryRatePpm, parameterRevision } = numeric
  if (
    worstPrice === null ||
    readingIndex === null ||
    readingTime === null ||
    carryRatePpm === null ||
    parameterRevision === null
  )
    return false
  const scale = 1_000_000n * 31_536_000_000n
  const duration = BigInt(Math.max(0, Date.parse(market.endsAt) - readingTime))
  const a =
    BigInt(readingIndex) * (scale - BigInt(carryRatePpm) * duration) - BigInt(market.lower) * scale
  const b = BigInt(market.upper - market.lower) * scale
  const value = BigInt(face) * (side === 'HI' ? a : b - a)
  return action === 'Sell'
    ? BigInt(worstPrice + 10_000) * b >= value
    : BigInt(worstPrice - 10_000) * b <= value
}

export function rollSize(remaining: number, held: number, maximumFace = 100_000_000_000_000) {
  return Math.min(count(remaining), count(held), count(maximumFace / face), 100_000_000)
}

export type RollOrder = {
  ticket: TradeTicket
  fees: CtfRangeOrderFeeFacts
  bound: number
  retryReady(): Promise<boolean>
}
type Previous = Pick<Roll, 'rollId' | 'revision'>
type Plan = { fees: CtfRangeOrderFeeFacts; headroom: number }
export interface RollAdapter {
  mint: string
  market(id: string): Promise<Market>
  score(): Promise<ParticipationScoreLike>
  held(source: string, side: NumericOutcome): Promise<number>
  preview(request: PreviewFokOrderRequest): Promise<PreviewNumericOrderResponse>
  /** Use an estimate for the purchase before its sale. Include authorization headroom. */
  fees(ticket: TradeTicket, estimate: boolean, cash: number): Promise<Plan | null>
  /** Newest first. Use a revision check for each write, including place. */
  rows(): Promise<Roll[]>
  start(row: Roll, previous: Previous | null): Promise<Roll | { current: Roll }>
  stop(row: Roll, reason: RollStop | 'done'): Promise<Roll>
  result(row: Roll, link: RollLink): Promise<RollResult>
  /** Append with preparation. Wait for wallet application or release. Never resubmit on recovery. */
  place(row: Roll, order: RollOrder, deadline: number): Promise<RollStop | null>
}

export class RollError extends Error {
  reason: RollStop
  constructor(reason: RollStop, message = String(reason)) {
    super(message)
    this.reason = reason
  }
}

function verifyMarket(id: string, market: Market) {
  const m = market.numeric
  if (
    !m.oracleEventId.startsWith(m.feed + '-' + m.slot + '-') ||
    market.conditionId !== id ||
    ctfNumericConditionId(
      { oraclePublicKey: m.oraclePubkey, eventId: m.oracleEventId },
      { loBound: m.lower, hiBound: m.upper, precision: m.precision },
    ) !== id
  )
    throw new Error('Wrong numeric condition')
}

/** Each narrow range of a feed is one series, and all its wide ranges are another. */
const series = ({ slot }: Terms) => slot.replace(/^w\d{12}$/, 'w')

async function inspect(a: RollAdapter, row: Roll) {
  const source = await read(() => a.market(row.sourceConditionId))
  const target = await read(() => a.market(row.targetConditionId))
  verifyMarket(row.sourceConditionId, source)
  verifyMarket(row.targetConditionId, target)
  const old = source.numeric,
    next = target.numeric
  const open = [source, target].every(
    ({ numeric, numericStatus: s }) =>
      !s.end &&
      s.resultValue === null &&
      s.currentConditionId === row.targetConditionId &&
      Date.parse(numeric.endsAt) > Date.now(),
  )
  const ended =
    !open ||
    series(old) !== series(next) ||
    // The names of one series rise with its markets.
    old.oracleEventId >= next.oracleEventId ||
    Date.parse(old.endsAt) >= Date.parse(next.endsAt) ||
    old.feed !== next.feed ||
    old.oraclePubkey !== next.oraclePubkey ||
    old.unit !== next.unit ||
    old.precision !== next.precision ||
    row.stopReason === 'market'
  const results: RollResult[] = []
  for (const link of row.orders) results.push(await a.result(row, link))
  const totals = rollTotals(row, results, old, next)
  const last = row.orders.filter((_, i) => results[i] !== 'released').at(-1)?.kind
  return { row, old, next, ended, totals, last, released: results.at(-1) === 'released' }
}

type Snapshot = Awaited<ReturnType<typeof inspect>>
/** The Score deposit of the larger order: this one, or the purchase that follows this sale. */
function rollDeposit({ old, next, totals: t }: Snapshot, { ticket: { request } }: RollOrder) {
  let shares = count(request.amountSubunits / face)
  if (request.side === 'Sell')
    shares = Math.max(shares, rollGoal(t.sold + shares, old, next) - t.bought)
  return orderScoreDeposit({ divisibility: face, amountSubunits: shares * face })
}

/** The Score to buy before a run starts. It must cover about ten orders, so a move does not end after its sale. */
async function scoreToBuy(
  a: RollAdapter,
  deposit: number,
  tariffs = PARTICIPATION_SCORE_TARGET_BALANCE,
) {
  const plan = planParticipationScoreTopUp(await read(() => a.score()), tariffs, deposit)
  return plan.kind === 'needs-top-up' ? plan.topUpScore : 0
}

function progress(
  { row, totals, last, released, ended }: Snapshot,
  running = false,
  purchaseScore = 0,
) {
  const { recovering, ...amounts } = totals
  const saved = row.stopReason
  const spent = !amounts.cash && last === 'purchase'
  const done =
    saved === 'done' || (amounts.sold === row.shares && (amounts.bought === amounts.goal || spent))
  const active = running && !ended
  const status = recovering ? 'recovering' : done ? 'done' : active ? 'running' : 'stopped'
  const reason = ended ? 'market' : (saved ?? (released ? 'failed' : 'interrupted'))
  const stopReason = status === 'stopped' && reason !== 'done' ? reason : null
  const canContinue = status === 'stopped' && !ended
  const score = purchaseScore > 0 ? { purchaseScore } : {}
  return { ...row, ...amounts, status, stopReason, canContinue, ...score } as const
}
export type RollProgress = ReturnType<typeof progress>

/** The engine accepts no order now, but a later reading can change this. */
const isWait = (refusal: string | null) =>
  refusal === 'numeric-flow-limit' || refusal === 'order-price-unavailable'

/** A short fault must not end a move after its sale. The search for a size can also send too many previews at once. */
const read = <T>(get: () => Promise<T>, signal?: AbortSignal) =>
  retryEngineRead(get, signal).catch((e) => {
    throw e instanceof EngineClientError && e.status === 429 ? new RollError('refused') : e
  })

async function quote(
  a: RollAdapter,
  row: Roll,
  terms: Terms,
  sell: boolean,
  shares: number,
  cash: number,
  flow: Map<string, number>,
  signal?: AbortSignal,
  estimate = false,
): Promise<RollOrder | null> {
  const side = sell ? 'Sell' : 'Buy'
  const marketId = (sell ? row.sourceConditionId : row.targetConditionId) + '-' + row.side
  let low = 1,
    high = shares,
    best: RollOrder | null = null
  while (low <= high) {
    const q = high === shares ? high : Math.ceil((low + high) / 2)
    const price = discoveryLimitPrice(side, face),
      faceAmountSubunits = q * face
    const request = { marketId, side, tokenSide: 'Outcome', faceAmountSubunits, price } as const
    const preview = await read(() => a.preview(request), signal)
    const { refusal, maxFaceAmountSubunits: max, readingNumber: reading } = preview.numeric
    if (refusal === 'numeric-market-ended') throw new RollError('market')
    if (!refusal && reading !== null && reading <= (flow.get(marketId) ?? -1))
      throw new RollError('refused')
    const limited = refusal === 'numeric-position-limit' || refusal === 'numeric-flow-limit'
    if (limited && max && max < faceAmountSubunits) {
      high = shares = rollSize(q, q, max)
      continue
    }
    if (isWait(refusal)) {
      if (reading !== null) flow.set(marketId, reading)
      throw new RollError('refused')
    }
    const ticket = preview.fullFillAvailable
      ? buildNumericTradeTicket({ previewRequest: request, previewResponse: preview })
      : null
    const payment = ticket ? ticket.request.price * q : 0
    const ceiling = high
    high = q - 1
    if (!sell && payment > cash) continue
    if (!ticket || !rollPriceAllowed(terms, row.side, side, preview)) {
      if (q === 1) throw new RollError('price')
      continue
    }
    const plan = await read(() => a.fees(ticket, estimate, cash), signal)
    if (!plan) {
      if (sell) throw new RollError('funds')
      continue
    }
    const { fees, headroom } = plan
    const cost =
      count(Number(fees.sourcePreparationFeeSubunits)) +
      count(Number(fees.settlementInputFeeSubunits)) +
      count(Number(fees.consolidationFeeSubunits))
    let last = reading!
    const retryReady = async () => {
      const fresh = await read(() => a.preview(request))
      if ((await inspect(a, row)).ended) throw new RollError('market')
      const n = fresh.numeric.readingNumber
      if (isWait(fresh.numeric.refusal) || (n !== null && n <= last)) return false
      if (!fresh.fullFillAvailable || n === null || !rollPriceAllowed(terms, row.side, side, fresh))
        throw new RollError('price')
      last = n
      return true
    }
    if (sell && payment <= cost) throw new RollError('too-small')
    if (sell) return { ticket, fees, retryReady, bound: payment - cost }
    const bound = count(payment + cost + count(headroom))
    if (bound <= cash) {
      best = { ticket, fees, retryReady, bound }
      low = q + 1
      high = ceiling
    }
  }
  return best
}

async function choose(
  a: RollAdapter,
  s: Snapshot,
  flow = new Map<string, number>(),
  signal?: AbortSignal,
) {
  const { row, old, next, totals: t } = s
  if (s.ended) throw new RollError('market')
  if (t.recovering) throw new RollError('interrupted')
  const buy = rollSize(t.goal - t.bought, t.cash)
  const purchase = await quote(a, row, next, false, buy, t.cash, flow, signal)
  if (purchase) return purchase
  if (s.last === 'sale') throw new RollError('too-small')
  if (t.sold === row.shares) return null
  const sale = rollSize(row.shares - t.sold, await a.held(row.sourceConditionId, row.side))
  const order = await quote(a, row, old, true, sale, 0, flow, signal)
  if (!order) throw new RollError('funds')
  const goal = rollGoal(t.sold + order.ticket.request.amountSubunits / face, old, next)
  const cash = t.cash + order.bound
  if (goal <= t.bought || !(await quote(a, row, next, false, 1, cash, flow, signal, true)))
    throw new RollError('too-small')
  return order
}

export async function readRolls(a: RollAdapter) {
  const list = []
  for (const row of await a.rows()) {
    if (row.mint === a.mint) list.push(progress(await inspect(a, row)))
  }
  return list
}

export async function previewRoll(a: RollAdapter, marketId: string, shares?: number) {
  const match = /^([a-f0-9]{64})-(HI|LO)$/.exec(marketId)
  if (!match) throw new Error('Expected a numeric market and side')
  const sourceConditionId = match[1],
    side = match[2] as NumericOutcome
  let prior = (await a.rows()).find(
    (r) => r.mint === a.mint && r.sourceConditionId === sourceConditionId && r.side === side,
  )
  let row = prior
  if (prior) {
    const s = await inspect(a, prior)
    const p = progress(s)
    const open = p.canContinue || p.status === 'recovering'
    if (open && shares !== undefined && prior.shares !== shares) {
      const text = `The open roll has ${prior.shares} shares. Run without --shares to continue.`
      throw new RollError('interrupted', text)
    }
    if (p.status === 'recovering') {
      const { old: source, next: target } = s
      return { row: prior, progress: p, order: null, deposit: 0, previous: null, source, target }
    }
    if (s.ended && prior.stopReason !== 'market' && p.status !== 'done') {
      prior = await a.stop(prior, 'market')
    }
    if (!p.canContinue) row = undefined
  }
  if (!row) {
    const targetConditionId = (await a.market(sourceConditionId)).numericStatus.currentConditionId
    if (!targetConditionId || targetConditionId === sourceConditionId) throw new RollError('market')
    const held = count(await a.held(sourceConditionId, side))
    if (!count(shares ?? held) || (shares ?? held) > held) throw new RollError('funds')
    row = {
      rollId: crypto.randomUUID(),
      mint: a.mint,
      sourceConditionId,
      side,
      targetConditionId,
      shares: shares ?? held,
      orders: [],
      stopReason: null,
      createdAtMs: Date.now(),
      revision: 0,
    }
  }
  const s = await inspect(a, row)
  const order = await choose(a, s).catch((e) => {
    if (e instanceof RollError && e.reason === 'refused') return null
    throw e
  })
  const previous = prior ? { rollId: prior.rollId, revision: prior.revision } : null
  const { old: source, next: target } = s
  const deposit = order ? rollDeposit(s, order) : 0
  const purchaseScore = order ? await scoreToBuy(a, deposit) : 0
  const shown = progress(s, false, purchaseScore)
  return { row, progress: shown, order, deposit, previous, source, target }
}

export async function runRoll(
  a: RollAdapter,
  preview: Awaited<ReturnType<typeof previewRoll>>,
  onProgress?: (p: RollProgress) => void,
): Promise<RollProgress> {
  if (!preview.progress.canContinue) return preview.progress
  const started = await a.start(preview.row, preview.previous)
  if ('current' in started) return progress(await inspect(a, started.current))
  let row = started
  for (;;) {
    const s = await inspect(a, row)
    const finish = async (reason: RollStop | 'done') =>
      progress({ ...s, row: await a.stop(row, reason) })
    if (s.totals.recovering) return progress(s)
    if (progress(s).status === 'done') return finish('done')
    onProgress?.(progress(s, true))
    let reason: RollStop | null = null
    let order: RollOrder | null = null
    try {
      const flow = new Map<string, number>()
      const retry = (e: unknown) => e instanceof RollError && e.reason === 'refused'
      const authorizationExpiresAtUnixSeconds = Math.ceil(Date.now() / 1000) + 60
      const quoteRefreshRetry = { authorizationExpiresAtUnixSeconds }
      order = await runOrderQuoteRefreshRetry((signal) => choose(a, s, flow, signal), retry, {
        quoteRefreshRetry,
      })
      if (!order) return finish('done')
      // A later sale also keeps the tariff of its purchase. The exact check of each order comes after its preparation.
      const later =
        order.ticket.request.side === 'Sell' ? PARTICIPATION_SCORE_TARGET_BALANCE / 2 : 1
      if (await scoreToBuy(a, rollDeposit(s, order), row === started ? undefined : later))
        throw new RollError('score')
      if ((await inspect(a, row)).ended) throw new RollError('market')
      // The search for the size can use most of its minute. The order gets its own.
      reason = await a.place(row, order, performance.now() + 60_000)
    } catch (e) {
      reason = e instanceof OrderQuoteRefreshWaitStopped ? 'refused' : 'interrupted'
      if (e instanceof RollError) reason = e.reason
    }
    const saved = (await a.rows()).find((r) => r.rollId === row.rollId)!
    const state = await inspect(a, saved)
    if (saved.revision === row.revision) reason ??= 'interrupted'
    else if (saved.revision !== row.revision + 1 || saved.orders.length !== row.orders.length + 1)
      return progress(state)
    row = saved
    if (reason || state.released)
      return progress(
        { ...state, row: await a.stop(row, reason ?? 'failed') },
        false,
        reason === 'score' && order ? await scoreToBuy(a, rollDeposit(s, order)) : 0,
      )
    if (state.totals.recovering) return progress(state)
  }
}
