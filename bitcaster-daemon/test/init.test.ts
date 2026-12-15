import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
      'bitcaster-daemon profile initialized\n' + importedSeedRestoreHint('https://mint.example'),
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
            '--nostr-secret-key-hex-file',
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
            '--nostr-secret-key-hex-file',
            source.nostrSecretKeyFile,
          ]),
        /exceeds 256 bytes/,
      )
    } finally {
      await rm(source.directory, { recursive: true, force: true })
    }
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
      '--nostr-secret-key-hex-file',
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
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--experimental-strip-types', mainPath, '--datadir', home, ...args],
    {
      env: {
        ...process.env,
        ...extraEnv,
      },
    },
  )
  return stdout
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
