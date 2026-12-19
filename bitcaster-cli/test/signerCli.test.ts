import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { nsecEncode } from 'nostr-tools/nip19'
import {
  bootstrapFreshDaemonProfile,
  readBootstrappedProfileSecrets,
} from '../../bitcaster-daemon/src/profileBootstrap.ts'

const execute = promisify(execFile)
const seed = '11'.repeat(64)
const oldSecret = '22'.repeat(32)
const nonceSeed = '33'.repeat(32)
const privateKey = Buffer.from(oldSecret, 'hex')
const noNetwork =
  'data:text/javascript,' +
  encodeURIComponent("globalThis.fetch=()=>{throw Error('Signer command attempted network I/O')}")

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-signer-cli-'))
  const directory = join(root, 'profile')
  await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: 'https://engine.example',
    mintUrl: 'https://mint.example',
    walletSeedHex: seed,
    nostrSecretKeyHex: oldSecret,
    nativeOracleNonceSeedHex: nonceSeed,
  })
  const run = (args: string[]) =>
    execute(
      process.execPath,
      [
        '--experimental-strip-types',
        '--import',
        noNetwork,
        join(import.meta.dirname, '../src/main.ts'),
        '--datadir',
        directory,
        ...args,
      ],
      {
        env: { ...process.env, NODE_NO_WARNINGS: '1', BITCASTER_DAEMON_PASSPHRASE: '' },
        timeout: 10_000,
        maxBuffer: 128 * 1024,
      },
    )
  return { root, directory, run, close: () => rm(root, { recursive: true, force: true }) }
}

function assertRedacted(output: string, values: string[] = []) {
  for (const secret of [seed, oldSecret, nonceSeed, nsecEncode(privateKey), ...values]) {
    assert.equal(output.includes(secret), false, 'Signer command exposed private input')
  }
}

function failed(outputPattern: RegExp, privateValues: string[] = []) {
  return (error: unknown) => {
    const result = error as { code: number; stdout: string; stderr: string }
    assert.equal(result.code, 1)
    assert.match(result.stdout + result.stderr, outputPattern)
    assertRedacted(result.stdout + result.stderr, privateValues)
    return true
  }
}

test('actual signer status, disconnect and reconnect preserve wallet authority and refuse a stale revision', async () => {
  const f = await fixture()
  try {
    const initial = JSON.parse((await f.run(['signer', 'show'])).stdout)
    assert.deepEqual(Object.keys(initial).sort(), ['enabled', 'publicKeyHex', 'revision'])
    assert.equal(initial.enabled, true)
    assert.equal(initial.revision, 0)
    const disconnected = JSON.parse(
      (await f.run(['signer', 'disconnect', '--expected-revision', '0'])).stdout,
    )
    assert.deepEqual(disconnected, { ...initial, enabled: false, revision: 1 })
    await assert.rejects(
      f.run(['signer', 'connect', '--expected-revision', '0']),
      failed(/Selected signer changed/),
    )
    const connected = JSON.parse(
      (await f.run(['signer', 'connect', '--expected-revision', '1'])).stdout,
    )
    assert.deepEqual(connected, { ...initial, enabled: true, revision: 2 })
    const retained = await readBootstrappedProfileSecrets(f.directory)
    assert.equal(retained!.walletSeedHex, seed)
    assert.equal(retained!.nativeOracleNonceSeedHex, nonceSeed)
    assert.equal(retained!.nostrSecretKeyHex, oldSecret)
    assertRedacted(JSON.stringify([initial, disconnected, connected]))
  } finally {
    await f.close()
  }
})

test('signer export writes only to a private new file', async () => {
  const f = await fixture()
  try {
    const newPubkey = JSON.parse((await f.run(['signer', 'show'])).stdout).publicKeyHex
    const outputFile = join(f.root, 'export.nsec')
    const exported = await f.run(['signer', 'export', '--output-file', outputFile])
    assert.deepEqual(JSON.parse(exported.stdout), { publicKeyHex: newPubkey, exported: true })
    assert.equal(await readFile(outputFile, 'utf8'), `${nsecEncode(privateKey)}\n`)
    assert.equal((await stat(outputFile)).mode & 0o777, 0o600)
    assertRedacted(exported.stdout + exported.stderr)
    await assert.rejects(
      f.run(['signer', 'export', '--output-file', outputFile]),
      failed(/Use a new private file path/),
    )
    assert.equal(await readFile(outputFile, 'utf8'), `${nsecEncode(privateKey)}\n`)
  } finally {
    await f.close()
  }
})

test('actual signer dry run leaves authority and output destinations untouched', async () => {
  const f = await fixture()
  try {
    const baseline = (await f.run(['signer', 'show'])).stdout
    for (const action of ['import', 'generate']) {
      await assert.rejects(f.run(['signer', action]), { code: 2 })
    }
    const outputFile = join(f.root, 'not-exported')
    for (const args of [
      ['disconnect', '--expected-revision', '0'],
      ['export', '--output-file', outputFile],
    ]) {
      const result = await f.run(['--dry-run', 'signer', ...args])
      assert.equal(JSON.parse(result.stdout).dryRun, true)
      assertRedacted(result.stdout + result.stderr)
    }
    assert.equal((await f.run(['signer', 'show'])).stdout, baseline)
    await assert.rejects(stat(outputFile), { code: 'ENOENT' })
  } finally {
    await f.close()
  }
})
