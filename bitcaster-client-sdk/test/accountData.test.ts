import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finalizeEvent } from 'nostr-tools/pure'
import {
  ACCOUNT_BOOKMARKS_MAX,
  ACCOUNT_NOTICES_MAX,
  ACCOUNT_SETTING_NAMES,
  isAccountSettingName,
} from '../src/accountData.ts'
import { BitcasterEngineClient, EngineClientError } from '../src/engineClient.ts'

const ENGINE = 'https://engine.example'
const MARKET = 'c'.repeat(64)
const CREATOR = 'd'.repeat(64)
const REGISTRATION = '00000000-0000-4000-8000-000000000001'
const VAPID_KEY = 'B'.repeat(87)

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const noContent = () => new Response(null, { status: 204 })
const problem = (status: number, code: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ type: `/errors/${code}`, status, code }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...headers },
  })

function engine(...responses: Response[]) {
  const requests: string[] = []
  const client = new BitcasterEngineClient({
    baseUrl: ENGINE,
    authorization: ({ method, url }) => `Nostr ${method} ${url}`,
    fetchImpl: async (input, init) => {
      const signed =
        new Headers(init?.headers).get('authorization') ===
        `Nostr ${init?.method ?? 'GET'} ${input}`
      requests.push(
        `${init?.method ?? 'GET'} ${String(input).slice(ENGINE.length)}${typeof init?.body === 'string' ? ` ${init.body}` : ''}${signed ? '' : ' unsigned'}`,
      )
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected request')
      return next
    },
  })
  return { client, requests }
}

test('imports the signed contact list as the NIP-98 request body', async () => {
  const template = { kind: 3, created_at: 1, tags: [], content: '' }
  const contactList = finalizeEvent(template, new Uint8Array(32).fill(1))
  const { client, requests } = engine(json({ pubkeys: [], eventId: contactList.id, createdAt: 1 }))
  await client.importAccountFollows(contactList)
  assert.deepEqual(requests, ['PUT /api/v1/account/follows ' + JSON.stringify({ contactList })])
})

test('each account request is signed, uses its documented route, and decodes the answer', async () => {
  const registration = {
    registrationId: REGISTRATION,
    pushServiceHost: 'fcm.googleapis.com',
    registeredAt: '2026-12-14T10:00:00Z',
  }
  const push = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/x',
    p256dh: 'P'.repeat(87),
    auth: 'A'.repeat(22),
  }
  const { client, requests } = engine(
    json({ conditionIds: [MARKET] }),
    noContent(),
    noContent(),
    json({ pubkeys: [CREATOR], eventId: CREATOR, createdAt: 1 }),
    json({
      autoBookmark: true,
      resolutionNotices: true,
      creationNotices: true,
    }),
    noContent(),
    json(registration),
    json({ registrations: [registration] }),
    noContent(),
    noContent(),
    json({
      notices: [
        {
          noticeId: `${MARKET}-resolved`,
          kind: 'resolved',
          conditionId: MARKET,
          creatorPubkey: null,
          occurredAt: '2026-12-14T09:00:00Z',
        },
        {
          noticeId: `${CREATOR}-created`,
          kind: 'created',
          conditionId: CREATOR,
          creatorPubkey: CREATOR,
          occurredAt: '2026-12-13T09:00:00Z',
        },
      ],
    }),
    json({ publicKey: VAPID_KEY }),
  )

  assert.deepEqual(await client.listAccountBookmarks(), [MARKET])
  await client.changeAccountBookmark(MARKET, true)
  await client.changeAccountBookmark(MARKET, false)
  assert.deepEqual((await client.listAccountFollows()).pubkeys, [CREATOR])
  assert.deepEqual(await client.getAccountSettings(), {
    autoBookmark: true,
    resolutionNotices: true,
    creationNotices: true,
  })
  await client.changeAccountSetting('resolutionNotices', false)
  assert.deepEqual(await client.registerPush(push), registration)
  assert.deepEqual(await client.listPushRegistrations(), [registration])
  await client.endPushRegistration(REGISTRATION)
  await client.endAllPushRegistrations()
  assert.deepEqual(
    (await client.getAccountNotices()).map((notice) => [notice.kind, notice.creatorPubkey]),
    [
      ['resolved', null],
      ['created', CREATOR],
    ],
  )
  assert.equal(await client.getVapidPublicKey(), VAPID_KEY)

  assert.deepEqual(requests, [
    'GET /api/v1/account/bookmarks',
    `PUT /api/v1/account/bookmarks/${MARKET}`,
    `DELETE /api/v1/account/bookmarks/${MARKET}`,
    'GET /api/v1/account/follows',
    'GET /api/v1/account/settings',
    'PUT /api/v1/account/settings/resolutionNotices {"enabled":false}',
    `POST /api/v1/account/push-registrations ${JSON.stringify(push)}`,
    'GET /api/v1/account/push-registrations',
    `DELETE /api/v1/account/push-registrations/${REGISTRATION}`,
    'DELETE /api/v1/account/push-registrations',
    'GET /api/v1/account/notices',
    'GET /api/v1/web-push/vapid-public-key',
  ])
})

test('an answer outside the documented bounds or shape is refused', async () => {
  const notice = {
    noticeId: `${MARKET}-resolved`,
    kind: 'resolved',
    conditionId: MARKET,
    occurredAt: '2026-12-14T09:00:00Z',
  }
  const cases: Array<[string, Response, (client: BitcasterEngineClient) => Promise<unknown>]> = [
    [
      'too many bookmarks',
      json({ conditionIds: Array(ACCOUNT_BOOKMARKS_MAX + 1).fill(MARKET) }),
      (c) => c.listAccountBookmarks(),
    ],
    [
      'too many notices',
      json({ notices: Array(ACCOUNT_NOTICES_MAX + 1).fill(notice) }),
      (c) => c.getAccountNotices(),
    ],
    [
      'another notice identity',
      json({ notices: [{ ...notice, noticeId: `${MARKET}-created` }] }),
      (c) => c.getAccountNotices(),
    ],
    [
      'a resolved notice with a creator',
      json({ notices: [{ ...notice, creatorPubkey: CREATOR }] }),
      (c) => c.getAccountNotices(),
    ],
    [
      'a created notice without a creator',
      json({ notices: [{ ...notice, kind: 'created', noticeId: `${MARKET}-created` }] }),
      (c) => c.getAccountNotices(),
    ],
    [
      'a setting that is not a boolean',
      json({
        autoBookmark: 'yes',
        resolutionNotices: true,
        creationNotices: true,
      }),
      (c) => c.getAccountSettings(),
    ],
    ['a short VAPID key', json({ publicKey: 'B'.repeat(86) }), (c) => c.getVapidPublicKey()],
  ]
  for (const [name, response, read] of cases) {
    await assert.rejects(read(engine(response).client), /response is invalid/, name)
  }
})

test('a documented refusal keeps its code and retry time, and a server without a VAPID key gives null', async () => {
  const { client } = engine(
    problem(409, 'account-list-full'),
    problem(409, 'account-stale-change'),
    new Response('{"status":429}', { status: 429, headers: { 'retry-after': '17' } }),
    problem(503, 'web-push-unavailable'),
    problem(503, 'account-notices-unavailable'),
  )

  for (const [run, status, code] of [
    [() => client.changeAccountBookmark(MARKET, true), 409, 'account-list-full'],
    [() => client.changeAccountSetting('autoBookmark', false), 409, 'account-stale-change'],
  ] as const) {
    await assert.rejects(
      run(),
      (error: unknown) =>
        error instanceof EngineClientError && error.status === status && error.code === code,
    )
  }
  await assert.rejects(
    client.listAccountBookmarks(),
    (error: unknown) =>
      error instanceof EngineClientError && error.status === 429 && error.retryAfterSeconds === 17,
  )
  assert.equal(await client.getVapidPublicKey(), null)
  await assert.rejects(
    client.getAccountNotices(),
    (error: unknown) =>
      error instanceof EngineClientError &&
      error.status === 503 &&
      error.code === 'account-notices-unavailable',
  )
})

test('a push registration refusal keeps no response text, so a server echo of the subscription stays out', async () => {
  const endpoint = 'https://fcm.googleapis.com/fcm/send/secret-device'
  const echo = (status: number, code: string, headers: Record<string, string> = {}) =>
    new Response(
      JSON.stringify({ status, code, title: endpoint, detail: `refused ${endpoint}`, endpoint }),
      { status, headers: { 'content-type': 'application/problem+json', ...headers } },
    )
  const { client } = engine(
    echo(409, 'account-stale-change'),
    echo(400, `unknown ${endpoint}`),
    echo(429, 'x', { 'retry-after': '9' }),
  )
  const push = { endpoint, p256dh: 'P'.repeat(87), auth: 'A'.repeat(22) }

  for (const [run, expected] of [
    [() => client.registerPush(push), { status: 409, code: 'account-stale-change' }],
    [() => client.endPushRegistration(REGISTRATION), { status: 400, code: undefined }],
    [
      () => client.endAllPushRegistrations(),
      { status: 429, code: undefined, retryAfterSeconds: 9 },
    ],
  ] as const) {
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof EngineClientError)
      assert.deepEqual(
        { status: error.status, code: error.code, retryAfterSeconds: error.retryAfterSeconds },
        { retryAfterSeconds: undefined, ...expected },
      )
      assert.doesNotMatch(
        `${error.message} ${error.detail} ${error.problemDetail}`,
        /secret-device/,
      )
      return true
    })
  }
})

test('a condition ID has the form that the engine accepts: 1 to 128 hexadecimal characters in either case', async () => {
  const upper = 'AB12'
  const { client } = engine(
    json({ conditionIds: [upper, 'f'.repeat(128)] }),
    json({
      notices: [
        {
          noticeId: `${upper}-resolved`,
          kind: 'resolved',
          conditionId: upper,
          occurredAt: '2026-12-14T09:00:00Z',
        },
      ],
    }),
    json({ conditionIds: ['f'.repeat(129)] }),
  )

  assert.deepEqual(await client.listAccountBookmarks(), [upper, 'f'.repeat(128)])
  assert.deepEqual(
    (await client.getAccountNotices()).map((notice) => notice.conditionId),
    [upper],
  )
  await assert.rejects(client.listAccountBookmarks(), /response is invalid/)
})

test('the account setting names are the three documented names', () => {
  assert.deepEqual(ACCOUNT_SETTING_NAMES, ['autoBookmark', 'resolutionNotices', 'creationNotices'])
  assert.equal(isAccountSettingName('creationNotices'), true)
  assert.equal(isAccountSettingName('bookmarks'), false)
  assert.equal(isAccountSettingName('toString'), false)
})
