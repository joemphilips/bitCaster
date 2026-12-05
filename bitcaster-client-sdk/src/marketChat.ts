// Engine client code imports this module at runtime. Keep the imports from
// engineClient.ts type-only so the two modules have no runtime cycle.
import type { BitcasterEngineClient, EngineClientError, MarketComment } from './engineClient.ts'
import type { components } from './generated/api.ts'
import { COLLATERAL_UNIT_REGISTRY, CTF_COLLATERAL_UNIT } from './marketUnits.ts'

export type MarketChatMessage = components['schemas']['MarketChatMessage']
export type MarketChatRoomResponse = components['schemas']['MarketChatRoomResponse']
type OrderSide = components['schemas']['OrderSide']
type TokenSide = components['schemas']['TokenSide']

/** The SignalR `MarketChatBatch` payload. */
export interface MarketChatBatch {
  conditionId: string
  messages: MarketChatMessage[]
  hiddenMessageIds: string[]
  /** The complete pins after this batch, or null when the pins did not change. */
  pins: MarketChatMessage[] | null
}

/** The room keeps the newest 256 regular messages. */
export const MARKET_CHAT_ROOM_MESSAGES_MAX = 256
const MARKET_CHAT_PINS_MAX = 8

export type MarketChatRefusal =
  | { kind: 'score-required'; minimumScore: number; balance: number }
  | { kind: 'rate-limited'; retryAfterSeconds: number | null }
  | { kind: 'muted' }
  | { kind: 'operator-required' }
  | { kind: 'stale-mutation' }
  | { kind: 'pin-limit' }
  | { kind: 'invalid-request' }
  | { kind: 'not-found'; target: 'market' | 'message' | 'comment' }

/** A documented chat refusal. The engine stored and changed nothing. */
export class MarketChatError extends Error {
  readonly refusal: MarketChatRefusal

  constructor(refusal: MarketChatRefusal, cause: EngineClientError) {
    super(`Market chat request refused: ${refusal.kind}`, { cause })
    this.name = 'MarketChatError'
    this.refusal = refusal
  }
}

/** Null when the error is not a documented chat refusal. */
export function toMarketChatError(error: EngineClientError): MarketChatError | null {
  const refusal = marketChatRefusal(error)
  return refusal === null ? null : new MarketChatError(refusal, error)
}

// Keyed by HTTP status and problem code. Each chat problem has the type `/errors/{code}`.
const MARKET_CHAT_REFUSALS: Readonly<Record<string, MarketChatRefusal>> = {
  '403 market-chat-muted': { kind: 'muted' },
  '403 market-chat-operator-required': { kind: 'operator-required' },
  '409 market-chat-stale-mutation': { kind: 'stale-mutation' },
  '409 market-chat-pin-limit': { kind: 'pin-limit' },
  '400 market-chat-invalid-request': { kind: 'invalid-request' },
  '404 market-chat-market-not-found': { kind: 'not-found', target: 'market' },
  '404 market-chat-message-not-found': { kind: 'not-found', target: 'message' },
  '404 market-comment-not-found': { kind: 'not-found', target: 'comment' },
}

function marketChatRefusal(error: EngineClientError): MarketChatRefusal | null {
  const key = `${error.status} ${error.code}`
  if (key === '402 market-chat-score-required') return scoreRequiredRefusal(error.detail)
  if (key === '429 market-chat-rate-limited') {
    return { kind: 'rate-limited', retryAfterSeconds: error.retryAfterSeconds ?? null }
  }
  return Object.hasOwn(MARKET_CHAT_REFUSALS, key) ? MARKET_CHAT_REFUSALS[key] : null
}

// A refusal that cannot size a positive purchase stays an engine error, so no
// caller buys Score on it.
function scoreRequiredRefusal(detail: string): MarketChatRefusal | null {
  let body: { minimumScore?: unknown; balance?: unknown }
  try {
    body = JSON.parse(detail) ?? {}
  } catch {
    return null
  }
  const { minimumScore, balance } = body
  if (!Number.isSafeInteger(minimumScore) || !Number.isSafeInteger(balance)) return null
  if ((minimumScore as number) <= (balance as number)) return null
  return {
    kind: 'score-required',
    minimumScore: minimumScore as number,
    balance: balance as number,
  }
}

/** One message to send. A retry of the same message sends the same draft. */
export interface MarketChatDraft {
  readonly clientMessageId: string
  readonly text: string
}

/** Each new message gets a new random lowercase UUID as its client message ID. */
export function createMarketChatDraft(text: string): MarketChatDraft {
  return { clientMessageId: globalThis.crypto.randomUUID(), text }
}

export interface MarketChatScorePurchaseRequest {
  /** `minimumScore - balance`, always a positive safe integer. */
  neededScore: number
  minimumScore: number
  balance: number
}

/** Buys Score for the signer of the chat send. Resolve only after the engine credited it. */
export type MarketChatScorePurchase = (request: MarketChatScorePurchaseRequest) => Promise<void>

/** The message was not sent. Keep `draft` to show its text and to retry with its ID. */
export class MarketChatSendFailed extends Error {
  readonly draft: MarketChatDraft
  readonly scorePurchased: boolean

  constructor(draft: MarketChatDraft, scorePurchased: boolean, cause: unknown) {
    super('Market chat message was not sent', { cause })
    this.name = 'MarketChatSendFailed'
    this.draft = draft
    this.scorePurchased = scorePurchased
  }
}

export interface SendMarketChatWithScorePurchaseOptions {
  /** Each send gets the signal, so a cancel during the wait stops the resend. */
  signal?: AbortSignal
  /** Called when a resend after the purchase waits for its `Retry-After`. */
  onRateLimitWait?: (retryAfterSeconds: number) => void
}

/**
 * Send one message. On 402 `market-chat-score-required`, buy the missing Score
 * once, then resend. The 402 attempt counts against the subject rate limit, so
 * a 429 on that resend waits for `Retry-After` and resends once more. Every
 * attempt uses the client message ID of the draft. Any other failure, a second
 * 402 included, throws `MarketChatSendFailed` and buys nothing more.
 */
export async function sendMarketChatMessageWithScorePurchase(
  client: Pick<BitcasterEngineClient, 'sendMarketChatMessage'>,
  conditionId: string,
  draft: MarketChatDraft,
  purchaseScore: MarketChatScorePurchase,
  options: SendMarketChatWithScorePurchaseOptions = {},
): Promise<MarketChatMessage> {
  const send = () => client.sendMarketChatMessage(conditionId, draft, options.signal)
  let scorePurchased = false
  try {
    try {
      return await send()
    } catch (error) {
      const refusal = error instanceof MarketChatError ? error.refusal : null
      if (refusal?.kind !== 'score-required') throw error
      const { minimumScore, balance } = refusal
      await purchaseScore({ neededScore: minimumScore - balance, minimumScore, balance })
      scorePurchased = true
    }
    try {
      return await send()
    } catch (error) {
      const refusal = error instanceof MarketChatError ? error.refusal : null
      const seconds = refusal?.kind === 'rate-limited' ? refusal.retryAfterSeconds : null
      if (seconds === null) throw error
      options.onRateLimitWait?.(seconds)
      await new Promise((resolve) => setTimeout(resolve, seconds * 1_000))
    }
    return await send()
  } catch (error) {
    throw new MarketChatSendFailed(draft, scorePurchased, error)
  }
}

/** The hub methods that a follower uses. A SignalR `HubConnection` has them. */
export interface MarketChatHub {
  invoke(methodName: string, ...args: unknown[]): Promise<unknown>
  on(methodName: string, handler: (payload: unknown) => void): void
  off(methodName: string, handler: (payload: unknown) => void): void
}

/** The room with every hide received since the first join applied. */
export interface MarketChatRoomView {
  /** Oldest first, at most the newest 256. */
  messages: readonly MarketChatMessage[]
  pins: readonly MarketChatMessage[]
  hiddenMessageIds: ReadonlySet<string>
}

export interface MarketChatFollowerOptions {
  conditionId: string
  hub: MarketChatHub
  client: Pick<BitcasterEngineClient, 'getMarketChat'>
  onChange: (view: MarketChatRoomView) => void
}

/**
 * Follows one room: join the chat group, then read the room. Batches can
 * arrive before the read result, so the view merges the read with every batch
 * since the join. A hide is final, so the hidden IDs stay for the life of the
 * follower and also mask a hide that the server lost.
 */
export class MarketChatFollower {
  private readonly options: MarketChatFollowerOptions
  private readonly hidden = new Set<string>()
  private batchMessages = new Map<string, MarketChatMessage>()
  private batchPins: MarketChatMessage[] | null = null
  private room: MarketChatRoomResponse | null = null
  private generation = 0
  private started = false
  private left = false
  private readonly onBatch = (payload: unknown) => this.applyBatch(payload)

  constructor(options: MarketChatFollowerOptions) {
    this.options = options
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('market chat follower already started')
    this.started = true
    this.options.hub.on('MarketChatBatch', this.onBatch)
    await this.joinAndRead()
  }

  /** Call after the hub reconnects. The server keeps no group membership across a reconnect. */
  async reconnect(): Promise<void> {
    if (this.started && !this.left) await this.joinAndRead()
  }

  async leave(): Promise<void> {
    if (!this.started || this.left) return
    this.left = true
    this.generation++
    this.options.hub.off('MarketChatBatch', this.onBatch)
    await this.options.hub.invoke('LeaveMarketChat', this.options.conditionId)
  }

  /** Null until the first read result. */
  view(): MarketChatRoomView | null {
    if (this.room === null) return null
    const byId = new Map<string, MarketChatMessage>()
    for (const message of [...this.room.messages, ...this.batchMessages.values()]) {
      if (!this.hidden.has(message.messageId)) byId.set(message.messageId, message)
    }
    const messages = [...byId.values()]
      .sort((a, b) => compareServerTime(a.acceptedAt, a.messageId, b.acceptedAt, b.messageId))
      .slice(-MARKET_CHAT_ROOM_MESSAGES_MAX)
    const pins = (this.batchPins ?? this.room.pins).filter((pin) => !this.hidden.has(pin.messageId))
    return { messages, pins, hiddenMessageIds: new Set(this.hidden) }
  }

  private async joinAndRead(): Promise<void> {
    const generation = ++this.generation
    this.batchMessages = new Map()
    this.batchPins = null
    await this.options.hub.invoke('JoinMarketChat', this.options.conditionId)
    const room = await this.options.client.getMarketChat(this.options.conditionId)
    if (generation !== this.generation) return
    this.room = room
    this.emit()
  }

  // A batch from the hub is untrusted input; a malformed batch changes nothing.
  private applyBatch(payload: unknown): void {
    if (this.left) return
    let batch: MarketChatBatch
    try {
      batch = decodeMarketChatBatch(payload)
    } catch {
      return
    }
    if (batch.conditionId !== this.options.conditionId) return
    for (const message of batch.messages) this.batchMessages.set(message.messageId, message)
    for (const id of batch.hiddenMessageIds) this.hidden.add(id)
    // Pins from a batch since the join are at least as new as the read result.
    if (batch.pins !== null) this.batchPins = batch.pins
    this.emit()
  }

  private emit(): void {
    const view = this.view()
    if (view !== null) this.options.onChange(view)
  }
}

export function decodeMarketChatRoomResponse(
  value: unknown,
  conditionId: string,
): MarketChatRoomResponse {
  const room = chatRecord(value)
  if (room.conditionId !== conditionId) throw new Error('market chat room is for another market')
  return {
    conditionId,
    messages: chatMessages(room.messages, MARKET_CHAT_ROOM_MESSAGES_MAX),
    pins: chatMessages(room.pins, MARKET_CHAT_PINS_MAX),
  }
}

export function decodeMarketChatBatch(value: unknown): MarketChatBatch {
  const batch = chatRecord(value)
  const hidden = batch.hiddenMessageIds
  if (
    typeof batch.conditionId !== 'string' ||
    !Array.isArray(hidden) ||
    !hidden.every((id) => typeof id === 'string')
  ) {
    throw new Error('market chat batch is malformed')
  }
  return {
    conditionId: batch.conditionId,
    messages: chatMessages(batch.messages, Number.MAX_SAFE_INTEGER),
    hiddenMessageIds: hidden,
    pins: batch.pins === null ? null : chatMessages(batch.pins, MARKET_CHAT_PINS_MAX),
  }
}

const MESSAGE_TEXT_FIELDS = ['messageId', 'clientMessageId', 'authorSubject', 'text'] as const

export function decodeMarketChatMessage(value: unknown): MarketChatMessage {
  const m = chatRecord(value)
  if (
    MESSAGE_TEXT_FIELDS.some((field) => typeof m[field] !== 'string') ||
    typeof m.acceptedAt !== 'string' ||
    !Number.isFinite(Date.parse(m.acceptedAt)) ||
    typeof m.operatorBadge !== 'boolean'
  ) {
    throw new Error('market chat message is malformed')
  }
  const { messageId, clientMessageId, authorSubject, text, acceptedAt, operatorBadge } =
    m as MarketChatMessage
  return { messageId, clientMessageId, authorSubject, text, acceptedAt, operatorBadge }
}

function chatMessages(value: unknown, max: number): MarketChatMessage[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('market chat list is malformed')
  return value.map(decodeMarketChatMessage)
}

function chatRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('market chat payload is malformed')
  }
  return value as Record<string, unknown>
}

export type MarketChatTimelineEntry =
  | { kind: 'super-chat'; at: string; comment: MarketComment }
  | { kind: 'message'; at: string; message: MarketChatMessage; pinned: boolean }

/**
 * Merge super chats and regular messages, oldest first, by server time: the
 * fill time of a super chat and the accept time of a message. A comment with
 * no fill coordinate has no server time, so it uses its signed `createdAt`.
 */
export function mergeMarketChatTimeline(
  comments: readonly MarketComment[],
  room: MarketChatRoomView,
): MarketChatTimelineEntry[] {
  const pinned = new Set(room.pins.map((pin) => pin.messageId))
  const entries: MarketChatTimelineEntry[] = comments.map((comment) => ({
    kind: 'super-chat',
    at: comment.trade?.executedAt ?? comment.createdAt,
    comment,
  }))
  for (const message of room.messages) {
    if (room.hiddenMessageIds.has(message.messageId)) continue
    const isPinned = pinned.has(message.messageId)
    entries.push({ kind: 'message', at: message.acceptedAt, message, pinned: isPinned })
  }
  return entries
    .filter((entry) => Number.isFinite(Date.parse(entry.at)))
    .sort((a, b) => compareServerTime(a.at, timelineId(a), b.at, timelineId(b)))
}

function timelineId(entry: MarketChatTimelineEntry): string {
  return entry.kind === 'message' ? entry.message.messageId : entry.comment.commentId
}

function compareServerTime(aTime: string, aId: string, bTime: string, bId: string): number {
  return Date.parse(aTime) - Date.parse(bTime) || (aId < bId ? -1 : aId > bId ? 1 : 0)
}

export type SuperChatDirection = 'up' | 'down'

/** 1: under 10 sats; 2: 10-99; 3: 100-999; 4: 1,000-9,999; 5: 10,000 or more. */
export type SuperChatTier = 1 | 2 | 3 | 4 | 5

const SUPER_CHAT_TIER_FLOORS_SATS = [10, 100, 1_000, 10_000] as const

export interface SuperChatPresentation {
  direction: SuperChatDirection
  /** The traded outcome token. The app maps it to the outcome color. */
  outcome: { outcomeId: string; tokenSide: TokenSide }
  tier: SuperChatTier | null
}

export function superChatDirection(side: OrderSide): SuperChatDirection {
  switch (side) {
    case 'Buy':
      return 'up'
    case 'Sell':
      return 'down'
    default:
      throw new Error(`unsupported order side: ${String(side satisfies never)}`)
  }
}

/** `tradeValueSubunits` is in collateral subunits (msat). No amount has no tier. */
export function superChatTier(tradeValueSubunits: number | null | undefined): SuperChatTier | null {
  if (!Number.isSafeInteger(tradeValueSubunits) || (tradeValueSubunits as number) < 1) return null
  const sats = (tradeValueSubunits as number) / COLLATERAL_UNIT_REGISTRY[CTF_COLLATERAL_UNIT].scale
  return (1 + SUPER_CHAT_TIER_FLOORS_SATS.filter((floor) => sats >= floor).length) as SuperChatTier
}

/** Null when the author's order intent is unknown, so no side or outcome shows. */
export function superChatPresentation(comment: MarketComment): SuperChatPresentation | null {
  const author = comment.trade?.authorTrade
  if (!author) return null
  return {
    direction: superChatDirection(author.side),
    outcome: { outcomeId: author.outcomeId, tokenSide: author.tokenSide },
    tier: superChatTier(comment.tradeValueSubunits),
  }
}
