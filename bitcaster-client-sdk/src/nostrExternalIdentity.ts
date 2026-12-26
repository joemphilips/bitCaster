import { decode } from 'nostr-tools/nip19'
import { getEventHash, type Event, type EventTemplate } from 'nostr-tools/pure'
import { readAllocationBoundedJsonResponse } from './boundedJsonResponse.ts'
import { awaitAbortable } from './engineClient.ts'
import { isPublicDnsName, type Nip05VerificationOptions } from './nip05Verification.ts'
import type { ContactListTransport } from './nostrContactList.ts'
import {
  compareNostrProfileEvents,
  countAuthorRelayReads,
  MAX_NOSTR_PROFILE_CONTENT_BYTES,
  MAX_NOSTR_PROFILE_EVENT_BYTES,
  MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
  NostrRelayFrameTooLargeError,
  verifyNostrAuthorEvent,
  writeRelayUrls,
} from './nostrProfile.ts'
import { normalizeNostrRelayUrls } from './nostrRelays.ts'

export const EXTERNAL_IDENTITY_READ = {
  kind: 10011,
  limit: 1,
  maxFrames: 8,
  maxFrameBytes: MAX_NOSTR_PROFILE_TRANSPORT_BYTES,
  contentLimit: MAX_NOSTR_PROFILE_CONTENT_BYTES,
  eventLimit: MAX_NOSTR_PROFILE_EVENT_BYTES,
} as const
const { kind, maxFrames, maxFrameBytes, contentLimit, eventLimit } = EXTERNAL_IDENTITY_READ

const maxVisibleClaims = 10

export interface ExternalIdentityClaim {
  readonly platform: 'twitter' | 'github' | 'mastodon' | 'bluesky'
  readonly identity: string
  readonly proof: string
}

export function externalIdentityProofText(npub: string): string {
  return `Verifying that I control the following Nostr public key: ${npub}`
}

function checked(platform: string, name: string, proof: string): ExternalIdentityClaim | null {
  if (typeof name !== 'string' || typeof proof !== 'string' || /[^\x21-\x7e]/.test(name))
    return null
  const identity = name.toLowerCase()
  const status = /^[1-9][0-9]{0,19}$/.test(proof)
  switch (platform) {
    case 'twitter':
      if (status && /^[a-z0-9_]{1,15}$/.test(identity)) return { platform, identity, proof }
      break
    case 'github':
      if (
        /^(?:[a-f0-9]{20}|[a-f0-9]{32})$/i.test(proof) &&
        /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(identity)
      )
        return { platform, identity, proof: proof.toLowerCase() }
      break
    case 'mastodon': {
      const host = /^([^/]+)\/@[a-z0-9_]{1,30}$/.exec(identity)?.[1]
      if (status && host && isPublicDnsName(host)) return { platform, identity, proof }
      break
    }
    case 'bluesky':
      if (isPublicDnsName(identity) && /^[234567a-z]{13}$/.test(proof))
        return { platform, identity, proof }
  }
  return null
}

const twitterPost =
  /^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/([a-z0-9_]{1,15})\/status\/([0-9]+)\/?$/i
const gist = /^https:\/\/gist\.github\.com\/([^/]+)\/([a-f0-9]+)\/?$/i

export function parseExternalIdentityProof(
  platform: 'twitter' | 'github',
  input: string,
): ExternalIdentityClaim | null {
  if (typeof input !== 'string' || (platform !== 'twitter' && platform !== 'github')) return null
  const path = input.trim().split(/[?#]/, 1)[0]
  const match = (platform === 'twitter' ? twitterPost : gist).exec(path)
  return match ? checked(platform, match[1], match[2]) : null
}

function verified(value: unknown, author: string) {
  return verifyNostrAuthorEvent(value, author, kind, contentLimit, eventLimit)
}

function tagClaim([tag, key, proof]: string[]) {
  if (tag !== 'i' || !key || !proof) return null
  const separator = key.indexOf(':')
  return separator < 1 ? null : checked(key.slice(0, separator), key.slice(separator + 1), proof)
}

/** Signed claims only. Check each external proof separately before display. */
export function decodeExternalIdentities(value: unknown, author: string): ExternalIdentityClaim[] {
  return visibleClaims(verified(value, author)?.tags ?? [])
}

function visibleClaims(tags: string[][]) {
  const claims = new Map<string, ExternalIdentityClaim>()
  for (const tag of tags) {
    const claim = tagClaim(tag)
    if (!claim) continue
    const key = `${claim.platform}:${claim.identity}`
    if (!claims.has(key)) claims.set(key, claim)
    if (claims.size === maxVisibleClaims) break
  }
  return [...claims.values()]
}

export function externalIdentityProofUrl(claim: ExternalIdentityClaim): string | null {
  const valid = claim && checked(claim.platform, claim.identity, claim.proof)
  if (!valid) return null
  const { platform, identity, proof } = valid
  switch (platform) {
    case 'twitter':
      return `https://x.com/${identity}/status/${proof}`
    case 'github':
      return `https://gist.github.com/${identity}/${proof}`
    case 'mastodon':
      return `https://${identity}/${proof}`
    case 'bluesky':
      return `https://bsky.app/profile/${identity}/post/${proof}`
  }
}

function apiUrl(claim: ExternalIdentityClaim): string {
  const { platform, identity, proof } = claim
  switch (platform) {
    case 'github':
      return `https://api.github.com/gists/${proof}`
    case 'twitter':
      return `https://publish.x.com/oembed?url=${encodeURIComponent(externalIdentityProofUrl(claim)!)}&omit_script=1&dnt=true`
    case 'mastodon':
      return `https://${identity.split('/')[0]}/api/v1/statuses/${proof}`
    case 'bluesky': {
      const uri = encodeURIComponent(`at://${identity}/app.bsky.feed.post/${proof}`)
      return `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=${uri}&depth=0&parentHeight=0`
    }
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

// Keep text only. Refuse unrecognized markup and skip whole quoted attributes,
// including '>' characters. X places the byline after the first paragraph.
function postText(html: unknown, twitter?: ExternalIdentityClaim): string {
  if (typeof html !== 'string') return ''
  const token = /[^<]+|<(\/?)(blockquote|p|a|br|span)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/iy
  let text = ''
  let depth = 0
  let inPost = false
  while (token.lastIndex < html.length) {
    const match = token.exec(html)
    if (!match) return ''
    const name = match[2]?.toLowerCase()
    const closing = match[1] === '/'
    if (name === 'blockquote') {
      if (twitter && (closing || depth || match.index !== 0)) return ''
      depth += closing ? -1 : 1
      if (depth < 0) return ''
      text += ' '
    } else if (twitter && name === 'p') {
      if (!depth || inPost !== closing) return ''
      if (closing) {
        const byline = /^[^<]*<a href="([^"<>]+)">[^<]*<\/a><\/blockquote>\s*$/.exec(
          html.slice(token.lastIndex),
        )
        const link = byline && parseExternalIdentityProof('twitter', byline[1])
        return link?.identity === twitter.identity && link.proof === twitter.proof ? text : ''
      }
      inPost = true
    } else if (twitter ? inPost : !depth) {
      if (!name) text += match[0]
      else if (name === 'br' || name === 'p' || (twitter && name === 'a')) text += ' '
    } else if (twitter && match[0].trim()) return ''
  }
  return twitter || depth ? '' : text
}

function matches(claim: ExternalIdentityClaim, npub: string, value: unknown): boolean {
  const body = record(value)
  if (!body) return false
  const { platform, identity, proof } = claim
  // A post mentioning someone else's key is not a claim of control, so only the
  // first key after the word counts.
  const contains = (text: unknown) => {
    if (typeof text !== 'string') return false
    const start = text.search(/\bverifying\b/i)
    return start >= 0 && /\bnpub1[a-z0-9]{58}\b/.exec(text.slice(start))?.[0] === npub
  }
  const same = (name: unknown, expected: string) =>
    typeof name === 'string' && /^[a-z0-9_.-]+$/i.test(name) && name.toLowerCase() === expected
  switch (platform) {
    case 'github': {
      const files = record(body.files)
      if (!files || !same(record(body.owner)?.login, identity)) return false
      // History is newest first. A full 30-entry page may omit the creation commit.
      if (body.fork_of != null || !Array.isArray(body.history) || body.history.length >= 30)
        return false
      const first = record(body.history.at(-1))
      if (
        typeof body.created_at !== 'string' ||
        first?.committed_at !== body.created_at ||
        !same(record(first.user)?.login, identity)
      )
        return false
      return Object.values(files).some((item) => {
        const file = record(item)
        return file?.truncated === false && contains(file.content)
      })
    }
    case 'twitter': {
      const author =
        typeof body.author_url === 'string' &&
        /^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/([a-z0-9_]+)\/?$/i.exec(
          body.author_url,
        )
      return (
        !!author &&
        same(author[1], identity) &&
        typeof body.url === 'string' &&
        parseExternalIdentityProof('twitter', body.url)?.proof === proof &&
        contains(postText(body.html, claim))
      )
    }
    case 'mastodon':
      return (
        body.reblog == null &&
        same(record(body.account)?.acct, identity.split('/@')[1]) &&
        contains(postText(body.content))
      )
    case 'bluesky': {
      const post = record(record(body.thread)?.post)
      return (
        typeof post?.uri === 'string' &&
        post.uri.endsWith(`/app.bsky.feed.post/${proof}`) &&
        same(record(post.author)?.handle, identity) &&
        contains(record(post.record)?.text)
      )
    }
  }
}

/** Null means that the platform gave no usable answer. A 404 answer means that the post is gone. */
export async function verifyExternalIdentity(
  claim: ExternalIdentityClaim,
  npub: string,
  options: Nip05VerificationOptions = {},
): Promise<boolean | null> {
  const { signal, fetch = globalThis.fetch } = options
  signal?.throwIfAborted()
  const valid = claim && checked(claim.platform, claim.identity, claim.proof)
  if (!valid || typeof npub !== 'string' || !/^npub1[a-z0-9]{58}$/.test(npub)) return false
  const controller = new AbortController()
  const abort = () => controller.abort()
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const timer = setTimer(abort, options.timeoutMs ?? 4_000)
  signal?.addEventListener('abort', abort, { once: true })
  let asked = false
  try {
    if (decode(npub).type !== 'npub') return false
    asked = true
    const response = await awaitAbortable(
      fetch(apiUrl(valid), {
        signal: controller.signal,
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json' },
      }),
      controller.signal,
    )
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {})
      return response.status === 404 ? false : null
    }
    const body = await awaitAbortable(
      readAllocationBoundedJsonResponse(response, 65_536),
      controller.signal,
    )
    return matches(valid, npub, body)
  } catch {
    signal?.throwIfAborted()
    return asked ? null : false
  } finally {
    clearTimer(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export interface ExternalIdentityEdit {
  readonly claim: ExternalIdentityClaim
  /** Replace all proofs for this platform and identity, or remove them. */
  readonly remove?: boolean
  readonly confirmIncompleteRead?: boolean
  readonly sign: (template: EventTemplate) => Promise<unknown>
}

const messages = {
  noAnswer: 'No relay answered the external identity request.',
  invalid: 'Invalid external identity list.',
  signature: 'Invalid signed external identity list.',
  unconfirmed: 'No relay confirmed the external identity edit.',
  invalidClaim: 'Invalid external identity edit.',
}

export class ExternalIdentityError extends Error {
  readonly code: keyof typeof messages
  constructor(code: keyof typeof messages) {
    super(messages[code])
    this.code = code
  }
}

/**
 * An unchanged removal gives the list of the read, or null without a list. After a complete
 * read it needs no retry. After an incomplete read the link can still exist. Confirm before replacing unseen links.
 * Two apps editing at the same time can still overwrite each other's changes.
 */
export async function editExternalIdentities(
  author: string,
  urls: readonly string[],
  transport: ContactListTransport,
  edit: ExternalIdentityEdit,
): Promise<
  | { incompleteRead: boolean; event: Event | null; unchanged: true }
  | { incompleteRead: true; event: null; unchanged?: never }
  | { incompleteRead: boolean; event: Event; unchanged?: never }
> {
  const { signal, query, indexRelays = [] } = transport
  signal?.throwIfAborted()
  const { platform, identity, proof } = edit.claim
  const claim = checked(platform, identity, proof)
  if (!claim || !/^[a-f0-9]{64}$/.test(author)) throw new ExternalIdentityError('invalidClaim')
  const relays = normalizeNostrRelayUrls(urls)
  const sources = relays.length ? normalizeNostrRelayUrls([...relays, ...indexRelays]) : []
  const newest: { list?: Event; routes?: Event; invalid?: boolean } = {}
  let incompleteDiscovery = false
  const read = (targets: string[], discover: boolean) =>
    countAuthorRelayReads(
      targets,
      async (url, receive) => {
        const filters = (discover ? [kind, 10002] : [kind]).map((id) => ({
          kinds: [id],
          authors: [author],
          limit: 1,
        }))
        try {
          await query(url, filters, receive, {
            maxFrames,
            maxFrameBytes,
            maxTotalBytes: maxFrames * maxFrameBytes,
          })
        } catch (error) {
          if (error instanceof NostrRelayFrameTooLargeError) newest.invalid = true
          throw error
        }
      },
      (value) => {
        const event = value as Event
        if (event?.pubkey !== author) return
        if (event.kind === kind) {
          if (!Number.isSafeInteger(event.created_at) || typeof event.id !== 'string')
            newest.invalid = true
          else if (!newest.list || compareNostrProfileEvents(event, newest.list) > 0)
            newest.list = event
        } else if (discover && event.kind === 10002) {
          const routes = verifyNostrAuthorEvent(event, author, 10002, contentLimit, eventLimit)
          if (!routes) incompleteDiscovery = true
          else if (!newest.routes || compareNostrProfileEvents(routes, newest.routes) > 0)
            newest.routes = routes
        }
      },
    )

  await transport.assertCurrent?.()
  signal?.throwIfAborted()
  const first = await read(sources, true)
  signal?.throwIfAborted()
  const writes = newest.routes ? writeRelayUrls(newest.routes) : []
  if (
    !writes.length &&
    newest.routes?.tags.some(([name, , mode]) => name === 'r' && mode !== 'read')
  )
    incompleteDiscovery = true
  const extra = writes.filter((url) => !relays.includes(url))
  const second = await read(
    extra.filter((url) => !sources.includes(url)),
    false,
  )
  signal?.throwIfAborted()
  if (!first.completedRelayCount && !second.completedRelayCount)
    throw new ExternalIdentityError('noAnswer')
  const base = verified(newest.list, author)
  if (newest.invalid || (newest.list && !base)) throw new ExternalIdentityError('invalid')
  const incompleteRead = incompleteDiscovery || first.failedRelayCount + second.failedRelayCount > 0
  const key = `${platform}:${claim.identity}`
  let position = -1
  const tags = (base?.tags ?? []).filter(([name, account], index) => {
    if (name !== 'i' || !account || /[^\x21-\x7e]/.test(account) || account.toLowerCase() !== key)
      return true
    if (position < 0) position = index
    return false
  })
  if (edit.remove && position < 0) return { incompleteRead, event: base, unchanged: true }
  if ((incompleteDiscovery || (!base && incompleteRead)) && !edit.confirmIncompleteRead)
    return { incompleteRead: true, event: null }
  if (!edit.remove) {
    // Treat a previously hidden account like an addition so the edit is visible.
    if (position < 0 || visibleClaims(tags.slice(0, position)).length === maxVisibleClaims)
      position = tags.findIndex(([name]) => name === 'i')
    tags.splice(position < 0 ? tags.length : position, 0, ['i', key, claim.proof])
  }
  const template = {
    kind,
    tags,
    content: base?.content ?? '',
    created_at: Math.max(Math.floor(Date.now() / 1000), (base?.created_at ?? 0) + 1),
  }
  if (!Number.isSafeInteger(template.created_at)) throw new ExternalIdentityError('invalid')
  const expected = getEventHash({ ...template, pubkey: author })
  await transport.assertCurrent?.()
  signal?.throwIfAborted()
  const signing = edit.sign(template)
  const signed = verified(await (signal ? awaitAbortable(signing, signal) : signing), author)
  if (!signed || signed.id !== expected) throw new ExternalIdentityError('signature')
  const beforeSend = async () => {
    await transport.assertCurrent?.()
    signal?.throwIfAborted()
  }
  await beforeSend()
  let accepted: boolean
  const targets = [...relays, ...extra]
  if ('publishAll' in transport) accepted = await transport.publishAll(targets, signed, beforeSend)
  else {
    const results = await Promise.allSettled(targets.map((url) => transport.publish(url, signed)))
    accepted = results.some(
      (result) => result.status === 'fulfilled' && result.value === 'accepted',
    )
  }
  signal?.throwIfAborted()
  if (!accepted) throw new ExternalIdentityError('unconfirmed')
  return { incompleteRead, event: signed }
}
