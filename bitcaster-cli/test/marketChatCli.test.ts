import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { bootstrapFreshDaemonProfile } from '../../bitcaster-daemon/src/profileBootstrap.ts'
import { updateNativeConfig } from '../../bitcaster-daemon/src/nativeConfig.ts'

const execute = promisify(execFile)
const ENGINE = 'https://engine.example'
const SIGNER_KEY_HEX = '22'.repeat(32)
const SIGNER = getPublicKey(Uint8Array.from(Buffer.from(SIGNER_KEY_HEX, 'hex')))
const CONDITION = 'ab'.repeat(32)
const MESSAGE_ID = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const COMMENT_ID = '8f7a9a9e-8f8f-43d7-9d25-7d79c09bd6a2'
const CLIENT_ID = '0b9c6f0e-3a6f-4e1e-8f43-5e9d3c1b2a10'
const MUTED = 'cd'.repeat(32)
const CHAT = `${ENGINE}/api/v1/markets/${CONDITION}/chat`
const SEND = ['market', 'chat', 'send', CONDITION, 'hello room']
const message = {
  messageId: MESSAGE_ID,
  clientMessageId: CLIENT_ID,
  authorSubject: SIGNER,
  text: 'hello room',
  acceptedAt: '2026-12-05T10:00:00Z',
  operatorBadge: false,
}

interface Reply {
  failure?: 'reject' | 'deadline' | 'json'
  status: number
  body?: { code?: string } & Record<string, unknown>
  headers?: Record<string, string>
}
interface Logged {
  url: string
  method: string
  body: string | null
  authorization: string | null
  /** The deadline of the request abort signal, or null without one. */
  timeoutMs: number | null
}
type Fixture = Awaited<ReturnType<typeof fixture>>

const problem = (status: number, code: string, extra = {}): Reply => ({
  status,
  body: { type: `/errors/${code}`, title: 'Refused', status, code, ...extra },
})

for (const args of [SEND, ['order', 'capacity', '--market', 'cond-YES', '--side', 'Buy']]) {
  test(`${args.slice(0, 2).join(' ')} reports engine failures without private data`, () =>
    withFixture(async (f) => {
      for (const [failure, code] of [
        ['reject', 'engine-unreachable'],
        ['deadline', 'engine-deadline'],
        ['json', 'engine-response-invalid'],
        [undefined, 'engine-response-invalid'],
      ] as const) {
        const result = await f.run(args, { status: 200, failure, body: {} })
        assert.equal(result.code, 1)
        const output = JSON.parse(result.stdout)
        assert.deepEqual(output, { ok: false, code, error: output.error })
        assert.match(output.error, /^.{1,100}$/)
        assert.doesNotMatch(result.stdout + result.stderr, /private-fixture/)
      }
    }))
}

test('invalid public funding data keeps its diagnostic', () =>
  withFixture(async (f) => {
    const result = await f.run(['market', 'funding', CONDITION], {
      status: 200,
      body: { markets: [{}] },
    })
    assert.equal(result.code, 1)
    assert.equal(JSON.parse(result.stdout).error, 'public market funding data is invalid')
  }))

test('chat read prints the room without authentication', () =>
  withFixture(async (f) => {
    const room = { conditionId: CONDITION, messages: [message], pins: [], operatorSubjects: [] }
    const result = await f.run(['market', 'chat', 'read', CONDITION], { status: 200, body: room })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), room)
    // A read keeps the default engine deadline of the CLI.
    assert.deepEqual(await f.requests(), [
      { url: CHAT, method: 'GET', body: null, authorization: null, timeoutMs: 5_000 },
    ])
  }))

test('chat send signs the text with the selected signer and prints the accepted message', () =>
  withFixture(async (f) => {
    const result = await f.run([...SEND, '--client-message-id', CLIENT_ID], {
      status: 200,
      body: message,
    })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), message)
    const [request] = await f.requests()
    assert.deepEqual(JSON.parse(request!.body!), { clientMessageId: CLIENT_ID, text: 'hello room' })
    assertSigned(request!, 'POST', `${CHAT}/messages`)
  }))

test('chat send refusals print the reason with the client message ID to retry, and exit 1', () =>
  withFixture(async (f) => {
    const scoreRequired = problem(402, 'market-chat-score-required', {
      minimumScore: 10,
      balance: 3,
    })
    const cases: [Reply, object, RegExp][] = [
      [scoreRequired, { minimumScore: 10, balance: 3 }, /balance 3 is below .* minimum 10\. Buy 7/],
      [
        { ...problem(429, 'market-chat-rate-limited'), headers: { 'retry-after': '7' } },
        { retryAfterSeconds: 7 },
        /Retry after 7 seconds/,
      ],
      [problem(403, 'market-chat-muted'), {}, /An operator muted the selected signer/],
      [problem(404, 'market-chat-market-not-found'), {}, /No market is registered/],
    ]
    for (const [reply, details, error] of cases) {
      const result = await f.run(SEND, reply)
      assert.equal(result.code, 1, result.stdout)
      const output = JSON.parse(result.stdout)
      const sent = JSON.parse((await f.requests()).at(-1)!.body!).clientMessageId
      assert.match(sent, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      const expected = { ok: false, status: reply.status, code: reply.body!.code, ...details }
      assert.deepEqual(output, { ...expected, error: output.error, clientMessageId: sent })
      assert.match(output.error, error)
    }
    const retried = await f.run([...SEND, '--client-message-id', CLIENT_ID], scoreRequired)
    assert.equal(retried.code, 1)
    assert.match(JSON.parse(retried.stdout).error, new RegExp(`--client-message-id ${CLIENT_ID}`))
  }))

test('chat send refuses text that the contract does not permit before any request', () =>
  withFixture(async (f) => {
    for (const [args, error] of [
      [['x'.repeat(281)], /at most 280 characters/],
      [['   '], /not white space/],
      [['line\nbreak'], /control character/],
      [['hello', '--client-message-id', 'not-a-uuid'], /must be a UUID/],
    ] as const) {
      const result = await f.run(['market', 'chat', 'send', CONDITION, ...args])
      assert.equal(result.code, 3)
      assert.match(result.stderr, error)
    }
    assert.deepEqual(await f.requests(), [])
  }))

test('operator commands sign each documented request with the selected signer and wait 20 s', () =>
  withFixture(async (f) => {
    const mutes = `${ENGINE}/api/v1/market-chat/mutes`
    const ids = { conditionId: CONDITION, messageId: MESSAGE_ID }
    const cases: [string[], string, string, unknown, object][] = [
      [
        ['hide', CONDITION, MESSAGE_ID],
        'POST',
        `${CHAT}/messages/${MESSAGE_ID}/hide`,
        null,
        { action: 'hide', ...ids },
      ],
      [
        ['hide', CONDITION, COMMENT_ID, '--comment'],
        'POST',
        `${ENGINE}/api/v1/markets/${CONDITION}/comments/${COMMENT_ID}/hide`,
        null,
        { action: 'hide-comment', conditionId: CONDITION, commentId: COMMENT_ID },
      ],
      [
        ['pin', CONDITION, MESSAGE_ID],
        'PUT',
        `${CHAT}/pins/${MESSAGE_ID}`,
        null,
        { action: 'pin', ...ids },
      ],
      [
        ['unpin', CONDITION, MESSAGE_ID],
        'DELETE',
        `${CHAT}/pins/${MESSAGE_ID}`,
        null,
        { action: 'unpin', ...ids },
      ],
      [
        ['mute', MUTED],
        'POST',
        mutes,
        { subject: MUTED, muted: true },
        { action: 'mute', subject: MUTED },
      ],
      [
        ['unmute', MUTED],
        'POST',
        mutes,
        { subject: MUTED, muted: false },
        { action: 'unmute', subject: MUTED },
      ],
    ]
    for (const [args, method, url, body, result] of cases) {
      const run = await f.run(['market', 'chat', ...args], { status: 204 })
      assert.equal(run.code, 0, run.stderr)
      assert.deepEqual(JSON.parse(run.stdout), { ok: true, result })
      const request = (await f.requests()).at(-1)!
      assert.deepEqual(request.body === null ? null : JSON.parse(request.body), body)
      assertSigned(request, method, url)
      // A comment hide answers after the engine view wait (up to 10 s) and the live notice (up to 5 s).
      assert.equal(request.timeoutMs, 20_000, args.join(' '))
    }
  }))

test('operator refusals print the reason and exit 1', () =>
  withFixture(async (f) => {
    const hide = ['hide', CONDITION, MESSAGE_ID]
    const pin = ['pin', CONDITION, MESSAGE_ID]
    const cases: [string[], Reply, RegExp][] = [
      [
        hide,
        { status: 500, body: { code: 'failed' } },
        /engine returned HTTP 500: {"code":"failed"}/,
      ],
      [
        hide,
        { status: 500, body: { detail: 'https://engine.example/?key=private' } },
        /engine\.example\/"}/,
      ],
      [hide, { status: 500, body: { token: 'private' } }, /^Command failed\.$/],
      [hide, problem(403, 'market-chat-operator-required'), /not an operator subject/],
      [pin, problem(404, 'market-chat-message-not-found'), /The room has no such message/],
      [
        ['unmute', MUTED],
        problem(409, 'market-chat-stale-mutation'),
        /stale.*Nothing changed.*in a later second/,
      ],
      [pin, problem(409, 'market-chat-pin-limit'), /8 pins/],
      [
        [...hide, '--comment'],
        problem(503, 'market-comments-unavailable'),
        /rebuilding.*Retry later/,
      ],
      [['mute', MUTED], { status: 401 }, /NIP-98 authentication/],
    ]
    for (const [args, reply, error] of cases) {
      const result = await f.run(['market', 'chat', ...args], reply)
      assert.equal(result.code, 1, result.stdout)
      const output = JSON.parse(result.stdout)
      assert.deepEqual(
        [output.ok, output.status, output.code],
        [false, reply.status, reply.body?.code ?? 'cli-error'],
      )
      assert.match(output.error, error)
    }
  }))

test('a disconnected signer signs no chat request', () =>
  withFixture(async (f) => {
    const { revision } = JSON.parse((await f.run(['signer', 'show'])).stdout)
    const disconnect = await f.run(['signer', 'disconnect', '--expected-revision', `${revision}`])
    assert.equal(disconnect.code, 0, disconnect.stderr)
    const result = await f.run(['market', 'chat', 'hide', CONDITION, MESSAGE_ID], { status: 204 })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /Signer is disconnected/)
    assert.deepEqual(await f.requests(), [])
  }))

test('market comments --sort top reads Top comments', () =>
  withFixture(async (f) => {
    const response = { conditionId: CONDITION, comments: [] }
    const args = ['market', 'comments', CONDITION, '--sort']
    const result = await f.run([...args, 'top'], { status: 200, body: response })
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), response)
    assert.deepEqual(
      (await f.requests()).map((request) => request.url),
      [`${ENGINE}/api/v1/markets/${CONDITION}/comments?sort=top`],
    )
    assert.equal((await f.run([...args, 'best'])).code, 2)
  }))

function assertSigned(request: Logged, method: string, url: string): void {
  assert.deepEqual([request.method, request.url], [method, url])
  assert.match(request.authorization ?? '', /^Nostr [A-Za-z0-9+/=]+$/)
  const json = Buffer.from(request.authorization!.slice('Nostr '.length), 'base64')
  const event = JSON.parse(json.toString('utf8')) as Event
  assert.equal(verifyEvent(event), true)
  assert.deepEqual([event.kind, event.pubkey], [27235, SIGNER])
  const tag = (name: string) => event.tags.find((entry) => entry[0] === name)?.[1]
  // The engine requires a payload tag on every POST and PUT, also without a body.
  const payload =
    method === 'POST' || method === 'PUT'
      ? createHash('sha256')
          .update(request.body ?? '')
          .digest('hex')
      : undefined
  assert.deepEqual([tag('u'), tag('method'), tag('payload')], [url, method, payload])
}

async function withFixture(check: (f: Fixture) => Promise<void>): Promise<void> {
  const f = await fixture()
  try {
    await check(f)
  } finally {
    await f.close()
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-chat-cli-'))
  const directory = join(root, 'profile')
  const logPath = join(root, 'requests.jsonl')
  await writeFile(logPath, '')
  await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: ENGINE,
    mintUrl: 'https://mint.example',
    walletSeedHex: '11'.repeat(64),
    nostrSecretKeyHex: SIGNER_KEY_HEX,
    nativeOracleNonceSeedHex: '33'.repeat(32),
  })
  const trusted = { trustedEngineUrls: [ENGINE] }
  updateNativeConfig((current) => ({ ...current, cli: trusted }), { directory })
  return {
    async run(args: string[], reply?: Reply) {
      const env = { ...process.env, NODE_NO_WARNINGS: '1', BITCASTER_TEST_CHAT_LOG: logPath }
      delete env.BITCASTER_TEST_CHAT_REPLY
      if (reply !== undefined) env.BITCASTER_TEST_CHAT_REPLY = JSON.stringify(reply)
      const preload = join(import.meta.dirname, 'marketChatCliPreload.mjs')
      const main = join(import.meta.dirname, '../src/main.ts')
      try {
        const { stdout, stderr } = await execute(
          process.execPath,
          [
            '--experimental-strip-types',
            '--import',
            preload,
            main,
            '--datadir',
            directory,
            ...args,
          ],
          { env, timeout: 10_000, maxBuffer: 128 * 1_024 },
        )
        return { code: 0, stdout, stderr }
      } catch (error) {
        const failure = error as { code?: unknown; stdout?: string; stderr?: string }
        if (typeof failure.code !== 'number') throw error
        return { code: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
      }
    },
    async requests(): Promise<Logged[]> {
      const lines = (await readFile(logPath, 'utf8')).split('\n').filter(Boolean)
      return lines.map((line) => JSON.parse(line) as Logged)
    },
    close: () => rm(root, { recursive: true, force: true }),
  }
}
