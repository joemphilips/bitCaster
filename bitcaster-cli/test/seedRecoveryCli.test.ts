import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { seedRecoveryMnemonicBytes } from '@bitcaster-market/client-sdk/seedRecoveryMnemonic'
import {
  bootstrapFreshDaemonProfile,
  readBootstrappedProfileSecrets,
} from '../../bitcaster-daemon/src/profileBootstrap.ts'
import test from 'node:test'
import { nsecEncode } from 'nostr-tools/nip19'
import { encrypt } from 'nostr-tools/nip49'

test('recover-seed accepts only acknowledged owner-private seed-file input', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bitcaster-cli-recovery-'))
  try {
    await writeFile(
      join(home, 'config.json'),
      `${JSON.stringify({
        version: 2,
        daemon: {
          engineUrl: 'http://localhost:5000',
          mintUrl: 'http://localhost:8085',
          mintUrls: ['http://localhost:8085'],
          autoRetireResolvedConditionInventory: false,
          assetMonitoringEnabled: false,
          nostrRelays: [],
        },
        cli: { trustedEngineUrls: [] },
      })}\n`,
      { mode: 0o600 },
    )
    const seedPath = join(home, 'wallet-seed.hex')
    const seed = 'ab'.repeat(64)
    await writeFile(seedPath, `${seed}\n`, { mode: 0o600 })
    const result = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--wallet-seed-hex-file',
      seedPath,
      '--recovery-id',
      'recovery-1',
      '--mint',
      'https://mint.example',
      '--unit',
      'msat',
      '--acknowledge-seed-disclosure',
    ])
    assert.equal(result.code, 0)
    assert.match(result.stdout, /"recoveryId": "recovery-1"/)
    assert.doesNotMatch(result.stdout, /walletSeedHex/)
    assert.doesNotMatch(result.stdout, new RegExp(seed))

    const phrase =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    const phrasePath = join(home, 'recovery-phrase.txt')
    await writeFile(phrasePath, `${phrase}\n`, { mode: 0o600 })
    const phraseResult = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--recovery-phrase-file',
      phrasePath,
      '--recovery-id',
      'phrase-recovery',
      '--mint',
      'https://mint.example',
      '--acknowledge-seed-disclosure',
    ])
    assert.equal(phraseResult.code, 0)
    assert.match(phraseResult.stdout, /"recoveryId": "phrase-recovery"/)
    assert.doesNotMatch(phraseResult.stdout, /walletSeedHex/)
    assert.doesNotMatch(phraseResult.stdout, new RegExp(phrase.split(' ')[0]))

    const invalidPhrasePath = join(home, 'invalid-recovery-phrase.txt')
    await writeFile(invalidPhrasePath, `${phrase.replace(/about$/, 'abandon')}\n`, { mode: 0o600 })
    const invalidPhrase = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--recovery-phrase-file',
      invalidPhrasePath,
      '--recovery-id',
      'invalid-phrase',
      '--mint',
      'https://mint.example',
      '--acknowledge-seed-disclosure',
    ])
    assert.notEqual(invalidPhrase.code, 0)
    assert.match(invalidPhrase.stderr, /valid English BIP-39 mnemonic/)
    assert.doesNotMatch(`${invalidPhrase.stdout}\n${invalidPhrase.stderr}`, /abandon/)

    const ambiguousPhrase = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--wallet-seed-hex-file',
      seedPath,
      '--recovery-phrase-file',
      phrasePath,
      '--recovery-id',
      'ambiguous',
      '--mint',
      'https://mint.example',
      '--acknowledge-seed-disclosure',
    ])
    assert.notEqual(ambiguousPhrase.code, 0)
    assert.match(
      ambiguousPhrase.stderr,
      /exactly one of --wallet-seed-hex-file or --recovery-phrase-file/,
    )

    const defaults = [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--wallet-seed-hex-file',
      seedPath,
      '--recovery-id',
      'policy-default',
      '--mint',
      'https://mint.example',
      '--acknowledge-seed-disclosure',
    ]
    const defaultResult = await runCli(home, defaults)
    assert.equal(defaultResult.code, 0)
    assert.match(defaultResult.stdout, /"scope": "regular-msat"/)
    assert.match(defaultResult.stdout, /"gapLimit": 300/)
    const deeper = await runCli(home, [...defaults, '--gap-limit', '701'])
    assert.equal(deeper.code, 0)
    assert.match(deeper.stdout, /"gapLimit": 701/)
    for (const value of ['0', '-1', '1.5', '01', '2147483649']) {
      assert.notEqual((await runCli(home, [...defaults, '--gap-limit', value])).code, 0)
    }
    const condition = await runCli(home, [...defaults, '--condition-id', 'ab'.repeat(32)])
    assert.equal(condition.code, 0)
    assert.match(condition.stdout, /"scope": "condition"/)
    assert.match(condition.stdout, /"conditionId": "abababab/)
    assert.doesNotMatch(condition.stdout, new RegExp(seed))

    // Market positions: every catalogue market at the mint (ADR-039 seed restore scope).
    const allConditions = await runCli(home, [...defaults, '--all-conditions'])
    assert.equal(allConditions.code, 0)
    assert.match(allConditions.stdout, /"allConditions": true/)
    assert.match(allConditions.stdout, /"scope": "regular-msat"/)
    assert.doesNotMatch(allConditions.stdout, new RegExp(seed))
    const both = await runCli(home, [
      ...defaults,
      '--all-conditions',
      '--condition-id',
      'ab'.repeat(32),
    ])
    assert.notEqual(both.code, 0)
    assert.match(both.stderr, /--condition-id or --all-conditions, not both/)

    const offline = await recoveryCli(home, seedPath, false)
    assert.notEqual(offline.code, 0)
    assert.doesNotMatch(`${offline.stdout}\n${offline.stderr}`, /daemon not reachable/i)
    assert.equal(existsSync(join(home, 'daemon-autostart.pid')), false)

    const noAcknowledgement = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--wallet-seed-hex-file',
      seedPath,
      '--recovery-id',
      'recovery-2',
      '--mint',
      'https://mint.example',
      '--unit',
      'msat',
    ])
    assert.notEqual(noAcknowledgement.code, 0)
    assert.match(noAcknowledgement.stderr, /acknowledge-seed-disclosure/)

    await chmod(seedPath, 0o640)
    const readable = await recoveryCli(home, seedPath)
    assert.notEqual(readable.code, 0)
    assert.match(readable.stderr, /group or other users/)

    await chmod(seedPath, 0o600)
    await chmod(phrasePath, 0o640)
    const readablePhrase = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--recovery-phrase-file',
      phrasePath,
      '--recovery-id',
      'phrase-permission',
      '--mint',
      'https://mint.example',
      '--acknowledge-seed-disclosure',
    ])
    assert.notEqual(readablePhrase.code, 0)
    assert.match(readablePhrase.stderr, /group or other users/)
    await chmod(phrasePath, 0o600)
    const linkPath = join(home, 'wallet-seed-link.hex')
    await symlink(seedPath, linkPath)
    const linked = await recoveryCli(home, linkPath)
    assert.notEqual(linked.code, 0)
    assert.match(linked.stderr, /ELOOP|symbolic/i)
    const phraseLinkPath = join(home, 'recovery-phrase-link.txt')
    await symlink(phrasePath, phraseLinkPath)
    const linkedPhrase = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--recovery-phrase-file',
      phraseLinkPath,
      '--recovery-id',
      'phrase-symlink',
      '--mint',
      'https://mint.example',
      '--acknowledge-seed-disclosure',
    ])
    assert.notEqual(linkedPhrase.code, 0)
    assert.match(linkedPhrase.stderr, /ELOOP|symbolic/i)

    const argvSecret = await runCli(home, [
      'wallet',
      'recover-seed',
      '--wallet-seed-hex-file',
      seedPath,
      '--recovery-id',
      'recovery-argv-rejected',
      '--mint',
      'https://mint.example',
      '--unit',
      'msat',
      '--acknowledge-seed-disclosure',
      '--wallet-seed-hex',
      seed,
    ])
    assert.notEqual(argvSecret.code, 0)
    const argvOutput = `${argvSecret.stdout}\n${argvSecret.stderr}`
    assert.match(argvOutput, /unknown option/)
    assert.doesNotMatch(argvOutput, new RegExp(seed))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('recover-seed rejects the sat product unit', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bitcaster-cli-recovery-sat-'))
  try {
    await writeFile(
      join(home, 'config.json'),
      `${JSON.stringify({
        version: 2,
        daemon: {
          engineUrl: 'http://localhost:5000',
          mintUrl: 'http://localhost:8085',
          mintUrls: ['http://localhost:8085'],
          autoRetireResolvedConditionInventory: false,
          assetMonitoringEnabled: false,
          nostrRelays: [],
        },
        cli: { trustedEngineUrls: [] },
      })}\n`,
      { mode: 0o600 },
    )
    const result = await runCli(home, [
      '--dry-run',
      'wallet',
      'recover-seed',
      '--wallet-seed-hex-file',
      join(home, 'missing-seed.hex'),
      '--recovery-id',
      'recovery-sat',
      '--mint',
      'https://mint.example',
      '--unit',
      'sat',
      '--acknowledge-seed-disclosure',
    ])
    assert.notEqual(result.code, 0)
    assert.match(`${result.stdout}\n${result.stderr}`, /unit must be msat/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('recover-seed help requires a stable recovery job id across invocations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bitcaster-cli-recovery-help-'))
  try {
    const result = await runCli(home, ['wallet', 'recover-seed', '--help'])
    assert.equal(result.code, 0)
    assert.match(result.stdout, /Stable recovery job id/)
    assert.match(result.stdout, /Reuse it for later\s+invocations until recovery completes/)
    assert.doesNotMatch(result.stdout, /keyset-id/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('real CLI forwards condition and gap to the daemon capability-gated transport', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-cli-scoped-'))
  const conditionId = 'ab'.repeat(32)
  try {
    const seedPath = join(root, 'seed.hex')
    await writeFile(seedPath, '07'.repeat(64), { mode: 0o600 })
    const phrasePath = join(root, 'phrase.txt')
    const phrase =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    await writeFile(phrasePath, phrase, { mode: 0o600 })
    for (const scenario of ['unsupported', 'supported', 'disconnected']) {
      const supported = scenario !== 'unsupported'
      const fromPhrase = scenario === 'disconnected'
      const home = join(root, scenario)
      await bootstrapFreshDaemonProfile({
        directory: home,
        engineBaseUrl: 'https://engine.example',
        mintUrl: 'https://mint.example',
        walletSeedHex: fromPhrase
          ? Buffer.from(seedRecoveryMnemonicBytes(phrase)).toString('hex')
          : '07'.repeat(64),
        nostrSecretKeyHex: 'aa'.repeat(32),
        initializedAtMs: 1,
      })
      if (scenario === 'disconnected') {
        const signer = await runCli(home, ['signer', 'show'], {}, root)
        assert.equal(signer.code, 0, signer.stderr)
        const revision = String(JSON.parse(signer.stdout).revision)
        const disconnected = await runCli(
          home,
          ['signer', 'disconnect', '--expected-revision', revision],
          {},
          root,
        )
        assert.equal(disconnected.code, 0)
        assert.equal(JSON.parse(disconnected.stdout).enabled, false)
      }
      const log = join(root, `requests-${scenario}.jsonl`)
      const loader = join(root, `fetch-${scenario}.mjs`)
      await writeFile(
        loader,
        `
        import { appendFileSync } from 'node:fs';
        globalThis.fetch = async (input) => {
          const url = new URL(String(input));
          if (url.origin !== 'https://mint.example') throw new Error('unexpected mint');
          appendFileSync(${JSON.stringify(log)}, JSON.stringify({ path: url.pathname, condition: url.searchParams.get('condition_id') }) + '\\n');
          if (url.pathname === '/v1/info') return Response.json({ nuts: { CTF: { condition_keyset_filter: ${supported} } } });
          if (url.pathname !== '/v1/conditional_keysets' || url.searchParams.get('condition_id') !== '${conditionId}' || url.searchParams.has('active')) throw new Error('unscoped request');
          return Response.json({ keysets: [], next_cursor: null });
        };
      `,
        { mode: 0o600 },
      )
      const result = await runCli(
        home,
        [
          'wallet',
          'recover-seed',
          ...(fromPhrase
            ? ['--recovery-phrase-file', phrasePath]
            : ['--wallet-seed-hex-file', seedPath]),
          '--recovery-id',
          'scope-forwarding',
          '--mint',
          'https://mint.example',
          '--acknowledge-seed-disclosure',
          '--condition-id',
          conditionId,
          '--gap-limit',
          '701',
        ],
        { NODE_OPTIONS: `--import=${pathToFileURL(loader).href}` },
        root,
      )
      assert.equal(existsSync(log), true, result.stderr)
      const requests = (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      if (supported) {
        assert.equal(result.code, 0, result.stderr)
        assert.ok(
          requests.some(
            (row) => row.path === '/v1/conditional_keysets' && row.condition === conditionId,
          ),
        )
        assert.match(result.stdout, /"gapLimit":\s*701/)
        assert.match(result.stdout, /"scope":\s*"condition"/)
        const database = new DatabaseSync(join(home, 'daemon-state.sqlite'), { readOnly: true })
        try {
          const row = database
            .prepare(
              `SELECT scan_scope, condition_selector, gap_limit, state
            FROM seed_recovery_jobs WHERE recovery_id = ?`,
            )
            .get('scope-forwarding')
          assert.deepEqual(
            { ...row },
            {
              scan_scope: 'condition',
              condition_selector: conditionId,
              gap_limit: 701,
              state: 'completed',
            },
          )
        } finally {
          database.close()
        }
      } else {
        assert.notEqual(result.code, 0)
        assert.match(result.stderr, /condition_keyset_filter support/)
        assert.deepEqual(requests, [{ path: '/v1/info', condition: null }])
      }
      assert.doesNotMatch(result.stdout + result.stderr, /0707070707070707/)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('failed daemon init preserves one JSON object and sends other output to stderr', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'cli-daemon-report-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const report = { ok: true, code: 'init-refused', error: 'Init failed.', info: 7 }
  for (const text of [JSON.stringify(report), 'unfinished {', '[]', '{}\n{}']) {
    const mock = `if (process.argv[1].endsWith('main.js')) {
      await new Promise(resolve => process.stdout.write(${JSON.stringify(text)}, resolve))
      process.exit(1)
    }`
    const result = await runCli(home, ['daemon', 'init'], {
      NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(mock),
    })
    assert.equal(result.code, 1)
    if (text === JSON.stringify(report))
      assert.deepEqual(JSON.parse(result.stdout), { ...report, ok: false })
    else {
      assert.equal(JSON.parse(result.stdout).code, 'cli-error')
      assert.ok(result.stderr.includes(text))
    }
  }
})

test('real CLI all-conditions recovery reports a failed market and exits nonzero', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-cli-all-conditions-'))
  const conditionId = 'cd'.repeat(32)
  try {
    const seedPath = join(root, 'seed.hex')
    await writeFile(seedPath, '07'.repeat(64), { mode: 0o600 })
    const home = join(root, 'home')
    await bootstrapFreshDaemonProfile({
      directory: home,
      engineBaseUrl: 'https://engine.example',
      mintUrl: 'https://mint.example',
      walletSeedHex: '07'.repeat(64),
      nostrSecretKeyHex: 'aa'.repeat(32),
      initializedAtMs: 1,
    })
    const loader = join(root, 'fetch.mjs')
    await writeFile(
      loader,
      `
      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        if (url.origin === 'https://engine.example' && url.pathname === '/api/v1/markets/query') {
          return Response.json({ markets: [{ conditionId: '${conditionId}', outcomes: ['Yes', 'No'] }], nextCursor: null });
        }
        if (url.origin !== 'https://mint.example') throw new Error('unexpected origin');
        if (url.pathname === '/v1/info') return Response.json({ nuts: { CTF: { condition_keyset_filter: true } } });
        if (url.pathname === '/v1/keysets' || url.pathname === '/v1/keys') return Response.json({ keysets: [] });
        if (url.pathname === '/v1/conditional_keysets') throw new Error('mint listing unavailable');
        throw new Error('unexpected mint path ' + url.pathname);
      };
    `,
      { mode: 0o600 },
    )
    const result = await runCli(
      home,
      [
        'wallet',
        'recover-seed',
        '--wallet-seed-hex-file',
        seedPath,
        '--recovery-id',
        'all-conditions-failure',
        '--mint',
        'https://mint.example',
        '--acknowledge-seed-disclosure',
        '--all-conditions',
      ],
      { NODE_OPTIONS: `--import=${pathToFileURL(loader).href}` },
      root,
    )
    assert.notEqual(result.code, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.deepEqual([report.ok, report.code, report.failed], [false, 'cli-error', 1])
    assert.ok(report.error)
    assert.match(result.stdout, /"stage":\s*"listing"/)
    assert.doesNotMatch(result.stdout + result.stderr, /0707070707070707/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function recoveryCli(home: string, seedPath: string, dryRun = true) {
  return runCli(home, [
    ...(dryRun ? ['--dry-run'] : []),
    'wallet',
    'recover-seed',
    '--wallet-seed-hex-file',
    seedPath,
    '--recovery-id',
    'recovery-private',
    '--mint',
    'https://mint.example',
    '--unit',
    'msat',
    '--acknowledge-seed-disclosure',
  ])
}

test('daemon init imports Nostr key files without printing secrets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cli-key-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seed = join(root, 'seed')
  const key = join(root, 'key')
  const password = join(root, 'password')
  await writeFile(seed, 'ab'.repeat(64), { mode: 0o600 })
  const hex = '11'.repeat(32)
  const bytes = Buffer.from(hex, 'hex')
  const nsec = nsecEncode(bytes)
  const right = ' test passphrase '
  const encrypted = encrypt(bytes, right, 1)
  const invalid = 'Private Nostr key is invalid or could not be decrypted.'
  const pairing = '--nostr-secret-key-passphrase-file'
  let profile = 0
  for (const [input, pass, error] of [
    [hex, '', ''],
    [nsec, '', ''],
    [encrypted, right, ''],
    [encrypted, '', pairing],
    [nsec, right, pairing],
    [hex, right, pairing],
    [encrypted, 'wrong passphrase', invalid],
    ['nsec1invalidkey', '', invalid],
  ] as const) {
    const home = join(root, `profile-${++profile}`)
    await writeFile(key, input + '\n', { mode: 0o600 })
    const args = ['daemon', 'init', '--wallet-seed-hex-file', seed, '--nostr-secret-key-file', key]
    if (pass) {
      await writeFile(password, pass + '\r\n', { mode: 0o600 })
      args.push(pairing, password)
    }
    const result = await runCli(home, args, {}, root)
    for (const secret of [input, hex, nsec, pass.trim()].filter(Boolean))
      assert.ok(!(result.stdout + result.stderr).includes(secret))
    assert.equal(result.code === 0, !error)
    if (error) {
      assert.equal(JSON.parse(result.stdout).error, 'Command failed.')
      assert.ok(result.stderr.includes(error))
      assert.ok(!existsSync(home))
    } else {
      assert.ok((await readBootstrappedProfileSecrets(home)).nostrSecretKeyHex === hex)
    }
  }
})

test('daemon init restores a wallet seed from a recovery phrase file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-cli-phrase-init-'))
  try {
    const home = join(root, 'profile')
    const phrasePath = join(root, 'phrase.txt')
    const nostrPath = join(root, 'nostr.hex')
    // A published BIP-39 vector, never a real phrase.
    await writeFile(phrasePath, `${'abandon '.repeat(11)}about\n`, { mode: 0o600 })
    await writeFile(nostrPath, '01'.padStart(64, '0'), { mode: 0o600 })
    const args = ['--recovery-phrase-file', phrasePath, '--nostr-secret-key-file', nostrPath]
    const result = await runCli(home, ['daemon', 'init', ...args], {}, root)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /wallet recover-seed --recovery-phrase-file <path>/)
    const secrets = await readBootstrappedProfileSecrets(home)
    assert.equal(
      secrets.walletSeedHex,
      '5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4',
    )
    assert.equal(secrets.nostrSecretKeyHex, '01'.padStart(64, '0'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('daemon init writes a new recovery phrase file and never prints the phrase', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-cli-new-phrase-'))
  try {
    const home = join(root, 'profile')
    const path = join(root, 'phrase.txt')
    const result = await runCli(
      home,
      ['daemon', 'init', '--new-recovery-phrase-file', path],
      {},
      root,
    )
    assert.equal(result.code, 0, result.stderr)
    const phrase = (await readFile(path, 'utf8')).trim()
    assert.ok(result.stdout.includes(`Recovery phrase file: ${path}\n`))
    assert.match(result.stdout, /Write the recovery phrase on paper\. Then delete the file\./)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(phrase), 'the output holds no phrase')
    assert.equal(
      (await readBootstrappedProfileSecrets(home)).walletSeedHex,
      Buffer.from(seedRecoveryMnemonicBytes(phrase)).toString('hex'),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('daemon init refuses repeated or two seed sources and --dry-run before it creates a phrase file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-cli-phrase-usage-'))
  try {
    const home = join(root, 'profile')
    const path = join(root, 'phrase.txt')
    const seed = ['--wallet-seed-hex-file', join(root, 'seed.hex')]
    const restore = ['--recovery-phrase-file', join(root, 'old.txt')]
    const create = ['--new-recovery-phrase-file', path]
    for (const sources of [
      [...seed, ...restore],
      [...seed, ...create],
      [...restore, ...create],
    ]) {
      const result = await runCli(home, ['daemon', 'init', ...sources], {}, root)
      assert.equal(result.code, 2)
      assert.match(result.stdout, /cannot be used with option/)
    }
    for (const sources of [
      [...restore, ...restore],
      [...create, ...create],
    ]) {
      const result = await runCli(home, ['daemon', 'init', ...sources], {}, root)
      assert.equal(result.code, 2)
      assert.match(result.stdout, /Give this option only once/)
    }
    const dryRun = await runCli(home, ['--dry-run', 'daemon', 'init', ...create], {}, root)
    assert.equal(dryRun.code, 2)
    assert.match(dryRun.stderr, /daemon init refuses --dry-run/)
    await assert.rejects(stat(path), { code: 'ENOENT' })
    await assert.rejects(stat(home), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function runCli(
  home: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
  outputDirectory = home,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extraEnv }
  delete childEnv.NODE_TEST_CONTEXT
  const stdoutPath = join(outputDirectory, `stdout-${Date.now()}-${Math.random()}`)
  const stderrPath = join(outputDirectory, `stderr-${Date.now()}-${Math.random()}`)
  const stdoutFile = await open(stdoutPath, 'wx', 0o600)
  const stderrFile = await open(stderrPath, 'wx', 0o600)
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      join(import.meta.dirname, '..', 'src', 'main.ts'),
      '--datadir',
      home,
      ...args,
    ],
    {
      cwd: join(import.meta.dirname, '..'),
      env: childEnv,
      stdio: ['ignore', stdoutFile.fd, stderrFile.fd],
    },
  )
  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (exitCode) => resolve(exitCode ?? 1))
  })
  await Promise.all([stdoutFile.close(), stderrFile.close()])
  const [stdout, stderr] = await Promise.all([
    readFile(stdoutPath, 'utf8'),
    readFile(stderrPath, 'utf8'),
  ])
  return { code, stdout, stderr }
}
