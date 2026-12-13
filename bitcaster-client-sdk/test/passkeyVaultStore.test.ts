import assert from 'node:assert/strict'
import test from 'node:test'
import { inspect } from 'node:util'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  PASSKEY_WRAP_DOCUMENT_BYTES,
  PasskeyVaultFormatError,
  derivePasskeySnapshotKeys,
  sealPasskeySnapshot,
  derivePasskeyVaultKeys,
  derivePasskeyWrapKeys,
  sealPasskeyVault,
  sealPasskeyWrap,
  type PasskeyVaultContent,
  type PasskeyVaultEntry,
} from '../src/passkeyVault.ts'
import {
  PASSKEY_STORE_RETRY_AFTER_MAX_MS,
  PasskeySnapshotStore,
  PasskeyVaultStore,
  PasskeyWrapStore,
  type PasskeyStoreOptions,
  type PasskeyVaultChange,
  type PasskeyVaultState,
} from '../src/passkeyVaultStore.ts'
import { RECOVERY_INDEX_REALMS, RecoveryIndexEngineError } from '../src/recoveryIndexEngine.ts'
import { RecoveryIndexFakeEngine, problem } from './support/recoveryIndexFakeEngine.ts'

const REALM = RECOVERY_INDEX_REALMS.local
const NOW_SECONDS = 1_800_000_000
const PRF_OUTPUT = hexToBytes('a1'.repeat(32))
const WRAP_KEYS = derivePasskeyWrapKeys(PRF_OUTPUT, REALM)
const VAULT_KEY = hexToBytes('b2'.repeat(32))
const OTHER_VAULT_KEY = hexToBytes('c3'.repeat(32))
const VAULT_KEYS = derivePasskeyVaultKeys(VAULT_KEY, REALM)
const NSEC = hexToBytes('11'.repeat(32))
const ENTROPY = hexToBytes('22'.repeat(16))
const FIRST: PasskeyVaultEntry = {
  credentialId: Uint8Array.of(1, 2, 3),
  label: 'bitCaster first',
  day: 20_800,
  backupEligible: true,
}
const SECOND: PasskeyVaultEntry = {
  credentialId: Uint8Array.of(4, 5),
  label: 'bitCaster second',
  day: 20_801,
  backupEligible: false,
}
const CONTENT: PasskeyVaultContent = {
  nostrSecretKey: NSEC,
  recoveryEntropy: null,
  writtenAtSeconds: NOW_SECONDS,
  passkeys: [FIRST],
}
const SECRETS = [
  PRF_OUTPUT,
  WRAP_KEYS.wrappingKey,
  WRAP_KEYS.locatorSecretKey,
  VAULT_KEY,
  OTHER_VAULT_KEY,
  VAULT_KEYS.encryptionKey,
  VAULT_KEYS.locatorSecretKey,
  NSEC,
  ENTROPY,
].map(bytesToHex)
const WRITE_INTERVAL = 'recovery-index-write-interval'

/** The first write of a new vault, which a repeat finds done. */
const createVault: PasskeyVaultChange = (current) => (current === null ? CONTENT : null)
/** Add the second passkey once. A repeat finds it listed and writes nothing. */
const addSecond: PasskeyVaultChange = (current) =>
  current === null
    ? CONTENT
    : current.passkeys.some((entry) => entry.label === SECOND.label)
      ? null
      : { ...current, passkeys: [...current.passkeys, SECOND] }
/** A new write time: a change that always writes. */
const rewrite: PasskeyVaultChange = (current) => ({
  ...(current ?? CONTENT),
  writtenAtSeconds: NOW_SECONDS + 60,
})
/** Add the recovery entropy once. */
const addEntropy: PasskeyVaultChange = (current) =>
  current === null || current.recoveryEntropy !== null
    ? null
    : { ...current, recoveryEntropy: ENTROPY }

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
    wrap: (extra: Partial<PasskeyStoreOptions> = {}) =>
      new PasskeyWrapStore({ ...options, ...extra, keys: WRAP_KEYS }),
    vault: (vault: PasskeyVaultState, extra: Partial<PasskeyStoreOptions> = {}) =>
      new PasskeyVaultStore({ ...options, ...extra, keys: VAULT_KEYS, vault }),
  }
}

function storeVault(
  engine: RecoveryIndexFakeEngine,
  version: number,
  content: PasskeyVaultContent = CONTENT,
): void {
  engine.rows.set(VAULT_KEYS.locatorPublicKey, {
    version,
    document: sealPasskeyVault({ keys: VAULT_KEYS, content, writtenVersion: version }),
  })
}

/** Small values of a vault content, so that a failed comparison prints no large binary. */
function summary(content: PasskeyVaultContent) {
  return {
    nsec: content.nostrSecretKey === null ? null : bytesToHex(content.nostrSecretKey),
    entropy: content.recoveryEntropy === null ? null : bytesToHex(content.recoveryEntropy),
    written: content.writtenAtSeconds,
    passkeys: content.passkeys.map(({ label, backupEligible }) => ({ label, backupEligible })),
  }
}

/** A fetch that loses the reply of the listed writes (1 is the first) after the engine applied them. */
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

/** A wait that the test ends. `started` resolves when the store starts to wait. */
function controlledSleep() {
  const waits: number[] = []
  let started!: () => void
  let end!: () => void
  const startedPromise = new Promise<void>((resolve) => (started = resolve))
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      waits.push(ms)
      end = resolve
      started()
    })
  return { waits, sleep, started: startedPromise, end: () => end() }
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
  return error instanceof PasskeyVaultFormatError ? error.reason : null
}

test('the wrap store creates, keeps, rewrites, and deletes the wrap of one passkey', async () => {
  const { engine, wrap } = setup()
  const store = wrap()

  assert.deepEqual(await store.read(), { status: 'absent', version: 0 })
  assert.deepEqual(await store.put(VAULT_KEY), { status: 'written', version: 1 })
  const first = await store.read()
  assert.ok(first.status === 'found' && first.version === 1)
  assert.equal(bytesToHex(first.vaultKey), bytesToHex(VAULT_KEY))

  // A wrap that holds the vault key already is not written again.
  assert.deepEqual(await store.put(VAULT_KEY), { status: 'unchanged', version: 1 })
  assert.equal(engine.count('PUT'), 1)
  // A wrap that holds another vault key is rewritten at the version that the store read.
  assert.deepEqual(await store.put(OTHER_VAULT_KEY), { status: 'written', version: 2 })
  assert.deepEqual(await store.remove(1), { status: 'conflict', currentVersion: 2 })
  assert.deepEqual(await store.remove(2), { status: 'deleted', version: 3 })
  assert.deepEqual(await store.read(), { status: 'absent', version: 3 })
  // Only a vault is never written again on its tombstone.
  assert.deepEqual(await store.put(VAULT_KEY), { status: 'written', version: 4 })

  assert.deepEqual([...engine.rows.keys()], [WRAP_KEYS.locatorPublicKey])
  for (const request of engine.requests) {
    assert.equal(request.headers['x-recovery-index-key'], WRAP_KEYS.locatorPublicKey)
  }
  const puts = engine.requests.filter(({ method }) => method === 'PUT')
  assert.ok(puts.every(({ body }) => body.length === PASSKEY_WRAP_DOCUMENT_BYTES))
})

test('the vault store creates a new vault and rewrites it at the version that it read', async () => {
  const { engine, vault } = setup()
  const store = vault('new')

  const created = await store.update(createVault)
  assert.ok(created.status === 'written' && created.version === 1)
  assert.deepEqual(summary(created.content), summary(CONTENT))
  const grown = await store.update(addSecond)
  assert.ok(grown.status === 'written' && grown.version === 2)
  const unchanged = await store.update(addSecond)
  assert.ok(unchanged.status === 'unchanged' && unchanged.version === 2)
  assert.equal(engine.count('PUT'), 2)

  const read = await vault('written').read()
  assert.ok(read.status === 'found' && read.version === 2)
  assert.deepEqual(summary(read.content).passkeys, [
    { label: FIRST.label, backupEligible: true },
    { label: SECOND.label, backupEligible: false },
  ])
  assert.deepEqual([...engine.rows.keys()], [VAULT_KEYS.locatorPublicKey])
})

test('the vault store never writes a vault on a tombstone or on an absent row after its first write', async () => {
  const changes: Array<PasskeyVaultContent | null> = []
  const recorded: PasskeyVaultChange = (current) => {
    changes.push(current)
    return addSecond(current)
  }

  // A vault key that wrote before finds no row: the engine lost the vault.
  const lost = setup()
  assert.deepEqual(await lost.vault('written').update(recorded), { status: 'absent', version: 0 })

  // A tombstone refuses the write of a new and of a written vault key.
  for (const state of ['new', 'written'] as const) {
    const deleted = setup()
    deleted.engine.rows.set(VAULT_KEYS.locatorPublicKey, { version: 2, document: null })
    assert.deepEqual(await deleted.vault(state).update(recorded), {
      status: 'absent',
      version: 2,
    })
    assert.equal(deleted.engine.count('PUT'), 0)
  }

  // A new vault key writes once. Then it is a written vault key for this store.
  const rolledBack = setup()
  const store = rolledBack.vault('new')
  assert.equal((await store.update(createVault)).status, 'written')
  rolledBack.engine.rows.clear()
  assert.deepEqual(await store.update(recorded), { status: 'absent', version: 0 })
  // A new vault key that finds a vault reads it as written, too.
  storeVault(rolledBack.engine, 1)
  const found = rolledBack.vault('new')
  assert.equal((await found.read()).status, 'found')
  rolledBack.engine.rows.clear()
  assert.deepEqual(await found.update(recorded), { status: 'absent', version: 0 })

  // A delete between the read and the write: the read after the 409 finds the tombstone.
  const raced = setup()
  storeVault(raced.engine, 1)
  raced.engine.onRequest = ({ method }) => {
    if (method !== 'PUT') return
    raced.engine.rows.set(VAULT_KEYS.locatorPublicKey, { version: 2, document: null })
  }
  assert.deepEqual(await raced.vault('written').update(addSecond), { status: 'absent', version: 2 })
  assert.equal(raced.engine.count('PUT'), 1)

  assert.equal(lost.engine.count('PUT') + rolledBack.engine.count('PUT'), 1)
  assert.deepEqual(changes, [], 'the store asks for no change before a refused write')
})

test('after a conflict the stores read once more, and a second conflict is a conflict', async () => {
  const { engine, vault, wrap } = setup()
  storeVault(engine, 1)
  // Another device adds the second passkey before the first write of this store.
  let raced = false
  engine.onRequest = ({ method }) => {
    if (method !== 'PUT' || raced) return
    raced = true
    storeVault(engine, 2, { ...CONTENT, passkeys: [FIRST, SECOND] })
  }
  const seen: number[] = []
  const merged = await vault('written').update((current) => {
    seen.push(current?.passkeys.length ?? 0)
    return addEntropy(current)
  })
  assert.ok(merged.status === 'written' && merged.version === 3)
  assert.deepEqual(seen, [1, 2])
  assert.deepEqual(summary(merged.content), {
    ...summary(CONTENT),
    entropy: bytesToHex(ENTROPY),
    passkeys: [
      { label: FIRST.label, backupEligible: true },
      { label: SECOND.label, backupEligible: false },
    ],
  })

  // Each write meets a newer document.
  engine.onRequest = ({ method }) => {
    if (method !== 'PUT') return
    const row = engine.rows.get(VAULT_KEYS.locatorPublicKey)!
    storeVault(engine, row.version + 1)
  }
  const puts = engine.count('PUT')
  assert.deepEqual(await vault('written').update(rewrite), {
    status: 'conflict',
    currentVersion: 5,
  })
  assert.equal(engine.count('PUT') - puts, 2)

  engine.onRequest = ({ method }) => {
    if (method !== 'PUT') return
    const row = engine.rows.get(WRAP_KEYS.locatorPublicKey) ?? { version: 0 }
    engine.rows.set(WRAP_KEYS.locatorPublicKey, {
      version: row.version + 1,
      document: sealPasskeyWrap({
        keys: WRAP_KEYS,
        vaultKey: OTHER_VAULT_KEY,
        writtenVersion: row.version + 1,
      }),
    })
  }
  assert.deepEqual(await wrap().put(VAULT_KEY), { status: 'conflict', currentVersion: 2 })
})

test('a new vault that another tab created first is read, merged, and then written', async () => {
  const { engine, vault } = setup()
  // Another tab of this device writes the same new vault key first.
  engine.onRequest = ({ method }) => {
    if (method !== 'PUT' || engine.rows.has(VAULT_KEYS.locatorPublicKey)) return
    storeVault(engine, 1, { ...CONTENT, recoveryEntropy: ENTROPY })
  }
  const seen: Array<number | null> = []
  const store = vault('new')
  const merged = await store.update((current) => {
    seen.push(current === null ? null : current.passkeys.length)
    return addSecond(current)
  })
  assert.ok(merged.status === 'written' && merged.version === 2)
  assert.deepEqual(seen, [null, 1])
  assert.deepEqual(summary(merged.content), {
    ...summary(CONTENT),
    entropy: bytesToHex(ENTROPY),
    passkeys: [
      { label: FIRST.label, backupEligible: true },
      { label: SECOND.label, backupEligible: false },
    ],
  })

  // The store read a vault, so its key is written now: a lost row is not created again.
  engine.onRequest = null
  engine.rows.clear()
  assert.deepEqual(await store.update(addSecond), { status: 'absent', version: 0 })
  assert.equal(engine.count('PUT'), 2)

  // The other tab wrote the same change, so this store writes nothing: only its read marks the key written.
  const other = setup()
  other.engine.onRequest = ({ method }) => {
    if (method !== 'PUT' || other.engine.rows.has(VAULT_KEYS.locatorPublicKey)) return
    storeVault(other.engine, 1)
  }
  const tab = other.vault('new')
  const unchanged = await tab.update(createVault)
  assert.ok(unchanged.status === 'unchanged' && unchanged.version === 1)
  other.engine.onRequest = null
  other.engine.rows.clear()
  assert.deepEqual(await tab.update(createVault), { status: 'absent', version: 0 })
  assert.equal(other.engine.count('PUT'), 1)
})

test('a lost write reply goes again with the same bytes, and a later retry finds the write', async () => {
  // One lost reply: the second send is an exact retry, which the engine accepts.
  const once = setup(losingWriteReplies(1, 3))
  const created = await once.vault('new').update(createVault)
  assert.ok(created.status === 'written' && created.version === 1)
  const [first, second] = once.engine.requests.filter(({ method }) => method === 'PUT')
  assert.ok(first !== undefined && second !== undefined)
  assert.equal(bytesToHex(second.body), bytesToHex(first.body))
  assert.deepEqual(await once.wrap().put(VAULT_KEY), { status: 'written', version: 1 })
  assert.equal(once.engine.count('PUT'), 4)

  // Two lost replies: the call fails, and the retry of the caller reads the write.
  const twice = setup(losingWriteReplies(1, 2, 3, 4))
  assert.ok(isEngineError(await rejection(twice.vault('new').update(createVault)), 'network'))
  assert.ok(isEngineError(await rejection(twice.wrap().put(VAULT_KEY)), 'network'))
  const retried = await twice.vault('new').update(createVault)
  assert.ok(retried.status === 'unchanged' && retried.version === 1)
  assert.deepEqual(await twice.wrap().put(VAULT_KEY), { status: 'unchanged', version: 1 })
  assert.equal(twice.engine.count('PUT'), 4)
})

test('a write-interval refusal waits for its Retry-After once', async () => {
  const { engine, vault, wrap } = setup()
  const waiting = controlledSleep()
  answerWrites(engine, writeIntervalRefusal('3'))
  const written = vault('new', { sleep: waiting.sleep }).update(createVault)
  await waiting.started
  assert.equal(engine.count('PUT'), 1, 'no write goes before the wait ends')
  waiting.end()
  const result = await written
  assert.ok(result.status === 'written' && result.version === 1)
  assert.deepEqual(waiting.waits, [3_000])
  assert.equal(engine.count('PUT'), 2)

  // A second refusal after the wait fails the write.
  const again = controlledSleep()
  answerWrites(engine, writeIntervalRefusal('2'), writeIntervalRefusal('2'))
  const refused = wrap({ sleep: again.sleep }).put(VAULT_KEY)
  await again.started
  again.end()
  const limited = await rejection(refused)
  assert.ok(isEngineError(limited, 'limited'))
  assert.equal((limited as RecoveryIndexEngineError).retryAfterMs, 2_000)
  assert.deepEqual(again.waits, [2_000])
})

test('a write waits for no other limit and no unbounded Retry-After', async () => {
  const { engine, vault } = setup()
  const sleeps: number[] = []
  const sleep = async (ms: number) => {
    sleeps.push(ms)
  }
  const cases = [
    writeIntervalRefusal('3', 'recovery-index-ip-new-keys'),
    writeIntervalRefusal(String(PASSKEY_STORE_RETRY_AFTER_MAX_MS / 1000 + 1)),
    writeIntervalRefusal(null),
  ]
  for (const refusal of cases) {
    answerWrites(engine, refusal)
    assert.ok(
      isEngineError(await rejection(vault('new', { sleep }).update(createVault)), 'limited'),
    )
  }
  assert.deepEqual(sleeps, [])
  assert.equal(engine.count('PUT'), 3)
})

test('the stores refuse a document that does not open and never write over it', async () => {
  const { engine, vault, wrap } = setup()
  const never: PasskeyVaultChange = () => {
    throw new Error('the store asked for a change')
  }

  // The engine serves the vault of version 1 as version 3.
  storeVault(engine, 1)
  engine.rows.get(VAULT_KEYS.locatorPublicKey)!.version = 3
  assert.equal(formatReason(await rejection(vault('written').read())), 'stored-version')
  assert.equal(formatReason(await rejection(vault('written').update(never))), 'stored-version')

  // A tampered vault, and a vault of another vault key at this locator.
  const stored = sealPasskeyVault({ keys: VAULT_KEYS, content: CONTENT, writtenVersion: 1 })
  stored[100]! ^= 0x01
  engine.rows.set(VAULT_KEYS.locatorPublicKey, { version: 1, document: stored })
  assert.equal(formatReason(await rejection(vault('written').update(never))), 'authentication')

  // A wrap of a later format version: an older reader must not write over it.
  const later = sealPasskeyWrap({ keys: WRAP_KEYS, vaultKey: VAULT_KEY, writtenVersion: 1 })
  later[7] = 0x02
  engine.rows.set(WRAP_KEYS.locatorPublicKey, { version: 1, document: later })
  assert.equal(formatReason(await rejection(wrap().read())), 'unsupported-version')
  assert.equal(formatReason(await rejection(wrap().put(OTHER_VAULT_KEY))), 'unsupported-version')
  assert.equal(engine.count('PUT'), 0)
})

test('the stores refuse a write answer of another version and a not-modified read', async () => {
  const { engine, vault, wrap } = setup()
  answerWrites(
    engine,
    () =>
      new Response(JSON.stringify({ version: 5 }), {
        status: 200,
        headers: { 'X-Recovery-Index-Version': '5' },
      }),
  )
  assert.ok(isEngineError(await rejection(vault('new').update(createVault)), 'invalid-response'))
  engine.interruptions.push(
    () => new Response(null, { status: 304, headers: { 'X-Recovery-Index-Version': '1' } }),
  )
  assert.ok(isEngineError(await rejection(wrap().read()), 'invalid-response'))
})

test('a vault delete is conditional on the version that the caller read', async () => {
  const { engine, vault } = setup()
  storeVault(engine, 2)
  const store = vault('written')
  assert.deepEqual(await store.remove(1), { status: 'conflict', currentVersion: 2 })
  assert.deepEqual(await store.remove(2), { status: 'deleted', version: 3 })
  assert.deepEqual(await store.remove(3), { status: 'absent', version: 3 })
})

test('the stores take only the keys of a store realm and a known vault state', () => {
  const { vault } = setup()
  const options = { engineBaseUrl: 'https://engine.example.com', fetchImpl: fetch }
  const keys = derivePasskeyWrapKeys(PRF_OUTPUT, 'bitcaster-test')
  assert.throws(() => new PasskeyWrapStore({ ...options, keys }), /realm/)
  assert.throws(() => vault('unknown' as PasskeyVaultState), /vault state/)
})

const SNAPSHOT_KEYS = derivePasskeySnapshotKeys(PRF_OUTPUT, REALM)
const SNAPSHOT = { recoveryEntropy: ENTROPY, nostrSecretKey: NSEC, createdAtSeconds: NOW_SECONDS }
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
    { nostrSecretKey: OTHER_VAULT_KEY },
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
  const second = snapshot({}, derivePasskeySnapshotKeys(OTHER_VAULT_KEY, REALM))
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
