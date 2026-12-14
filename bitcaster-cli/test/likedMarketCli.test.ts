import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { bootstrapFreshDaemonProfile } from '../../bitcaster-daemon/src/profileBootstrap.ts'
import { updateNativeConfig } from '../../bitcaster-daemon/src/nativeConfig.ts'

// ADR-059 decision 1: the CLI reads and changes the engine bookmarks of the selected signer.

const execute = promisify(execFile)
const ENGINE = 'https://engine.example'
const A = 'ab'.repeat(32)
const B = 'cd'.repeat(32)
const SETTINGS = {
  autoBookmark: true,
  showMarketTitles: true,
  resolutionNotices: true,
  creationNotices: true,
}
const BOOKMARKS = '/api/v1/account/bookmarks'

test('like and unlike send signed engine changes; liked reads the engine list with metadata', () =>
  withFixture({ bookmarks: [B] }, async (f) => {
    assert.deepEqual(JSON.parse((await f.run(['market', 'like', A])).stdout), {
      ok: true,
      result: { conditionId: A, liked: true },
    })
    const listed = JSON.parse((await f.run(['market', 'liked'])).stdout)
    assert.deepEqual(listed.conditionIds, [A, B])
    assert.deepEqual(
      listed.markets.map((market: { conditionId: string }) => market.conditionId),
      [A, B],
    )
    assert.equal(listed.metadataStatus, 'available')
    await f.run(['market', 'unlike', A])
    assert.deepEqual((await f.state()).bookmarks, [B])
    assert.deepEqual(
      (await f.requests()).filter(({ path }) => path.startsWith(BOOKMARKS)),
      [
        { method: 'PUT', path: `${BOOKMARKS}/${A}`, signed: true },
        { method: 'GET', path: BOOKMARKS, signed: true },
        { method: 'DELETE', path: `${BOOKMARKS}/${A}`, signed: true },
      ],
    )
  }))

test('liked reads 205 bookmarks in one-page batches and reports unresolved or failed metadata', () => {
  const ids = Array.from({ length: 205 }, (_, index) => index.toString(16).padStart(64, '0'))
  return withFixture({ bookmarks: ids, unresolved: ids[204] }, async (f) => {
    const list = JSON.parse((await f.run(['market', 'liked'])).stdout)
    assert.deepEqual(list.conditionIds, ids)
    assert.equal(list.markets.length, 204)
    const queries = (await f.requests()).filter(({ ids }) => ids !== undefined)
    assert.deepEqual(
      queries.map(({ ids }) => ids!.length),
      [50, 50, 50, 50, 5],
    )
    await f.setState({ catalogueDown: true })
    const failed = JSON.parse((await f.run(['market', 'liked'])).stdout)
    assert.deepEqual(failed.conditionIds, ids)
    assert.deepEqual(failed.markets, [])
    assert.equal(failed.metadataStatus, 'unavailable')
  })
})

test('a refused change, an invalid ID, the retired --local option and a disconnected signer fail plainly', () =>
  withFixture({ bookmarks: [], full: true }, async (f) => {
    const full = await f.run(['market', 'like', A])
    assert.equal(full.code, 1)
    assert.match(JSON.parse(full.stdout).error, /HTTP 409/)
    const invalid = await f.run(['market', 'like', 'not-hex'])
    assert.equal(invalid.code, 3)
    assert.match(invalid.stderr, /hexadecimal/)
    const local = await f.run(['market', 'liked', '--local'])
    assert.equal(local.code, 2)
    assert.match(local.stdout + local.stderr, /unknown option '--local'/)
    assert.equal((await f.requests()).length, 1)
    const { revision } = JSON.parse((await f.run(['signer', 'show'])).stdout)
    await f.run(['signer', 'disconnect', '--expected-revision', `${revision}`])
    const disconnected = await f.run(['market', 'liked'])
    assert.equal(disconnected.code, 1)
    assert.match(disconnected.stderr, /before a signed engine request/)
    assert.equal((await f.requests()).length, 1)
  }))

test('account settings prints the four settings; set changes one with a signed request', () =>
  withFixture({ bookmarks: [] }, async (f) => {
    assert.deepEqual(JSON.parse((await f.run(['account', 'settings'])).stdout), SETTINGS)
    assert.deepEqual(
      JSON.parse((await f.run(['account', 'settings', 'set', 'autoBookmark', 'off'])).stdout),
      { ok: true, result: { name: 'autoBookmark', enabled: false } },
    )
    assert.deepEqual((await f.state()).settings, { ...SETTINGS, autoBookmark: false })
    assert.deepEqual((await f.requests()).at(-1), {
      method: 'PUT',
      path: '/api/v1/account/settings/autoBookmark',
      signed: true,
      body: { enabled: false },
    })
    for (const args of [
      ['autoBookmark', 'off', 'extra'],
      ['autoBookmark', 'yes'],
      ['bookmarks', 'on'],
    ]) {
      const refused = await f.run(['account', 'settings', 'set', ...args])
      assert.ok(refused.code === 2 || refused.code === 3, refused.stderr)
    }
    assert.equal((await f.run(['account', 'settings', 'sett', 'autoBookmark', 'on'])).code, 2)
    assert.equal((await f.requests()).length, 2)
  }))

interface Logged {
  method: string
  path: string
  signed: boolean
  ids?: string[]
  body?: unknown
}

async function withFixture(
  state: Record<string, unknown>,
  check: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
): Promise<void> {
  const f = await fixture(state)
  try {
    await check(f)
  } finally {
    await f.close()
  }
}

async function fixture(initial: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-liked-cli-'))
  const directory = join(root, 'profile')
  const logPath = join(root, 'requests.jsonl')
  const statePath = join(root, 'state.json')
  await writeFile(logPath, '')
  await writeFile(statePath, JSON.stringify({ settings: SETTINGS, ...initial }))
  await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: ENGINE,
    mintUrl: 'https://mint.example',
    walletSeedHex: '11'.repeat(64),
    nostrSecretKeyHex: '22'.repeat(32),
    nativeOracleNonceSeedHex: '33'.repeat(32),
  })
  updateNativeConfig((current) => ({ ...current, cli: { trustedEngineUrls: [ENGINE] } }), {
    directory,
  })
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'))
  return {
    state,
    setState: async (change: Record<string, unknown>) =>
      writeFile(statePath, JSON.stringify({ ...(await state()), ...change })),
    async run(args: string[]) {
      const env = {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        BITCASTER_TEST_ACCOUNT_LOG: logPath,
        BITCASTER_TEST_ACCOUNT_STATE: statePath,
      }
      try {
        const { stdout, stderr } = await execute(
          process.execPath,
          [
            '--experimental-strip-types',
            '--import',
            join(import.meta.dirname, 'likedMarketCliPreload.mjs'),
            join(import.meta.dirname, '../src/main.ts'),
            '--datadir',
            directory,
            ...args,
          ],
          { env, timeout: 10_000, maxBuffer: 256 * 1_024 },
        )
        return { code: 0, stdout, stderr }
      } catch (error) {
        const failure = error as { code?: unknown; stdout?: string; stderr?: string }
        if (typeof failure.code !== 'number') throw error
        return { code: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
      }
    },
    async requests(): Promise<Logged[]> {
      return (await readFile(logPath, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Logged)
    },
    close: () => rm(root, { recursive: true, force: true }),
  }
}
