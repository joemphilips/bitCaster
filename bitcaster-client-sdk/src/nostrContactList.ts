import type { AccountFollows } from './accountData.ts'
import { getEventHash, type Event, type EventTemplate } from 'nostr-tools/pure'
import {
  awaitAbortable,
  EngineClientError,
  EngineFetchError,
  type BitcasterEngineClient,
} from './engineClient.ts'
import {
  compareNostrProfileEvents,
  countAuthorRelayReads,
  NostrRelayFrameTooLargeError,
  verifyNostrAuthorEvent,
  writeRelayUrls,
} from './nostrProfile.ts'
import {
  MAX_NOSTR_FOLLOW_LIST_EVENT_BYTES as limit,
  MAX_NOSTR_FOLLOW_LIST_TRANSPORT_BYTES as frameLimit,
  MAX_NOSTR_FOLLOW_LIST_RELAY_FRAMES as maxFrames,
  type NostrBoundedRelayQuery,
} from './nostrProfilePage.ts'
import { normalizeNostrRelayUrls } from './nostrRelays.ts'

const messages = {
  noAnswer: 'No relay answered the contact list request.',
  tooLarge: 'The contact list exceeds 512 KiB.',
  invalid: 'Contact list verification failed.',
  missing: 'Relays did not return the saved contact list.',
  stale: 'The contact list changed. Refresh and retry.',
  unconfirmed: 'No relay confirmed the follow change.',
}

export class ContactListError extends Error {
  readonly code: keyof typeof messages
  constructor(code: keyof typeof messages) {
    super(messages[code])
    this.code = code
  }
}

type Client = Pick<BitcasterEngineClient, 'listAccountFollows' | 'importAccountFollows'>
type Edit = { key: string; following: boolean; sign: (template: EventTemplate) => Promise<unknown> }

export type ContactListTransport = {
  assertCurrent?: () => Promise<void>
  query: NostrBoundedRelayQuery
  indexRelays?: readonly string[]
  signal?: AbortSignal
} & (
  | { publish: (url: string, event: Event) => Promise<string> }
  | {
      /** Connect first, await beforeSend once, then send. True means at least one ACK. */
      publishAll: (
        urls: readonly string[],
        event: Event,
        beforeSend: () => Promise<void>,
      ) => Promise<boolean>
    }
)

function verified(value: unknown, author: string) {
  if (new TextEncoder().encode(JSON.stringify(value)).length > limit)
    throw new ContactListError('tooLarge')
  const event = verifyNostrAuthorEvent(value, author, 3, limit, limit)
  if (!event) throw new ContactListError('invalid')
  return event
}

/** Omit the edit at login. Only a relay-confirmed edit can advance the engine copy. */
export async function syncContactList(
  client: Client,
  author: string,
  urls: readonly string[],
  transport: ContactListTransport,
  edit?: Edit,
): Promise<{ copy: AccountFollows; code?: string }> {
  const { signal, query, indexRelays = [] } = transport
  signal?.throwIfAborted()
  if (edit && (edit.key === author || !/^[0-9a-f]{64}$/.test(edit.key)))
    throw new ContactListError('invalid')
  const copy = await client.listAccountFollows(signal)
  async function send(event: Event) {
    signal?.throwIfAborted()
    try {
      return { copy: await client.importAccountFollows(event, signal) }
    } catch (error) {
      signal?.throwIfAborted()
      const code =
        error instanceof EngineClientError
          ? (error.code ?? 'contact-list-import-refused')
          : error instanceof EngineFetchError ||
              (error instanceof Error && error.name === 'TimeoutError')
            ? 'contact-list-transport'
            : 'contact-list-import-failed'
      return { copy, code }
    }
  }
  const relays = normalizeNostrRelayUrls(urls)
  const newest: { list?: Event; routes?: Event; error?: ContactListError } = {}
  const read = (targets: string[], discover: boolean) =>
    countAuthorRelayReads(
      targets,
      async (url, receive) => {
        const filters = (discover ? [3, 10002] : [3]).map((kind) => ({
          kinds: [kind],
          authors: [author],
          limit: 1,
        }))
        try {
          await query(url, filters, receive, {
            maxFrameBytes: frameLimit,
            maxFrames,
            maxTotalBytes: frameLimit * maxFrames,
          })
        } catch (error) {
          if (error instanceof NostrRelayFrameTooLargeError)
            newest.error = new ContactListError('tooLarge')
          throw error
        }
      },
      (value) => {
        const event = value as Event
        if (event?.pubkey !== author) return
        if (event.kind === 3) {
          if (!Number.isSafeInteger(event.created_at) || typeof event.id !== 'string')
            newest.error = new ContactListError('invalid')
          else if (!newest.list || compareNostrProfileEvents(event, newest.list) > 0)
            newest.list = event
        } else if (discover && event.kind === 10002) {
          const routes = verifyNostrAuthorEvent(event, author, 10002, limit, limit)
          if (routes && (!newest.routes || compareNostrProfileEvents(routes, newest.routes) > 0))
            newest.routes = routes
        }
      },
    )
  const sources = relays.length ? normalizeNostrRelayUrls([...relays, ...indexRelays]) : []
  await transport.assertCurrent?.()
  const first = await read(sources, true)
  signal?.throwIfAborted()
  const extra = newest.routes
    ? writeRelayUrls(newest.routes).filter((url) => !relays.includes(url))
    : []
  const second = await read(
    extra.filter((url) => !sources.includes(url)),
    false,
  )
  signal?.throwIfAborted()
  if (newest.error) throw newest.error
  if (!first.completedRelayCount && !second.completedRelayCount)
    throw new ContactListError('noAnswer')
  const base = newest.list && verified(newest.list, author)
  if (!base && copy.eventId) throw new ContactListError('missing')
  if (base && copy.eventId && copy.createdAt !== null) {
    const order = compareNostrProfileEvents(base, { id: copy.eventId, created_at: copy.createdAt })
    if (order < 0) throw new ContactListError('stale')
    if (!order && !edit) return { copy }
  }
  if (!edit) return base ? send(base) : { copy }
  const tags = (base?.tags ?? []).filter(
    ([name, key]) => name !== 'p' || key?.toLowerCase() !== edit.key,
  )
  if (edit.following) tags.push(['p', edit.key])
  const template = {
    kind: 3,
    tags,
    content: base?.content ?? '',
    created_at: Math.max(Math.floor(Date.now() / 1000), (base?.created_at ?? 0) + 1),
  }
  const expected = getEventHash({ ...template, pubkey: author })
  const signing = edit.sign(template)
  const signed = verified(await (signal ? awaitAbortable(signing, signal) : signing), author)
  if (signed.id !== expected) throw new ContactListError('invalid')
  await transport.assertCurrent?.()
  const beforeSend = async () => {
    if ((await client.listAccountFollows(signal)).eventId !== copy.eventId)
      throw new ContactListError('stale')
    await transport.assertCurrent?.()
    signal?.throwIfAborted()
  }
  const targets = [...relays, ...extra]
  let accepted: boolean
  if ('publishAll' in transport) {
    accepted = await transport.publishAll(targets, signed, beforeSend)
  } else {
    await beforeSend()
    const results = await Promise.allSettled(targets.map((url) => transport.publish(url, signed)))
    accepted = results.some(
      (result) => result.status === 'fulfilled' && result.value === 'accepted',
    )
  }
  signal?.throwIfAborted()
  if (!accepted) throw new ContactListError('unconfirmed')
  return send(signed)
}
