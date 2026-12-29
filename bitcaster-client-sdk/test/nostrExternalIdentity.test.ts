import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'
import { finalizeEvent, getPublicKey, type Event, type EventTemplate } from 'nostr-tools/pure'
import { isPublicDnsName } from '../src/nip05Verification.ts'
import type { ContactListTransport } from '../src/nostrContactList.ts'
import { NostrRelayFrameTooLargeError } from '../src/nostrProfile.ts'
import {
  decodeExternalIdentities,
  editExternalIdentities,
  externalIdentityProofText,
  externalIdentityProofUrl,
  parseExternalIdentityProof,
  verifyExternalIdentity,
  type ExternalIdentityClaim,
} from '../src/nostrExternalIdentity.ts'

const key = new Uint8Array(32).fill(7)
const author = getPublicKey(key)
const npub = npubEncode(author)
const text = `VeRiFyInG my Nostr account (nostr:${npub}).`
const twitter = { platform: 'twitter', identity: 'alice_1', proof: '1619358434134196225' } as const
const github = {
  platform: 'github',
  identity: 'alice',
  proof: '9721ce4ee4fceb91c9711ca2a6c9a5ab',
} as const
const mastodon = { platform: 'mastodon', identity: 'social.example/@alice', proof: '123' } as const
const bluesky = {
  platform: 'bluesky',
  identity: 'alice.bsky.social',
  proof: '3kabcdefghijk',
} as const
const claims = [twitter, github, mastodon, bluesky]
const tag = (c: ExternalIdentityClaim) => ['i', `${c.platform}:${c.identity}`, c.proof]
const signed = (tags: string[][], created_at = 10, content = '', kind = 10011) =>
  finalizeEvent({ kind, created_at, tags, content }, key)

test('exact NIP-39 wording and supported paste addresses', () => {
  assert.equal(
    externalIdentityProofText(npub),
    `Verifying that I control the following Nostr public key: ${npub}`,
  )
  for (const prefix of ['', 'mobile.', 'www.']) {
    for (const host of ['x.com', 'twitter.com']) {
      const url = ` https://${prefix}${host}/Alice_1/status/${twitter.proof}?s=1#post `
      assert.deepEqual(parseExternalIdentityProof('twitter', url), twitter)
    }
  }
  assert.deepEqual(
    parseExternalIdentityProof('github', `https://gist.github.com/Alice/${github.proof}#file`),
    github,
  )
  for (const url of [
    'https://x.com.evil.example/a/status/1',
    'https://x.com:443/a/status/1',
    'https://u@twitter.com/a/status/1',
    'http://x.com/a/status/1',
    'https://x.com/foo/../a/status/1',
    'https://x.com/a/status/1/photo/2',
    'https://x.com/a/status/1e3',
    'https://x.com/%61/status/1',
    `https://github.com/a/${github.proof}`,
    `https://gist.github.com/a/${github.proof}/raw`,
  ]) {
    assert.equal(parseExternalIdentityProof('twitter', url), null)
    assert.equal(parseExternalIdentityProof('github', url), null)
  }
})

test('decode checks kind, signer, signature and both byte limits even on cached events', () => {
  const tags = [tag(twitter)]
  const event = signed(tags)
  assert.deepEqual(decodeExternalIdentities(event, 'f'.repeat(64)), [])
  for (const value of [
    null,
    {},
    signed(tags, 10, '', 0),
    { ...event, sig: '0'.repeat(128) },
    { ...event, tags: [tag(github)] },
    signed(tags, 10, 'é'.repeat(32769)),
    signed([...tags, ['x', 'a'.repeat(131072)]]),
  ])
    assert.deepEqual(decodeExternalIdentities(value, author), [])
})

test('first valid proof per normalized identity, extended tags, and at most ten claims', () => {
  const tags = [
    ['x', ...tag(twitter).slice(1)],
    ['i', 'telegram:alice', '1'],
    ['i', 'github:alice'],
    ['i', 'twitter:alice_1', '0'],
    ['i', 'twitter:Alice_1', twitter.proof, 'more'],
    ['i', 'twitter:alice_1', '2'],
    ...claims.slice(1).map(tag),
    ...Array.from({ length: 10 }, (_, i) => ['i', `twitter:b${i}`, '1']),
  ]
  const result = decodeExternalIdentities(signed(tags), author)
  assert.deepEqual(result.slice(0, 4), claims)
  assert.equal(result.length, 10)
  assert.equal(result[9].identity, 'b5')
})

test('all entry points refuse malformed claims before fetching', async () => {
  const fetch = mock.fn(async () => Response.json({}))
  for (const [base, badNames, badProofs] of [
    [twitter, ['a-b', 'a'.repeat(16), 'a/b'], ['0', '-1', '1.5', '1'.repeat(21)]],
    [github, ['-a', 'a--b', 'a-', 'a_b', 'a'.repeat(40)], ['abc', 'g'.repeat(32)]],
    [
      mastodon,
      ['local/@a', '127.0x1/@a', 'a.local/@b', 'a.b:443/@x', 'a.b/x/@y', 'a.b/@a@b'],
      ['abc', '0'],
    ],
    [bluesky, ['@a.b', 'abc', 'b.lan', 'a.b/foo'], ['..', 'a'.repeat(14), '1'.repeat(13)]],
  ] as const) {
    for (const claim of [
      ...badNames.map((identity) => ({ ...base, identity })),
      ...badProofs.map((proof) => ({ ...base, proof })),
    ]) {
      assert.equal(externalIdentityProofUrl(claim), null)
      assert.deepEqual(decodeExternalIdentities(signed([tag(claim)]), author), [])
      assert.equal(await verifyExternalIdentity(claim, npub, { fetch }), false)
    }
  }
  assert.equal(fetch.mock.callCount(), 0)
})

const created_at = '2026-12-24T15:01:52Z'
const origin = { user: { login: 'Alice' }, committed_at: created_at }
const gist = {
  owner: { login: 'ALICE' },
  created_at,
  history: [origin],
  files: { proof: { truncated: false, content: text } },
}
const url = `https://x.com/Alice_1/status/${twitter.proof}`
const byline = `&mdash; Alice (@Alice_1) <a href="${url}?ref_src=twsrc%5Etfw">April 6, 2017</a>`
const embed = (body: string, credit = byline) =>
  `<blockquote class="twitter-tweet" data-dnt="true"><p lang="en" dir="ltr">${body}</p>${credit}</blockquote>\n\n`
const tweet = { author_url: 'https://x.com/Alice_1', url, html: embed(`Hi<br />${text}`) }
const status = { account: { acct: 'alice' }, reblog: null, content: `<p>${text}</p>` }
const post = {
  uri: `at://did:plc:abc/app.bsky.feed.post/${bluesky.proof}`,
  author: { handle: bluesky.identity },
  record: { text },
}
const thread = { thread: { post } }
const answers = [tweet, gist, status, thread]
const check = (claim: ExternalIdentityClaim, body: unknown) =>
  verifyExternalIdentity(claim, npub, { fetch: async () => Response.json(body) })

test('one bounded private request per proof, accepting other wording', async () => {
  const links = [
    `https://x.com/alice_1/status/${twitter.proof}`,
    `https://gist.github.com/alice/${github.proof}`,
    'https://social.example/@alice/123',
    `https://bsky.app/profile/alice.bsky.social/post/${bluesky.proof}`,
  ]
  const requests = [
    `https://publish.x.com/oembed?url=${encodeURIComponent(links[0])}&omit_script=1&dnt=true`,
    `https://api.github.com/gists/${github.proof}`,
    'https://social.example/api/v1/statuses/123',
    `https://public.api.bsky.app/xrpc/app.bsky.feed.getPostThread?uri=at%3A%2F%2Falice.bsky.social%2Fapp.bsky.feed.post%2F${bluesky.proof}&depth=0&parentHeight=0`,
  ]
  for (const [i, claim] of claims.entries()) {
    assert.equal(externalIdentityProofUrl(claim), links[i])
    const calls: string[] = []
    const ok = await verifyExternalIdentity(claim, npub, {
      fetch: async (input, init) => {
        calls.push(String(input))
        assert.equal(init?.referrerPolicy, 'no-referrer')
        assert.equal(init?.redirect, 'error')
        assert.equal(init?.credentials, 'omit')
        assert.ok(init?.signal)
        return Response.json(answers[i])
      },
    })
    assert.deepEqual(calls, [requests[i]])
    assert.equal(ok, true, claim.platform)
  }
})

test('every platform requires the word verifying before the key in the same text', async () => {
  for (const [i, claim] of claims.entries()) {
    for (const message of [npub, `${npub} verifying`, `reverifying ${npub}`, `verifyingX ${npub}`])
      assert.equal(
        await check(claim, JSON.parse(JSON.stringify(answers[i]).replace(text, message))),
        false,
      )
  }
  const other = npubEncode(getPublicKey(new Uint8Array(32).fill(8)))
  const file = (content: string) => ({ truncated: false, content })
  // A proof for one key can thank the owner of another key.
  for (const [message, expected] of [
    [`${externalIdentityProofText(npub)} Thanks to ${other}`, true],
    [`${externalIdentityProofText(other)} Thanks to ${npub}`, false],
  ] as const)
    assert.equal(await check(github, { ...gist, files: { a: file(message) } }), expected)
  assert.equal(
    await check(github, { ...gist, files: { a: file('verifying'), b: file(npub) } }),
    false,
  )
})

test('account matching is exact and ASCII before lowercasing', async () => {
  assert.equal(externalIdentityProofUrl({ ...github, identity: 'K' }), null)
  for (const acct of ['alice2', 'alic', 'K'])
    assert.equal(
      await check(
        { ...mastodon, identity: acct === 'K' ? 'social.example/@k' : mastodon.identity },
        { ...status, account: { acct } },
      ),
      false,
    )
})

test('GitHub checks the original author at the end of a complete non-fork history', async () => {
  const recent = { ...origin, committed_at: '2026-12-25T00:00:00Z' }
  const history = [recent, origin]
  assert.ok(await check(github, { ...gist, fork_of: null, history }))
  for (const patch of [
    { fork_of: { owner: { login: 'bob' } } },
    { history: [recent, { ...origin, user: { login: 'bob' } }] },
    { history: [recent] },
    { history: Array(30).fill(origin) },
    { history: [] },
    { history: undefined },
    { created_at: undefined, history: [{ user: origin.user }] },
  ])
    assert.equal(await check(github, { ...gist, ...patch }), false)
})

test('GitHub requires the owner and one complete file containing the key', async () => {
  for (const body of [
    { ...gist, owner: { login: 'bob' } },
    { ...gist, owner: null },
    { ...gist, files: [gist.files.proof] },
    { ...gist, files: { a: { content: text } } },
    { ...gist, files: { a: { content: text, truncated: true } } },
    { ...gist, files: { a: { content: 'other', truncated: false } } },
  ])
    assert.equal(await check(github, body), false)
  assert.equal(await check(github, { ...gist, files: { a: null, b: gist.files.proof } }), true)
})

test('X requires the author path, exact status ID and key inside the post text', async () => {
  for (const patch of [
    { author_url: 'https://twitter.com/bob' },
    { author_url: 'https://x.com/other/alice_1' },
    { author_url: 'https://other.example/alice_1' },
    { author_url: [tweet.author_url] },
    { url: tweet.url + '1' },
    { url: tweet.url.replace('Alice_1', 'Alice_1?link=') },
    { html: embed(`other</p >${text}`) },
    { url: tweet.url.replace('status', 'post') },
    { url: [tweet.url] },
    { html: undefined },
    { html: embed('hi', byline.replace('Alice ', text)) },
    { html: embed(`<a href="https://a.example/>${text}">link</a>`) },
    { html: embed(`<span title="${text}">hello</span>`) },
    { html: embed(`<!-- ${text} -->`) },
    { html: embed(`<script>${text}</script>`) },
    { html: embed('hi'), author_name: text },
  ])
    assert.equal(await check(twitter, { ...tweet, ...patch }), false, JSON.stringify(patch))
})

test('X byline binds both account and status, excluding reposts', async () => {
  for (const link of [url.replace('Alice_1', 'Bob'), url + '1', 'https://x.com/Bob/status/1', '#'])
    assert.equal(
      await check(twitter, { ...tweet, html: embed(text, byline.replace(url, link)) }),
      false,
    )
})

test('X separates links and line breaks but refuses ambiguous paragraphs and quotes', async () => {
  const verify = (html: string) => check(twitter, { ...tweet, html })
  assert.ok(
    await verify(
      embed(`Hello<br><br>Verifying<br>${npub}<a href="https://t.co/a">https://t.co/a</a>`),
    ),
  )
  for (const html of [
    embed(`${text}</p><p>other`),
    embed(`other</p><p>${text}`),
    embed(`<p>${text}`),
    embed(`<blockquote>${text}</blockquote>`),
    embed(text) + embed('other'),
    embed(text, `<blockquote>other</blockquote>${byline}`),
  ])
    assert.equal(await verify(html), false)
})

test('Mastodon accepts multiple paragraphs and excludes boosts and quoted text', async () => {
  const verify = (content: string) => check(mastodon, { ...status, content })
  assert.ok(await verify(`<p>Hello</p><p>Verifying<br>${npub}</p><p>Thanks</p>`))
  assert.ok(await verify(`<blockquote>other</blockquote><p>${text}</p>`))
  assert.equal(
    await verify(`<blockquote><blockquote>other</blockquote>${text}</blockquote>`),
    false,
  )
  assert.equal(await verify(`<blockquote>Verifying</blockquote><p>${npub}</p>`), false)
  assert.equal(await check(mastodon, { ...status, reblog: status }), false)
})

test('Mastodon requires the local account and visible key in content', async () => {
  for (const acct of ['bob', 'alice@social.example', '@alice', null])
    assert.equal(await check(mastodon, { ...status, account: { acct } }), false)
  for (const content of ['hello', `<p><a href="/${npub}">link</a></p>`, [text]])
    assert.equal(await check(mastodon, { ...status, content }), false)
})

test('Bluesky checks the requested post author and record text, ignoring replies', async () => {
  for (const bad of [
    { ...post, author: { handle: 'other.example' } },
    { ...post, uri: post.uri.replace(bluesky.proof, '3za' + bluesky.proof) },
    { ...post, uri: undefined },
    { ...post, record: { text: 'other' } },
    { ...post, record: { text: [text] } },
  ])
    assert.equal(await check(bluesky, { thread: { post: bad, replies: [{ post }] } }), false)
})

test('all platforms require a complete npub, including a valid checksum', async () => {
  for (const [i, claim] of claims.entries()) {
    for (const part of [npub.slice(0, -1), 'z' + npub, npub + 'a'])
      assert.equal(
        await check(claim, JSON.parse(JSON.stringify(answers[i]).replace(npub, part))),
        false,
      )
  }
  const fetch = mock.fn(async () => Response.json({}))
  for (const value of [
    '',
    author,
    npub.toUpperCase(),
    npub.slice(0, -1),
    npub.slice(0, -1) + (npub.endsWith('q') ? 'p' : 'q'),
  ])
    assert.equal(await verifyExternalIdentity(github, value, { fetch }), false)
  assert.equal(fetch.mock.callCount(), 0)
})

test('separates a missing post from an answer that cannot be used', async () => {
  const redirected = Object.defineProperty(Response.json(gist), 'redirected', { value: true })
  assert.equal(await check(github, null), false)
  for (const response of [
    Response.json(gist, { status: 404 }),
    ...[403, 429, 500].map((status) => Response.json(gist, { status })),
    redirected,
    new Response('{'),
    new Response('<html>Rate limit</html>', { headers: { 'content-type': 'text/html' } }),
    Response.json(gist, { headers: { 'content-length': '65537' } }),
    Response.json({ ...gist, pad: 'x'.repeat(65536) }),
    null,
  ]) {
    const fetch = async () => {
      if (!response) throw new Error('offline')
      return response
    }
    const gone = response?.status === 404
    assert.equal(await verifyExternalIdentity(github, npub, { fetch }), gone ? false : null)
  }
})

test('timeout gives no answer and caller cancellation rejects even when fetch ignores abort', async () => {
  for (const caller of [false, true]) {
    const controller = new AbortController()
    let fire!: () => void
    let observed!: AbortSignal
    let cleared = false
    const result = verifyExternalIdentity(github, npub, {
      signal: controller.signal,
      timeoutMs: caller ? 20 : undefined,
      setTimer(cb, ms) {
        assert.equal(ms, caller ? 20 : 4000)
        fire = cb
        return 7
      },
      clearTimer(id) {
        assert.equal(id, 7)
        cleared = true
      },
      fetch: async (_, init) => {
        observed = init!.signal!
        return new Promise<Response>(() => {})
      },
    })
    const settled = Promise.race([result, new Promise<void>((resolve) => setImmediate(resolve))])
    if (caller) {
      controller.abort()
      await assert.rejects(settled, { name: 'AbortError' })
    } else {
      fire()
      assert.equal(await settled, null)
    }
    assert.ok(observed.aborted && cleared)
  }
  await assert.rejects(
    verifyExternalIdentity(github, npub, {
      signal: AbortSignal.abort(),
      fetch: async () => Response.json(gist),
    }),
    { name: 'AbortError' },
  )
})

test('caller abort and timeout settle while the body waits', async () => {
  for (const caller of [true, false]) {
    const controller = new AbortController()
    let fire!: () => void
    const body = new ReadableStream(
      { pull: () => (caller ? controller.abort() : fire()) },
      { highWaterMark: 0 },
    )
    const result = verifyExternalIdentity(github, npub, {
      signal: controller.signal,
      fetch: async () => new Response(body),
      setTimer: (callback) => (fire = callback),
      clearTimer: () => {},
    })
    const settled = Promise.race([result, new Promise<void>((resolve) => setImmediate(resolve))])
    if (caller) await assert.rejects(settled, { name: 'AbortError' })
    else assert.equal(await settled, null)
  }
})

test('verification detaches the caller after success', async () => {
  const controller = new AbortController()
  let observed!: AbortSignal
  await verifyExternalIdentity(github, npub, {
    signal: controller.signal,
    fetch: async (_, init) => {
      observed = init!.signal!
      return Response.json(gist)
    },
  })
  controller.abort()
  assert.equal(observed.aborted, false)
})

function generator(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * n)
  }
}

test('seeded valid addresses round-trip through parsing and canonicalization', () => {
  const next = generator(39)
  for (let i = 0; i < 100; i++) {
    const user = 'A' + next(1e9)
    for (const platform of ['twitter', 'github'] as const) {
      const input =
        platform === 'twitter'
          ? `https://mobile.twitter.com/${user}/status/${1 + next(1e9)}?s=20`
          : `https://gist.github.com/${user}/${next(1e9).toString(16).padStart(32, 'b')}`
      const claim = parseExternalIdentityProof(platform, input)
      assert.ok(claim)
      const url = externalIdentityProofUrl(claim)!
      assert.deepEqual(parseExternalIdentityProof(platform, url), claim)
    }
  }
})

test('seeded claim mutations can only reach their own https origins', async () => {
  const next = generator(10011)
  const fragments = ['@e.io', '../', '%2f', '?', '#', '\\', '/', '..', ':443', '\n', '\0', '5', '']
  for (const [i, base] of claims.entries()) {
    for (let n = 0; n < 120; n++) {
      const field = next(2) ? 'identity' : 'proof'
      const at = next(base[field].length + 1)
      const value =
        base[field].slice(0, at) + fragments[next(fragments.length)] + base[field].slice(at)
      const claim = { ...base, [field]: value }
      const link = externalIdentityProofUrl(claim)
      const calls: string[] = []
      await verifyExternalIdentity(claim, npub, {
        fetch: async (input) => {
          calls.push(String(input))
          return Response.json(null)
        },
      })
      assert.equal(calls.length, link ? 1 : 0)
      if (!link) continue
      const instance = claim.identity.split('/@')[0].toLowerCase()
      if (base === mastodon) assert.ok(isPublicDnsName(instance))
      const hosts = ['x.com', 'gist.github.com', instance, 'bsky.app']
      const apis = ['publish.x.com', 'api.github.com', instance, 'public.api.bsky.app']
      for (const [url, host] of [
        [link, hosts[i]],
        [calls[0], apis[i]],
      ]) {
        const parsed = new URL(url)
        assert.equal(parsed.origin, `https://${host}`)
        assert.equal(parsed.username + parsed.password + parsed.port + parsed.hash, '')
        assert.equal(parsed.href, url)
        assert.doesNotMatch(parsed.pathname, /[%\\]|\.\./)
      }
    }
  }
})

test('seeded unrelated JSON never verifies, even with the key in arbitrary fields', async () => {
  const next = generator(123)
  const json = (depth: number): unknown => {
    if (!depth) return [null, false, true, next(100), npub, 'alice', text][next(7)]
    const fields =
      'owner login files text content account acct html url author thread record post'.split(' ')
    return next(2)
      ? [json(depth - 1)]
      : Object.fromEntries(
          Array.from({ length: 3 }, () => [fields[next(fields.length)], json(depth - 1)]),
        )
  }
  for (let i = 0; i < 80; i++) {
    const body = json(next(5))
    for (const claim of claims) assert.equal(await check(claim, body), false)
  }
})

const selected = 'wss://selected.example'
const index = 'wss://index.example'
const write = 'wss://write.example'
const edit = {
  claim: twitter,
  sign: async (template: EventTemplate) => finalizeEvent(template, key),
}
function fixture(events: Record<string, Event[] | Error>) {
  const reads: unknown[] = []
  const sent: [string, Event][] = []
  const transport: ContactListTransport = {
    indexRelays: [index],
    async query(url, filters, onEvent, bounds) {
      reads.push([url, filters, bounds])
      const values = events[url]
      if (values instanceof Error) throw values
      for (const event of values ?? []) onEvent(event)
    },
    async publish(url, event) {
      sent.push([url, event])
      return 'accepted'
    },
  }
  return { transport, reads, sent }
}

test('reads selected, index and newest write relays and publishes the newest base to write targets', async () => {
  const time = Math.floor(Date.now() / 1000) + 60
  const base = signed([tag(bluesky)], time, 'preserved')
  const routes = signed(
    [
      ['r', write, 'write'],
      ['r', index, 'read'],
    ],
    20,
    '',
    10002,
  )
  const { transport, reads, sent } = fixture({
    [selected]: [signed([['r', 'wss://old.example']], 10, '', 10002), signed([tag(github)])],
    [index]: [routes, signed([tag(mastodon)], time - 1)],
    [write]: [base],
  })
  const result = await editExternalIdentities(author, [selected, selected + '/'], transport, edit)
  const filters = [10011, 10002].map((kind) => ({ kinds: [kind], authors: [author], limit: 1 }))
  const bounds = { maxFrames: 8, maxFrameBytes: 131072, maxTotalBytes: 1048576 }
  assert.deepEqual(reads, [
    [selected, filters, bounds],
    [index, filters, bounds],
    [write, filters.slice(0, 1), bounds],
  ])
  assert.equal(result.incompleteRead, false)
  const event = result.event!
  assert.equal(event.created_at, time + 1)
  assert.equal(event.content, base.content)
  assert.deepEqual(event.tags, [tag(twitter), tag(bluesky)])
  assert.deepEqual(sent, [
    [selected, event],
    [write, event],
  ])
})

test('seeded adds, replacements and removals keep foreign tags exactly, in order, beyond ten', async () => {
  const next = generator(65)
  for (let i = 0; i < 18; i++) {
    const foreign = Array.from({ length: 15 }, (_, j) => [
      'i',
      `twitter:user${j}`,
      String(1 + next(1000)),
    ])
    foreign.splice(
      next(15),
      0,
      [],
      ['i'],
      ['i', 'twitter:alice_12', '1'],
      ['i', 'unknown:alice_1', 'data', 'future'],
      ['p', 'twitter:alice_1'],
      [...tag(github), 'extra', ''],
    )
    for (let j = 0; j < 10; j++)
      foreign.splice(
        next(foreign.length),
        0,
        Array.from({ length: next(6) }, () => String.fromCodePoint(next(0x110000))),
      )
    const tags = foreign.slice()
    if (i % 3)
      tags.splice(
        next(tags.length),
        0,
        ['i', 'twitter:ALICE_1', url],
        ['i', 'twitter:alice_1'],
        tag(twitter),
      )
    const base = signed(tags, 10, 'foreign content ' + i)
    const { transport } = fixture({ [selected]: [base], [index]: new Error('down') })
    const remove = i % 3 === 2
    const { event } = await editExternalIdentities(author, [selected], transport, {
      ...edit,
      remove,
    })
    assert.equal(event!.content, base.content)
    const kept = event!.tags.slice()
    if (!remove) {
      const at = kept.findIndex(([name, key]) => name === 'i' && key === 'twitter:alice_1')
      assert.deepEqual(kept.splice(at, 1), [tag(twitter)])
    }
    assert.deepEqual(kept, foreign)
  }
})

test('newest identity and relay lists win in either arrival order', async () => {
  const events = [
    signed([], 15, 'new'),
    signed([], 10),
    signed([['r', write]], 15, '', 10002),
    signed([], 10, '', 10002),
  ]
  for (const order of [events, [...events].reverse()]) {
    const { transport, sent } = fixture({ [selected]: order })
    const now = Math.floor(Date.now() / 1000)
    const { event } = await editExternalIdentities(author, [selected], transport, edit)
    assert.equal(event!.content, 'new')
    assert.ok(event!.created_at >= now)
    assert.equal(sent[1][0], write)
  }
})

test('add before the first i or replace at the first matching key regardless of proof', async () => {
  const prefix = [['x']]
  const other = Array.from({ length: 11 }, (_, i) => ['i', 'twitter:b' + i, '1'])
  for (const at of [-1, 2, 11]) {
    const tags = [...prefix, ...other]
    if (at >= 0)
      tags.splice(at + 1, 0, ['i', 'twitter:Alice_1', url], ['i', 'twitter:alice_1', '2'])
    const { transport } = fixture({ [selected]: [signed(tags)] })
    const { event } = await editExternalIdentities(author, [selected], transport, edit)
    const expected = [...prefix, ...other]
    expected.splice(at === 2 ? 3 : 1, 0, tag(twitter))
    assert.deepEqual(event!.tags, expected)
    assert.ok(decodeExternalIdentities(event, author).some((c) => c.identity === twitter.identity))
  }
})

test('removing an absent account gives the unchanged list and never signs', async () => {
  for (const lists of [[], [signed([tag(github)])]]) {
    const { transport, sent } = fixture({ [selected]: lists })
    const result = await editExternalIdentities(author, [selected], transport, {
      ...edit,
      remove: true,
      confirmIncompleteRead: true,
      sign: async () => assert.fail(),
    })
    const event = lists[0] ?? null
    assert.deepEqual(result, { event, unchanged: true, incompleteRead: false })
    assert.deepEqual(sent, [])
  }
})

test('a failed relay with a usable base allows editing but reports an incomplete read', async () => {
  const { transport } = fixture({ [selected]: [signed([tag(github)])], [index]: new Error() })
  const result = await editExternalIdentities(author, [selected], transport, edit)
  assert.ok(result.incompleteRead && result.event)
})

test('unusable discovery needs confirmation even with a base', async () => {
  const routes = signed([['r', write]], 1, '', 10002)
  for (const bad of [
    { ...routes, sig: '' },
    signed(routes.tags, 1, 'x'.repeat(65537), 10002),
    signed([['r', 'invalid', 'write']], 1, '', 10002),
  ]) {
    const { transport, sent } = fixture({ [selected]: [bad, signed([])] })
    const apply = (confirmIncompleteRead: boolean) =>
      editExternalIdentities(author, [selected], transport, { ...edit, confirmIncompleteRead })
    assert.deepEqual(await apply(false), { incompleteRead: true, event: null })
    assert.equal(sent.length, 0)
    assert.ok((await apply(true)).event)
  }
})

test('an incomplete empty read requires confirmation, including failure in discovery', async () => {
  for (const events of [
    { [index]: new Error('down') },
    { [selected]: [signed([['r', write]], 1, '', 10002)], [write]: new Error('down') },
  ]) {
    const { transport, sent } = fixture(events)
    const result = await editExternalIdentities(author, [selected], transport, {
      ...edit,
      sign: async () => assert.fail(),
    })
    assert.deepEqual(result, { incompleteRead: true, event: null })
    assert.equal(sent.length, 0)
    const confirmed = await editExternalIdentities(author, [selected], transport, {
      ...edit,
      confirmIncompleteRead: true,
    })
    assert.deepEqual(confirmed.event!.tags, [tag(twitter)])
    assert.ok(sent.length)
  }
})

test('no answer, invalid newest, oversized frame or changed signature input prevents publication', async () => {
  const base = signed([tag(github)])
  for (const data of [
    { [selected]: new Error('offline'), [index]: new Error('offline') },
    { [selected]: [base, { ...signed([], 11), sig: '0'.repeat(128) }] },
    { [selected]: [base, signed([], 12, 'x'.repeat(65537))] },
    { [selected]: [base, { ...base, created_at: NaN }] },
    { [selected]: [signed([], Number.MAX_SAFE_INTEGER)] },
    { [selected]: [base], [index]: new NostrRelayFrameTooLargeError() },
  ]) {
    const { transport, sent } = fixture(data)
    await assert.rejects(
      editExternalIdentities(author, [selected], transport, {
        ...edit,
        confirmIncompleteRead: true,
      }),
      { code: data[selected] instanceof Error ? 'noAnswer' : 'invalid' },
    )
    assert.deepEqual(sent, [])
  }
  const { transport, sent } = fixture({})
  await assert.rejects(
    editExternalIdentities(author, [selected], transport, {
      ...edit,
      sign: async (template) => finalizeEvent({ ...template, content: 'changed' }, key),
    }),
    { code: 'signature' },
  )
  assert.deepEqual(sent, [])
})

test('invalid claims and authors fail before reading, foreign lists are ignored, wrong signatures fail', async () => {
  const { transport, reads, sent } = fixture({
    [selected]: [{ ...signed([]), pubkey: 'a'.repeat(64) }],
  })
  for (const [pubkey, proof] of [
    ['bad', '1'],
    [author, 'bad'],
  ])
    await assert.rejects(
      editExternalIdentities(pubkey, [selected], transport, {
        ...edit,
        claim: { ...twitter, proof },
      }),
      { code: 'invalidClaim' },
    )
  assert.deepEqual(reads, [])
  await assert.rejects(
    editExternalIdentities(author, [selected], transport, {
      ...edit,
      sign: async (t) => ({ ...(await edit.sign(t)), sig: '0'.repeat(128) }),
    }),
    { code: 'signature' },
  )
  assert.deepEqual(sent, [])
})

const phases = [
  'start',
  'before reads',
  'discovery',
  'write relay',
  'before signing',
  'signing',
  'before send',
  'publish',
]
for (const [stop, phase] of phases.entries()) {
  for (const stale of [false, true]) {
    if (stale && !phase.startsWith('before')) continue
    test(`${stale ? 'assertCurrent' : 'abort'} stops at ${phase}`, async () => {
      const controller = new AbortController()
      const seen: string[] = []
      function step(name: string) {
        seen.push(name)
        if (name !== phase) return
        if (stale) throw new Error('stale')
        controller.abort()
      }
      const checks = phases.filter((p) => p.startsWith('before'))
      step('start')
      const result = editExternalIdentities(
        author,
        [selected],
        {
          signal: controller.signal,
          async assertCurrent() {
            step(checks.shift()!)
          },
          async query(url, _, receive) {
            step(url === selected ? 'discovery' : 'write relay')
            if (url === selected) receive(signed([['r', write]], 1, '', 10002))
          },
          async publishAll() {
            step('publish')
            return true
          },
        },
        {
          ...edit,
          async sign(t) {
            step('signing')
            return edit.sign(t)
          },
        },
      )
      await assert.rejects(result, stale ? /stale/ : /abort/i)
      assert.deepEqual(seen, phases.slice(0, stop + 1))
    })
  }
}

test('one ACK suffices and both publication paths require confirmation', async () => {
  const { transport } = fixture({})
  for (const accepted of [false, true]) {
    const publish = async (url: string) => (url === write && accepted ? 'accepted' : 'rejected')
    const publishAll = async (
      _urls: readonly string[],
      _event: Event,
      before: () => Promise<void>,
    ) => {
      await before()
      return accepted
    }
    for (const method of [{ publish }, { publishAll }]) {
      const request = { query: transport.query, ...method }
      const result = editExternalIdentities(author, [selected, write], request, edit)
      if (accepted) assert.ok((await result).event)
      else await assert.rejects(result, { code: 'unconfirmed' })
    }
  }
})
