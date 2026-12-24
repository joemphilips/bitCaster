import { schnorr } from '@noble/curves/secp256k1.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { inspect } from 'node:util'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  PasskeySnapshotFormatError,
  derivePasskeySnapshotKeys,
  sealPasskeySnapshot,
} from '../src/passkeyVault.ts'
import { PasskeySnapshotStore, type PasskeyStoreOptions } from '../src/passkeyVaultStore.ts'
import { RECOVERY_INDEX_REALMS, RecoveryIndexEngineError } from '../src/recoveryIndexEngine.ts'
import { RecoveryIndexFakeEngine, problem } from './support/recoveryIndexFakeEngine.ts'

const REALM = RECOVERY_INDEX_REALMS.local
const NOW_SECONDS = 1_800_000_000
const PRF_OUTPUT = hexToBytes('a1'.repeat(32))
const OTHER_SECRET = hexToBytes('c3'.repeat(32))
const NSEC = hexToBytes('11'.repeat(32))
const ENTROPY = hexToBytes('22'.repeat(16))
const WRITE_INTERVAL = 'recovery-index-write-interval'

function setup(fetchImpl?: (engine: RecoveryIndexFakeEngine) => typeof fetch) {
  const engine = new RecoveryIndexFakeEngine(REALM)
  engine.nowSeconds = NOW_SECONDS
  const options: PasskeyStoreOptions = {
    engineBaseUrl: engine.baseUrl,
    fetchImpl: fetchImpl?.(engine) ?? engine.fetch,
    nowMs: () => NOW_SECONDS * 1000,
  }
  return {
    engine,
    snapshot: (extra: Partial<PasskeyStoreOptions> = {}, keys = SNAPSHOT_KEYS) =>
      new PasskeySnapshotStore({ ...options, ...extra, keys }),
  }
}

function losingWriteReplies(...lost: number[]) {
  return (engine: RecoveryIndexFakeEngine): typeof fetch => {
    let writes = 0
    return async (input, init) => {
      const response = await engine.fetch(input, init)
      if (init?.method === 'PUT' && lost.includes(++writes)) throw new TypeError('fetch failed')
      return response
    }
  }
}

/** Answer the next writes with these responses, in order, in place of the engine. Reads go on. */
function answerWrites(engine: RecoveryIndexFakeEngine, ...responses: Array<() => Response>): void {
  engine.onRequest = ({ method }) => {
    const next = method === 'PUT' ? responses.shift() : undefined
    if (next !== undefined) engine.interruptions.push(next)
  }
}

function writeIntervalRefusal(retryAfter: string | null = '3', limitCode = WRITE_INTERVAL) {
  return () =>
    problem(429, limitCode, { limitCode }, retryAfter === null ? {} : { 'Retry-After': retryAfter })
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    const shown = `${String(error)}\n${(error as Error).stack ?? ''}\n${inspect(error)}`
    for (const secret of SECRETS) assert.ok(!shown.includes(secret), 'the error holds no secret')
    return error
  }
  throw new Error('the call was expected to fail')
}

function isEngineError(error: unknown, kind: RecoveryIndexEngineError['kind']): boolean {
  return error instanceof RecoveryIndexEngineError && error.kind === kind
}

function formatReason(error: unknown): string | null {
  return error instanceof PasskeySnapshotFormatError ? error.reason : null
}

const SNAPSHOT_KEYS = derivePasskeySnapshotKeys(PRF_OUTPUT, REALM)
const SNAPSHOT = {
  nostrPublicKey: bytesToHex(schnorr.getPublicKey(NSEC)),
  recoveryEntropy: ENTROPY,
  nostrSecretKey: NSEC,
  createdAtSeconds: NOW_SECONDS,
}
const SECRETS = [
  NSEC,
  ENTROPY,
  PRF_OUTPUT,
  SNAPSHOT_KEYS.encryptionKey,
  SNAPSHOT_KEYS.locatorSecretKey,
].map(bytesToHex)
const VERIFIED = { status: 'verified', version: 1 }

test('one signed snapshot per locator, immutable even across retries and removal', async () => {
  const { engine, snapshot } = setup()
  const store = snapshot()
  assert.deepEqual(await store.save(SNAPSHOT), VERIFIED)
  assert.deepEqual(
    engine.requests.map((r) => r.method),
    ['GET', 'PUT', 'GET'],
  )
  assert.deepEqual(await store.read(), { status: 'found', version: 1, content: SNAPSHOT })
  assert.deepEqual(await snapshot().save(SNAPSHOT), VERIFIED)
  for (const changed of [
    { nostrSecretKey: null },
    {
      nostrSecretKey: OTHER_SECRET,
      nostrPublicKey: bytesToHex(schnorr.getPublicKey(OTHER_SECRET)),
    },
    { recoveryEntropy: NSEC },
    { createdAtSeconds: NOW_SECONDS + 1 },
  ]) {
    assert.deepEqual(await store.save({ ...SNAPSHOT, ...changed }), {
      status: 'conflict',
      currentVersion: 1,
    })
  }
  assert.equal(engine.count('PUT'), 1)
  assert.deepEqual(await store.remove(), { status: 'deleted', version: 2 })
  const tombstone = { status: 'absent', version: 2 }
  assert.deepEqual(await snapshot().save(SNAPSHOT), tombstone)
  assert.deepEqual(await store.remove(), tombstone)
  assert.equal(engine.count('PUT'), 1)
  assert.equal(engine.count('DELETE'), 1)
  for (const { headers, method } of engine.requests) {
    assert.equal(headers['x-recovery-index-key'], SNAPSHOT_KEYS.locatorPublicKey)
    if (method === 'PUT') assert.equal(headers['x-recovery-index-expected-version'], '0')
  }
})

test('removing one passkey leaves a second snapshot of the same secrets intact', async () => {
  const { engine, snapshot } = setup()
  const second = snapshot({}, derivePasskeySnapshotKeys(OTHER_SECRET, REALM))
  assert.deepEqual(await snapshot().save(SNAPSHOT), VERIFIED)
  assert.deepEqual(await second.save(SNAPSHOT), VERIFIED)
  assert.equal(engine.rows.size, 2)
  assert.equal((await snapshot().remove()).status, 'deleted')
  assert.deepEqual(await second.readBack(SNAPSHOT), VERIFIED)
})

test('snapshot CAS never rebases a write or delete onto a competing version', async () => {
  const { engine, snapshot } = setup()
  const store = snapshot()
  engine.onRequest = ({ method }) => {
    if (method === 'GET') return
    const version = method === 'PUT' ? 1 : 2
    engine.rows.set(SNAPSHOT_KEYS.locatorPublicKey, {
      version,
      document: sealPasskeySnapshot({
        keys: SNAPSHOT_KEYS,
        content: { ...SNAPSHOT, nostrSecretKey: null },
        writtenVersion: version,
      }),
    })
  }
  assert.deepEqual(await store.save(SNAPSHOT), { status: 'conflict', currentVersion: 1 })
  assert.deepEqual(await store.remove(), { status: 'conflict', currentVersion: 2 })
  assert.equal(engine.count('PUT'), 1)
  assert.equal(engine.count('DELETE'), 1)
})

test('a lost snapshot write reply triggers authenticated read-back before any retry', async () => {
  const { engine, snapshot } = setup(losingWriteReplies(1))
  assert.deepEqual(await snapshot().save(SNAPSHOT), VERIFIED)
  assert.deepEqual(
    engine.requests.map((r) => r.method),
    ['GET', 'PUT', 'GET'],
  )
  assert.deepEqual(await snapshot().readBack(SNAPSHOT), VERIFIED)
  assert.equal(engine.count('PUT'), 1)
})

test('a lost PUT with no stored document stays unverified until an explicit retry', async () => {
  const { engine, snapshot } = setup()
  answerWrites(engine, () => {
    throw new TypeError('fetch failed')
  })
  assert.deepEqual(await snapshot().save(SNAPSHOT), { status: 'absent', version: 0 })
  assert.equal(engine.count('PUT'), 1)
  assert.deepEqual(await snapshot().save(SNAPSHOT), VERIFIED)
  assert.deepEqual(
    engine.requests.map(({ method }) => method),
    ['GET', 'PUT', 'GET', 'GET', 'PUT', 'GET'],
  )
})

test('an interrupted read-back can resume without rewriting the snapshot', async () => {
  const { engine, snapshot } = setup(losingWriteReplies(1))
  engine.onRequest = ({ method }) => {
    if (method === 'GET' && engine.count('PUT') === 1)
      engine.interruptions.push(() => {
        throw new TypeError()
      })
  }
  assert.ok(isEngineError(await rejection(snapshot().save(SNAPSHOT)), 'network'))
  engine.onRequest = null
  assert.deepEqual(await snapshot().save(SNAPSHOT), VERIFIED)
  assert.equal(engine.count('PUT'), 1)
})

test('a wrong version or damaged snapshot is never verified, overwritten or deleted', async () => {
  const { engine, snapshot } = setup()
  const store = snapshot()
  engine.onRequest = ({ method }) => {
    if (method === 'GET' && engine.count('PUT') === 1)
      engine.rows.get(SNAPSHOT_KEYS.locatorPublicKey)!.version = 2
  }
  assert.equal(formatReason(await rejection(store.save(SNAPSHOT))), 'stored-version')
  const row = engine.rows.get(SNAPSHOT_KEYS.locatorPublicKey)!
  row.document![21] ^= 1
  assert.equal(formatReason(await rejection(store.save(SNAPSHOT))), 'authentication')
  assert.equal(formatReason(await rejection(store.remove())), 'authentication')
  assert.equal(engine.count('PUT'), 1)
  assert.equal(engine.count('DELETE'), 0)
})

test('snapshot interval retry waits once and uses identical bytes', async () => {
  const { engine, snapshot } = setup()
  const waits: number[] = []
  const store = snapshot({
    sleep: async (ms) => {
      waits.push(ms)
    },
  })
  answerWrites(engine, writeIntervalRefusal(), writeIntervalRefusal())
  assert.ok(isEngineError(await rejection(store.save(SNAPSHOT)), 'limited'))
  assert.deepEqual(waits, [3000])
  const puts = engine.requests.filter((r) => r.method === 'PUT')
  assert.equal(puts.length, 2)
  assert.deepEqual(puts[0]!.body, puts[1]!.body)
  assert.deepEqual(await store.save(SNAPSHOT), VERIFIED)
  assert.notDeepEqual(engine.rows.get(SNAPSHOT_KEYS.locatorPublicKey)!.document, puts[0]!.body)
})
