import type { Filter } from 'nostr-tools/filter'
import { validateEvent, verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { normalizeNostrRelayUrl, normalizeNostrRelayUrls } from './nostrRelays.ts'

export interface NostrPublicProfile {
  readonly pubkey: string
  readonly displayName: string
  readonly avatar: string
  readonly nip05: string
  readonly nip05verified: false
  readonly bio: string
  readonly eventId: string
  readonly createdAt: number
}

export interface NostrProfileReadResult {
  readonly status: 'found' | 'not-found'
  readonly profile: NostrPublicProfile | null
  readonly completedRelayCount: number
  readonly failedRelayCount: number
}

export type NostrProfileQuery = (
  relayUrl: string,
  filter: Filter,
  onEvent: (event: Event) => void,
) => Promise<void>

/** Send one REQ with every filter and settle at EOSE. A throw from `onEvent` rejects the read. */
export type NostrProfileFiltersQuery = (
  relayUrl: string,
  filters: readonly Filter[],
  onEvent: (event: Event) => void,
) => Promise<void>

/** A relay list (NIP-65, kind 10002) adds at most this many write relays to a profile read. */
export const MAX_NOSTR_PROFILE_WRITE_RELAYS = 4

export const MAX_NOSTR_PROFILE_CONTENT_BYTES = 65_536
export const MAX_NOSTR_PROFILE_TRANSPORT_BYTES = 131_072
export const MAX_NOSTR_PROFILE_RELAY_FRAMES = 64
// Reserve space for an EVENT frame and its maximum 64-character subscription ID.
export const MAX_NOSTR_PROFILE_EVENT_BYTES = MAX_NOSTR_PROFILE_TRANSPORT_BYTES - 128

/** A relay transport rejects a read with this error when a frame is above its byte bound. */
export class NostrRelayFrameTooLargeError extends Error {
  constructor() {
    super('Nostr relay frame is above the size bound.')
  }
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function verifiedProfileEvent(
  value: unknown,
  publicKeyHex: string,
  contentLimit = MAX_NOSTR_PROFILE_CONTENT_BYTES,
  eventLimit = MAX_NOSTR_PROFILE_EVENT_BYTES,
): Event | null {
  return verifyNostrAuthorEvent(value, publicKeyHex, 0, contentLimit, eventLimit)
}

/** Return an owned copy of a signed event of this author and kind, or null. */
export function verifyNostrAuthorEvent(
  value: unknown,
  publicKeyHex: string,
  kind: number,
  contentLimit: number,
  eventLimit: number,
): Event | null {
  try {
    if (value === null || typeof value !== 'object') return null
    const event = value as Event
    if (
      !Array.isArray(event.tags) ||
      event.tags.some((tag) => !Array.isArray(tag) || tag.some((part) => typeof part !== 'string'))
    )
      return null
    // Do not inherit nostr-tools' cached verification symbol from a caller's object.
    const signed = {
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: Array.from(event.tags, (tag) => Array.from(tag)),
      content: event.content,
      sig: event.sig,
    }
    // validateEvent uses a realm-specific instanceof check. Validate the owned
    // envelope so a valid NIP-07 response from another realm can still verify.
    if (
      !validateEvent(signed) ||
      signed.kind !== kind ||
      signed.pubkey !== publicKeyHex ||
      !Number.isSafeInteger(signed.created_at) ||
      signed.created_at < 0 ||
      new TextEncoder().encode(signed.content).byteLength > contentLimit
    )
      return null
    return jsonBytes(signed) <= eventLimit && verifyEvent(signed) ? signed : null
  } catch {
    return null
  }
}

/** A positive result means that a replaces b under NIP-01 ordering. */
export function compareNostrProfileEvents(
  a: Pick<Event, 'created_at' | 'id'>,
  b: Pick<Event, 'created_at' | 'id'>,
): number {
  if (a.created_at !== b.created_at) return a.created_at > b.created_at ? 1 : -1
  if (a.id === b.id) return 0
  return a.id < b.id ? 1 : -1
}

function objectMetadata(event: Event | null): Record<string, unknown> | null {
  if (
    !event ||
    jsonBytes(event) > MAX_NOSTR_PROFILE_EVENT_BYTES ||
    new TextEncoder().encode(event.content).byteLength > MAX_NOSTR_PROFILE_CONTENT_BYTES
  )
    return null
  try {
    const value: unknown = JSON.parse(event.content)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function metadataText(metadata: Readonly<Record<string, unknown>>, key: string): string {
  const value = metadata[key]
  return typeof value === 'string' ? value : ''
}

/**
 * The name and the description that a profile shows, and the key that an edit
 * of the name writes. The name is the first non-blank of `display_name`, the
 * legacy `displayName` and `name`. Both display names are edited as
 * `display_name`. The description is the first non-blank of `about` and the
 * legacy `bio`, and is edited as `about`. The card and the editor use this one
 * rule, so an edit always changes the shown value.
 */
function shownProfileText(metadata: Readonly<Record<string, unknown>>) {
  const shown = (keys: readonly string[]) => keys.find((key) => metadataText(metadata, key).trim())
  const display = shown(['display_name', 'displayName'])
  return {
    name: metadataText(metadata, display ?? 'name'),
    nameKey: display ? ('display_name' as const) : ('name' as const),
    about: metadataText(metadata, shown(['about', 'bio']) ?? 'about'),
  }
}

export function decodeNostrProfileEvent(
  value: unknown,
  publicKeyHex: string,
): NostrPublicProfile | null {
  const event = verifiedProfileEvent(value, publicKeyHex)
  if (!event) return null
  try {
    const fields = objectMetadata(event)
    if (!fields) return null
    const text = (key: string): string | undefined =>
      typeof fields[key] === 'string' ? (fields[key] as string) : undefined
    const displayText = (key: string) => text(key)?.trim() || undefined
    const shown = shownProfileText(fields)
    return {
      pubkey: publicKeyHex,
      displayName: shown.name.trim() || publicKeyHex.slice(0, 8),
      avatar: displayText('picture') ?? displayText('image') ?? '',
      nip05: text('nip05') ?? '',
      // A kind-0 claim is not proof of control of the NIP-05 address.
      nip05verified: false,
      bio: shown.about,
      eventId: event.id,
      createdAt: event.created_at,
    }
  } catch {
    return null
  }
}

/** Each read queries only the selected relays. It has no persistent metadata cache. */
export async function readNostrProfile(
  publicKeyHex: string,
  relayUrls: readonly string[],
  query: NostrProfileQuery,
): Promise<NostrProfileReadResult> {
  return profileReadResult(
    publicKeyHex,
    await queryProfileEvents(publicKeyHex, relayUrls, query, MAX_NOSTR_PROFILE_CONTENT_BYTES),
  )
}

function profileReadResult(
  publicKeyHex: string,
  read: { latest: Event | null; completedRelayCount: number; failedRelayCount: number },
): NostrProfileReadResult {
  const profile = decodeNostrProfileEvent(read.latest, publicKeyHex)
  return {
    status: profile ? 'found' : 'not-found',
    profile,
    completedRelayCount: read.completedRelayCount,
    failedRelayCount: read.failedRelayCount,
  }
}

async function queryProfileEvents(
  publicKeyHex: string,
  relayUrls: readonly string[],
  query: NostrProfileQuery,
  contentLimit: number,
  eventLimit = MAX_NOSTR_PROFILE_EVENT_BYTES,
): Promise<{ latest: Event | null; completedRelayCount: number; failedRelayCount: number }> {
  let latest: Event | null = null
  const counts = await readNostrAuthorRelays(
    publicKeyHex,
    relayUrls,
    (url, receive) => query(url, { kinds: [0], authors: [publicKeyHex], limit: 1 }, receive),
    (value) => {
      const event = verifiedProfileEvent(value, publicKeyHex, contentLimit, eventLimit)
      if (event && (!latest || compareNostrProfileEvents(event, latest) > 0)) latest = event
    },
  )
  return { latest, ...counts }
}

/**
 * The write relays of a relay list, in tag order. An `r` tag without a marker
 * or with the `write` marker names a write relay. Only a wss URL that obeys the
 * relay URL rules counts, so a published list cannot open a loopback socket.
 */
export function writeRelayUrls(relayList: Event): string[] {
  const urls: string[] = []
  for (const [name, value, marker] of relayList.tags) {
    if (name !== 'r' || value === undefined) continue
    if (marker !== undefined && marker !== 'write') continue
    let url: string
    try {
      url = normalizeNostrRelayUrl(value)
    } catch {
      continue
    }
    if (!url.startsWith('wss://') || urls.includes(url)) continue
    urls.push(url)
    if (urls.length === MAX_NOSTR_PROFILE_WRITE_RELAYS) break
  }
  return urls
}

/**
 * Read the profile as other Nostr clients do. The first step sends one REQ for
 * the profile and the relay list to each selected relay and each index relay.
 * The second step reads the profile from the write relays of the newest relay
 * list that the first step did not read. Each step reads its relays in
 * parallel. The first step needs one answered relay. An empty selection is an
 * opt-out from relay traffic, so it also reads no index relay.
 */
async function queryProfileEventsWithRelayList(
  publicKeyHex: string,
  relayUrls: readonly string[],
  indexRelayUrls: readonly string[],
  query: NostrProfileFiltersQuery,
  contentLimit: number,
  eventLimit: number,
): Promise<{ latest: Event | null; completedRelayCount: number; failedRelayCount: number }> {
  if (normalizeNostrRelayUrls(relayUrls).length === 0)
    throw new Error('Configure a Nostr relay before reading the signer profile.')
  const firstRelays = normalizeNostrRelayUrls([...relayUrls, ...indexRelayUrls])
  const profileFilter = { kinds: [0], authors: [publicKeyHex], limit: 1 }
  const relayListFilter = { kinds: [10002], authors: [publicKeyHex], limit: 1 }
  const newest: { profile: Event | null; relayList: Event | null } = {
    profile: null,
    relayList: null,
  }
  const acceptProfile = (value: unknown) => {
    const event = verifiedProfileEvent(value, publicKeyHex, contentLimit, eventLimit)
    if (event && (!newest.profile || compareNostrProfileEvents(event, newest.profile) > 0))
      newest.profile = event
    return event !== null
  }
  const first = await readNostrAuthorRelays(
    publicKeyHex,
    firstRelays,
    (url, receive) => query(url, [profileFilter, relayListFilter], receive),
    (value) => {
      if (acceptProfile(value)) return
      const event = verifyNostrAuthorEvent(
        value,
        publicKeyHex,
        10002,
        MAX_NOSTR_PROFILE_CONTENT_BYTES,
        MAX_NOSTR_PROFILE_EVENT_BYTES,
      )
      if (event && (!newest.relayList || compareNostrProfileEvents(event, newest.relayList) > 0))
        newest.relayList = event
    },
  )
  const writeRelays = newest.relayList
    ? writeRelayUrls(newest.relayList).filter((url) => !firstRelays.includes(url))
    : []
  const second = await countAuthorRelayReads(
    writeRelays,
    (url, receive) => query(url, [profileFilter], receive),
    acceptProfile,
  )
  return {
    latest: newest.profile,
    completedRelayCount: first.completedRelayCount + second.completedRelayCount,
    failedRelayCount: first.failedRelayCount + second.failedRelayCount,
  }
}

/** Read the signer profile from the selected relays, the index relays and the user's relay list. */
export async function readNostrProfileWithRelayList(
  publicKeyHex: string,
  relayUrls: readonly string[],
  indexRelayUrls: readonly string[],
  query: NostrProfileFiltersQuery,
): Promise<NostrProfileReadResult> {
  return profileReadResult(
    publicKeyHex,
    await queryProfileEventsWithRelayList(
      publicKeyHex,
      relayUrls,
      indexRelayUrls,
      query,
      MAX_NOSTR_PROFILE_CONTENT_BYTES,
      MAX_NOSTR_PROFILE_EVENT_BYTES,
    ),
  )
}

/**
 * Read one author from each selected relay. Events that a relay delivers after
 * its query settles are ignored. At least one relay must complete.
 */
export async function readNostrAuthorRelays(
  publicKeyHex: string,
  relayUrls: readonly string[],
  read: (url: string, receive: (value: Event) => void) => Promise<void>,
  accept: (value: unknown) => void,
): Promise<{ completedRelayCount: number; failedRelayCount: number }> {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) throw new Error('Nostr profile public key is invalid.')
  const relays = normalizeNostrRelayUrls(relayUrls)
  if (relays.length === 0)
    throw new Error('Configure a Nostr relay before reading the signer profile.')
  const counts = await countAuthorRelayReads(relays, read, accept)
  if (counts.completedRelayCount === 0)
    throw new Error('Nostr profile read failed. Check the configured relays and retry.')
  return counts
}

/** Read each relay in parallel and count the reads that completed and failed. */
export async function countAuthorRelayReads(
  relays: readonly string[],
  read: (url: string, receive: (value: Event) => void) => Promise<void>,
  accept: (value: unknown) => void,
): Promise<{ completedRelayCount: number; failedRelayCount: number }> {
  let completedRelayCount = 0
  let failedRelayCount = 0
  await Promise.all(
    relays.map(async (url) => {
      let active = true
      try {
        await read(url, (value) => {
          if (active) accept(value)
        })
        completedRelayCount += 1
      } catch {
        failedRelayCount += 1
      } finally {
        active = false
      }
    }),
  )
  return { completedRelayCount, failedRelayCount }
}

/** Each key is the kind-0 metadata key that the edit writes. */
export interface NostrProfilePatch {
  readonly name?: string
  readonly display_name?: string
  readonly about?: string
  readonly picture?: string
}

export interface NostrProfileEditSnapshot {
  readonly status: 'absent' | 'usable' | 'unusable'
  /** The signed content is the edit authority. Metadata is only a display projection. */
  readonly event: Event | null
  readonly metadata: Record<string, unknown> | null
  /**
   * `selected-relays`: the read covered only the selected relays. An edit then
   * needs every selected relay. `relay-list`: the read also covered the index
   * relays and the user's write relays, as other Nostr clients read. An edit
   * then needs one answered relay.
   */
  readonly readScope: 'selected-relays' | 'relay-list'
  readonly completedRelayCount: number
  readonly failedRelayCount: number
}

function editSnapshot(
  read: { latest: Event | null; completedRelayCount: number; failedRelayCount: number },
  readScope: NostrProfileEditSnapshot['readScope'],
): NostrProfileEditSnapshot {
  const event = read.latest
  const metadata = objectMetadata(event)
  return {
    status: event ? (metadata ? 'usable' : 'unusable') : 'absent',
    event,
    metadata,
    readScope,
    completedRelayCount: read.completedRelayCount,
    failedRelayCount: read.failedRelayCount,
  }
}

export async function readNostrProfileEditSnapshot(
  publicKeyHex: string,
  relayUrls: readonly string[],
  query: NostrProfileQuery,
): Promise<NostrProfileEditSnapshot> {
  const read = await queryProfileEvents(
    publicKeyHex,
    relayUrls,
    query,
    MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
    MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
  )
  return editSnapshot(read, 'selected-relays')
}

/** The edit read of {@link readNostrProfileWithRelayList}. */
export async function readNostrProfileEditSnapshotWithRelayList(
  publicKeyHex: string,
  relayUrls: readonly string[],
  indexRelayUrls: readonly string[],
  query: NostrProfileFiltersQuery,
): Promise<NostrProfileEditSnapshot> {
  const read = await queryProfileEventsWithRelayList(
    publicKeyHex,
    relayUrls,
    indexRelayUrls,
    query,
    MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
    MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
  )
  return editSnapshot(read, 'relay-list')
}

/** Validate retained public records on every storage read. */
export function decodeNostrProfileEditEvent(value: unknown, publicKeyHex: string): Event | null {
  const event = verifiedProfileEvent(value, publicKeyHex)
  return objectMetadata(event) ? event : null
}

/** Call inside the consumer's identity-specific save lock after fresh relay reads. */
export function selectNostrProfileEditBase(
  publicKeyHex: string,
  snapshot: NostrProfileEditSnapshot,
  retained: unknown | null,
): Event | null {
  // A new profile replaces the old one completely, and a relay that did not
  // answer can hold a profile. A read of only the selected relays thus needs
  // every relay. A relay-list read needs one answered relay, as other Nostr
  // clients do. Its consumer warns when no relay returned a profile.
  if (
    snapshot.completedRelayCount < 1 ||
    (snapshot.readScope === 'selected-relays' && snapshot.failedRelayCount !== 0)
  )
    throw new Error('Nostr profile edit requires completed reads from all selected relays.')
  const saved = retained === null ? null : decodeNostrProfileEditEvent(retained, publicKeyHex)
  if (retained !== null && !saved) throw new Error('Retained Nostr profile edit base is invalid.')
  const fresh =
    snapshot.event === null
      ? null
      : verifiedProfileEvent(
          snapshot.event,
          publicKeyHex,
          MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
          MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
        )
  if (snapshot.event !== null && !fresh)
    throw new Error('Fresh Nostr profile edit base is invalid.')
  const selected = saved && (!fresh || compareNostrProfileEvents(saved, fresh) > 0) ? saved : fresh
  if (selected && !objectMetadata(selected))
    throw new Error('Newest Nostr profile metadata is unusable. Edit it with another client first.')
  return selected
}

const editableFields = ['name', 'display_name', 'about', 'picture'] as const
const editorFields = ['name', 'about', 'picture'] as const

/** Validate CLI dry-run input without loading a signer or contacting relays. */
export function validateNostrProfilePatch(value: unknown): NostrProfilePatch {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Nostr profile patch is invalid.')
  const patch = value as Record<string, unknown>
  const keys = Object.keys(patch)
  if (keys.length === 0 || keys.some((key) => !editableFields.some((field) => field === key)))
    throw new Error(
      'Nostr profile patch must supply name, display_name, about, or picture strings.',
    )
  for (const key of keys)
    if (typeof patch[key] !== 'string')
      throw new Error(
        'Nostr profile patch must supply name, display_name, about, or picture strings.',
      )
  const copy = Object.fromEntries(keys.map((key) => [key, patch[key]])) as NostrProfilePatch
  if (new TextEncoder().encode(JSON.stringify(copy)).byteLength > MAX_NOSTR_PROFILE_CONTENT_BYTES)
    throw new Error('Nostr profile patch exceeds the content size limit.')
  return copy
}

/** The editor fields: the shown name, the shown description and the picture. */
export interface NostrProfileEditFields {
  readonly name: string
  readonly about: string
  readonly picture: string
}

export type NostrProfileEditorPatch = Partial<NostrProfileEditFields>

function editMetadata(base: Event | null): Record<string, unknown> {
  const metadata = base === null ? {} : objectMetadata(base)
  if (!metadata) throw new Error('Nostr profile edit base is invalid.')
  return metadata
}

/** The editor text of a usable edit base. The card shows the same name and description. */
export function nostrProfileEditFields(base: Event | null): NostrProfileEditFields {
  const metadata = editMetadata(base)
  const shown = shownProfileText(metadata)
  return { name: shown.name, about: shown.about, picture: metadataText(metadata, 'picture') }
}

/** Validate editor input before a signer or a relay is used. */
export function validateNostrProfileEditorPatch(value: unknown): NostrProfileEditorPatch {
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value).some((key) => !editorFields.some((field) => field === key))
  )
    throw new Error('Nostr profile patch must supply name, about, or picture strings.')
  return validateNostrProfilePatch(value) as NostrProfileEditorPatch
}

/**
 * The metadata patch for an editor patch on the edit base. The name goes to
 * the key of the name that the card shows. Call it with the fresh base.
 */
export function nostrProfileEditorPatch(
  base: Event | null,
  value: NostrProfileEditorPatch,
): NostrProfilePatch {
  const patch = validateNostrProfileEditorPatch(value)
  const { nameKey } = shownProfileText(editMetadata(base))
  return Object.fromEntries(
    Object.entries(patch).map(([key, text]) => [key === 'name' ? nameKey : key, text]),
  ) as NostrProfilePatch
}

function jsonValueEnd(content: string, start: number): number {
  let depth = 0
  let quoted = false
  for (let i = start; i < content.length; i += 1) {
    const char = content[i]
    if (quoted) {
      if (char === '\\') i += 1
      else if (char === '"') quoted = false
    } else {
      if (char === '"') quoted = true
      else if (char === '{' || char === '[') depth += 1
      else if (char === '}' || char === ']') {
        if (depth === 0) return i
        depth -= 1
      } else if (char === ',' && depth === 0) return i
    }
  }
  return content.length
}

function patchMetadataContent(content: string, patch: NostrProfilePatch): string {
  const edits: { start: number; end: number; value: string }[] = []
  const seen = new Set<string>()
  let cursor = content.indexOf('{') + 1
  while (cursor < content.length) {
    while (/\s/.test(content[cursor] ?? '')) cursor += 1
    if (content[cursor] === '}') break
    const keyStart = cursor++
    while (content[cursor] !== '"') {
      if (content[cursor] === '\\') cursor += 1
      cursor += 1
    }
    const key = JSON.parse(content.slice(keyStart, ++cursor)) as string
    while (content[cursor] !== ':') cursor += 1
    const start = ++cursor
    cursor = jsonValueEnd(content, start)
    if (Object.hasOwn(patch, key)) {
      edits.push({
        start,
        end: cursor,
        value: JSON.stringify(patch[key as keyof NostrProfilePatch]),
      })
      seen.add(key)
    }
    if (content[cursor] === ',') cursor += 1
    else break
  }
  const missing = editableFields.filter((key) => Object.hasOwn(patch, key) && !seen.has(key))
  if (missing.length) {
    const hasFields = Object.keys(JSON.parse(content) as object).length > 0
    edits.push({
      start: cursor,
      end: cursor,
      value: `${hasFields ? ',' : ''}${missing.map((key) => `${JSON.stringify(key)}:${JSON.stringify(patch[key])}`).join(',')}`,
    })
  }
  for (const edit of edits.reverse())
    content = content.slice(0, edit.start) + edit.value + content.slice(edit.end)
  return content
}

export function prepareNostrProfileEdit(
  publicKeyHex: string,
  base: Event | null,
  value: NostrProfilePatch,
  nowSeconds: number,
): EventTemplate {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) throw new Error('Nostr profile public key is invalid.')
  const patch = validateNostrProfilePatch(value)
  const previous = base === null ? null : decodeNostrProfileEditEvent(base, publicKeyHex)
  if (base !== null && !previous) throw new Error('Nostr profile edit base is invalid.')
  const created_at = Math.max(nowSeconds, previous ? previous.created_at + 1 : 0)
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0 || !Number.isSafeInteger(created_at))
    throw new Error('Nostr profile edit timestamp is invalid.')
  const content = patchMetadataContent(previous?.content ?? '{}', patch)
  if (new TextEncoder().encode(content).byteLength > MAX_NOSTR_PROFILE_CONTENT_BYTES)
    throw new Error('Nostr profile edit exceeds the content size limit.')
  const template = { kind: 0, created_at, tags: [] as string[][], content }
  const envelope = { ...template, pubkey: publicKeyHex, id: '0'.repeat(64), sig: '0'.repeat(128) }
  if (jsonBytes(envelope) > MAX_NOSTR_PROFILE_EVENT_BYTES)
    throw new Error('Nostr profile edit exceeds the event size limit.')
  return template
}

export function validateSignedNostrProfileEdit(
  value: unknown,
  publicKeyHex: string,
  expected: EventTemplate,
): Event {
  const event = decodeNostrProfileEditEvent(value, publicKeyHex)
  if (
    !event ||
    expected.kind !== 0 ||
    event.kind !== expected.kind ||
    event.content !== expected.content ||
    event.created_at !== expected.created_at ||
    JSON.stringify(event.tags) !== JSON.stringify(expected.tags)
  )
    throw new Error('Nostr profile signer returned an invalid or altered event.')
  return event
}

export async function signNostrProfileEdit(
  publicKeyHex: string,
  template: EventTemplate,
  signer: (event: EventTemplate) => Promise<unknown>,
): Promise<Event> {
  const expected = { ...template, tags: template.tags.map((tag) => [...tag]) }
  const request = { ...expected, tags: expected.tags.map((tag) => [...tag]) }
  return validateSignedNostrProfileEdit(await signer(request), publicKeyHex, expected)
}

/** An absent or invalid OK frame leaves delivery uncertain. Never expose the relay's text. */
export function decodeNostrProfileAcknowledgment(
  frame: unknown,
  eventId: string,
): 'accepted' | 'rejected' | null {
  if (
    !Array.isArray(frame) ||
    frame.length !== 4 ||
    frame[0] !== 'OK' ||
    frame[1] !== eventId ||
    typeof frame[2] !== 'boolean' ||
    typeof frame[3] !== 'string'
  )
    return null
  return frame[2] ? 'accepted' : 'rejected'
}
