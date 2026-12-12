import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import {
  NATIVE_SETTING_DIGEST_HEADER,
  NATIVE_SETTING_KEYS,
  applyNativeSettingOverrides,
  nativeSettingEnvironmentVariable,
  nativeSettingLaunchArguments,
  nativeSettingOptionFlag,
  nativeSettingOverrideDigests,
  parseNativeSettingEnvironment,
  parseNativeSettingLaunchArguments,
  parseNativeSettingOptions,
  resolveNativeSettings,
} from '../src/nativeConfigLayers.ts'
import { defaultNativeConfig, parseNativeConfig, type NativeConfig } from '../src/nativeConfig.ts'
import { handleRequest } from '../src/server.ts'

function fileConfig(daemon: Partial<NativeConfig['daemon']>): NativeConfig {
  const config = defaultNativeConfig()
  return parseNativeConfig(JSON.stringify({ ...config, daemon: { ...config.daemon, ...daemon } }))
}

test('one table gives each setting its config key, environment variable, and option', () => {
  assert.deepEqual(
    NATIVE_SETTING_KEYS.map((key) => [
      key,
      nativeSettingEnvironmentVariable(key),
      nativeSettingOptionFlag(key),
    ]),
    [
      ['engineUrl', 'BITCASTER_ENGINE_URL', '--engine-url'],
      ['bitcoinNetwork', 'BITCASTER_BITCOIN_NETWORK', '--bitcoin-network'],
      ['mintUrl', 'BITCASTER_MINT_URL', '--mint-url'],
      [
        'assetMonitoringEnabled',
        'BITCASTER_ASSET_MONITORING_ENABLED',
        '--asset-monitoring-enabled',
      ],
      [
        'autoRetireResolvedConditionInventory',
        'BITCASTER_AUTO_RETIRE_RESOLVED_CONDITION_INVENTORY',
        '--auto-retire-resolved-condition-inventory',
      ],
      ['recoveryIndexRealm', 'BITCASTER_RECOVERY_INDEX_REALM', '--recovery-index-realm'],
      ['tradeNotes', 'BITCASTER_TRADE_NOTES', '--trade-notes'],
    ],
  )
})

test('super chat notes are on by default, and each layer can turn them off', () => {
  assert.deepEqual(resolveNativeSettings({ file: null, environment: {}, options: {} }).tradeNotes, {
    value: 'on',
    source: 'default',
  })
  // A file without the optional key keeps the default.
  assert.equal(defaultNativeConfig().daemon.tradeNotes, undefined)
  const file = fileConfig({ tradeNotes: 'off' })
  assert.deepEqual(resolveNativeSettings({ file, environment: {}, options: {} }).tradeNotes, {
    value: 'off',
    source: 'file',
  })
  const environment = parseNativeSettingEnvironment({ BITCASTER_TRADE_NOTES: 'on' })
  assert.deepEqual(resolveNativeSettings({ file, environment, options: {} }).tradeNotes, {
    value: 'on',
    source: 'environment',
  })
  assert.equal(
    applyNativeSettingOverrides(defaultNativeConfig(), { tradeNotes: 'off' }).daemon.tradeNotes,
    'off',
  )
  assert.throws(
    () => parseNativeSettingOptions({ tradeNotes: 'true' }),
    /option --trade-notes: Invalid tradeNotes: expected on or off/,
  )
  assert.throws(
    () => fileConfig({ tradeNotes: 'disabled' as never }),
    /config.daemon.tradeNotes must be on or off/,
  )
})

test('each higher layer replaces each lower layer: default, file, environment, option', () => {
  const file = fileConfig({
    engineUrl: 'https://file.example',
    recoveryIndexRealm: 'bitcaster-staging',
  })
  const none = resolveNativeSettings({ file: null, environment: {}, options: {} })
  assert.deepEqual(none.engineUrl, { value: 'http://localhost:5000', source: 'default' })
  assert.deepEqual(none.recoveryIndexRealm, { value: 'bitcaster-production', source: 'default' })

  // default < file
  const fromFile = resolveNativeSettings({ file, environment: {}, options: {} })
  assert.deepEqual(fromFile.engineUrl, { value: 'https://file.example', source: 'file' })
  assert.deepEqual(fromFile.recoveryIndexRealm, { value: 'bitcaster-staging', source: 'file' })
  // A file without the optional realm key leaves the default.
  const withoutRealm = resolveNativeSettings({
    file: fileConfig({ engineUrl: 'https://file.example' }),
    environment: {},
    options: {},
  })
  assert.deepEqual(withoutRealm.recoveryIndexRealm, {
    value: 'bitcaster-production',
    source: 'default',
  })

  // file < environment, and default < environment
  const environment = parseNativeSettingEnvironment({
    BITCASTER_ENGINE_URL: 'https://environment.example/',
    BITCASTER_ASSET_MONITORING_ENABLED: 'true',
  })
  const fromEnvironment = resolveNativeSettings({ file, environment, options: {} })
  assert.deepEqual(fromEnvironment.engineUrl, {
    value: 'https://environment.example',
    source: 'environment',
  })
  assert.deepEqual(
    resolveNativeSettings({ file: null, environment, options: {} }).assetMonitoringEnabled,
    {
      value: true,
      source: 'environment',
    },
  )

  // environment < option, file < option, and default < option
  const options = parseNativeSettingOptions({
    engineUrl: 'https://option.example',
    recoveryIndexRealm: 'disabled',
  })
  const fromOption = resolveNativeSettings({ file, environment, options })
  assert.deepEqual(fromOption.engineUrl, { value: 'https://option.example', source: 'option' })
  assert.deepEqual(fromOption.recoveryIndexRealm, { value: 'disabled', source: 'option' })
  assert.deepEqual(
    resolveNativeSettings({ file: null, environment: {}, options }).recoveryIndexRealm,
    { value: 'disabled', source: 'option' },
  )
  // Other variables, such as the daemon passphrase, are not settings.
  assert.deepEqual(parseNativeSettingEnvironment({ BITCASTER_DAEMON_PASSPHRASE: 'secret' }), {})
})

test('automatic retirement of resolved conditions is on by default, and each layer can turn it off', () => {
  // The file that `daemon init` and `config set` write from the defaults.
  assert.equal(defaultNativeConfig().daemon.autoRetireResolvedConditionInventory, true)
  assert.deepEqual(
    resolveNativeSettings({ file: null, environment: {}, options: {} })
      .autoRetireResolvedConditionInventory,
    { value: true, source: 'default' },
  )
  const optedOut = fileConfig({ autoRetireResolvedConditionInventory: false })
  assert.deepEqual(
    resolveNativeSettings({ file: optedOut, environment: {}, options: {} })
      .autoRetireResolvedConditionInventory,
    { value: false, source: 'file' },
  )
  const environment = parseNativeSettingEnvironment({
    BITCASTER_AUTO_RETIRE_RESOLVED_CONDITION_INVENTORY: 'false',
  })
  assert.deepEqual(
    resolveNativeSettings({ file: defaultNativeConfig(), environment, options: {} })
      .autoRetireResolvedConditionInventory,
    { value: false, source: 'environment' },
  )
  const options = parseNativeSettingOptions({ autoRetireResolvedConditionInventory: 'false' })
  assert.deepEqual(
    resolveNativeSettings({ file: null, environment: {}, options })
      .autoRetireResolvedConditionInventory,
    { value: false, source: 'option' },
  )
  // The daemon that the CLI starts receives the opt-out as a run option.
  assert.equal(
    applyNativeSettingOverrides(defaultNativeConfig(), options).daemon
      .autoRetireResolvedConditionInventory,
    false,
  )
})

test('an invalid value refuses with the setting name and its layer', () => {
  assert.throws(
    () => parseNativeSettingEnvironment({ BITCASTER_ENGINE_URL: 'http://engine.example' }),
    /environment variable BITCASTER_ENGINE_URL: Invalid engineUrl: expected https or loopback http URL/,
  )
  assert.throws(
    () => parseNativeSettingEnvironment({ BITCASTER_RECOVERY_INDEX_REALM: 'bitcaster.local' }),
    /environment variable BITCASTER_RECOVERY_INDEX_REALM: Invalid recoveryIndexRealm: expected one of bitcaster-production, bitcaster-staging, bitcaster-local, disabled/,
  )
  assert.throws(
    () => parseNativeSettingOptions({ assetMonitoringEnabled: 'enabled' }),
    /option --asset-monitoring-enabled: Invalid assetMonitoringEnabled: expected true or false/,
  )
  assert.throws(
    () => parseNativeSettingOptions({ mintUrl: '' }),
    /option --mint-url: Invalid mintUrl/,
  )
})

test('the daemon applies the settings that the CLI passes at its start', () => {
  const overrides = {
    ...parseNativeSettingEnvironment({ BITCASTER_MINT_URL: 'https://other-mint.example' }),
    ...parseNativeSettingOptions({
      engineUrl: 'https://option.example',
      recoveryIndexRealm: 'disabled',
    }),
  }
  const args = nativeSettingLaunchArguments(overrides)
  assert.deepEqual(args, [
    '--engine-url=https://option.example',
    '--mint-url=https://other-mint.example',
    '--recovery-index-realm=disabled',
  ])
  assert.deepEqual(parseNativeSettingLaunchArguments(args), overrides)
  assert.deepEqual(parseNativeSettingLaunchArguments(['--engine-url', 'https://option.example']), {
    engineUrl: 'https://option.example',
  })
  assert.throws(
    () => parseNativeSettingLaunchArguments(['--datadir=/tmp/x']),
    /Unknown run option: --datadir/,
  )
  assert.throws(
    () => parseNativeSettingLaunchArguments(['--engine-url=ftp://engine.example']),
    /option --engine-url: Invalid engineUrl/,
  )

  const file = fileConfig({ mintUrl: 'https://mint.example', mintUrls: ['https://mint.example'] })
  const applied = applyNativeSettingOverrides(file, overrides)
  assert.equal(applied.daemon.engineUrl, 'https://option.example')
  assert.equal(applied.daemon.mintUrl, 'https://other-mint.example')
  // The selected mint is always a configured mint; the file keeps its list.
  assert.deepEqual(applied.daemon.mintUrls, ['https://mint.example', 'https://other-mint.example'])
  assert.equal(applied.daemon.recoveryIndexRealm, 'disabled')
  assert.deepEqual(applyNativeSettingOverrides(file, {}), file)
})

test('a running daemon refuses a CLI with other environment or option settings', async () => {
  await withEmptyDaemonHome(assertLaunchSettingsCheck)
})

test('a running daemon accepts a CLI whose other setting only the CLI reads', async () => {
  await withEmptyDaemonHome(async () => {
    const engineUrl = parseNativeSettingOptions({ engineUrl: 'https://option.example' })
    const daemonDigests = nativeSettingOverrideDigests(engineUrl)
    // BITCASTER_TRADE_NOTES=off on one CLI call.
    const cliDigests = nativeSettingOverrideDigests({
      ...parseNativeSettingEnvironment({ BITCASTER_TRADE_NOTES: 'off' }),
      ...engineUrl,
    })
    assert.equal(cliDigests, daemonDigests)
    assert.equal(
      (await health({ [NATIVE_SETTING_DIGEST_HEADER]: cliDigests }, daemonDigests)).status,
      200,
    )
    // A daemon that a CLI with --trade-notes off started accepts a CLI without it.
    const started = nativeSettingOverrideDigests(parseNativeSettingOptions({ tradeNotes: 'off' }))
    assert.equal((await health({}, started)).status, 200)
  })
})

/** The health answer reads the profile; an empty directory has none. */
async function withEmptyDaemonHome(run: () => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'bitcaster-daemon-settings-'))
  const previous = process.env.BITCASTER_DAEMON_HOME
  process.env.BITCASTER_DAEMON_HOME = home
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.BITCASTER_DAEMON_HOME
    else process.env.BITCASTER_DAEMON_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

const RESTART = 'Run bitcaster-cli daemon restart with the settings of this command.'

async function assertLaunchSettingsCheck(): Promise<void> {
  const daemonDigests = nativeSettingOverrideDigests(
    parseNativeSettingOptions({
      engineUrl: 'https://option.example',
      recoveryIndexRealm: 'disabled',
    }),
  )
  // Each override has its own digest, so the header holds no value.
  const digest = (key: string, value: unknown) =>
    createHash('sha256')
      .update(JSON.stringify([key, value]))
      .digest('hex')
  assert.equal(
    daemonDigests,
    `engineUrl=${digest('engineUrl', 'https://option.example')},` +
      `recoveryIndexRealm=${digest('recoveryIndexRealm', 'disabled')}`,
  )

  const same = await health({ [NATIVE_SETTING_DIGEST_HEADER]: daemonDigests }, daemonDigests)
  assert.equal(same.status, 200)

  // The CLI has another engine URL and no realm option.
  const other = await health(
    {
      [NATIVE_SETTING_DIGEST_HEADER]: nativeSettingOverrideDigests({
        engineUrl: 'https://other.example',
      }),
    },
    daemonDigests,
  )
  assert.equal(other.status, 409)
  assert.deepEqual(other.body, {
    ok: false,
    code: 'daemon-settings-mismatch',
    settings: ['engineUrl', 'recoveryIndexRealm'],
    error:
      'bitcaster-daemon runs with other environment or option settings: ' +
      `--engine-url (BITCASTER_ENGINE_URL), --recovery-index-realm (BITCASTER_RECOVERY_INDEX_REALM). ${RESTART}`,
  })
  // The refusal names each setting, never its value.
  assert.equal(JSON.stringify(other.body).includes('example'), false)

  // A client without the header has no overrides.
  const bare = await health({}, daemonDigests)
  assert.equal(bare.status, 409)
  assert.deepEqual((bare.body as { settings?: unknown }).settings, [
    'engineUrl',
    'recoveryIndexRealm',
  ])
  // A daemon without overrides accepts a client without the header.
  assert.equal((await health({}, nativeSettingOverrideDigests({}))).status, 200)
  // A header that is not a list of setting digests, for example the single
  // digest of an older CLI, names no setting.
  const older = await health({ [NATIVE_SETTING_DIGEST_HEADER]: 'ab'.repeat(32) }, daemonDigests)
  assert.deepEqual(older.body, {
    ok: false,
    code: 'daemon-settings-mismatch',
    error: `bitcaster-daemon runs with other environment or option settings. ${RESTART}`,
  })
}

async function health(
  headers: Record<string, string>,
  launchSettingDigests: string,
): Promise<{ status: number; body: unknown }> {
  class Response extends EventEmitter {
    status = 0
    text = ''
    writeHead(status: number) {
      this.status = status
    }
    end(value: string) {
      this.text = value
    }
  }
  const response = new Response()
  const request = Object.assign(
    Readable.from([Buffer.from(JSON.stringify({ method: 'health' }))]),
    {
      method: 'POST',
      url: '/rpc',
      headers: { authorization: 'Bearer test-token', ...headers },
      socket: { remoteAddress: '127.0.0.1' },
    },
  ) as unknown as IncomingMessage
  await handleRequest(request, response as unknown as ServerResponse, 'test-token', {
    launchSettingDigests,
  })
  return { status: response.status, body: JSON.parse(response.text) }
}
