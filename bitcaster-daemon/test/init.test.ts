import assert from 'node:assert/strict'
import { createHash, pbkdf2Sync } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { encrypt } from 'nostr-tools/nip49'
import { reserveAndConstructDurableSeedDerivedOutputs } from '@bitcaster-market/client-sdk/durableSeedDerivedOutputs'
import { seedRecoveryMnemonicBytes } from '@bitcaster-market/client-sdk/seedRecoveryMnemonic'
import { importedSeedRestoreHint } from '../src/allConditionsSeedRecovery.ts'
import { profilePath, readProfile, writeProfile } from '../src/profile.ts'
import { ensureRpcToken, readRpcToken, rpcTokenPath } from '../src/rpcAuth.ts'
import { acquireDaemonRunLock, runLockPath } from '../src/runLock.ts'
import {
  createDaemonSecretsFromImport,
  readSecrets,
  secretsPath,
  writeSecrets,
} from '../src/secrets.ts'

const execFileAsync = promisify(execFile)
const mainPath = join(import.meta.dirname, '..', 'src', 'main.ts')
const walletSeedHex = 'ab'.repeat(64)
const nostrSecretKeyHex = '01'.padStart(64, '0')
// Published BIP-39 and NUT-13 vectors only, never a real phrase.
const ABANDON_PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
// NUT-13 publishes the wallet secrets that a Cashu wallet derives from this phrase.
const NUT13_PHRASE =
  'half depart obvious quality work element tank gorilla view sugar picture humble'
const NUT13_V2_KEYSET_ID = '015ba18a8adcd02e715a58358eb618da4a4b3791151a4bee5e968bb88406ccf76a'
const NUT13_V2_OUTPUTS = [
  {
    secret: 'db5561a07a6e6490f8dadeef5be4e92f7cebaecf2f245356b5b2a4ec40687298',
    r: '6d26181a3695e32e9f88b80f039ba1ae2ab5a200ad4ce9dbc72c6d3769f2b035',
  },
  {
    secret: 'b70e7b10683da3bf1cdf0411206f8180c463faa16014663f39f2529b2fda922e',
    r: 'bde4354cee75545bea1a2eee035a34f2d524cee2bb01613823636e998386952e',
  },
]

test('fresh init publishes one complete SQLite authority', async () => {
  await withFreshHome(async (home) => {
    const initOutput = await runDaemonInit(home, {
      walletSeedHex,
      nostrSecretKeyHex,
      engineUrl: 'https://engine.example/',
      mintUrl: 'https://mint.example/',
    })

    let nativeOracleNonceSeedHex = ''
    await withDaemonHome(home, async () => {
      const profile = await readProfile()
      const secrets = await readSecrets()
      assert.equal(profile?.engineBaseUrl, 'https://engine.example')
      assert.equal(profile?.mintUrl, 'https://mint.example')
      assert.equal(
        profile?.nostrPublicKey,
        '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
      )
      assert.equal(secrets?.walletSeedHex, walletSeedHex)
      assert.equal(secrets?.nostrSecretKeyHex, nostrSecretKeyHex)
      nativeOracleNonceSeedHex = secrets?.nativeOracleNonceSeedHex ?? ''
      assert.equal(/^[0-9a-f]{64}$/.test(nativeOracleNonceSeedHex), true)
      assert.equal(nativeOracleNonceSeedHex !== nostrSecretKeyHex, true)
      assert.match((await readRpcToken()) ?? '', /^[A-Za-z0-9_-]{43}$/)
      assert.equal(await ensureRpcToken(), await readRpcToken())
      assert.equal(profilePath(), secretsPath())
      assert.equal(profilePath(), rpcTokenPath())
    })
    // An imported seed can hold funds and positions; init names the restore command.
    assert.equal(
      initOutput,
      'bitcaster-daemon profile initialized\n' +
        importedSeedRestoreHint('https://mint.example', '--wallet-seed-hex-file'),
    )
    assert.equal(initOutput.includes(nativeOracleNonceSeedHex), false)
    assert.equal(initOutput.includes(walletSeedHex), false)
    assert.equal(initOutput.includes(nostrSecretKeyHex), false)

    assert.deepEqual(await readdir(home), ['config.json', 'daemon-state.sqlite'])
    if (process.platform !== 'win32') {
      assert.equal((await stat(home)).mode & 0o777, 0o700)
      assert.equal((await stat(join(home, 'daemon-state.sqlite'))).mode & 0o777, 0o600)
    }
  })
})

test('retained lifecycle connections start after custody recovery', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'src', 'daemonRuntime.ts'), 'utf8')
  assert.match(source, /startOrderHubWhenReady/)
  assert.match(source, /SignalROrderLifecycleConnection/)
  assert.match(source, /await marketHub\.start\(\)/)
  assert.match(source, /Promise\.all\(\[orderHub\.stop\(\), marketHub\.stop\(\)\]\)/)
})

test('fresh init defaults endpoints and generates identity', async () => {
  await withFreshHome(async (home) => {
    const initOutput = await runMain(home, ['init'], {
      BITCASTER_ENGINE_URL: 'https://ignored-engine.example',
      BITCASTER_MINT_URL: 'https://ignored-mint.example',
    })
    assert.equal(initOutput, 'bitcaster-daemon profile initialized\n')
    await withDaemonHome(home, async () => {
      const profile = await readProfile()
      const secrets = await readSecrets()
      assert.equal(profile?.engineBaseUrl, 'http://localhost:5000')
      assert.equal(profile?.mintUrl, 'http://localhost:8085')
      assert.match(secrets?.walletSeedHex ?? '', /^[0-9a-f]{128}$/)
      assert.match(secrets?.nostrSecretKeyHex ?? '', /^[0-9a-f]{64}$/)
      assert.equal(/^[0-9a-f]{64}$/.test(secrets?.nativeOracleNonceSeedHex ?? ''), true)
      assert.equal(secrets?.nativeOracleNonceSeedHex !== secrets?.nostrSecretKeyHex, true)
    })
  })
})

test('repeated imports of the same wallet and Nostr identity get independent nonce seeds', () => {
  const first = createDaemonSecretsFromImport({ walletSeedHex, nostrSecretKeyHex })
  const second = createDaemonSecretsFromImport({ walletSeedHex, nostrSecretKeyHex })
  const firstSeed = first.nativeOracleNonceSeedHex
  const secondSeed = second.nativeOracleNonceSeedHex
  assert.equal(/^[0-9a-f]{64}$/.test(firstSeed), true)
  assert.equal(/^[0-9a-f]{64}$/.test(secondSeed), true)
  assert.equal(firstSeed !== nostrSecretKeyHex, true)
  assert.equal(secondSeed !== nostrSecretKeyHex, true)
  assert.equal(firstSeed !== secondSeed, true)
})

test('wallet seed import requires 64 lowercase bytes while the Nostr key remains 32 bytes', () => {
  assert.throws(
    () =>
      createDaemonSecretsFromImport({
        walletSeedHex: 'ab'.repeat(32),
        nostrSecretKeyHex,
      }),
    /wallet seed must be exactly 64 bytes of hex/,
  )
  assert.throws(
    () =>
      createDaemonSecretsFromImport({
        walletSeedHex: walletSeedHex.toUpperCase(),
        nostrSecretKeyHex,
      }),
    /wallet seed must be exactly 64 bytes of hex/,
  )
  assert.doesNotThrow(() => createDaemonSecretsFromImport({ walletSeedHex, nostrSecretKeyHex }))
})

test('init refuses argv secrets and incomplete secret-file imports', async () => {
  await withFreshHome(async (home) => {
    await assert.rejects(
      () => runMain(home, ['init', '--wallet-seed-hex', walletSeedHex]),
      /Unknown init option: --wallet-seed-hex/,
    )
    await assert.rejects(
      () => runMain(home, ['init', '--native-oracle-nonce-seed-hex-file', '/unused']),
      /Unknown init option: --native-oracle-nonce-seed-hex-file/,
    )
    const source = await createSecretSource({ walletSeedHex })
    try {
      await assert.rejects(
        () => runMain(home, ['init', '--wallet-seed-hex-file', source.walletSeedFile]),
        /must be supplied together/,
      )
    } finally {
      await rm(source.directory, { recursive: true, force: true })
    }
  })
})

test('init rejects unsafe and oversized secret files', async () => {
  if (process.platform === 'win32') return
  await withFreshHome(async (home) => {
    const source = await createSecretSource({
      walletSeedHex,
      nostrSecretKeyHex,
    })
    try {
      await chmod(source.walletSeedFile, 0o644)
      await assert.rejects(
        () =>
          runMain(home, [
            'init',
            '--wallet-seed-hex-file',
            source.walletSeedFile,
            '--nostr-secret-key-file',
            source.nostrSecretKeyFile,
          ]),
        /must not be accessible by group or other users/,
      )
      await chmod(source.walletSeedFile, 0o600)
      await writeFile(source.walletSeedFile, 'a'.repeat(257), { mode: 0o600 })
      await assert.rejects(
        () =>
          runMain(home, [
            'init',
            '--wallet-seed-hex-file',
            source.walletSeedFile,
            '--nostr-secret-key-file',
            source.nostrSecretKeyFile,
          ]),
        /exceeds 256 bytes/,
      )
    } finally {
      await rm(source.directory, { recursive: true, force: true })
    }
  })
})

test('init checks Nostr key and passphrase files before creating the profile', async () => {
  if (process.platform === 'win32') return
  await withFreshHome(async (home) => {
    const seed = await writePhraseFile(`${home}-seed`, walletSeedHex)
    const key = `${home}-key`
    const args = ['init', '--wallet-seed-hex-file', seed, '--nostr-secret-key-file', key]
    async function refuses(error: RegExp) {
      await assert.rejects(runMain(home, args), error)
      await assert.rejects(stat(home), { code: 'ENOENT' })
    }
    await symlink(seed, key)
    await refuses(/ELOOP/)
    await rm(key)
    await execFileAsync('mkfifo', ['-m', '600', key])
    await refuses(/--nostr-secret-key-file must name a regular file/)
    await rm(key)

    const passphrase = '鍵'.repeat(100)
    await writePhraseFile(key, encrypt(Buffer.from(nostrSecretKeyHex, 'hex'), passphrase, 1))
    const path = await writePhraseFile(`${home}-pass`, passphrase, 0o644)
    args.push('--nostr-secret-key-passphrase-file', path)
    await refuses(/--nostr-secret-key-passphrase-file must not be accessible/)
    await writePhraseFile(path, 'a'.repeat(1025))
    await refuses(/--nostr-secret-key-passphrase-file exceeds 1024 bytes/)
    for (const empty of ['', '\n', '\r\n']) {
      await writeFile(path, empty)
      await refuses(/--nostr-secret-key-passphrase-file is empty/)
    }
    await writeFile(path, passphrase)
    await runMain(home, args)
    await withDaemonHome(home, async () => {
      assert.ok((await readSecrets())?.nostrSecretKeyHex === nostrSecretKeyHex)
    })
  })
})

test('phrase init restores the BIP-39 seed and the wallet keys of the phrase', async () => {
  if (process.platform === 'win32') return
  await withFreshHome(async (home) => {
    const path = await writePhraseFile(`${home}-phrase.txt`, `${NUT13_PHRASE}\n`)
    const output = await runMainOutput(home, ['init', '--recovery-phrase-file', path])
    assert.equal(
      output.stdout,
      'bitcaster-daemon profile initialized\n' +
        importedSeedRestoreHint('http://localhost:8085', '--recovery-phrase-file'),
    )
    assert.equal(`${output.stdout}${output.stderr}`.includes('half depart'), false)
    await withDaemonHome(home, async () => {
      const secrets = await readSecrets()
      const seed = Buffer.from(secrets?.walletSeedHex ?? '', 'hex')
      assert.equal(seed.equals(seedRecoveryMnemonicBytes(NUT13_PHRASE)), true)
      // The wallet derives the outputs of counters 0 and 1 as it does for a mint request.
      const { outputData } = await reserveAndConstructDurableSeedDerivedOutputs({
        seed,
        counterSource: {
          reserve: async (_keysetId: string, count: number) => ({ start: 0, count }),
        },
        keyset: { id: NUT13_V2_KEYSET_ID, keys: { '1': '02' } },
        amounts: [1, 1],
      })
      assert.deepEqual(
        outputData.map((output) => ({
          secret: Buffer.from(output.secret).toString('utf8'),
          r: output.blindingFactor.toString(16).padStart(64, '0'),
        })),
        NUT13_V2_OUTPUTS,
      )
      // The phrase holds no Nostr key, so init creates a new one.
      assert.match(secrets?.nostrSecretKeyHex ?? '', /^[0-9a-f]{64}$/)
    })
  })
})

for (const [name, content, mode, error] of [
  ['a wrong checksum', ABANDON_PHRASE.replace(/about$/, 'abandon'), 0o600, /English BIP-39/],
  ['a non-English word', ABANDON_PHRASE.replace(/^abandon/, 'abaisser'), 0o600, /English BIP-39/],
  ['a group-readable file', ABANDON_PHRASE, 0o640, /not be accessible by group or other users/],
] as const) {
  test(`phrase init refuses ${name} before any profile write`, async () => {
    if (process.platform === 'win32') return
    await withFreshHome(async (home) => {
      const path = await writePhraseFile(`${home}-phrase.txt`, content, mode)
      await assert.rejects(() => runMain(home, ['init', '--recovery-phrase-file', path]), error)
      await assert.rejects(stat(home), { code: 'ENOENT' })
    })
  })
}

test('new phrase init writes an owner-only phrase file and uses its seed', async () => {
  if (process.platform === 'win32') return
  await withFreshHome(async (home) => {
    const path = `${home}-phrase.txt`
    const output = await runMainOutput(home, ['init', '--new-recovery-phrase-file', path])
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    const phrase = (await readFile(path, 'utf8')).trim()
    assert.equal(phrase.split(' ').length, 12)
    assert.equal(seedRecoveryMnemonicBytes(phrase).length, 64)
    assert.equal(
      output.stdout,
      `bitcaster-daemon profile initialized\nRecovery phrase file: ${path}\n` +
        'Write the recovery phrase on paper. Then delete the file.\n',
    )
    const outputs = [output.stdout, output.stderr]
    for (const name of await readdir(home)) outputs.push(await readFile(join(home, name), 'latin1'))
    assert.equal(
      outputs.some((text) => text.includes(phrase)),
      false,
    )
    await withDaemonHome(home, async () => {
      // BIP-39 defines the seed as PBKDF2-HMAC-SHA512 of the phrase with the salt "mnemonic".
      const seedHex = pbkdf2Sync(phrase, 'mnemonic', 2048, 64, 'sha512').toString('hex')
      assert.equal((await readSecrets())?.walletSeedHex, seedHex)
    })
  })
})

test('new phrase init refuses an existing path, the data directory or a used profile', async () => {
  if (process.platform === 'win32') return
  await withFreshHome(async (home) => {
    const existing = `${home}-existing.txt`
    await writeFile(existing, 'keep\n', { mode: 0o600 })
    await assert.rejects(
      () => runMain(home, ['init', '--new-recovery-phrase-file', existing]),
      /--new-recovery-phrase-file must name a path that does not exist/,
    )
    for (const path of [home, join(home, 'phrase.txt')]) {
      await assert.rejects(
        () => runMain(home, ['init', '--new-recovery-phrase-file', path]),
        /outside the data directory/,
      )
    }
    await assert.rejects(stat(home), { code: 'ENOENT' })
    // A symlinked alias names the same fresh data directory.
    await mkdir(home, { mode: 0o700 })
    await symlink(home, `${home}-alias`)
    await assert.rejects(
      () => runMain(home, ['init', '--new-recovery-phrase-file', `${home}-alias/phrase.txt`]),
      /outside the data directory/,
    )
    assert.deepEqual(await readdir(home), [])
    await runMain(home, ['init'])
    const before = await digestFile(join(home, 'daemon-state.sqlite'))
    const unused = `${home}-unused.txt`
    await assert.rejects(
      () => runMain(home, ['init', '--new-recovery-phrase-file', unused]),
      /profile-not-fresh/,
    )
    await assert.rejects(stat(unused), { code: 'ENOENT' })
    assert.equal(await digestFile(join(home, 'daemon-state.sqlite')), before)
  })
})

test('new phrase init keeps the phrase file when the profile write fails', async () => {
  if (process.platform === 'win32') return
  await withFreshHome(async (missingParent) => {
    const path = `${missingParent}-phrase.txt`
    // Init creates the profile directory but not its parent, so the profile write fails.
    await assert.rejects(
      () => runMain(join(missingParent, 'profile'), ['init', '--new-recovery-phrase-file', path]),
      (error: unknown) =>
        (error as { stderr: string }).stderr.includes(
          `init failed after it wrote the recovery phrase file ${path}.`,
        ),
    )
    assert.equal(seedRecoveryMnemonicBytes(await readFile(path, 'utf8')).length, 64)
  })
})

test('init refuses a repeated or second wallet seed source before it reads or writes', async () => {
  await withFreshHome(async (home) => {
    const unused = `${home}-unused.txt`
    for (const option of ['--recovery-phrase-file', '--new-recovery-phrase-file']) {
      await assert.rejects(
        () => runMain(home, ['init', option, `${unused}-1`, option, unused]),
        new RegExp(`init accepts ${option} only once`),
      )
    }
    await assert.rejects(
      () =>
        runMain(home, [
          'init',
          '--recovery-phrase-file',
          '/missing',
          '--new-recovery-phrase-file',
          unused,
        ]),
      /init accepts only one of --wallet-seed-hex-file, --recovery-phrase-file or --new-recovery-phrase-file/,
    )
    await assert.rejects(
      () => runMain(home, ['init', '--nostr-secret-key-file', '/missing']),
      /--nostr-secret-key-file needs a wallet seed source/,
    )
    await assert.rejects(stat(unused), { code: 'ENOENT' })
    await assert.rejects(stat(home), { code: 'ENOENT' })
  })
})

test('init never overwrites or migrates an existing profile', async () => {
  await withFreshHome(async (home) => {
    await runDaemonInit(home, { walletSeedHex, nostrSecretKeyHex })
    const before = await digestFile(join(home, 'daemon-state.sqlite'))

    await assert.rejects(
      () =>
        runDaemonInit(home, {
          walletSeedHex: 'cd'.repeat(64),
          nostrSecretKeyHex: '02'.padStart(64, '0'),
        }),
      /profile-not-fresh|fresh daemon profile/,
    )
    await assert.rejects(() => runMain(home, ['init', '--force']), /Unknown init option: --force/)
    assert.equal(await digestFile(join(home, 'daemon-state.sqlite')), before)
  })
})

test('passphrase protection keeps plaintext secrets out of SQLite', async () => {
  await withFreshHome(async (home) => {
    await runDaemonInit(
      home,
      { walletSeedHex, nostrSecretKeyHex },
      { BITCASTER_DAEMON_PASSPHRASE: 'correct horse battery staple' },
    )
    const raw = await readFile(join(home, 'daemon-state.sqlite'))
    assert.equal(raw.includes(Buffer.from(walletSeedHex)), false)
    assert.equal(raw.includes(Buffer.from(nostrSecretKeyHex)), false)

    await withDaemonHome(
      home,
      async () => {
        assert.equal((await readSecrets())?.walletSeedHex, walletSeedHex)
        delete process.env.BITCASTER_DAEMON_PASSPHRASE
        await assert.rejects(() => readSecrets(), /daemon profile passphrase is required/)
      },
      { BITCASTER_DAEMON_PASSPHRASE: 'correct horse battery staple' },
    )
  })
})

test('separate authority writers cannot recreate legacy files', async () => {
  await withFreshHome(async (home) => {
    await runDaemonInit(home, { walletSeedHex, nostrSecretKeyHex })
    await withDaemonHome(home, async () => {
      await assert.rejects(
        () =>
          writeProfile({
            engineBaseUrl: 'http://replacement.invalid',
            mintUrl: 'http://replacement.invalid',
            initializedAt: new Date().toISOString(),
          }),
        /fresh atomic init/,
      )
      await assert.rejects(
        () =>
          writeSecrets(
            createDaemonSecretsFromImport({
              walletSeedHex,
              nostrSecretKeyHex,
            }),
          ),
        /immutable after fresh atomic init/,
      )
    })
    assert.deepEqual(await readdir(home), ['config.json', 'daemon-state.sqlite'])
  })
})

test('read helpers fail closed for a symlinked profile path', async () => {
  if (process.platform === 'win32') return
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-daemon-symlink-'))
  const target = join(root, 'target')
  const home = join(root, 'profile')
  try {
    await mkdir(target, { mode: 0o700 })
    await symlink(target, home)
    await withDaemonHome(home, async () => {
      await assert.rejects(() => readProfile(), /plain directory/)
      await assert.rejects(() => readSecrets(), /plain directory/)
      await assert.rejects(() => readRpcToken(), /plain directory/)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('run lock is exclusive, stale-reclaimable, and identity-bound', async () => {
  await withFreshHome(async (home) => {
    await runDaemonInit(home, { walletSeedHex, nostrSecretKeyHex })
    await withDaemonHome(home, async () => {
      const first = await acquireDaemonRunLock()
      await assert.rejects(() => acquireDaemonRunLock(), /already running for profile/)
      await first.release()

      await writeFile(
        runLockPath(),
        JSON.stringify({ pid: 999_999_999, startedAt: new Date().toISOString() }),
        { mode: 0o600 },
      )
      const reclaimed = await acquireDaemonRunLock()
      assert.equal(reclaimed.path, join(home, 'daemon-run.lock'))
      await reclaimed.release()
      await assert.rejects(stat(reclaimed.path), { code: 'ENOENT' })
    })
  })
})

for (const body of ['', '{"pid":1}' + 'tail'.repeat(30), JSON.stringify({ pid: process.pid })]) {
  test(`reclaims an interrupted or reused-PID lock (${body.length} bytes)`, async () => {
    await withFreshHome(async (home) => {
      await runDaemonInit(home, { walletSeedHex, nostrSecretKeyHex })
      await withDaemonHome(home, async () => {
        await writeFile(runLockPath(), body, { mode: 0o600 })
        const recovered = await acquireDaemonRunLock()
        assert.equal(JSON.parse(await readFile(recovered.path, 'utf8')).pid, process.pid)
        await recovered.release()
      })
    })
  })
}

test('two processes reclaim one stale run lock in place with exactly one owner', async () => {
  await withFreshHome(async (home) => {
    await runDaemonInit(home, { walletSeedHex, nostrSecretKeyHex })
    const path = join(home, 'daemon-run.lock')
    await writeFile(path, JSON.stringify({ pid: 999_999_999 }), { mode: 0o600 })
    const stale = await open(path)
    const code = `
      import { configureDataDir } from './src/dataDir.ts'
      import { acquireDaemonRunLock } from './src/runLock.ts'
      import { once } from 'node:events'
      configureDataDir(process.argv[1])
      process.send('ready')
      await once(process, 'message')
      try {
        const lock = await acquireDaemonRunLock()
        process.send('owner')
        await once(process, 'message')
        await lock.release()
      } catch (error) {
        process.send(error.message.includes('already running') ? 'busy' : error.message)
      }
    `
    const children = [1, 2].map(() =>
      spawn(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', code, home],
        {
          cwd: join(import.meta.dirname, '..'),
          timeout: 20_000,
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        },
      ),
    )
    const exits = children.map((child) => once(child, 'exit'))
    const signal = AbortSignal.timeout(15_000)
    const messages = () => Promise.all(children.map((child) => once(child, 'message', { signal })))
    try {
      await messages()
      const results = messages()
      for (const child of children) child.send('start')
      const states = (await results).map(([state]) => state)
      assert.deepEqual([...states].sort(), ['busy', 'owner'])
      const owner = children[states.indexOf('owner')]!
      assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, owner.pid)
      assert.equal((await stale.stat()).nlink, 1)
      owner.send('release')
      assert.deepEqual(await Promise.all(exits), [
        [0, null],
        [0, null],
      ])
      await assert.rejects(stat(path), { code: 'ENOENT' })
    } finally {
      for (const child of children) child.kill()
      await Promise.allSettled(exits)
      await stale.close()
    }
  })
})

test('secret authority row uses passphrase encryption metadata', async () => {
  await withFreshHome(async (home) => {
    await runDaemonInit(
      home,
      { walletSeedHex, nostrSecretKeyHex },
      { BITCASTER_DAEMON_PASSPHRASE: 'passphrase' },
    )
    const database = new DatabaseSync(join(home, 'daemon-state.sqlite'), {
      readOnly: true,
    })
    try {
      const row = database
        .prepare(
          `SELECT protection, kdf, salt, iv, auth_tag AS authTag
           FROM daemon_secret_authority WHERE singleton = 1`,
        )
        .get() as Record<string, unknown>
      assert.equal(row.protection, 'scrypt-aes-256-gcm')
      assert.equal(row.kdf, 'scrypt-v1')
      assert.ok(ArrayBuffer.isView(row.salt))
      assert.ok(ArrayBuffer.isView(row.iv))
      assert.ok(ArrayBuffer.isView(row.authTag))
    } finally {
      database.close()
    }
  })
})

async function runDaemonInit(
  home: string,
  secrets?: {
    walletSeedHex: string
    nostrSecretKeyHex: string
    engineUrl?: string
    mintUrl?: string
  },
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<string> {
  if (secrets === undefined) {
    return runMain(home, ['init'], extraEnv)
  }
  const source = await createSecretSource(secrets)
  try {
    if (secrets.engineUrl !== undefined || secrets.mintUrl !== undefined) {
      await mkdir(home, { mode: 0o700 })
      await writeFile(
        join(home, 'config.json'),
        `${JSON.stringify(
          {
            version: 2,
            daemon: {
              engineUrl: secrets.engineUrl ?? 'http://localhost:5000',
              mintUrl: secrets.mintUrl ?? 'http://localhost:8085',
              mintUrls: [secrets.mintUrl ?? 'http://localhost:8085'],
              autoRetireResolvedConditionInventory: false,
              assetMonitoringEnabled: false,
              nostrRelays: [],
            },
            cli: { trustedEngineUrls: [] },
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      )
    }
    const args = [
      'init',
      '--wallet-seed-hex-file',
      source.walletSeedFile,
      '--nostr-secret-key-file',
      source.nostrSecretKeyFile,
    ]
    return await runMain(home, args, extraEnv)
  } finally {
    await rm(source.directory, { recursive: true, force: true })
  }
}

async function runMain(
  home: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<string> {
  return (await runMainOutput(home, args, extraEnv)).stdout
}

async function runMainOutput(
  home: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(
    process.execPath,
    ['--experimental-strip-types', mainPath, '--datadir', home, ...args],
    {
      env: {
        ...process.env,
        ...extraEnv,
      },
    },
  )
}

async function writePhraseFile(path: string, content: string, mode = 0o600): Promise<string> {
  await writeFile(path, content, { mode: 0o600 })
  await chmod(path, mode)
  return path
}

async function createSecretSource(input: {
  walletSeedHex: string
  nostrSecretKeyHex?: string
}): Promise<{
  directory: string
  walletSeedFile: string
  nostrSecretKeyFile: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-daemon-source-'))
  const walletSeedFile = join(directory, 'wallet-seed.hex')
  const nostrSecretKeyFile = join(directory, 'nostr-secret-key.hex')
  await writeFile(walletSeedFile, input.walletSeedHex, { mode: 0o600 })
  if (input.nostrSecretKeyHex !== undefined) {
    await writeFile(nostrSecretKeyFile, input.nostrSecretKeyHex, { mode: 0o600 })
  }
  return { directory, walletSeedFile, nostrSecretKeyFile }
}

async function withFreshHome(run: (home: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-daemon-test-'))
  const home = join(root, 'profile')
  try {
    await run(home)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function withDaemonHome(
  home: string,
  run: () => Promise<void>,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<void> {
  const previous = {
    home: process.env.BITCASTER_DAEMON_HOME,
    passphrase: process.env.BITCASTER_DAEMON_PASSPHRASE,
  }
  process.env.BITCASTER_DAEMON_HOME = home
  if (extraEnv.BITCASTER_DAEMON_PASSPHRASE === undefined) {
    delete process.env.BITCASTER_DAEMON_PASSPHRASE
  } else {
    process.env.BITCASTER_DAEMON_PASSPHRASE = extraEnv.BITCASTER_DAEMON_PASSPHRASE
  }
  try {
    await run()
  } finally {
    restoreEnv('BITCASTER_DAEMON_HOME', previous.home)
    restoreEnv('BITCASTER_DAEMON_PASSPHRASE', previous.passphrase)
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

async function digestFile(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
}
