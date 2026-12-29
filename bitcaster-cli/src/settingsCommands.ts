import { type Command, InvalidArgumentError, Option } from 'commander'
import {
  isLoopbackHttpUrl,
  normalizeEndpointUrl,
} from '@bitcaster-market/client-sdk/engineUrlSecurity'
import { normalizeNostrRelayUrl } from '@bitcaster-market/client-sdk/nostrRelays'
import type { NativeSettingsOptions } from '@bitcaster-market/daemon/nativeSettings'
import type { NativeConfigSnapshot } from '@bitcaster-market/daemon/nativeConfig'
import { printDryRun } from './dryRunPolicy.ts'
import { readPublicMintMetadata } from '@bitcaster-market/client-sdk/mintMetadata'
import {
  NATIVE_SETTING_KEYS,
  nativeSettingOptionFlag,
  nativeSettingEnvironmentVariable,
} from '@bitcaster-market/daemon/nativeConfigLayers'
import { configFilePath } from './config.ts'
import {
  isCliSpawnedDaemonRunning,
  restartDaemon,
  callDaemon,
  daemonSocketPath,
  stopDaemon,
} from './rpc.ts'

interface SettingsCommandContext {
  readonly mintUrl: () => string | undefined
  readonly throwUsage: (message: string) => never
  readonly throwValidation: (message: string) => never
  readonly isDryRun: () => boolean
}

export function registerSettingsCommands(program: Command, context: SettingsCommandContext): void {
  const mint = registerMintCommand(program, context)
  mint
    .command('list')
    .description('List saved mints and the selected mint without network access.')
    .action(async () =>
      printJson((await import('@bitcaster-market/daemon/nativeSettings')).listNativeMints()),
    )
  const mintUrl = (url: string) => normalizeEndpointUrl(url, 'mint URL')
  registerMutation(
    mint,
    'add',
    'Add and select an msat mint.',
    async (url, options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).addNativeMint(url, options),
    mintUrl,
    async (options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).listNativeMints(options),
    context,
  )
  registerMutation(
    mint,
    'select',
    'Select a saved msat mint.',
    async (url, options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).selectNativeMint(url, options),
    mintUrl,
    async (options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).listNativeMints(options),
    context,
  )
  registerMutation(
    mint,
    'remove',
    'Remove a saved mint from configuration.',
    async (url, options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).removeNativeMint(url, options),
    mintUrl,
    async (options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).listNativeMints(options),
    context,
  )

  const relay = program.command('relay').description('Manage saved Nostr relay destinations.')
  relay
    .command('list')
    .description('List saved relays without network access.')
    .action(async () =>
      printJson((await import('@bitcaster-market/daemon/nativeSettings')).listNativeRelays()),
    )
  registerMutation(
    relay,
    'add',
    'Add a Nostr relay.',
    async (url, options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).addNativeRelay(url, options),
    normalizeNostrRelayUrl,
    async (options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).listNativeRelays(options),
    context,
  )
  registerMutation(
    relay,
    'remove',
    'Remove a Nostr relay.',
    async (url, options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).removeNativeRelay(url, options),
    normalizeNostrRelayUrl,
    async (options) =>
      (await import('@bitcaster-market/daemon/nativeSettings')).listNativeRelays(options),
    context,
  )
}

type SettingsMutation = (
  url: string,
  options: NativeSettingsOptions,
) => NativeConfigSnapshot | Promise<NativeConfigSnapshot>

function registerMutation(
  parent: Command,
  name: string,
  description: string,
  operation: SettingsMutation,
  normalizeUrl: (url: string) => string,
  readSettings: (options: NativeSettingsOptions) => unknown,
  context: SettingsCommandContext,
): void {
  parent
    .command(`${name} <url>`)
    .description(description)
    .option(
      '--expected-revision <revision>',
      'Require this saved revision. Use missing for a new config.',
      parseRevision,
    )
    .addHelpText(
      'after',
      '\nSaved settings apply through daemon restart. Stored funds and recovery destinations remain unchanged.',
    )
    .action(async (value: string, options: { expectedRevision?: string }) => {
      const url = normalizeUrl(value)
      const settingsOptions: NativeSettingsOptions =
        options.expectedRevision === undefined
          ? {}
          : {
              expectedRevision:
                options.expectedRevision === 'missing' ? null : options.expectedRevision,
            }
      if (context.isDryRun()) {
        await readSettings(settingsOptions)
        printDryRun(`${parent.name()}.${name}`, { url, ...settingsOptions })
        return
      }
      const snapshot = await operation(url, settingsOptions)
      const daemonRestarted = await applySavedSettings()
      printJson({
        ok: true,
        result: { config: snapshot.config, revision: snapshot.revision, daemonRestarted },
      })
    })
}

export async function applySavedSettings(): Promise<boolean> {
  if (await isCliSpawnedDaemonRunning()) {
    await restartDaemon()
    process.stderr.write('config.json updated; daemon restarted\n')
    return true
  }
  process.stderr.write('config.json updated; restart bitcaster-daemon to apply changes\n')
  return false
}

function parseRevision(value: string): string {
  if (value === 'missing') return value
  if (!/^[0-9a-f]{64}$/.test(value))
    throw new Error('expected revision must be 64 lowercase hex characters or missing')
  return value
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function registerMintCommand(program: Command, context: SettingsCommandContext): Command {
  const mint = program.command('mint').description('Inspect mint metadata and manage saved mints.')
  mint
    .command('info [url]')
    .description('Read public mint capabilities, keysets, fees, and keys.')
    .addHelpText(
      'after',
      '\nPass a mint URL to read it without config. Otherwise, the configured mint URL is used.\nExample:\n  bitcaster-cli mint info https://mint.example',
    )
    .action(async (url?: string) => {
      const configuredMintUrl = url ?? context.mintUrl()
      if (configuredMintUrl === undefined) {
        context.throwUsage(
          'mint info requires a mint URL. Pass one or run bitcaster-cli config set --mint-url <url>.',
        )
      }
      const mintUrl = validatePublicMintUrl(configuredMintUrl, context.throwValidation)
      const metadata = await readPublicMintMetadata(mintUrl)
      process.stdout.write(`${JSON.stringify(metadata, null, 2)}\n`)
    })
  return mint
}

function validatePublicMintUrl(
  value: string,
  throwValidation: SettingsCommandContext['throwValidation'],
): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throwValidation(`Invalid mint URL: ${value}`)
  }
  if (url.protocol !== 'https:' && !isLoopbackHttpUrl(value)) {
    throwValidation('Public mint reads require an https or loopback http URL.')
  }
  return value.replace(/\/+$/, '')
}

type SetCliConfig = (
  command: 'config set' | 'daemon config',
  options: { assetMonitoring?: string },
) => Promise<void>

export function registerDaemonCommand(
  program: Command,
  {
    printDaemonResult,
    printDaemonLogs,
    runDaemonCommand,
    setCliConfig,
    parseNonNegativeIntegerOption,
  }: {
    printDaemonLogs: (lines: number) => Promise<void>
    runDaemonCommand: (args: string[]) => Promise<void>
    printDaemonResult: (promise: Promise<unknown>) => Promise<void>
    setCliConfig: SetCliConfig
    parseNonNegativeIntegerOption: (name: string) => (value: string) => number
  },
): void {
  const daemon = program
    .command('daemon')
    .description('Initialize, configure, and inspect the local daemon.')
    .addHelpText('after', '\nExamples:\n  bitcaster-cli daemon init\n  bitcaster-cli daemon status')

  daemon
    .command('status')
    .description('Show daemon health and runtime status.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli daemon status')
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'daemon.status' }))
    })

  daemon
    .command('config')
    .description('Write setting options to config.json, like config set.')
    .addHelpText('after', configSetHelp())
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli daemon config --engine-url <url> --mint-url <url>',
    )
    .action(async () => {
      await setCliConfig('daemon config', {})
    })

  daemon
    .command('stop')
    .description('Stop the CLI-spawned daemon if it is running.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli daemon stop')
    .action(async () => {
      const result = await stopDaemon()
      process.stdout.write(`${result.message}\n`)
    })

  daemon
    .command('restart')
    .description('Restart the CLI-spawned daemon and wait for health.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli daemon restart')
    .action(async () => {
      await restartDaemon()
      process.stdout.write('daemon restarted\n')
    })

  daemon
    .command('logs')
    .description('Print recent daemon log lines.')
    .option(
      '--lines <n>',
      'Number of log lines to print',
      parseNonNegativeIntegerOption('lines'),
      50,
    )
    .addHelpText('after', '\nExample:\n  bitcaster-cli daemon logs --lines 100')
    .action(async (options: { lines: number }) => {
      await printDaemonLogs(options.lines)
    })

  daemon
    .command('init')
    .description(
      'Initialize daemon profile, wallet seed, Nostr key, and endpoints. Without a seed option, the new wallet has no recovery phrase.',
    )
    .option('--wallet-seed-hex-file <path>', 'File containing wallet seed hex', singleUse)
    .addOption(
      new Option(
        '--recovery-phrase-file <path>',
        'Owner-only file containing an English BIP-39 phrase to restore',
      )
        .argParser(singleUse)
        .conflicts(['walletSeedHexFile', 'newRecoveryPhraseFile']),
    )
    .addOption(
      new Option(
        '--new-recovery-phrase-file <path>',
        'New owner-only file for a new 12-word phrase; the phrase is not printed. Copy it to paper: the CLI cannot export it later',
      )
        .argParser(singleUse)
        .conflicts(['walletSeedHexFile']),
    )
    .option(
      '--nostr-secret-key-file <path>',
      'Owner-only Nostr key file (hex, nsec1 or ncryptsec1). Requires a wallet seed source.',
      singleUse,
    )
    .option(
      '--nostr-secret-key-passphrase-file <path>',
      'Owner-only passphrase file. Required for ncryptsec1 and refused otherwise.',
      singleUse,
    )
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli daemon init --new-recovery-phrase-file ./phrase.txt\n  bitcaster-cli daemon init --recovery-phrase-file ./phrase.txt\n  bitcaster-cli daemon init',
    )
    .action(async (options: DaemonInitOptions) => {
      // Report a socket path over the Unix limit here, not as the failed daemon command.
      daemonSocketPath()
      const passthrough = ['init']
      pushOption(passthrough, '--wallet-seed-hex-file', options.walletSeedHexFile)
      pushOption(passthrough, '--recovery-phrase-file', options.recoveryPhraseFile)
      pushOption(passthrough, '--new-recovery-phrase-file', options.newRecoveryPhraseFile)
      pushOption(passthrough, '--nostr-secret-key-file', options.nostrSecretKeyFile)
      pushOption(
        passthrough,
        '--nostr-secret-key-passphrase-file',
        options.nostrSecretKeyPassphraseFile,
      )
      await runDaemonCommand(passthrough)
      process.stdout.write(`Config: ${configFilePath()}\n`)
    })
}

interface DaemonInitOptions {
  walletSeedHexFile?: string
  recoveryPhraseFile?: string
  newRecoveryPhraseFile?: string
  nostrSecretKeyFile?: string
  nostrSecretKeyPassphraseFile?: string
}

/** Refuse a repeated file option, so that a second file never silently replaces the first. */
function singleUse(value: string, previous: string | undefined): string {
  if (previous !== undefined) throw new InvalidArgumentError('Give this option only once.')
  return value
}

function pushOption(args: string[], flag: string, value: string | undefined): void {
  if (value !== undefined) args.push(flag, value)
}

export function registerConfigCommand(
  program: Command,
  {
    printConfigValue,
    setCliConfig,
  }: {
    printConfigValue: (key: string | undefined) => void
    setCliConfig: SetCliConfig
  },
): void {
  const config = program
    .command('config')
    .description('Inspect and update CLI configuration.')
    .addHelpText(
      'after',
      `
Examples:
  bitcaster-cli config set --engine-url <url>
  bitcaster-cli config set --mint-url <url>
  bitcaster-cli config set --asset-monitoring disabled`,
    )

  config
    .command('get [key]')
    .description(
      'Print the effective value of one setting and its source (default, file, environment, or option), or of all settings.',
    )
    .addHelpText('after', '\nExample:\n  bitcaster-cli config get engineUrl')
    .action((key?: string) => {
      printConfigValue(key)
    })

  config
    .command('set')
    .description('Write setting options to config.json and restart a daemon that the CLI started.')
    .option('--asset-monitoring <enabled|disabled>', 'Asset monitoring. Disabled is privacy mode.')
    .addHelpText('after', configSetHelp())
    .addHelpText('after', '\nExample:\n  bitcaster-cli config set --engine-url <url>')
    .action(async (options: { assetMonitoring?: string }) => {
      await setCliConfig('config set', options)
    })

  config
    .command('path')
    .description('Print the CLI config file path.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli config path')
    .action(() => {
      process.stdout.write(`${configFilePath()}\n`)
    })

  config
    .command('list')
    .description('List the effective value and the source of each setting as JSON.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli config list')
    .action(() => {
      printConfigValue(undefined)
    })
}

function configSetHelp(): string {
  const rows = NATIVE_SETTING_KEYS.map(
    (key) =>
      `  ${key.padEnd(38)} ${nativeSettingOptionFlag(key)}, ${nativeSettingEnvironmentVariable(key)}`,
  )
  return `
Settings (each is also a global option and an environment variable):
${rows.join('\n')}
This command writes only config.json. An environment variable or an option
of another command replaces the file value for that command.`
}
