import assert from 'node:assert/strict'
import test from 'node:test'
import { inspect } from 'node:util'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import {
  PASSKEY_VAULT_DOCUMENT_BYTES,
  PasskeyVaultFormatError,
  derivePasskeyVaultKeys,
  sealPasskeyVault,
  type PasskeyVaultContent,
  type PasskeyVaultKeys,
} from '../src/passkeyVault.ts'
import { RECOVERY_INDEX_REALMS, RecoveryIndexEngineError } from '../src/recoveryIndexEngine.ts'
import { createPasskeyVaultStore } from '../src/passkeyVaultStore.ts'
import { RecoveryIndexFakeEngine } from './support/recoveryIndexFakeEngine.ts'

const REALM = RECOVERY_INDEX_REALMS.local
const NOW_SECONDS = 1_800_000_000
const PRF_OUTPUT = hexToBytes('a1'.repeat(32))
const KEYS = derivePasskeyVaultKeys(PRF_OUTPUT, REALM)
const OTHER_KEYS = derivePasskeyVaultKeys(hexToBytes('b2'.repeat(32)), REALM)
const NSEC = hexToBytes('11'.repeat(32))
const ENTROPY = hexToBytes('22'.repeat(16))
const CONTENT: PasskeyVaultContent = {
  nostrSecretKey: NSEC,
  recoveryEntropy: ENTROPY,
  writtenAtSeconds: NOW_SECONDS,
}
const SECRETS = [PRF_OUTPUT, KEYS.kek, KEYS.locatorSecretKey, NSEC, ENTROPY].map(bytesToHex)

function setup(keys: PasskeyVaultKeys = KEYS) {
  const engine = new RecoveryIndexFakeEngine(REALM)
  engine.nowSeconds = NOW_SECONDS
  const vault = createPasskeyVaultStore({
    engineBaseUrl: engine.baseUrl,
    keys,
    fetchImpl: engine.fetch,
    nowMs: () => NOW_SECONDS * 1000,
  })
  return { engine, vault }
}

function contentHex(content: PasskeyVaultContent) {
  return {
    nsec: content.nostrSecretKey === null ? null : bytesToHex(content.nostrSecretKey),
    entropy: content.recoveryEntropy === null ? null : bytesToHex(content.recoveryEntropy),
    time: content.writtenAtSeconds,
  }
}

async function refusal(promise: Promise<unknown>): Promise<PasskeyVaultFormatError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof PasskeyVaultFormatError, 'the read fails with a format error')
    const shown = `${error.message}\n${error.stack ?? ''}\n${inspect(error)}`
    for (const secret of SECRETS) assert.ok(!shown.includes(secret), 'the error holds no secret')
    return error
  }
  throw new Error('the read was expected to fail')
}

test('the vault store writes, reads, and deletes one vault with the vault locator key', async () => {
  const { engine, vault } = setup()

  assert.deepEqual(await vault.read(), { status: 'absent', version: 0 })
  assert.deepEqual(await vault.write(CONTENT, 0), { status: 'written', version: 1 })
  const first = await vault.read()
  assert.ok(first.status === 'found' && first.version === 1)
  assert.deepEqual(contentHex(first.content), contentHex(CONTENT))

  // An update writes the vault of the next store version, which the reader checks.
  const update: PasskeyVaultContent = {
    nostrSecretKey: NSEC,
    recoveryEntropy: null,
    writtenAtSeconds: NOW_SECONDS + 60,
  }
  assert.deepEqual(await vault.write(update, 1), { status: 'written', version: 2 })
  const second = await vault.read()
  assert.ok(second.status === 'found' && second.version === 2)
  assert.deepEqual(contentHex(second.content), contentHex(update))
  assert.deepEqual(await vault.write(CONTENT, 0), { status: 'conflict', currentVersion: 2 })

  // A delete leaves a tombstone, and a later write creates the vault again.
  assert.deepEqual(await vault.remove(2), { status: 'deleted', version: 3 })
  assert.deepEqual(await vault.read(), { status: 'absent', version: 3 })
  assert.deepEqual(await vault.remove(3), { status: 'absent', version: 3 })
  assert.deepEqual(await vault.write(CONTENT, 3), { status: 'written', version: 4 })

  assert.deepEqual([...engine.rows.keys()], [KEYS.locatorPublicKey])
  assert.equal(engine.requests.length, 10)
  for (const request of engine.requests) {
    assert.equal(request.headers['x-recovery-index-key'], KEYS.locatorPublicKey)
  }
  const puts = engine.requests.filter(({ method }) => method === 'PUT')
  assert.ok(puts.every(({ body }) => body.length === PASSKEY_VAULT_DOCUMENT_BYTES))
})

test('a vault is the smallest store document, and a read refuses a document of another size', async () => {
  assert.equal(PASSKEY_VAULT_DOCUMENT_BYTES, 4_133)
  const { engine, vault } = setup()
  // A vault with zero bytes up to 8,229 bytes, the next size that the store takes.
  const document = new Uint8Array(8_229)
  document.set(sealPasskeyVault({ keys: KEYS, content: CONTENT, writtenVersion: 1 }))
  engine.rows.set(KEYS.locatorPublicKey, { version: 1, document })
  assert.equal((await refusal(vault.read())).reason, 'size')
})

test('the vault store refuses a write that it cannot seal before any request', async () => {
  const { engine, vault } = setup()
  const empty = { nostrSecretKey: null, recoveryEntropy: null, writtenAtSeconds: NOW_SECONDS }
  await assert.rejects(vault.write(empty, 0), /needs a secret/)
  await assert.rejects(vault.write(CONTENT, -1), /version/)
  await assert.rejects(vault.write(CONTENT, Number.MAX_SAFE_INTEGER), /version/)
  assert.equal(engine.requests.length, 0)
})

test('the vault store refuses a tampered, wrong-key, or rolled-back vault with no secret in the error', async () => {
  const { engine, vault } = setup()
  assert.deepEqual(await vault.write(CONTENT, 0), { status: 'written', version: 1 })
  const row = engine.rows.get(KEYS.locatorPublicKey)!
  const stored = row.document!

  const tampered = stored.slice()
  tampered[100]! ^= 0x01
  row.document = tampered
  assert.equal((await refusal(vault.read())).reason, 'authentication')

  // A vault of another passkey at this locator does not open with this KEK.
  row.document = sealPasskeyVault({ keys: OTHER_KEYS, content: CONTENT, writtenVersion: 1 })
  assert.equal((await refusal(vault.read())).reason, 'authentication')

  // The engine serves an older vault under a newer version.
  row.document = stored
  row.version = 3
  assert.equal((await refusal(vault.read())).reason, 'stored-version')
})

test('a second write at version 0 after a successful write is a conflict', async () => {
  const { vault } = setup()
  assert.deepEqual(await vault.write(CONTENT, 0), { status: 'written', version: 1 })
  // Each write has a fresh nonce, so a repeat is not the exact retry of the same bytes.
  assert.deepEqual(await vault.write(CONTENT, 0), { status: 'conflict', currentVersion: 1 })
})

test('the vault store refuses a write answer of a version other than the next one', async () => {
  const { engine, vault } = setup()
  engine.interruptions.push(
    () =>
      new Response(JSON.stringify({ version: 5 }), {
        status: 200,
        headers: { 'X-Recovery-Index-Version': '5' },
      }),
  )
  await assert.rejects(
    vault.write(CONTENT, 0),
    (error) => error instanceof RecoveryIndexEngineError && error.kind === 'invalid-response',
  )
})

test('the vault store refuses a not-modified answer to a plain read', async () => {
  const { engine, vault } = setup()
  engine.interruptions.push(
    () => new Response(null, { status: 304, headers: { 'X-Recovery-Index-Version': '1' } }),
  )
  await assert.rejects(
    vault.read(),
    (error) => error instanceof RecoveryIndexEngineError && error.kind === 'invalid-response',
  )
})

test('the vault store takes only the keys of a store realm', () => {
  const keys = derivePasskeyVaultKeys(PRF_OUTPUT, 'bitcaster-test')
  assert.throws(() => setup(keys), /realm/)
})
