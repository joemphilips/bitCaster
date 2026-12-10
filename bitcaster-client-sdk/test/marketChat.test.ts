import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  BitcasterEngineClient,
  EngineClientError,
  type EngineAuthorizationRequest,
  type MarketComment,
} from '../src/engineClient.ts'
import {
  createMarketChatDraft,
  isMarketChatOperator,
  MARKET_CHAT_TEXT_MAX_CODE_POINTS,
  MarketChatError,
  MarketChatFollower,
  MarketChatScoreNotPurchased,
  MarketChatSendFailed,
  mergeMarketChatTimeline,
  nip98AccountSubject,
  sendMarketChatMessageWithScorePurchase,
  superChatPresentation,
  superChatTier,
  validateMarketChatText,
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
const OPERATOR = 'b'.repeat(64)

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

/** A message with a valid server time for any `n`. */
function timed(n: number): MarketChatMessage {
  return {
    ...message(n),
    text: `message ${n}`,
    acceptedAt: new Date(Date.UTC(2026, 11, 5, 10) + n * 1_000).toISOString(),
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

const roomRead = (overrides: object = {}) => ({
  conditionId: CONDITION,
  messages: [],
  pins: [],
  operatorSubjects: [],
  ...overrides,
})

test('chat requests use the contract paths, and NIP-98 signs each request', async () => {
  const room = {
    conditionId: CONDITION,
    messages: [message(1)],
    pins: [message(1)],
    operatorSubjects: [OPERATOR],
  }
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

test('a bodyless operator POST or PUT commits its NIP-98 payload tag to the empty body', async () => {
  const signed: EngineAuthorizationRequest[] = []
  const client = new BitcasterEngineClient({
    baseUrl: ENGINE,
    authorization: (request) => {
      signed.push(request)
      return 'Nostr signed'
    },
    fetchImpl: async () => noContent(),
  })
  await client.hideMarketChatMessage(CONDITION, message(1).messageId)
  await client.pinMarketChatMessage(CONDITION, message(1).messageId)
  await client.unpinMarketChatMessage(CONDITION, message(1).messageId)
  await client.hideMarketComment(CONDITION, 'comment-1')
  const emptyBody = createHash('sha256').update('').digest('hex')
  assert.deepEqual(
    signed.map(({ method, payloadHash }) => [method, payloadHash]),
    [
      ['POST', emptyBody],
      ['PUT', emptyBody],
      ['DELETE', undefined],
      ['POST', emptyBody],
    ],
  )
})

test('a retried send reuses the client message ID of its draft', async () => {
  const draft = createMarketChatDraft('hello')
  assert.match(draft.clientMessageId, UUID)
  assert.equal(draft.scorePurchased, false)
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
  assert.deepEqual(purchases, [
    { mode: 'purchase', neededScore: 13, minimumScore: 10, balance: -3, sendsBefore: 1 },
  ])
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
      assert.deepEqual(e.draft, { ...draft, scorePurchased: true })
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
    (e) =>
      e instanceof MarketChatSendFailed && e.draft.text === 'keep me' && !e.draft.scorePurchased,
  )
  assert.equal(purchases, 0)

  const lost = engine(scoreRequired(10, 0), new TypeError('network down'))
  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(lost.client, CONDITION, draft, purchase),
    (e) =>
      e instanceof MarketChatSendFailed &&
      e.draft.clientMessageId === draft.clientMessageId &&
      e.draft.scorePurchased,
  )
  assert.equal(purchases, 1)
})

test('a retry of a draft that bought Score never buys again, even after its Score is spent', async () => {
  const draft = createMarketChatDraft('hi')
  // The resend fails. Then other spending takes the Score, so the retry meets a 402 again.
  const { client, requests } = engine(
    scoreRequired(10, 3),
    new TypeError('network down'),
    scoreRequired(10, 3),
  )
  const modes: string[] = []
  const purchase = async ({ mode }: MarketChatScorePurchaseRequest) => {
    modes.push(mode)
    // No earlier payment of this draft is waiting for credit.
    if (mode === 'reconcile') throw new Error('nothing was credited')
  }

  const failed = await sendMarketChatMessageWithScorePurchase(client, CONDITION, draft, purchase)
    .then(() => assert.fail('the resend was expected to fail'))
    .catch((e: unknown) => e)
  assert.ok(failed instanceof MarketChatSendFailed)
  assert.deepEqual(failed.draft, { ...draft, scorePurchased: true })

  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(client, CONDITION, failed.draft, purchase),
    (e) =>
      e instanceof MarketChatSendFailed &&
      e.cause instanceof MarketChatError &&
      e.cause.refusal.kind === 'score-required' &&
      e.draft.scorePurchased,
  )
  assert.deepEqual(modes, ['purchase', 'reconcile'])
  assert.deepEqual(sentIds(requests), Array(3).fill(draft.clientMessageId))
})

test('a retry of a draft with a pending payment resends once after reconcile credits it', async () => {
  const draft = { ...createMarketChatDraft('hi'), scorePurchased: true }
  const stored = { ...message(1), clientMessageId: draft.clientMessageId, text: 'hi' }
  const { client, requests } = engine(scoreRequired(10, 3), json(stored))
  const modes: string[] = []

  const sent = await sendMarketChatMessageWithScorePurchase(client, CONDITION, draft, async (r) => {
    modes.push(r.mode)
  })

  assert.deepEqual(sent, stored)
  assert.deepEqual(modes, ['reconcile'])
  assert.deepEqual(sentIds(requests), Array(2).fill(draft.clientMessageId))
})

test('only a purchase that proves it paid nothing leaves the draft free to buy', async () => {
  const draft = createMarketChatDraft('hi')
  const notPaid = engine(scoreRequired(10, 3))
  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(notPaid.client, CONDITION, draft, async () => {
      throw new MarketChatScoreNotPurchased(new Error('top-up cancelled'))
    }),
    (e) =>
      e instanceof MarketChatSendFailed &&
      e.cause instanceof MarketChatScoreNotPurchased &&
      !e.draft.scorePurchased,
  )

  // A payment can be in flight when the purchase fails, so the draft counts as purchased.
  const uncertain = engine(scoreRequired(10, 3))
  await assert.rejects(
    sendMarketChatMessageWithScorePurchase(uncertain.client, CONDITION, draft, async () => {
      throw new Error('delivery pending')
    }),
    (e) => e instanceof MarketChatSendFailed && e.draft.scorePurchased,
  )
})

test('the purchase gets the send signal, and an abort before it buys nothing', async () => {
  const draft = createMarketChatDraft('hi')
  const stored = { ...message(1), clientMessageId: draft.clientMessageId, text: 'hi' }
  const controller = new AbortController()
  const paid = engine(scoreRequired(10, 3), json(stored))
  const signals: Array<AbortSignal | undefined> = []
  await sendMarketChatMessageWithScorePurchase(
    paid.client,
    CONDITION,
    draft,
    async (_request, signal) => {
      signals.push(signal)
    },
    { signal: controller.signal },
  )
  assert.deepEqual(signals, [controller.signal])

  const refusal = deferred<Response>()
  const aborted = engine(refusal.promise)
  let purchases = 0
  const result = sendMarketChatMessageWithScorePurchase(
    aborted.client,
    CONDITION,
    draft,
    async () => {
      purchases++
    },
    { signal: controller.signal },
  )
  controller.abort()
  refusal.resolve(scoreRequired(10, 3))
  await assert.rejects(result, (e) => e instanceof MarketChatSendFailed && !e.draft.scorePurchased)
  assert.equal(purchases, 0)
})

test('an abort ends the rate-limit wait, and nothing is resent', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const draft = createMarketChatDraft('hi')
  const { client, requests } = engine(
    scoreRequired(10, 0),
    problem(429, 'market-chat-rate-limited', {}, { 'retry-after': '3' }),
  )
  const controller = new AbortController()
  const waiting = deferred<number>()

  const result = sendMarketChatMessageWithScorePurchase(client, CONDITION, draft, async () => {}, {
    signal: controller.signal,
    onRateLimitWait: waiting.resolve,
  })
  assert.equal(await waiting.promise, 3)
  controller.abort()

  await assert.rejects(
    result,
    (e) =>
      e instanceof MarketChatSendFailed &&
      e.cause === controller.signal.reason &&
      e.draft.scorePurchased,
  )
  assert.equal(requests.length, 2)
})

test('chat text is 1 to 280 code points with a visible character and no control character', () => {
  assert.equal(MARKET_CHAT_TEXT_MAX_CODE_POINTS, 280)
  assert.equal(validateMarketChatText('hello'), null)
  // 280 emoji are 560 UTF-16 code units.
  assert.equal(validateMarketChatText('😀'.repeat(280)), null)
  assert.deepEqual(validateMarketChatText('😀'.repeat(281)), { kind: 'too-long', length: 281 })
  assert.deepEqual(validateMarketChatText('x'.repeat(300)), { kind: 'too-long', length: 300 })
  for (const blank of ['', '   ', '\u3000']) {
    assert.deepEqual(validateMarketChatText(blank), { kind: 'blank' })
  }
  for (const control of ['a\nb', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u0085b']) {
    assert.deepEqual(validateMarketChatText(control), { kind: 'control-character' })
  }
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
      operatorSubjects: [],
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
    { conditionId: CONDITION, messages: [message(1), message(2)], pins: [], operatorSubjects: [] },
    // The server lost the hide of message 1, so this read returns it again.
    {
      conditionId: CONDITION,
      messages: [message(1), message(2), message(3), message(4)],
      pins: [],
      operatorSubjects: [],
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

test('the follower refuses an oversized batch and keeps only the newest 256 batch messages', async () => {
  const { hub, push } = fakeHub()
  const { client } = engine(json(roomRead()))
  const views: MarketChatRoomView[] = []
  const follower = new MarketChatFollower({
    conditionId: CONDITION,
    hub,
    client,
    onChange: (view) => views.push(view),
  })
  await follower.start()
  const range = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => timed(from + i))

  push({ conditionId: CONDITION, messages: range(1, 257), hiddenMessageIds: [], pins: null })
  push({ conditionId: CONDITION, messages: [], hiddenMessageIds: [], pins: range(1, 9) })
  assert.equal(views.length, 1)

  push({ conditionId: CONDITION, messages: range(1, 256), hiddenMessageIds: [], pins: null })
  push({ conditionId: CONDITION, messages: [timed(257)], hiddenMessageIds: [], pins: null })
  // The follower dropped message 1, so a hide of the newest message cannot bring it back.
  push({
    conditionId: CONDITION,
    messages: [],
    hiddenMessageIds: [timed(257).messageId],
    pins: null,
  })
  const last = views.at(-1)!
  assert.equal(last.messages.length, 255)
  assert.equal(last.messages[0].text, 'message 2')
  assert.equal(last.messages.at(-1)!.text, 'message 256')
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

test('the room read requires a bounded list of account subjects as the operator subjects', async () => {
  const refused = [
    roomRead({ operatorSubjects: undefined }),
    roomRead({ operatorSubjects: OPERATOR }),
    roomRead({ operatorSubjects: [7] }),
    roomRead({ operatorSubjects: [''] }),
    roomRead({ operatorSubjects: ['has space'] }),
    roomRead({ operatorSubjects: ['x'.repeat(257)] }),
    roomRead({ operatorSubjects: Array.from({ length: 17 }, (_, i) => `${i}`) }),
  ]
  for (const room of refused) {
    const { client } = engine(json(room))
    await assert.rejects(client.getMarketChat(CONDITION), /market chat/)
  }
  const sixteen = Array.from({ length: 16 }, (_, i) => `subject-${i}`)
  const { client } = engine(json(roomRead({ operatorSubjects: sixteen })))
  assert.deepEqual((await client.getMarketChat(CONDITION)).operatorSubjects, sixteen)
})

test('the follower view lists the operator subjects of the last room read', async () => {
  const { hub } = fakeHub()
  const { client } = engine(
    json(roomRead({ operatorSubjects: [OPERATOR] })),
    json(roomRead({ operatorSubjects: [] })),
  )
  const follower = new MarketChatFollower({ conditionId: CONDITION, hub, client, onChange() {} })
  await follower.start()
  assert.deepEqual(follower.view()!.operatorSubjects, [OPERATOR])
  await follower.reconnect()
  assert.deepEqual(follower.view()!.operatorSubjects, [])
})

test('the NIP-98 signer public key maps to the account subject that selects operator controls', () => {
  assert.equal(nip98AccountSubject(` ${'B'.repeat(64)} `), OPERATOR)
  for (const key of [
    null,
    undefined,
    '',
    'b'.repeat(63),
    'g'.repeat(64),
    `npub1${'q'.repeat(58)}`,
  ]) {
    assert.equal(nip98AccountSubject(key), null)
  }
  const room = { operatorSubjects: [OPERATOR] }
  assert.equal(isMarketChatOperator(room, 'B'.repeat(64)), true)
  assert.equal(isMarketChatOperator(room, 'a'.repeat(64)), false)
  assert.equal(isMarketChatOperator(room, null), false)
  assert.equal(isMarketChatOperator({ operatorSubjects: ['not-a-key'] }, 'not-a-key'), false)
})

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
      operatorSubjects: [],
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
