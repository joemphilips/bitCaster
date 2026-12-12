import { verifyEvent } from 'nostr-tools/pure'
import type { components } from './generated/api.ts'
import { assertCanonicalMarketUrl, TRADE_COMMENT_MAX_LENGTH } from './tradeComment.ts'
import { decodeOrderQuotePaymentBounds } from './tradeTicket.ts'

/**
 * The super chat note (ADR-056): a signed kind-1 note that is also the super
 * chat of its order, and its signed kind-5 deletion request. The contract
 * schemas NostrTradeNote and NostrNoteDeletion own the rules, and
 * specs/trade-note-vectors.json holds the shared vectors.
 */
export type NostrTradeNote = components['schemas']['NostrTradeNote']
export type NostrNoteDeletion = components['schemas']['NostrNoteDeletion']
export type TradeNotePolicyResponse = components['schemas']['TradeNotePolicyResponse']

export type TradeNoteLanguage = 'en' | 'ja'
export const TRADE_NOTE_LANGUAGES: readonly TradeNoteLanguage[] = Object.freeze(['en', 'ja'])

export function isTradeNoteLanguage(value: unknown): value is TradeNoteLanguage {
  return TRADE_NOTE_LANGUAGES.includes(value as TradeNoteLanguage)
}

/** A content refusal: the client then sends a plain comment and no note. */
export type TradeNoteRefusal = 'amount' | 'title' | 'comment' | 'link'

/** Why an order with a comment sends a plain comment and no note. */
export type TradeNoteSkipReason =
  | TradeNoteRefusal
  | 'policy-disabled'
  | 'policy-unavailable'
  | 'market-unavailable'

export interface TradeNoteContentInput {
  readonly language: TradeNoteLanguage
  readonly conditionId: string
  readonly marketUrl: string
  readonly side: 'Buy' | 'Sell'
  readonly outcomeId: string
  readonly tokenSide: 'Outcome' | 'Complement'
  /** The registered outcome list. */
  readonly outcomes: readonly string[]
  /** maxQuotePaymentSubunits of a Buy or minQuotePaymentSubunits of a Sell, in msat. */
  readonly boundSubunits: number
  /** MarketCatalogueEntry.title; null when the market has none. */
  readonly title: string | null
  readonly comment: string
}

export type TradeNoteContent =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly refusal: TradeNoteRefusal }

export interface TradeNoteTemplate {
  readonly kind: 1
  readonly created_at: number
  readonly tags: string[][]
  readonly content: string
}

export interface TradeNoteDeletionTemplate {
  readonly kind: 5
  readonly created_at: number
  readonly tags: string[][]
  readonly content: ''
}

export interface SignedNostrEvent {
  id: string
  pubkey: string
  created_at: number
  kind: number
  tags: string[][]
  content: string
  sig: string
}

/** Signs one event with the user's Nostr key: the native key or a browser signer. */
export type TradeNoteSigner = (
  template: TradeNoteTemplate | TradeNoteDeletionTemplate,
) => Promise<SignedNostrEvent>

export interface TradeNoteReads {
  getTradeNotePolicy(): Promise<TradeNotePolicyResponse>
  /** One catalogue row from GET /api/v1/markets/query with the `ids` filter. */
  getMarket(conditionId: string): Promise<unknown | null>
}

export interface TradeNoteOrder {
  readonly language: TradeNoteLanguage
  readonly conditionId: string
  readonly marketUrl: string
  readonly comment: string
  readonly side: 'Buy' | 'Sell'
  readonly outcomeId: string
  readonly tokenSide: 'Outcome' | 'Complement'
  /** The accepted preview payment of the signed order intent. */
  readonly maxQuotePaymentSubunits: number | null
  readonly minQuotePaymentSubunits: number | null
}

export type TradeNotePlan =
  | { readonly kind: 'note'; readonly input: TradeNoteContentInput; readonly content: string }
  | { readonly kind: 'comment'; readonly reason: TradeNoteSkipReason }

const TITLE_MAX_LENGTH = 100
const LINK_PATTERNS = ['://', 'nostr:', 'www.']

/** Render the note content, or the refusal that makes the order send a plain comment. */
export function renderTradeNoteContent(input: TradeNoteContentInput): TradeNoteContent {
  assertCanonicalMarketUrl(input.conditionId, input.marketUrl, 'Trade note')
  if (!Number.isSafeInteger(input.boundSubunits) || input.boundSubunits < 0) {
    throw new Error('Trade note bound is invalid')
  }
  const label = tradeNoteLabel(input)
  const sats = Math.floor(input.boundSubunits / 1_000)
  if (sats < 1) return { ok: false, refusal: 'amount' }
  if (input.title === null || input.title.length === 0) return { ok: false, refusal: 'title' }
  if (input.comment.length < 1 || input.comment.length > TRADE_COMMENT_MAX_LENGTH) {
    return { ok: false, refusal: 'comment' }
  }
  if ([input.comment, input.title, label].some(holdsLink)) return { ok: false, refusal: 'link' }
  const amount = String(sats).replace(/\B(?=(\d{3})+$)/g, ',')
  const headline = tradeNoteHeadline(input, amount, label, cutTitle(input.title))
  return { ok: true, content: `${headline}\n\n${input.comment}\n\n${input.marketUrl}\n#bitCaster` }
}

export function createTradeNoteTemplate(
  input: TradeNoteContentInput & { readonly createdAt: number },
): TradeNoteTemplate {
  assertTimestamp(input.createdAt)
  const rendered = renderTradeNoteContent(input)
  if (!rendered.ok) throw new Error(`Trade note is not allowed: ${rendered.refusal}`)
  return {
    kind: 1,
    created_at: input.createdAt,
    tags: [
      ['r', input.marketUrl],
      ['t', 'bitcaster'],
    ],
    content: rendered.content,
  }
}

/** The deletion request takes the note time, so its time is valid whenever the note time is. */
export function createTradeNoteDeletionTemplate(note: {
  readonly id: string
  readonly created_at: number
}): TradeNoteDeletionTemplate {
  if (!/^[0-9a-f]{64}$/.test(note.id)) throw new Error('Trade note id is invalid')
  assertTimestamp(note.created_at)
  return {
    kind: 5,
    created_at: note.created_at,
    tags: [
      ['e', note.id],
      ['k', '1'],
    ],
    content: '',
  }
}

/**
 * Sign the note, then its deletion request. A signer that changes an event or
 * signs with a key other than `expectedPubkey`, the key of the order identity,
 * fails here, before the order request, because the server would refuse the
 * order.
 */
export async function signTradeNotePair(
  template: TradeNoteTemplate,
  sign: TradeNoteSigner,
  expectedPubkey: string,
): Promise<{ nostrNote: NostrTradeNote; nostrNoteDeletion: NostrNoteDeletion }> {
  if (!/^[0-9a-f]{64}$/.test(expectedPubkey)) throw new Error('Trade note key is invalid')
  const note = requireSignedTemplate(await sign(template), template, expectedPubkey)
  const deletionTemplate = createTradeNoteDeletionTemplate(note)
  const deletion = requireSignedTemplate(
    await sign(deletionTemplate),
    deletionTemplate,
    expectedPubkey,
  )
  return {
    nostrNote: { ...signedFields(note), kind: 1 },
    nostrNoteDeletion: { ...signedFields(deletion), kind: 5 },
  }
}

/**
 * Read the policy and the market title, and render the note. Each read failure
 * gives a plain comment: a note is optional, and the order does not wait for it.
 */
export async function planTradeNote(
  reads: TradeNoteReads,
  order: TradeNoteOrder,
): Promise<TradeNotePlan> {
  const boundSubunits = tradeNoteBound(order)
  let policy: TradeNotePolicyResponse
  try {
    policy = await reads.getTradeNotePolicy()
  } catch {
    return { kind: 'comment', reason: 'policy-unavailable' }
  }
  if (!policy.enabled || policy.relays.length === 0)
    return { kind: 'comment', reason: 'policy-disabled' }
  let market: { title: string | null; outcomes: string[] }
  try {
    market = readTradeNoteMarket(await reads.getMarket(order.conditionId), order)
  } catch {
    return { kind: 'comment', reason: 'market-unavailable' }
  }
  const input: TradeNoteContentInput = {
    language: order.language,
    conditionId: order.conditionId,
    marketUrl: order.marketUrl,
    side: order.side,
    outcomeId: order.outcomeId,
    tokenSide: order.tokenSide,
    outcomes: market.outcomes,
    boundSubunits,
    title: market.title,
    comment: order.comment,
  }
  const rendered = renderTradeNoteContent(input)
  return rendered.ok
    ? { kind: 'note', input, content: rendered.content }
    : { kind: 'comment', reason: rendered.refusal }
}

function tradeNoteHeadline(
  input: Pick<TradeNoteContentInput, 'language' | 'side'>,
  amount: string,
  label: string,
  title: string,
): string {
  switch (input.language) {
    case 'en':
      switch (input.side) {
        case 'Buy':
          return `I bet ${amount} sats on ${label}: ${title}`
        case 'Sell':
          return `I sold ${label} for ${amount} sats: ${title}`
        default:
          return assertNever(input.side)
      }
    case 'ja':
      switch (input.side) {
        case 'Buy':
          return `「${title}」の${label}に${amount} sats賭けました`
        case 'Sell':
          return `「${title}」の${label}を${amount} satsで売りました`
        default:
          return assertNever(input.side)
      }
    default:
      return assertNever(input.language)
  }
}

function tradeNoteLabel(input: TradeNoteContentInput): string {
  if (!input.outcomes.includes(input.outcomeId)) {
    throw new Error('Trade note outcome is not registered')
  }
  const names = input.outcomes.map(asciiLowercase)
  if (names.length === 2 && names.includes('yes') && names.includes('no')) {
    const yes = asciiLowercase(input.outcomeId) === 'yes'
    switch (input.tokenSide) {
      case 'Outcome':
        return yes ? 'YES' : 'NO'
      case 'Complement':
        return yes ? 'NO' : 'YES'
      default:
        return assertNever(input.tokenSide)
    }
  }
  switch (input.tokenSide) {
    case 'Outcome':
      return input.outcomeId
    case 'Complement':
      switch (input.language) {
        case 'en':
          return `Not ${input.outcomeId}`
        case 'ja':
          return `${input.outcomeId}以外`
        default:
          return assertNever(input.language)
      }
    default:
      return assertNever(input.tokenSide)
  }
}

/** Keep 100 UTF-16 code units, or 99 when unit 100 starts a surrogate pair. */
function cutTitle(title: string): string {
  if (title.length <= TITLE_MAX_LENGTH) return title
  const unit = title.charCodeAt(TITLE_MAX_LENGTH - 1)
  const kept = unit >= 0xd800 && unit <= 0xdbff ? TITLE_MAX_LENGTH - 1 : TITLE_MAX_LENGTH
  return `${title.slice(0, kept)}…`
}

function holdsLink(text: string): boolean {
  const lowered = asciiLowercase(text)
  return LINK_PATTERNS.some((pattern) => lowered.includes(pattern))
}

/** The contract lowercases ASCII letters only, so that every client gets one result. */
function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

function tradeNoteBound(order: TradeNoteOrder): number {
  const bounds = decodeOrderQuotePaymentBounds(order.side, order)
  switch (order.side) {
    case 'Buy':
      return bounds.maxQuotePaymentSubunits!
    case 'Sell':
      return bounds.minQuotePaymentSubunits!
    default:
      return assertNever(order.side)
  }
}

function readTradeNoteMarket(
  entry: unknown,
  order: Pick<TradeNoteOrder, 'conditionId' | 'outcomeId'>,
): { title: string | null; outcomes: string[] } {
  const record = entry as Record<string, unknown> | null
  const outcomes = record?.outcomes
  const title = record?.title ?? null
  if (
    record?.conditionId !== order.conditionId ||
    !Array.isArray(outcomes) ||
    outcomes.some((outcome) => typeof outcome !== 'string') ||
    !outcomes.includes(order.outcomeId) ||
    (title !== null && typeof title !== 'string')
  ) {
    throw new Error('trade note market is unreadable')
  }
  return { title, outcomes: [...(outcomes as string[])] }
}

function requireSignedTemplate(
  event: SignedNostrEvent,
  template: TradeNoteTemplate | TradeNoteDeletionTemplate,
  expectedPubkey: string,
): SignedNostrEvent {
  if (event.pubkey !== expectedPubkey) throw new Error('Trade note signer used another key')
  if (
    event.kind !== template.kind ||
    event.created_at !== template.created_at ||
    event.content !== template.content ||
    JSON.stringify(event.tags) !== JSON.stringify(template.tags) ||
    // A fresh object: nostr-tools caches a verified flag on the signed event.
    !verifyEvent({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    })
  ) {
    throw new Error('Trade note signer did not sign the exact event')
  }
  return event
}

function signedFields(event: SignedNostrEvent) {
  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    tags: event.tags,
    content: event.content,
    sig: event.sig,
  }
}

function assertTimestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Trade note timestamp is invalid')
}

function assertNever(value: never): never {
  throw new Error(`unhandled trade note value: ${String(value)}`)
}
