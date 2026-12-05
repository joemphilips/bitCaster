import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BitcasterEngineClient,
  EngineClientError,
  type MarketComment,
} from '../src/engineClient.ts'
import {
  createMarketChatDraft,
  MarketChatError,
  MarketChatFollower,
  MarketChatSendFailed,
  mergeMarketChatTimeline,
  sendMarketChatMessageWithScorePurchase,
  superChatPresentation,
  superChatTier,
  type MarketChatHub,
  type MarketChatMessage,
  type MarketChatRefusal,
  type MarketChatRoomView,
  type MarketChatScorePurchaseRequest,
  type SuperChatTier,
} from '../src/marketChat.ts'

const ENGINE = 'https://engine.example'
const CONDITION = 'c'.repeat(64)
const ROOM_URL = `${ENGINE}/api/v1/markets/${CONDITION}`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function message(n: number): MarketChatMessage {
  const suffix = String(n).padStart(12, '0')
  return {
    messageId: `00000000-0000-4000-8000-${suffix}`,
    clientMessageId: `11111111-0000-4000-8000-${suffix}`,
    authorSubject: 'a'.repeat(64),
    text: `message ${n}`,
    acceptedAt: `2026-12-05T10:00:0${n}Z`,
    operatorBadge: false,
  }
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const noContent = () => new Response(null, { status: 204 })
const problem = (
  status: number,
  code: string,
  extra: object = {},
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ type: `/errors/${code}`, status, code, ...extra }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...headers },
  })
const scoreRequired = (minimumScore: number, balance: number) =>
  problem(402, 'market-chat-score-required', { minimumScore, balance })

interface SeenRequest {
  line: string
  body: string | null
  authorization: string | null
  at: number
}

function engine(...responses: Array<Response | Error | Promise<Response>>) {
  const requests: SeenRequest[] = []
  const client = new BitcasterEngineClient({
    baseUrl: ENGINE,
    authorization: ({ method, url, bodyText }) => `Nostr ${method} ${url} ${bodyText ?? ''}`,
    fetchImpl: async (input, init) => {
      requests.push({
        line: `${init?.method ?? 'GET'} ${String(input)}`,
        body: typeof init?.body === 'string' ? init.body : null,
        authorization: new Headers(init?.headers).get('authorization'),
        at: Date.now(),
      })
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected request')
      if (next instanceof Error) throw next
      return next
    },
  })
  return { client, requests }
}

const sentIds = (requests: SeenRequest[]) =>
  requests.map((request) => JSON.parse(request.body!).clientMessageId as string)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function fakeHub() {
  const log: string[] = []
  const handlers = new Set<(payload: unknown) => void>()
  const hub: MarketChatHub = {
    async invoke(methodName, ...args) {
      log.push(`${methodName} ${args.join(',')}`)
    },
    on(methodName, handler) {
      log.push(`on ${methodName}`)
      handlers.add(handler)
    },
    off(methodName, handler) {
      log.push(`off ${methodName}`)
      handlers.delete(handler)
    },
  }
  const push = (payload: unknown) => handlers.forEach((handler) => handler(payload))
  return { hub, log, push }
}

const ids = (messages: readonly MarketChatMessage[]) => messages.map((m) => m.text)

test('chat requests use the contract paths, and NIP-98 signs each request', async () => {
  const room = { conditionId: CONDITION, messages: [message(1)], pins: [message(1)] }
  const comments = { conditionId: CONDITION, comments: [], snapshotEventOrder: null }
  const moderations = Array.from({ length: 5 }, noContent)
  const { client, requests } = engine(json(room), ...moderations, json(comments))
  assert.deepEqual(await client.getMarketChat(CONDITION), room)
  await client.hideMarketChatMessage(CONDITION, message(1).messageId)
  await client.pinMarketChatMessage(CONDITION, message(2).messageId)
  await client.unpinMarketChatMessage(CONDITION, message(3).messageId)
  await client.changeMarketChatMute('b'.repeat(64), false)
  await client.hideMarketComment(CONDITION, 'comment-1')
  await client.getMarketComments(CONDITION, { sort: 'top' })
  assert.deepEqual(
    requests.map((request) => request.line),
    [
      `GET ${ROOM_URL}/chat`,
      `POST ${ROOM_URL}/chat/messages/${message(1).messageId}/hide`,
      `PUT ${ROOM_URL}/chat/pins/${message(2).messageId}`,
      `DELETE ${ROOM_URL}/chat/pins/${message(3).messageId}`,
      `POST ${ENGINE}/api/v1/market-chat/mutes`,
      `POST ${ROOM_URL}/comments/comment-1/hide`,
      `GET ${ROOM_URL}/comments?sort=top`,
    ],
  )
  assert.equal(requests[4].body, JSON.stringify({ subject: 'b'.repeat(64), muted: false }))
  assert.equal(
    requests[4].authorization,
    `Nostr POST ${ENGINE}/api/v1/market-chat/mutes ${requests[4].body}`,
  )
})

test('a retried send reuses the client message ID of its draft', async () => {
  const draft = createMarketChatDraft('hello')
  assert.match(draft.clientMessageId, UUID)
  assert.notEqual(createMarketChatDraft('hello').clientMessageId, draft.clientMessageId)
  const stored = { ...message(1), clientMessageId: draft.clientMessageId, text: 'hello' }
  const { client, requests } = engine(new TypeError('network down'), json(stored))

  await assert.rejects(client.sendMarketChatMessage(CONDITION, draft), /network down/)
  assert.deepEqual(await client.sendMarketChatMessage(CONDITION, draft), stored)

  const body = JSON.stringify({ clientMessageId: draft.clientMessageId, text: 'hello' })
  assert.deepEqual(
    requests.map((request) => [request.line, request.body, request.authorization]),
    Array(2).fill([
      `POST ${ROOM_URL}/chat/messages`,
      body,
      `Nostr POST ${ROOM_URL}/chat/messages ${body}`,
    ]),
  )
})

test('chat problem types map to typed refusals; other problems stay engine errors', async () => {
  const cases: Array<[Response, MarketChatRefusal | null]> = [
    [scoreRequired(10, -3), { kind: 'score-required', minimumScore: 10, balance: -3 }],
    [
      problem(429, 'market-chat-rate-limited', {}, { 'retry-after': '3' }),
      { kind: 'rate-limited', retryAfterSeconds: 3 },
    ],
    [problem(429, 'market-chat-rate-limited'), { kind: 'rate-limited', retryAfterSeconds: null }],
    [problem(403, 'market-chat-muted'), { kind: 'muted' }],
    [problem(403, 'market-chat-operator-required'), { kind: 'operator-required' }],
    [problem(409, 'market-chat-stale-mutation'), { kind: 'stale-mutation' }],
    [problem(409, 'market-chat-pin-limit'), { kind: 'pin-limit' }],
    [problem(400, 'market-chat-invalid-request'), { kind: 'invalid-request' }],
    [problem(404, 'market-chat-market-not-found'), { kind: 'not-found', target: 'market' }],
    [problem(404, 'market-chat-message-not-found'), { kind: 'not-found', target: 'message' }],
    [problem(404, 'market-comment-not-found'), { kind: 'not-found', target: 'comment' }],
    // A Score refusal without both numbers cannot size a purchase.
    [problem(402, 'market-chat-score-required', { minimumScore: 10 }), null],
    [scoreRequired(10, 10), null],
    [problem(403, 'market-chat-rate-limited'), null],
    [problem(409, 'order-book-conflict'), null],
  ]
  for (const [response, refusal] of cases) {
    const { client } = engine(response)
    await assert.rejects(
      client.sendMarketChatMessage(CONDITION, createMarketChatDraft('x')),
      (e) => {
        if (refusal === null) {
          assert.ok(e instanceof EngineClientError)
        } else {
          assert.ok(e instanceof MarketChatError)
          assert.deepEqual(e.refusal, refusal)
          assert.ok(e.cause instanceof EngineClientError)
        }
        return true
      },
    )
  }
})

test('a 402 buys the missing Score once, then resends the same message', async () => {
  const draft = createMarketChatDraft('hi')
  const stored = { ...message(1), clientMessageId: draft.clientMessageId, text: 'hi' }
  const { client, requests } = engine(scoreRequired(10, -3), json(stored))
  const purchases: Array<MarketChatScorePurchaseRequest & { sendsBefore: number }> = []

  const sent = await sendMarketChatMessageWithScorePurchase(client, CONDITION, draft, async (r) => {
    purchases.push({ ...r, sendsBefore: requests.length })
  })

  assert.deepEqual(sent, stored)
  assert.deepEqual(purchases, [{ neededScore: 13, minimumScore: 10, balance: -3, sendsBefore: 1 }])
  assert.deepEqual(sentIds(requests), [draft.clientMessageId, draft.clientMessageId])
})

test('a second 402 after the purchase stops with the draft and buys nothing more', async () => {
  const draft = createMarketChatDraft('hi')
  const { client, requests } = engine(scoreRequired(10, 0), scoreRequired(10, 0))
  let purchases = 0

  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(client, CONDITION, draft, async () => {
      purchases++
    }),
    (e) => {
      assert.ok(e instanceof MarketChatSendFailed)
      assert.equal(e.draft, draft)
      assert.equal(e.scorePurchased, true)
      assert.ok(e.cause instanceof MarketChatError)
      assert.equal(e.cause.refusal.kind, 'score-required')
      return true
    },
  )
  assert.equal(purchases, 1)
  assert.equal(requests.length, 2)
})

test('a rate-limited resend waits for Retry-After, then resends once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const draft = createMarketChatDraft('hi')
  const stored = { ...message(1), clientMessageId: draft.clientMessageId, text: 'hi' }
  const { client, requests } = engine(
    scoreRequired(10, 0),
    problem(429, 'market-chat-rate-limited', {}, { 'retry-after': '3' }),
    json(stored),
  )
  const waiting = deferred<number>()

  const result = sendMarketChatMessageWithScorePurchase(client, CONDITION, draft, async () => {}, {
    onRateLimitWait: waiting.resolve,
  })

  assert.equal(await waiting.promise, 3)
  t.mock.timers.tick(2_999)
  // The fake fetch is in memory. One real event-loop turn runs every pending
  // promise job, so a resend that the clock released would be recorded here.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(requests.length, 2)
  t.mock.timers.tick(1)
  assert.deepEqual(await result, stored)
  assert.deepEqual(
    requests.map((request) => request.at),
    [0, 0, 3_000],
  )
  assert.deepEqual(sentIds(requests), Array(3).fill(draft.clientMessageId))
})

test('a send without a 402 buys nothing, and a failed resend keeps the draft', async () => {
  const draft = createMarketChatDraft('keep me')
  let purchases = 0
  const purchase = async () => {
    purchases++
  }
  const muted = engine(problem(403, 'market-chat-muted'))
  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(muted.client, CONDITION, draft, purchase),
    (e) => e instanceof MarketChatSendFailed && e.draft.text === 'keep me' && !e.scorePurchased,
  )
  assert.equal(purchases, 0)

  const lost = engine(scoreRequired(10, 0), new TypeError('network down'))
  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(lost.client, CONDITION, draft, purchase),
    (e) => e instanceof MarketChatSendFailed && e.draft === draft && e.scorePurchased,
  )
  assert.equal(purchases, 1)
})

test('a hide in a batch that arrives before the read result removes the message', async () => {
  const { hub, log, push } = fakeHub()
  const readRequested = deferred<void>()
  const read = deferred<Response>()
  const client = new BitcasterEngineClient({
    baseUrl: ENGINE,
    fetchImpl: async (input) => {
      log.push(`read ${String(input)}`)
      readRequested.resolve()
      return read.promise
    },
  })
  const views: MarketChatRoomView[] = []
  const follower = new MarketChatFollower({
    conditionId: CONDITION,
    hub,
    client,
    onChange: (view) => views.push(view),
  })

  const started = follower.start()
  await readRequested.promise
  push({
    conditionId: CONDITION,
    messages: [message(3), message(4)],
    hiddenMessageIds: [message(1).messageId],
    pins: null,
  })
  push({ conditionId: 'd'.repeat(64), messages: [], hiddenMessageIds: [message(2).messageId] })
  push({ conditionId: CONDITION, messages: 'malformed', hiddenMessageIds: [message(3).messageId] })
  assert.equal(views.length, 0)
  read.resolve(
    json({
      conditionId: CONDITION,
      messages: [message(1), message(2), message(3)],
      pins: [message(1), message(2)],
    }),
  )
  await started

  assert.deepEqual(log, [
    'on MarketChatBatch',
    `JoinMarketChat ${CONDITION}`,
    `read ${ROOM_URL}/chat`,
  ])
  assert.deepEqual(ids(views.at(-1)!.messages), ['message 2', 'message 3', 'message 4'])
  assert.deepEqual(ids(views.at(-1)!.pins), ['message 2'])
})

test('the follower applies batches, joins and reads again after a reconnect, and leaves', async () => {
  const { hub, log, push } = fakeHub()
  const reads = [
    { conditionId: CONDITION, messages: [message(1), message(2)], pins: [] },
    // The server lost the hide of message 1, so this read returns it again.
    {
      conditionId: CONDITION,
      messages: [message(1), message(2), message(3), message(4)],
      pins: [],
    },
  ]
  const client = new BitcasterEngineClient({
    baseUrl: ENGINE,
    fetchImpl: async () => {
      log.push('read')
      return json(reads.shift())
    },
  })
  const follower = new MarketChatFollower({ conditionId: CONDITION, hub, client, onChange() {} })
  await follower.start()
  assert.deepEqual(ids(follower.view()!.messages), ['message 1', 'message 2'])

  push({
    conditionId: CONDITION,
    messages: [message(2), message(3)],
    hiddenMessageIds: [message(1).messageId],
    pins: [message(3), message(1)],
  })
  assert.deepEqual(ids(follower.view()!.messages), ['message 2', 'message 3'])
  assert.deepEqual(ids(follower.view()!.pins), ['message 3'])

  await follower.reconnect()
  assert.deepEqual(ids(follower.view()!.messages), ['message 2', 'message 3', 'message 4'])
  assert.deepEqual(ids(follower.view()!.pins), [])

  await follower.leave()
  push({ conditionId: CONDITION, messages: [message(5)], hiddenMessageIds: [], pins: null })
  assert.deepEqual(ids(follower.view()!.messages), ['message 2', 'message 3', 'message 4'])
  assert.deepEqual(log, [
    'on MarketChatBatch',
    `JoinMarketChat ${CONDITION}`,
    'read',
    `JoinMarketChat ${CONDITION}`,
    'read',
    'off MarketChatBatch',
    `LeaveMarketChat ${CONDITION}`,
  ])
})

let commentCount = 0
function comment(
  content: string,
  executedAt: string | null,
  tradeValueSubunits?: number | null,
  createdAt = '2026-12-05T09:00:00Z',
): MarketComment {
  return {
    commentId: `22222222-0000-4000-8000-${String(++commentCount).padStart(12, '0')}`,
    content,
    createdAt,
    authorPubkey: 'b'.repeat(64),
    trade:
      executedAt === null
        ? null
        : {
            fillId: '33333333-0000-4000-8000-000000000001',
            outcomeId: 'YES',
            executedAt,
            price: 400,
            priceDenominator: 1_000,
            authorTrade: { side: 'Buy', outcomeId: 'YES', tokenSide: 'Complement' },
          },
    tradeValueSubunits,
  }
}

test('the timeline merges super chats and messages by server time, with hides and pins', () => {
  const entries = mergeMarketChatTimeline(
    [
      // Signed before every message, filled after message 3.
      comment('late fill', '2026-12-05T10:00:04Z', 5_000, '2026-12-05T09:59:00Z'),
      comment('no coordinate', null, null, '2026-12-05T10:00:02Z'),
    ],
    {
      messages: [message(1), message(3), message(5)],
      pins: [message(3)],
      hiddenMessageIds: new Set([message(5).messageId]),
    },
  )
  assert.deepEqual(
    entries.map((entry) =>
      entry.kind === 'message'
        ? `${entry.message.text}${entry.pinned ? ' (pinned)' : ''}`
        : entry.comment.content,
    ),
    ['message 1', 'no coordinate', 'message 3 (pinned)', 'late fill'],
  )
})

test('super chat presentation: direction, outcome identity, and the tier edges', () => {
  // msat values at each sat edge: under 10, 10-99, 100-999, 1,000-9,999, 10,000 or more.
  const edges = [1, 9_999, 10_000, 99_999, 100_000, 999_999, 1_000_000, 9_999_999, 10_000_000]
  const tiers: Array<SuperChatTier | null> = [1, 1, 2, 2, 3, 3, 4, 4, 5, null, null]
  assert.deepEqual([...edges, null, undefined].map(superChatTier), tiers)

  const buy = comment('buy', '2026-12-05T10:00:00Z', 250_000)
  assert.deepEqual(superChatPresentation(buy), {
    direction: 'up',
    outcome: { outcomeId: 'YES', tokenSide: 'Complement' },
    tier: 3,
  })
  const sell = comment('sell', '2026-12-05T10:00:00Z')
  sell.trade!.authorTrade = { side: 'Sell', outcomeId: 'Alpha', tokenSide: 'Outcome' }
  assert.deepEqual(superChatPresentation(sell), {
    direction: 'down',
    outcome: { outcomeId: 'Alpha', tokenSide: 'Outcome' },
    tier: null,
  })
  assert.equal(superChatPresentation(comment('none', null, 5_000)), null)
})
