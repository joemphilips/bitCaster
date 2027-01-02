import type { components } from './generated/api.ts'

export type AccountSettingName = components['schemas']['AccountSettingName']
export type AccountSettings = components['schemas']['AccountSettings']
export type PushRegistrationRequest = components['schemas']['PushRegistrationRequest']
export type PushRegistration = components['schemas']['PushRegistration']
export type AccountNoticeKind = components['schemas']['AccountNoticeKind']
export type AccountNotice = components['schemas']['AccountNotice']

/** The account limits of ADR-059. The server refuses a change past a limit with `account-list-full`. */
export const ACCOUNT_BOOKMARKS_MAX = 1_000
export const ACCOUNT_FOLLOWS_MAX = 5_000
export const ACCOUNT_PUSH_REGISTRATIONS_MAX = 10
/** The catch-up read returns the notices of the last 30 days, newest first, at most this many. */
export const ACCOUNT_NOTICES_MAX = 100
export const ACCOUNT_DATA_RESPONSE_BYTES_MAX = 128 * 1_024
export const ACCOUNT_DATA_ERROR_RESPONSE_BYTES_MAX = 8 * 1_024
/** The refusal codes that a push registration error keeps. */
export const PUSH_REGISTRATION_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'account-invalid-request',
  'account-stale-change',
])

const HEX_64 = /^[0-9a-f]{64}$/
// The engine accepts a condition ID of 1 to 128 hexadecimal characters in either case.
const CONDITION_ID = /^[0-9A-Fa-f]{1,128}$/
// A Record keeps the list complete: a new contract name fails the typecheck here.
const SETTING_NAMES: Record<AccountSettingName, true> = {
  autoBookmark: true,
  resolutionNotices: true,
  creationNotices: true,
}
/** The account setting names (ADR-059 decision 8). */
export const ACCOUNT_SETTING_NAMES = Object.keys(SETTING_NAMES) as readonly AccountSettingName[]
export function isAccountSettingName(value: string): value is AccountSettingName {
  return Object.hasOwn(SETTING_NAMES, value)
}

/** A condition ID that the account resources accept. */
export function isAccountConditionId(value: string): boolean {
  return CONDITION_ID.test(value)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VAPID_PUBLIC_KEY = /^[A-Za-z0-9_-]{87}$/

function record(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${name} response is invalid`)
  return value as Record<string, unknown>
}

function list(value: unknown, maximum: number, name: string): unknown[] {
  if (!Array.isArray(value) || value.length > maximum)
    throw new Error(`${name} response is invalid`)
  return value
}

function text(value: unknown, pattern: RegExp | null, name: string): string {
  if (typeof value !== 'string' || (pattern !== null && !pattern.test(value)))
    throw new Error(`${name} response is invalid`)
  return value
}

function time(value: unknown, name: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    throw new Error(`${name} response is invalid`)
  return value
}

/** Bookmarked condition IDs, newest first. */
export function decodeAccountBookmarks(value: unknown): string[] {
  return list(record(value, 'bookmarks').conditionIds, ACCOUNT_BOOKMARKS_MAX, 'bookmarks').map(
    (id) => text(id, CONDITION_ID, 'bookmarks'),
  )
}

export type AccountFollows = components['schemas']['AccountFollowsResponse']

export function decodeAccountFollows(value: unknown): AccountFollows {
  const { pubkeys, createdAt, eventId } = record(value, 'follows')
  if (
    (createdAt === null) !== (eventId === null) ||
    (createdAt !== null &&
      (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0))
  )
    throw new Error('follows response is invalid')
  return {
    pubkeys: list(pubkeys, ACCOUNT_FOLLOWS_MAX, 'follows').map((key) =>
      text(key, HEX_64, 'follows'),
    ),
    createdAt,
    eventId: eventId === null ? null : text(eventId, HEX_64, 'follows'),
  }
}

export function decodeAccountSettings(value: unknown): AccountSettings {
  const body = record(value, 'settings')
  const flag = (name: AccountSettingName): boolean => {
    if (typeof body[name] !== 'boolean') throw new Error('settings response is invalid')
    return body[name]
  }
  return {
    autoBookmark: flag('autoBookmark'),
    resolutionNotices: flag('resolutionNotices'),
    creationNotices: flag('creationNotices'),
  }
}

export function decodePushRegistration(value: unknown): PushRegistration {
  const body = record(value, 'push registration')
  return {
    registrationId: text(body.registrationId, UUID, 'push registration'),
    pushServiceHost: text(body.pushServiceHost, null, 'push registration'),
    registeredAt: time(body.registeredAt, 'push registration'),
  }
}

/** The active registrations of the account, oldest first. */
export function decodePushRegistrations(value: unknown): PushRegistration[] {
  return list(
    record(value, 'push registrations').registrations,
    ACCOUNT_PUSH_REGISTRATIONS_MAX,
    'push registrations',
  ).map(decodePushRegistration)
}

/** The catch-up notices, newest first. */
export function decodeAccountNotices(value: unknown): AccountNotice[] {
  return list(record(value, 'notices').notices, ACCOUNT_NOTICES_MAX, 'notices').map((item) => {
    const notice = record(item, 'notices')
    const kind = notice.kind
    const conditionId = text(notice.conditionId, CONDITION_ID, 'notices')
    const noticeId = `${conditionId}-${String(kind)}`
    if (notice.noticeId !== noticeId || (kind !== 'created' && notice.creatorPubkey != null))
      throw new Error('notices response is invalid')
    const occurredAt = time(notice.occurredAt, 'notices')
    if (kind !== 'successor' && 'previousEndsAt' in notice)
      throw new Error('notices response is invalid')
    if (kind === 'ended' || kind === 'successor') {
      const feed = text(notice.feed, /^[a-z]{1,16}[1-9][0-9]{0,3}$/, 'notices')
      const slot = text(notice.slot, /^(n10|n20|w\d{12})$/, 'notices')
      const reason = notice.reason
      if (!HEX_64.test(conditionId)) throw new Error('notices response is invalid')
      if (slot.startsWith('w')) {
        const date = new Date(slot.replace(/^w(....)(..)(..)(..)(..)$/, '$1-$2-$3T$4:$5Z'))
        if (
          !Number.isFinite(+date) ||
          date.toISOString().replace(/\D/g, '').slice(0, 12) !== slot.slice(1)
        )
          throw new Error('notices response is invalid')
      }
      const facts = { noticeId, conditionId, occurredAt, feed, slot }
      if (kind === 'successor' && reason === undefined) {
        const previousEndsAt =
          notice.previousEndsAt === null ? null : time(notice.previousEndsAt, 'notices')
        return { ...facts, kind, previousEndsAt }
      }
      if (
        kind === 'ended' &&
        (reason === null || reason === 'knock-out' || reason === 'end-date' || reason === 'outage')
      )
        return { ...facts, kind, reason }
      throw new Error('notices response is invalid')
    }
    if (
      (kind !== 'created' && kind !== 'resolved') ||
      'feed' in notice ||
      'slot' in notice ||
      'reason' in notice
    )
      throw new Error('notices response is invalid')
    return {
      noticeId,
      kind,
      conditionId,
      creatorPubkey: kind === 'created' ? text(notice.creatorPubkey, HEX_64, 'notices') : null,
      occurredAt,
    }
  })
}

export function decodeVapidPublicKey(value: unknown): string {
  return text(record(value, 'VAPID public key').publicKey, VAPID_PUBLIC_KEY, 'VAPID public key')
}

/** One proof of the wallet. A conditional proof is a position in its market. */
export interface AccountBookmarkBackfillPosition {
  /** The market of a conditional proof; null for a regular proof. */
  readonly conditionId: string | null
  readonly receivedAtMs: number
}

/**
 * The markets of the one-time backfill (ADR-059 decision 1): each held market once, newest position first, at most
 * `ACCOUNT_BOOKMARKS_MAX`. The newest proof of a market dates the position. The list leaves out an ID that the
 * engine refuses.
 */
export function accountBookmarkBackfillConditionIds(
  positions: Iterable<AccountBookmarkBackfillPosition>,
): string[] {
  const newest = new Map<string, number>()
  for (const { conditionId, receivedAtMs } of positions) {
    if (conditionId === null || !isAccountConditionId(conditionId)) continue
    newest.set(conditionId, Math.max(receivedAtMs, newest.get(conditionId) ?? -Infinity))
  }
  return [...newest]
    .sort(([leftId, left], [rightId, right]) => right - left || (leftId < rightId ? -1 : 1))
    .slice(0, ACCOUNT_BOOKMARKS_MAX)
    .map(([conditionId]) => conditionId)
}

/** The local record that the backfill of an account finished in this browser. */
export interface AccountBookmarkBackfillStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const ACCOUNT_BOOKMARK_BACKFILL_STORAGE_PREFIX = 'bitcaster:account-bookmark-backfill:'

export type AccountBookmarkBackfillResult = 'done-before' | 'no-position' | 'sent' | 'failed'

/**
 * Runs the one-time backfill of an account when its wallet is ready. An empty wallet sends nothing. A sent backfill
 * is recorded, so this browser sends it once for each account; the engine marker makes it apply at most once for
 * each account. A failure is recorded nowhere, so the next start tries again. It never rejects.
 */
export async function runAccountBookmarkBackfillOnce(input: {
  readonly subject: string
  readonly storage: AccountBookmarkBackfillStorage
  readonly readPositions: () => Promise<Iterable<AccountBookmarkBackfillPosition>>
  readonly backfill: (conditionIds: readonly string[], signal?: AbortSignal) => Promise<void>
  readonly signal?: AbortSignal
}): Promise<AccountBookmarkBackfillResult> {
  const key = ACCOUNT_BOOKMARK_BACKFILL_STORAGE_PREFIX + input.subject
  try {
    if (input.storage.getItem(key) !== null) return 'done-before'
    const conditionIds = accountBookmarkBackfillConditionIds(await input.readPositions())
    if (conditionIds.length === 0) return 'no-position'
    await input.backfill(conditionIds, input.signal)
    input.storage.setItem(key, 'done')
    return 'sent'
  } catch {
    return 'failed'
  }
}
