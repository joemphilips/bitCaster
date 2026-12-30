#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import type { RollProgress, RollOrder } from '@bitcaster-market/client-sdk/numericRoll'
import { createSeedRecoveryScanPolicy } from '@bitcaster-market/client-sdk/seedRecoveryScanPolicy'
import { seedRecoveryMnemonicBytes } from '@bitcaster-market/client-sdk/seedRecoveryMnemonic'
import { readOwnerPrivateRecoveryPhraseFile } from '@bitcaster-market/client-sdk/seedRecoveryPhraseFile'
import { deriveRecoveryIndexKeys } from '@bitcaster-market/client-sdk/recoveryIndexDocument'
import {
  RECOVERY_INDEX_REALMS,
  createRecoveryIndexEngineStore,
  type RecoveryIndexRealm,
} from '@bitcaster-market/client-sdk/recoveryIndexEngine'
import { deleteRecoveryIndexDocument } from '@bitcaster-market/client-sdk/recoveryIndexSync'
import { submitOrderWithProgress } from './rpc.ts'

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { normalize, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { stdout as output } from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  BitcasterEngineClient,
  type MarketTagsParams,
  EngineClientError,
  EngineFetchError,
  EngineResponseInvalidError,
  type EngineClientOptions,
} from '@bitcaster-market/client-sdk/engineClient'
import { ASSET_MONITORING_ASSETS_MAX } from '@bitcaster-market/client-sdk/assetMonitoring'
import { decodeCtfRangeOrderFeeFacts } from '@bitcaster-market/client-sdk/ctfRangeOrderFeeComposition'
import { isKind89NostrEvent } from '@bitcaster-market/client-sdk/marketLifecycle'
import { checkMarketThumbnailFile } from '@bitcaster-market/client-sdk/marketThumbnailFile'
import {
  isLoopbackHttpUrl,
  validateMarketCreateEngineUrl,
} from '@bitcaster-market/client-sdk/engineUrlSecurity'
import {
  CashuRequestError,
  payCashuPaymentRequest,
  reviewCashuPaymentRequest,
} from '@bitcaster-market/client-sdk/paymentRequest'
import { readOnchainPayments } from '@bitcaster-market/client-sdk/onchainDeposit'
import {
  NUMERIC_MARKET_DIVISIBILITY,
  formatAmount,
  parseSatsToMsat,
} from '@bitcaster-market/client-sdk/marketUnits'
import {
  MarketFundingCapError,
  requireMarketFundingWithinCap,
} from '@bitcaster-market/client-sdk/marketFundingDelivery'
import { isNumericMarketRoute } from '@bitcaster-market/client-sdk/ctfNumericCondition'
import {
  discoveryLimitPrice,
  fokMinimumHintShares,
} from '@bitcaster-market/client-sdk/fokOrderPreview'
import { assertNewMarketCreationInput } from '@bitcaster-market/client-sdk/marketCreationLimits'
import {
  DEFAULT_MARKET_TAGS,
  normalizeMarketTags,
  MAX_MARKET_CREATION_MATURITY_EPOCH,
} from '@bitcaster-market/client-sdk/marketCreationInput'
import {
  assertOracleExplanationText,
  ORACLE_EXPLANATION_UTF8_BYTES_MAX,
} from '@bitcaster-market/client-sdk/oracleResolutionExplanation'
import type {
  MarketCreationInput,
  SupportedMarketCreationOutcomeType,
  PriceHistoryTimeframe,
  MarketSnapshotReadOptions,
  PreviewFokOrderCapacityRequest,
  PreviewFokOrderRequest,
  OrderStatusResponse,
  CtfRangeOrderFeeFacts,
  AssetMonitoringTimeframe,
} from '@bitcaster-market/client-sdk'
import {
  isWalletPaymentQuote,
  type WalletPaymentQuote,
} from '@bitcaster-market/client-sdk/walletPaymentQuote'
import { Command, CommanderError, Option } from 'commander'
import { decodeOrderQuotePaymentBounds } from '@bitcaster-market/client-sdk/tradeTicket'
import { conditionIdFromMarketId } from '@bitcaster-market/client-sdk/orderRoute'
import {
  isTradeNoteLanguage,
  planTradeNote,
  type TradeNoteLanguage,
  type TradeNoteSkipReason,
} from '@bitcaster-market/client-sdk/tradeNote'
import { configureDataDir, dataDir } from '@bitcaster-market/daemon/dataDir'
import { RECOVERY_INDEX_DISABLED } from '@bitcaster-market/daemon/nativeConfig'
import {
  NATIVE_SETTING_KEYS,
  isNativeSettingKey,
  nativeSettingEnvironmentVariable,
  nativeSettingOptionHelp,
  parseNativeSettingEnvironment,
  parseNativeSettingOptions,
  type NativeSettingOverrides,
  type NativeSettingTexts,
  type ResolvedNativeSettings,
} from '@bitcaster-market/daemon/nativeConfigLayers'
import {
  callDaemon,
  configureDaemonLaunchSettings,
  daemonLogPath,
  DaemonNotReachableError,
  isNetworkFailure,
  preventDaemonAutoStart,
  watchDaemonToOutput,
} from './rpc.ts'
import {
  applyDryRunModes,
  commandPath,
  DRY_RUN_PROGRAM_HELP,
  dryRunRefusal,
  printDryRun,
  unreadDryRunRefusal,
} from './dryRunPolicy.ts'
import {
  readConfig,
  resolveCliSettings,
  validateConfigSettingsWrite,
  writeConfigSettings,
} from './config.ts'
import {
  configureEngineUrlTrust,
  ensureListedEngineUrlTrusted,
  trustWrittenEngineUrl,
} from './engineUrlTrust.ts'
import { registerSignerCommands } from './signerCommands.ts'
import { ContactListError } from '@bitcaster-market/client-sdk/nostrContactList'
import { registerAccountCommands, registerLikedMarketCommands } from './accountCommands.ts'
import { registerMarketChatCommands } from './marketChatCommands.ts'
import {
  CONDITIONAL_KEYSET_FINAL_EXPIRY_WARNING_CODE,
  DAEMON_ACTIVITY_PAGE_SIZE_MAX,
  DAEMON_MARKET_WATCH_CONDITIONS_MAX,
  ORDER_SUBMISSION_UNCERTAIN_CODE,
  numericMarketNoBook,
  validateDaemonWatchCommand,
  validateWalletActivityParams,
  validateWalletActivitySyncParams,
  DAEMON_ACTIVITY_SYNC_ROWS_MAX,
} from '@bitcaster-market/daemon/protocol'
import {
  applySavedSettings,
  registerSettingsCommands,
  registerDaemonCommand,
  registerConfigCommand,
} from './settingsCommands.ts'
import { readCliVersion } from './version.ts'
import type {
  DaemonCommand,
  DaemonResponse,
  DaemonWarning,
  MarketCloseParams,
  MarketCreateParams,
  MarketCreateNativeParams,
  MarketCreationResumeParams,
  MarketFundParams,
  OrderDraftParams,
  OrderFeeConsent,
  QueryMarketsParams,
  ScorePurchaseConsent,
  SubmitOrderParams,
  WalletBulkConsolidationResult,
  WalletConsolidationResult,
  WalletRemovePreview,
} from '@bitcaster-market/daemon/protocol'

const execFileAsync = promisify(execFile)
const cliVersionText = readCliVersion(new URL('../', import.meta.url))
let globalEngineUrl: string | undefined
let globalMintUrl: string | undefined
let globalSettings: ResolvedNativeSettings | undefined
// The option values of `config set` and `daemon config` are values to write, not a layer.
let globalConfigWrite: NativeSettingOverrides = {}
// On `config set`, `--trust-engine-url` trusts only the engine URL that it writes.
let globalTrustWrittenEngineUrl = false
let globalDryRun = false
let globalJson = false

const DIRECT_ENGINE_READ_TIMEOUT_MS = 5_000
const DEFAULT_ORDER_WAIT_TIMEOUT_MS = 30_000
const MAX_ORDER_WAIT_TIMEOUT_MS = 300_000
const ORDER_WAIT_POLL_INTERVAL_MS = 500
const MAX_CASHU_TOKEN_FILE_BYTES = 4 * 1_024 * 1_024
const MAX_WALLET_SEED_FILE_BYTES = 256
const MAX_FEE_CONSENT_FILE_BYTES = 8 * 1_024
const MAX_WALLET_PAYMENT_CONSENT_FILE_BYTES = 16 * 1_024
const MAX_LIGHTNING_INVOICE_FILE_BYTES = 10_000
const TOKEN_FILE_READ_CHUNK_BYTES = 64 * 1_024
const NATIVE_REQUEST_ID_BYTES_MAX = 256
const NATIVE_REQUEST_CURSOR_BYTES_MAX = 4 * 1_024
const NATIVE_REQUEST_PAGE_SIZE_MAX = 256
// Every wire value of the comments sort, checked against the generated type.
const MARKET_COMMENTS_SORTS: Record<NonNullable<MarketSnapshotReadOptions['sort']>, true> = {
  recent: true,
  top: true,
}
const THUMBNAIL_OPTION_HELP =
  'Image file: JPEG, PNG, or WebP, at most 5 MiB. A relative path starts at the current directory'
const NUMERIC_PRICE_HELP =
  'Numeric market: msat for one share of 1000000 msat; without a price, an order takes the preview price plus 5000 msat (Buy) or minus 5000 msat (Sell)'
const NUMERIC_AMOUNT_HELP = 'Numeric market: one share is 1000000 msat'

class DaemonCommandFailure extends Error {}

await main()

async function main(): Promise<void> {
  const program = new Command()
  program
    .name('bitcaster-cli')
    .description('Command-line client for bitCaster markets.')
    .version(cliVersionText, '-V, --version')
    .option(
      '--datadir <path>',
      'Use one directory for config, wallet state, and daemon files. Environment: BITCASTER_DATADIR',
    )
    .option('--dry-run', 'Check a command without acting; see "Dry run" below')
    .option(
      '--trust-engine-url',
      'Trust the engine URL of this command without a prompt, and save it in config.json',
    )
    .option('--json', 'Print JSON output (currently the default)')
    .addHelpText(
      'after',
      '\nA setting option replaces its environment variable, which replaces config.json.',
    )
    .addHelpText('after', '\nLong-running wallet operations are delegated to bitcaster-daemon.')
    .addHelpText('after', DRY_RUN_PROGRAM_HELP)
    .exitOverride()
    // Commander 13 and later refuse excess command-arguments by default. Keep the
    // Commander 12 default, so that the preAction checks see an unread `--dry-run`
    // after "--". A command that sets allowExcessArguments(false) still refuses them.
    .allowExcessArguments()
    .configureOutput({
      writeOut: (str) => process.stdout.write(str),
      writeErr: (str) => process.stderr.write(str),
      outputError: (str, write) => write(str),
    })

  for (const key of NATIVE_SETTING_KEYS) {
    const help = nativeSettingOptionHelp(key)
    program.option(help.flags, help.description)
  }

  program.hook('preAction', (_thisCommand, actionCommand) => {
    const opts = program.opts<
      {
        datadir?: string
        dryRun?: boolean
        json?: boolean
        trustEngineUrl?: boolean
      } & NativeSettingTexts
    >()
    configureDataDir(selectedDataDir(opts.datadir))
    const environment = parseSettingLayer(() => parseNativeSettingEnvironment(process.env))
    const options = parseSettingLayer(() => parseNativeSettingOptions(settingOptionTexts(opts)))
    const writesConfig = commandWritesConfig(actionCommand)
    globalConfigWrite = writesConfig ? options : {}
    const layerOptions = writesConfig ? {} : options
    configureDaemonLaunchSettings({ ...environment, ...layerOptions })
    globalDryRun = opts.dryRun === true
    globalJson = opts.json === true
    // The daemon restart of `config set` checks the effective URL without the option.
    const trustEngineUrl = opts.trustEngineUrl === true
    globalTrustWrittenEngineUrl = trustEngineUrl && writesConfig
    configureEngineUrlTrust({
      trustEngineUrl: trustEngineUrl && !writesConfig,
      dryRun: globalDryRun,
    })
    const unread = unreadDryRunRefusal(process.argv.slice(2), globalDryRun)
    if (unread !== null) throwUsage(unread)
    if (globalDryRun) {
      const refusal = dryRunRefusal(actionCommand)
      if (refusal !== null) throwUsage(refusal)
      preventDaemonAutoStart()
    }
    if (
      globalDryRun &&
      actionCommand.name() === 'profile' &&
      actionCommand.parent?.name() === 'signer'
    )
      return
    globalSettings = resolveCliSettings({
      allowMissing: commandAllowsMissingConfig(actionCommand),
      environment,
      options: layerOptions,
    })
    globalEngineUrl = globalSettings.engineUrl.value
    globalMintUrl = globalSettings.mintUrl.value
    void globalEngineUrl
    void globalMintUrl
    void globalDryRun
    void globalJson
  })

  registerCommands(program)

  try {
    applyDryRunModes(program)
    await program.parseAsync(process.argv)
  } catch (err) {
    if (err instanceof CommanderError) {
      process.exitCode = commanderExitCode(err)
      if (!err.code.startsWith('commander.')) process.stderr.write(err.message + '\n')
      if (process.exitCode) {
        const code = process.exitCode === 3 ? 'cli-input' : 'cli-usage'
        printFailure({ code, error: err.message.replace(/^error: /, '') }, process.exitCode)
      }
      return
    }
    if (err instanceof ContactListError) {
      const code = 'contact-list-' + err.code.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
      return printFailure({ code, error: err.message })
    }
    if (err instanceof DaemonNotReachableError) {
      printFailure({ error: err.message, hint: err.hint })
      return
    }
    if (isEngineHttpError(err))
      return printFailure({ code: err.code, error: engineHttpErrorMessage(err) })
    if (isTimeoutFailure(err))
      return printFailure({
        code: 'engine-deadline',
        error: 'Engine request timed out or stopped.',
      })
    if (err instanceof EngineFetchError)
      return printFailure({ code: 'engine-unreachable', error: 'Cannot reach the engine.' })
    if (err instanceof EngineResponseInvalidError)
      return printFailure({ code: 'engine-response-invalid', error: 'Invalid engine response.' })
    if (err instanceof DaemonCommandFailure)
      return printFailure(isPlainRecord(err.cause) ? err.cause : {})
    if (err instanceof Error) {
      process.stderr.write(`${err.message}\n`)
    }
    printFailure({})
  }
}

function printFailure<T extends object>(
  fields: T & { code?: string; error?: string },
  exit = 1,
): void {
  const code = fields.code ?? 'cli-error'
  let error = fields.error ?? 'Command failed.'
  if (typeof error === 'string') {
    error = error.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/gi, '$1')
    if (
      /\b(?:cashu[AB]|creqA|nsec1|Bearer )\S+|\b(?:secret|token|proofs?)["']?\s*[:=]/i.test(error)
    )
      error = 'Command failed.'
  }
  process.stdout.write(JSON.stringify({ ...fields, ok: false, code, error }) + '\n')
  process.exitCode = exit
}

/** Only `--datadir` or `BITCASTER_DATADIR` selects the data directory, because it holds the file. */
function selectedDataDir(option: string | undefined): string | undefined {
  if (option !== undefined) return option
  const environment = process.env.BITCASTER_DATADIR
  if (environment !== undefined && environment.trim().length === 0) {
    throwUsage('environment variable BITCASTER_DATADIR: data directory must not be empty')
  }
  return environment
}

function parseSettingLayer(parse: () => NativeSettingOverrides): NativeSettingOverrides {
  try {
    return parse()
  } catch (error) {
    throwUsage(errorMessage(error))
  }
}

function settingOptionTexts(opts: NativeSettingTexts): NativeSettingTexts {
  const texts: Partial<Record<keyof NativeSettingTexts, string>> = {}
  for (const key of NATIVE_SETTING_KEYS) {
    const value = opts[key]
    if (value !== undefined) texts[key] = value
  }
  return texts
}

function commandWritesConfig(command: Command): boolean {
  const path = commandPath(command)
  return path === 'config set' || path === 'daemon config'
}

function requireSettings(): ResolvedNativeSettings {
  if (globalSettings === undefined) throw new Error('settings are not resolved')
  return globalSettings
}

function commandAllowsMissingConfig(command: Command): boolean {
  const path = commandPath(command)
  return (
    path === 'completion' ||
    path === 'config path' ||
    path === 'config set' ||
    path === 'market comments' ||
    path === 'market chat read' ||
    path === 'market chat follow' ||
    path === 'market history' ||
    path === 'market attestation' ||
    path === 'market creator' ||
    path === 'market tags' ||
    path === 'market funding' ||
    path === 'mint info' ||
    path === 'mint list' ||
    path === 'mint add' ||
    path === 'mint select' ||
    path === 'mint remove' ||
    path === 'relay list' ||
    path === 'relay add' ||
    path === 'relay remove' ||
    path === 'order preview' ||
    path === 'order capacity' ||
    path === 'daemon init' ||
    path === 'daemon config' ||
    path === 'daemon stop'
  )
}

function registerCommands(program: Command): void {
  program
    .command('health')
    .description('Check daemon RPC health.')
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'health' }))
    })

  const market = registerMarketCommand(program)
  const account = {
    isDryRun: () => globalDryRun,
    publicEngineClient: () => directEngineClient(),
    signedEngineClient,
    printEngineResult: printPublicEngineResult,
    throwUsage,
    throwValidation,
  }
  registerLikedMarketCommands(market, account)
  registerAccountCommands(program, account)
  registerMarketChatCommands(market, {
    printFailure,
    isDryRun: () => globalDryRun,
    engineUrl: () => {
      if (globalEngineUrl === undefined)
        throwUsage(
          'market chat requires an engine URL. Run bitcaster-cli config set --engine-url <url>.',
        )
      return globalEngineUrl
    },
    engineClient: directEngineClient,
    ensureSignedEngineUrl: () => ensureTrustedAuthedEngineUrl('market chat'),
    throwValidation,
  })
  registerSettingsCommands(program, {
    mintUrl: () => globalMintUrl,
    throwUsage,
    throwValidation,
    isDryRun: () => globalDryRun,
  })
  registerWalletCommand(program)
  registerScoreCommand(program)
  registerOrderCommand(program)
  registerDaemonCommand(program, {
    printDaemonResult,
    printDaemonLogs,
    runDaemonCommand,
    setCliConfig,
    parseNonNegativeIntegerOption,
  })
  registerConfigCommand(program, { printConfigValue, setCliConfig })
  registerSignerCommands(program, {
    printFailure,
    isDryRun: () => globalDryRun,
    engineUrl: () => globalEngineUrl,
  })

  program
    .command('completion')
    .description('Shell completion (not yet implemented).')
    .addHelpText('after', '\nExample:\n  bitcaster-cli completion')
    .action(() => {
      process.stdout.write('Shell completion not yet implemented\n')
    })
}

function registerMarketCommand(program: Command): Command {
  const market = program
    .command('market')
    .description('List markets and inspect market details.')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli market list --search weather --limit 5\n  bitcaster-cli market show <condition-id>\n  bitcaster-cli market funding <condition-id>\n  bitcaster-cli market funding-quote <condition-id> --amount-msat 8000\n  bitcaster-cli market fund begin <condition-id> --amount-msat 8000 --max-wallet-debit-msat 8002',
    )
    .action(async () => {
      await queryMarkets({})
    })

  market
    .command('watch [conditionIds...]')
    .description(
      `Watch up to ${DAEMON_MARKET_WATCH_CONDITIONS_MAX} explicit condition IDs or the engine bookmarks as bounded JSON lines.`,
    )
    .option('--liked', 'Read the engine bookmarks at watch start; restart after bookmark edits')
    .addHelpText(
      'after',
      `\nExamples:\n  bitcaster-cli market watch <condition-id> <condition-id>\n  bitcaster-cli market watch --liked\n\nThe bookmarks are read at watch start. Restart the watch after bookmark edits. Above ${DAEMON_MARKET_WATCH_CONDITIONS_MAX} bookmarks, the watch follows the newest ${DAEMON_MARKET_WATCH_CONDITIONS_MAX} and its first line names the count.`,
    )
    .action(async (conditionIds: string[], options: { liked?: boolean }) => {
      if (options.liked && conditionIds.length > 0)
        throwUsage('Specify --liked or explicit condition IDs, not both.')
      if (!options.liked && conditionIds.length === 0)
        throwUsage('Specify --liked or at least one explicit condition ID.')
      const command = validateDaemonWatchCommand({
        method: 'market.watch',
        params: options.liked ? { liked: true } : { conditionIds },
      })
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      const controller = new AbortController()
      const cancel = () => controller.abort()
      process.once('SIGINT', cancel)
      process.once('SIGTERM', cancel)
      try {
        const result = await watchDaemonToOutput(command, output, {
          signal: controller.signal,
        })
        switch (result) {
          case 'complete':
            break
          case 'error':
            process.exitCode = 1
            break
        }
      } catch (error) {
        if (error instanceof CommanderError || !controller.signal.aborted) throw error
      } finally {
        process.removeListener('SIGINT', cancel)
        process.removeListener('SIGTERM', cancel)
      }
    })

  market
    .command('list')
    .description('Query markets with optional search, limit, and lifecycle filters.')
    .option('--search <query>', 'Search query')
    .option('--limit <n>', 'Maximum number of markets', parseIntegerOption('limit'))
    .option('--state <state>', 'Lifecycle state: Open, Closed, or All', parseMarketState)
    .addOption(
      new Option('--numeric <mode>', 'Numeric market filter').choices([
        'exclude',
        'include',
        'only',
      ]),
    )
    .option('--sort <sort>', 'Sort dimension: Trending, Popular, or New', parseMarketSort)
    .option('--tag <tag...>', 'Category tag filter (repeatable)')
    .option('--creator <pubkey>', 'Creator Nostr pubkey filter')
    .option('--cursor <cursor>', 'Pagination cursor')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli market list --state Open --sort Trending\n  bitcaster-cli market list --tag sports',
    )
    .action(async (options: MarketListOptions) => {
      await queryMarkets(options)
    })

  market
    .command('tags')
    .description('List the most used tags with counts of listed markets.')
    .option('--prefix <text>', 'Match the start of a tag')
    .addOption(
      new Option('--state <Open|All>', 'Market state (default: Open)').choices(['Open', 'All']),
    )
    .action(async ({ prefix, state }: MarketTagsParams) => {
      await printPublicEngineResult(() => directEngineClient().getMarketTags({ prefix, state }))
    })

  market
    .command('show <conditionId>')
    .description('Show one market by condition id.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli market show <condition-id>')
    .action(async (conditionId: string) => {
      await printDirectEngineResultOrDaemon(
        () => fetchMarketShowFromEngine(conditionId),
        () => callDaemon({ method: 'markets.show', params: { conditionId } }),
      )
    })

  market
    .command('comments <conditionId>')
    .description('Read public comments for one market by condition id.')
    .option(
      '--minimum-event-order <eventOrder>',
      'Opaque source position required for the snapshot',
    )
    .option('--refresh', 'Capture the current source head before reading the snapshot')
    .addOption(
      new Option(
        '--sort <sort>',
        'recent (the default): oldest first. top: at most 100 by trade value',
      ).choices(Object.keys(MARKET_COMMENTS_SORTS)),
    )
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli market comments <condition-id>\n  bitcaster-cli market comments <condition-id> --sort top',
    )
    .action(async (conditionId: string, options: MarketSnapshotReadOptions) => {
      if (globalEngineUrl === undefined) {
        throwUsage(
          'market comments requires a configured engine URL. Run bitcaster-cli config set --engine-url <url>.',
        )
      }
      const comments = await directEngineClient().getMarketComments(conditionId, options)
      process.stdout.write(`${JSON.stringify(comments, null, 2)}\n`)
    })

  market
    .command('history <conditionId>')
    .description('Read the latest applied public price history for one market.')
    .option(
      '--timeframe <timeframe>',
      'History window: 1h, 24h, 7d, 30d, or all',
      parsePriceHistoryTimeframe,
    )
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli market history <condition-id> --timeframe 30d',
    )
    .action(async (conditionId: string, options: { timeframe?: PriceHistoryTimeframe }) => {
      await printPublicEngineResult(() =>
        directEngineClient().getMarketPriceHistory(conditionId, options.timeframe ?? '7d'),
      )
    })

  market
    .command('attestation <conditionId>')
    .description('Read the public engine attestation for one condition.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli market attestation <condition-id>')
    .action(async (conditionId: string) => {
      await printPublicEngineResult(() => directEngineClient().getConditionAttestation(conditionId))
    })

  market
    .command('creator <pubkey>')
    .description('Read the public market and volume rollup for one creator pubkey.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli market creator <pubkey-hex>')
    .action(async (pubkey: string) => {
      await printPublicEngineResult(() => directEngineClient().getCreatorMarkets(pubkey))
    })

  market
    .command('funding <conditionId>')
    .description('Read public confirmed funding total and revision for one market.')
    .addHelpText(
      'after',
      '\nThis public view does not report whether funding has activated in the matching strategy.',
    )
    .action(async (conditionId: string) => {
      await printPublicEngineResult(
        () => directEngineClient().getMarket(conditionId),
        (marketData) => marketFundingPublicView(marketData, conditionId),
      )
    })

  market
    .command('funding-head <conditionId>')
    .description('Read the local native funding sequence head for one market.')
    .action(async (conditionId: string) => {
      await printContextualFundingDaemonResult(
        callDaemon<{ transferId: string; revision: number } | null>({
          method: 'market.funding.head',
          params: { conditionId },
        }),
        (head) => ({ conditionId, head: head ?? null }),
      )
    })

  market
    .command('funding-quote <conditionId>')
    .description('Preview market funding costs without reserving proofs or sending funds.')
    .requiredOption(
      '--amount-msat <msat>',
      'Requested gross funding amount in msat',
      parseSafeIntegerOption('amount msat'),
    )
    .action(async (conditionId: string, options: MarketFundingQuoteOptions) => {
      const response = await callDaemon<MarketFundingQuote>({
        method: 'market.funding.quote',
        params: { conditionId, requestedAmountMsat: options.amountMsat },
      })
      if (!response.ok) {
        await printDaemonResult(Promise.resolve(response))
        return
      }
      if (!isMarketFundingQuote(response.result)) {
        printFundingFailure('daemon returned an invalid funding quote')
        return
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            result: {
              conditionId,
              requestedAmountMsat: options.amountMsat,
              quote: response.result,
            },
          },
          null,
          2,
        )}\n`,
      )
    })

  const fund = market.command('fund').description('Make one explicit market funding payment.')
  fund
    .command('begin <conditionId>')
    .allowExcessArguments(false)
    .description('Begin a new funding payment with an explicit wallet-debit limit.')
    .requiredOption(
      '--amount-msat <msat>',
      'Requested gross funding amount in msat',
      parseSafeIntegerOption('amount msat'),
    )
    .requiredOption(
      '--max-wallet-debit-msat <msat>',
      'Maximum total wallet debit accepted for this new payment',
      parseSafeIntegerOption('max wallet debit msat'),
    )
    .addHelpText(
      'after',
      '\nIf the result is uncertain, use the reported attempt id with `market fund resume` before starting another payment.',
    )
    .action(async (conditionId: string, options: MarketFundingBeginOptions) => {
      if (globalDryRun) {
        // The real run creates the attempt ID and reads the funding head first.
        printDryRun('market.fund', {
          conditionId,
          attempt: { kind: 'begin', requestedAmount: String(options.amountMsat) },
          maxWalletDebitMsat: options.maxWalletDebitMsat,
        })
        return
      }
      await beginMarketFunding(conditionId, options)
    })

  fund
    .command('resume <conditionId> <transferId>')
    .allowExcessArguments(false)
    .description('Resume the exact persisted funding transfer without creating a new payment.')
    .action(async (conditionId: string, transferId: string) => {
      if (globalDryRun) {
        printDryRun('market.fund', { conditionId, attempt: { kind: 'resume', transferId } })
        return
      }
      await resumeMarketFunding(conditionId, transferId)
    })

  const funderShare = market
    .command('funder-share')
    .description("Read and cash out your share of the bot's fees in markets that you funded.")
  funderShare
    .command('list')
    .allowExcessArguments(false)
    .description('List your share in each market, and each cash-out that is not finished.')
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'funder-shares.list' }))
    })
  funderShare
    .command('cash-out <conditionId>')
    .allowExcessArguments(false)
    .description('Cash out your payable share in one market.')
    .addHelpText(
      'after',
      '\nIf the state is `pending`, run the same command again. It continues the same payment.',
    )
    .action(async (conditionId: string) => {
      const params = { conditionId }
      if (globalDryRun) {
        printDryRun('funder-shares.cash-out', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'funder-shares.cash-out', params }))
    })

  market
    .command('create')
    .allowExcessArguments(false)
    .description('Create a market through the daemon using daemon-held Nostr auth.')
    .option('--condition-id <id>', 'Register an existing mint condition on the engine')
    .option('--creation-id <id>', 'Stable caller-retained ID for a complete native creation')
    .requiredOption('--title <title>', 'Market title')
    .requiredOption('--description <description>', 'Market description')
    .requiredOption('--outcomes <a,b,c>', 'Comma-separated outcome names', parseOutcomeList)
    .option(
      '--tag <tag...>',
      `Free-text tag (repeatable, up to 5 distinct tags). Default suggestions: ${DEFAULT_MARKET_TAGS.map(({ id }) => id).join(', ')}`,
    )
    .option(
      '--outcome-type <type>',
      'Native oracle type: yesno or categorical',
      parseMarketCreationOutcomeType,
    )
    .option(
      '--outcome-color <name=#RRGGBB>',
      'Categorical outcome color (repeatable)',
      collectRepeatedOption,
    )
    .option(
      '--maturity-epoch <epoch>',
      'Native oracle maturity as Unix seconds',
      parseMarketMaturityEpoch,
    )
    .option('--event-id <id>', 'Native oracle event ID (defaults to --creation-id)')
    .option(
      '--relay <url>',
      'Nostr relay URL for native oracle publication (repeatable)',
      collectRepeatedOption,
    )
    .option(
      '--max-wallet-debit-msat <msat>',
      'Maximum wallet debit for a nonzero registration fee',
      parseSafeNonNegativeIntegerOption('max wallet debit msat'),
    )
    .option('--thumbnail <path>', THUMBNAIL_OPTION_HELP)
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli market create --condition-id <condition-id> --title "Question" --description "Details" --outcomes YES,NO\n  bitcaster-cli --dry-run market create --creation-id create-001 --title "Question" --description "Details" --outcomes Yes,No --maturity-epoch 1893456000 --relay wss://relay.example',
    )
    .action(async (options: MarketCreateOptions) => {
      if (options.conditionId !== undefined && options.creationId !== undefined) {
        throwUsage('Specify either --condition-id or --creation-id, not both.')
      }
      const thumbnailPath =
        options.thumbnail === undefined ? undefined : await marketThumbnailPath(options.thumbnail)
      if (options.creationId !== undefined) {
        const creationId = requireNonEmptyCliValue(options.creationId, 'creation id')
        if (options.relay === undefined || options.relay.length === 0) {
          throwUsage('Native market creation requires at least one --relay URL.')
        }
        if (options.maturityEpoch === undefined) {
          throwUsage('Native market creation requires --maturity-epoch.')
        }
        const market = nativeMarketCreationInput(options)
        const params: MarketCreateNativeParams = {
          creationId,
          eventId: requireNonEmptyCliValue(options.eventId ?? creationId, 'event id'),
          market,
          relayUrls: [...options.relay],
          ...(thumbnailPath === undefined ? {} : { thumbnailPath }),
          ...(options.maxWalletDebitMsat === undefined
            ? {}
            : { maxWalletDebitMsat: options.maxWalletDebitMsat }),
        }
        if (globalDryRun) {
          printDryRun('market.create-native', params)
          return
        }
        await ensureTrustedAuthedEngineUrl()
        await printDaemonResult(callDaemon({ method: 'market.create-native', params }))
        return
      }
      if (options.conditionId === undefined) {
        throwUsage(
          'Specify either --condition-id for existing-condition creation or --creation-id for native creation.',
        )
      }
      if (
        options.outcomeType !== undefined ||
        options.outcomeColor !== undefined ||
        options.maturityEpoch !== undefined ||
        options.eventId !== undefined ||
        options.relay !== undefined ||
        options.maxWalletDebitMsat !== undefined
      ) {
        throwUsage('Native creation options require --creation-id.')
      }

      // Keep the existing condition-ID path: check trust before the dry-run result.
      await ensureTrustedAuthedEngineUrl()
      const params: MarketCreateParams = {
        conditionId: options.conditionId,
        title: options.title,
        description: options.description,
        outcomes: options.outcomes,
      }
      if (options.tag !== undefined && options.tag.length > 0)
        params.tags = normalizeMarketTags(options.tag)
      if (thumbnailPath !== undefined) params.thumbnailPath = thumbnailPath
      if (globalDryRun) {
        printDryRun('market.create', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'market.create', params }))
    })

  market
    .command('creation-resume <creationId>')
    .allowExcessArguments(false)
    .description('Resume the exact native market creation saved in this daemon profile.')
    .option(
      '--max-wallet-debit-msat <msat>',
      'Maximum wallet debit for a nonzero registration fee',
      parseSafeNonNegativeIntegerOption('max wallet debit msat'),
    )
    .option(
      '--thumbnail <path>',
      `${THUMBNAIL_OPTION_HELP}. Give the original file; omit to reuse the saved thumbnail`,
    )
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli --dry-run market creation-resume create-001 --max-wallet-debit-msat 1000000',
    )
    .action(async (creationId: string, options: MarketCreationResumeOptions) => {
      const params: MarketCreationResumeParams = {
        creationId: requireNonEmptyCliValue(creationId, 'creation id'),
        ...(options.maxWalletDebitMsat === undefined
          ? {}
          : { maxWalletDebitMsat: options.maxWalletDebitMsat }),
        ...(options.thumbnail === undefined
          ? {}
          : { thumbnailPath: await marketThumbnailPath(options.thumbnail) }),
      }
      if (globalDryRun) {
        printDryRun('market.creation-resume', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'market.creation-resume', params }))
    })

  market
    .command('creation-status <creationId>')
    .description('Read public progress for a native market creation in this daemon profile.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli market creation-status create-001')
    .action(async (creationId: string) => {
      await printDaemonResult(
        callDaemon({
          method: 'market.creation-status',
          params: { creationId: requireNonEmptyCliValue(creationId, 'creation id') },
        }),
      )
    })

  market
    .command('creation-quote')
    .description('Preview native creation fee and preparation debit without reserving proofs.')
    .requiredOption('--outcomes <a,b,c>', 'Comma-separated market outcome names', parseOutcomeList)
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli market creation-quote --outcomes Alpha,Beta,Gamma',
    )
    .action(async (options: MarketCreationQuoteOptions) => {
      await printDaemonResult(
        callDaemon({ method: 'market.creation-quote', params: { outcomes: options.outcomes } }),
      )
    })

  market
    .command('oracle-backup-list')
    .description(
      'Discover safe encrypted oracle backup metadata. History depends on relay retention.',
    )
    .option('--relay <url>', 'Scan one selected relay instead of configured relays')
    .option('--cursor <json>', 'Continue a bound relay discovery page')
    .action(async (options: { relay?: string; cursor?: string }) => {
      let cursor: import('@bitcaster-market/client-sdk').OracleBackupScanCursor | undefined
      if (options.cursor !== undefined) {
        try {
          cursor = JSON.parse(options.cursor)
        } catch {
          throwValidation('Backup cursor must be valid JSON.')
        }
      }
      await printDaemonResult(
        callDaemon({
          method: 'market.oracle-backup-list',
          params: {
            ...(options.relay === undefined ? {} : { relay: options.relay }),
            ...(cursor === undefined ? {} : { cursor }),
          },
        }),
      )
    })
  market
    .command('oracle-backup-restore')
    .description(
      'Refetch and restore one exact encrypted oracle backup with the matching local key.',
    )
    .requiredOption('--event-id <id>', 'Exact encrypted backup event ID')
    .requiredOption('--relay <url>', 'Source relay URL')
    .action(async (options: { eventId: string; relay: string }) => {
      const command = {
        method: 'market.oracle-backup-restore' as const,
        params: { eventId: options.eventId, relay: options.relay },
      }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })
  market
    .command('oracle-backup-status [conditionId]')
    .description(
      'Show durable backup progress for one local oracle or a bounded page of local owners.',
    )
    .option(
      '--cursor <conditionId>',
      'Continue after the last condition ID from a local status page',
    )
    .option(
      '--limit <count>',
      'Local status page size from 1 to 128 (default 32)',
      parseSafeIntegerOption('status page limit'),
    )
    .action(
      async (conditionId: string | undefined, options: { cursor?: string; limit?: number }) => {
        if (
          conditionId !== undefined &&
          (options.cursor !== undefined || options.limit !== undefined)
        )
          throwUsage('--cursor and --limit require status without a condition ID.')
        if (options.cursor !== undefined && !/^[0-9a-f]{64}$/.test(options.cursor))
          throwValidation(
            'Status cursor must be a 64-character lowercase hexadecimal condition ID.',
          )
        if (options.limit !== undefined && (options.limit < 1 || options.limit > 128))
          throwValidation('Status page limit must be from 1 to 128.')
        await printDaemonResult(
          callDaemon({
            method: 'market.oracle-backup-status',
            params:
              conditionId === undefined
                ? {
                    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
                    ...(options.limit === undefined ? {} : { limit: options.limit }),
                  }
                : { conditionId },
          }),
        )
      },
    )
  market
    .command('oracle-backup-retry <conditionId>')
    .description(
      'Retry saved backup bytes, or prepare a pending backup with its matching local key.',
    )
    .action(async (conditionId: string) => {
      const command = { method: 'market.oracle-backup-retry' as const, params: { conditionId } }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })
  market
    .command('announcement-republish <conditionId>')
    .description('Republish the exact saved public oracle announcement to its original relays.')
    .action(async (conditionId: string) => {
      const command = { method: 'market.announcement-republish' as const, params: { conditionId } }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })

  market
    .command('resolution-status <conditionId>')
    .description('Show saved native oracle resolution and independent delivery progress.')
    .action(async (conditionId: string) => {
      await printDaemonResult(
        callDaemon({ method: 'market.resolution-status', params: { conditionId } }),
      )
    })

  market
    .command('close')
    .description(
      'Close a market with a supplied attestation or a native oracle outcome. The mint records the result.',
    )
    .requiredOption('--condition-id <id>', 'Condition id')
    .option('--attestation <event-json|@file>', 'Inline JSON event or @file')
    .option('--outcome <label>', 'Sign an outcome for a market created by this native profile')
    .option('--explanation <text|@file>', 'Optional plain-text explanation for a native outcome')
    .option('--retry', 'Retry the exact saved native oracle publication without signing')
    .option('--republish', 'With --retry, send the exact saved attestation again even if confirmed')
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli --dry-run market close --condition-id cond --attestation @attestation.json',
    )
    .action(async (options: MarketCloseOptions) => {
      if (
        [
          options.attestation !== undefined,
          options.outcome !== undefined,
          options.retry === true,
        ].filter(Boolean).length !== 1
      ) {
        throwUsage('Specify exactly one of --attestation, --outcome, or --retry.')
      }
      if (options.explanation !== undefined && options.outcome === undefined)
        throwUsage('--explanation requires --outcome.')
      if (options.republish === true && options.retry !== true)
        throwUsage('--republish requires --retry.')
      // The daemon sends the result to the mint and the relays. It does not contact the engine.
      if (options.retry === true) {
        const params = {
          conditionId: options.conditionId,
          ...(options.republish === true ? { republish: true } : {}),
        }
        if (globalDryRun) {
          printDryRun('market.attestation-retry', params)
          return
        }
        await printDaemonResult(callDaemon({ method: 'market.attestation-retry', params }))
        return
      }
      if (options.outcome !== undefined) {
        if (options.outcome.trim().length === 0) throwValidation('Outcome must not be empty.')
        const params = {
          conditionId: options.conditionId,
          outcome: options.outcome,
          ...(options.explanation === undefined
            ? {}
            : { explanation: await readOracleExplanationOption(options.explanation) }),
        }
        if (globalDryRun) {
          printDryRun('market.attest', params)
          return
        }
        await printDaemonResult(callDaemon({ method: 'market.attest', params }))
        return
      }
      if (options.attestation === undefined) throwUsage('An attestation is required.')
      const attestationEvent = await parseOracleAttestationOption(options.attestation)
      const params: MarketCloseParams = {
        conditionId: options.conditionId,
        attestationEvent,
      }
      if (globalDryRun) {
        printDryRun('market.close', marketCloseDryRunTemplate(params))
        return
      }
      await printDaemonResult(callDaemon({ method: 'market.close', params }))
    })
  return market
}

interface MarketListOptions {
  numeric?: QueryMarketsParams['numeric']
  search?: string
  limit?: number
  state?: QueryMarketsParams['state']
  sort?: string
  tag?: string[]
  creator?: string
  cursor?: string
}

interface MarketCreateOptions {
  conditionId?: string
  creationId?: string
  title: string
  description: string
  outcomes: string[]
  tag?: string[]
  outcomeType?: SupportedMarketCreationOutcomeType
  outcomeColor?: string[]
  maturityEpoch?: number
  eventId?: string
  relay?: string[]
  maxWalletDebitMsat?: number
  thumbnail?: string
}

interface MarketCreationResumeOptions {
  maxWalletDebitMsat?: number
  thumbnail?: string
}

interface MarketCreationQuoteOptions {
  outcomes: string[]
}

interface MarketCloseOptions {
  conditionId: string
  attestation?: string
  outcome?: string
  explanation?: string
  retry?: boolean
  republish?: boolean
}

interface MarketFundingQuoteOptions {
  amountMsat: number
}

interface MarketFundingBeginOptions {
  amountMsat: number
  maxWalletDebitMsat: number
}

interface MarketFundingQuote {
  grossFundingMsat: number
  sendPreparationFeeMsat: number
  estimatedRecipientReceiveFeeMsat: number
  totalWalletDebitMsat: number
  netFundingMsat: number
}

interface MarketFundingHead {
  transferId: string
  revision: number
}

interface MarketFundingDeliveryResult {
  deliveryId: string
  transferId: string
  state: 'pending' | 'received' | 'credited' | 'rejected'
}

function marketFundingPublicView(market: unknown, conditionId: string): unknown {
  if (market === null) return null
  if (
    !isPlainRecord(market) ||
    market.conditionId !== conditionId ||
    !Number.isSafeInteger(market.ammBotBudgetSubunits) ||
    (market.ammBotBudgetSubunits as number) < 0 ||
    !(market.fundingRevision === null || typeof market.fundingRevision === 'string')
  ) {
    return {
      ok: false,
      code: 'engine-response-invalid',
      error: 'public market funding data is invalid',
    }
  }
  return {
    conditionId,
    ammBotBudgetSubunits: market.ammBotBudgetSubunits,
    fundingRevision: market.fundingRevision,
  }
}

async function printContextualFundingDaemonResult<T>(
  responsePromise: Promise<DaemonResponse<T>>,
  toResult: (result: T | undefined) => unknown,
): Promise<void> {
  const response = await responsePromise
  if (!response.ok) {
    await printDaemonResult(Promise.resolve(response))
    return
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, result: toResult(response.result) }, null, 2)}\n`,
  )
}

async function beginMarketFunding(
  conditionId: string,
  options: MarketFundingBeginOptions,
): Promise<void> {
  try {
    await requireMarketFundingWithinCap(conditionId, options.amountMsat, (id, signal) =>
      directEngineClient().getMarket(id, signal),
    )
  } catch (error) {
    if (!(error instanceof MarketFundingCapError)) throw error
    printFundingFailure(error.message, 'market-funding-refused', {
      conditionId,
      requestedAmountMsat: options.amountMsat,
      botFundingCapMsat: error.capMsat,
    })
    return
  }
  const quoteResponse = await callDaemon<MarketFundingQuote>({
    method: 'market.funding.quote',
    params: { conditionId, requestedAmountMsat: options.amountMsat },
  })
  if (!quoteResponse.ok) {
    await printDaemonResult(Promise.resolve(quoteResponse))
    return
  }
  const quote = quoteResponse.result
  if (!isMarketFundingQuote(quote)) {
    printFundingFailure('daemon returned an invalid funding quote')
    return
  }
  if (quote.totalWalletDebitMsat > options.maxWalletDebitMsat) {
    printFundingFailure(
      'quoted wallet debit exceeds --max-wallet-debit-msat; no funding attempt was started',
      'market-funding-refused',
      {
        conditionId,
        requestedAmountMsat: options.amountMsat,
        maxWalletDebitMsat: options.maxWalletDebitMsat,
        quote,
      },
    )
    return
  }

  const headResponse = await callDaemon<MarketFundingHead | null>({
    method: 'market.funding.head',
    params: { conditionId },
  })
  if (!headResponse.ok) {
    await printDaemonResult(Promise.resolve(headResponse))
    return
  }
  if (!isMarketFundingHead(headResponse.result)) {
    printFundingFailure('daemon returned an invalid funding sequence head')
    return
  }

  const attempt: MarketFundParams['attempt'] = {
    kind: 'begin',
    expectedPreviousTransferId: headResponse.result?.transferId ?? null,
    newAttemptId: randomUUID(),
    requestedAmount: String(options.amountMsat),
  }
  const params: MarketFundParams = {
    conditionId,
    attempt,
    maxWalletDebitMsat: options.maxWalletDebitMsat,
  }

  let response: DaemonResponse<MarketFundingDeliveryResult>
  try {
    response = await callDaemon({ method: 'market.fund', params })
  } catch (error) {
    if (error instanceof CommanderError) throw error
    printFundingUncertain(conditionId, attempt.newAttemptId, options, quote)
    return
  }
  if (!response.ok) {
    printMarketFundingBeginRefusal(response, conditionId, attempt.newAttemptId, options, quote)
    return
  }
  if (!isMarketFundingDeliveryResult(response.result)) {
    printFundingUncertain(conditionId, attempt.newAttemptId, options, quote)
    return
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        result: {
          conditionId,
          attemptId: attempt.newAttemptId,
          expectedPreviousTransferId: attempt.expectedPreviousTransferId,
          requestedAmountMsat: options.amountMsat,
          maxWalletDebitMsat: options.maxWalletDebitMsat,
          quote,
          delivery: response.result,
        },
      },
      null,
      2,
    )}\n`,
  )
}

async function resumeMarketFunding(conditionId: string, transferId: string): Promise<void> {
  try {
    const response = await callDaemon<MarketFundingDeliveryResult>({
      method: 'market.fund',
      params: { conditionId, attempt: { kind: 'resume', transferId } },
    })
    if (!response.ok) {
      printMarketFundingResumeRefusal(response, conditionId, transferId)
      return
    }
    if (!isMarketFundingDeliveryResult(response.result)) {
      printFundingUncertain(conditionId, transferId)
      return
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          result: { conditionId, transferId, delivery: response.result },
        },
        null,
        2,
      )}\n`,
    )
  } catch (error) {
    if (error instanceof CommanderError) throw error
    printFundingUncertain(conditionId, transferId)
  }
}

function printMarketFundingBeginRefusal(
  response: DaemonResponse<unknown>,
  conditionId: string,
  attemptId: string,
  options: MarketFundingBeginOptions,
  quote: MarketFundingQuote,
): void {
  if (isPlainRecord(response.result) && typeof response.result.reclaimTransferId === 'string') {
    const transferId = response.result.reclaimTransferId
    return printFundingFailure(
      response.error ?? 'market funding predecessor requires reclaim',
      response.code,
      {
        conditionId,
        transferId,
        reclaimCommand: `bitcaster-cli wallet reclaim ${transferId}`,
      },
    )
  }
  const transferId =
    isPlainRecord(response.result) && typeof response.result.attemptId === 'string'
      ? response.result.attemptId
      : attemptId
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: false,
        code: response.code ?? 'cli-error',
        error: response.error ?? 'market funding was not confirmed',
        result: {
          conditionId,
          attemptId,
          transferId,
          requestedAmountMsat: options.amountMsat,
          maxWalletDebitMsat: options.maxWalletDebitMsat,
          quote,
          resumeCommand: marketFundingResumeCommand(conditionId, transferId),
        },
      },
      null,
      2,
    )}\n`,
  )
  process.exitCode = 1
}

function printMarketFundingResumeRefusal(
  response: DaemonResponse<unknown>,
  conditionId: string,
  transferId: string,
): void {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: false,
        code: response.code ?? 'cli-error',
        error: response.error ?? 'market funding resume was not confirmed',
        result: {
          conditionId,
          transferId,
          resumeCommand: marketFundingResumeCommand(conditionId, transferId),
        },
      },
      null,
      2,
    )}\n`,
  )
  process.exitCode = 1
}

function printFundingUncertain(
  conditionId: string,
  transferId: string,
  options?: MarketFundingBeginOptions,
  quote?: MarketFundingQuote,
): void {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: false,
        code: 'market-funding-unconfirmed',
        error:
          'funding result is uncertain; resume this exact transfer before starting another payment',
        result: {
          conditionId,
          attemptId: transferId,
          transferId,
          ...(options === undefined
            ? {}
            : {
                requestedAmountMsat: options.amountMsat,
                maxWalletDebitMsat: options.maxWalletDebitMsat,
              }),
          ...(quote === undefined ? {} : { quote }),
          resumeCommand: marketFundingResumeCommand(conditionId, transferId),
        },
      },
      null,
      2,
    )}\n`,
  )
  process.exitCode = 1
}

function printFundingFailure(
  error: string,
  code = 'market-funding-invalid-response',
  result?: unknown,
): void {
  printFailure({ code, error, result })
}

function marketFundingResumeCommand(conditionId: string, transferId: string): string {
  return `bitcaster-cli market fund resume ${conditionId} ${transferId}`
}

function isMarketFundingQuote(value: unknown): value is MarketFundingQuote {
  if (!isPlainRecord(value)) return false
  return (
    Number.isSafeInteger(value.grossFundingMsat) &&
    (value.grossFundingMsat as number) > 0 &&
    Number.isSafeInteger(value.sendPreparationFeeMsat) &&
    (value.sendPreparationFeeMsat as number) >= 0 &&
    Number.isSafeInteger(value.estimatedRecipientReceiveFeeMsat) &&
    (value.estimatedRecipientReceiveFeeMsat as number) >= 0 &&
    Number.isSafeInteger(value.totalWalletDebitMsat) &&
    (value.totalWalletDebitMsat as number) > 0 &&
    Number.isSafeInteger(value.netFundingMsat) &&
    (value.netFundingMsat as number) >= 0
  )
}

function isScorePurchaseConsent(value: unknown): value is ScorePurchaseConsent {
  if (!isPlainRecord(value) || !isPlainRecord(value.request) || !isPlainRecord(value.cost)) {
    return false
  }
  const request = value.request
  const cost = value.cost
  if (
    typeof request.deliveryId !== 'string' ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(request.deliveryId) ||
    !Number.isSafeInteger(request.scorePoints) ||
    (request.scorePoints as number) <= 0 ||
    !Number.isSafeInteger(request.amountMsat) ||
    (request.amountMsat as number) <= 0 ||
    !Number.isSafeInteger(request.purchasedTotalEpoch) ||
    (request.purchasedTotalEpoch as number) < 0 ||
    typeof request.engineBaseUrl !== 'string' ||
    request.engineBaseUrl.length === 0 ||
    typeof request.accountSubject !== 'string' ||
    request.accountSubject.length === 0 ||
    typeof request.mintUrl !== 'string' ||
    request.mintUrl.length === 0 ||
    typeof request.walletId !== 'string' ||
    !/^[0-9a-f]{64}$/.test(request.walletId) ||
    !Number.isSafeInteger(cost.amountMsat) ||
    !Number.isSafeInteger(cost.sendPreparationFeeMsat) ||
    (cost.sendPreparationFeeMsat as number) < 0 ||
    !Number.isSafeInteger(cost.totalWalletDebitMsat) ||
    (cost.totalWalletDebitMsat as number) <= 0
  ) {
    return false
  }
  const amountMsat = (request.scorePoints as number) * 1_000
  const totalWalletDebitMsat =
    (request.amountMsat as number) + (cost.sendPreparationFeeMsat as number)
  return (
    Number.isSafeInteger(amountMsat) &&
    amountMsat === request.amountMsat &&
    cost.amountMsat === request.amountMsat &&
    Number.isSafeInteger(totalWalletDebitMsat) &&
    totalWalletDebitMsat === cost.totalWalletDebitMsat
  )
}

function isMarketFundingHead(value: unknown): value is MarketFundingHead | null {
  if (value === null) return true
  return (
    isPlainRecord(value) &&
    typeof value.transferId === 'string' &&
    Number.isSafeInteger(value.revision) &&
    (value.revision as number) > 0
  )
}

function isMarketFundingDeliveryResult(value: unknown): value is MarketFundingDeliveryResult {
  if (!isPlainRecord(value)) return false
  return (
    typeof value.deliveryId === 'string' &&
    typeof value.transferId === 'string' &&
    (value.state === 'pending' ||
      value.state === 'received' ||
      value.state === 'credited' ||
      value.state === 'rejected')
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function queryMarkets(options: MarketListOptions): Promise<void> {
  const params = marketListDaemonParams(options)
  await printDirectEngineResultOrDaemon(
    () => fetchMarketListFromEngine(options),
    () => callDaemon({ method: 'markets.query', params }),
  )
}

function marketListDaemonParams(options: MarketListOptions): QueryMarketsParams {
  const params: QueryMarketsParams = {}
  if (options.numeric !== undefined) params.numeric = options.numeric
  if (options.search !== undefined) params.search = options.search
  if (options.limit !== undefined) params.limit = options.limit
  if (options.state !== undefined) params.state = options.state
  if (options.cursor !== undefined) params.cursor = options.cursor
  if (options.creator !== undefined) params.creator = options.creator
  if (options.tag !== undefined && options.tag.length > 0) params.tag = options.tag
  const sort = daemonMarketSort(options.sort)
  if (sort !== undefined) params.sort = sort
  return params
}

function daemonMarketSort(value: string | undefined): QueryMarketsParams['sort'] | undefined {
  if (value === undefined) return undefined
  if (isMarketSort(value)) return value
  throwUsage(`Invalid market sort: ${value}`)
}

function isMarketSort(value: string | undefined): value is NonNullable<QueryMarketsParams['sort']> {
  return value === 'Trending' || value === 'Popular' || value === 'New'
}

function registerWalletCommand(program: Command): void {
  const wallet = program
    .command('wallet')
    .description('Read wallet balances and positions, and manage Cashu tokens and operations.')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet balance\n  bitcaster-cli wallet positions\n' +
        '  bitcaster-cli wallet portfolio --timeframe 1W --page-size 100\n' +
        '  bitcaster-cli wallet assets --page-size 100\n' +
        '  bitcaster-cli wallet assets --cursor <nextCursor> --page-size 100\n' +
        '  bitcaster-cli wallet send 25 --mint <url>',
    )

  registerWalletRequestCommand(wallet)
  registerWalletActivityCommand(wallet)
  registerWalletActivitySyncCommand(wallet)

  wallet
    .command('watch')
    .description(
      'Watch local holdings and optional display-only portfolio estimates as JSON lines.',
    )
    .allowExcessArguments(false)
    .action(async () => {
      const command = validateDaemonWatchCommand({ method: 'wallet.watch' })
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      const controller = new AbortController()
      const cancel = () => controller.abort()
      process.once('SIGINT', cancel)
      process.once('SIGTERM', cancel)
      try {
        const result = await watchDaemonToOutput(command, output, {
          signal: controller.signal,
        })
        switch (result) {
          case 'complete':
            break
          case 'error':
            process.exitCode = 1
            break
        }
      } catch (error) {
        if (error instanceof CommanderError || !controller.signal.aborted) throw error
      } finally {
        process.removeListener('SIGINT', cancel)
        process.removeListener('SIGTERM', cancel)
      }
    })

  wallet
    .command('balance')
    .description('Show available wallet balances.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli wallet balance')
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'wallet.balance' }))
    })

  wallet
    .command('positions')
    .description('Show holdings by outcome set and look up closed, winning and losing positions.')
    .option('--offline', 'Skip the catalogue lookup. Show local holdings with market set to null.')
    .allowExcessArguments(false)
    .action(async ({ offline }: { offline?: boolean }) => {
      await printDaemonResult(
        callDaemon({ method: 'wallet.positions', params: offline ? { offline } : undefined }),
      )
    })

  wallet
    .command('portfolio')
    .description('Show local wallet holdings and optional display-only portfolio estimates.')
    .option('--timeframe <timeframe>', 'History timeframe: 1D, 1W, 1M, or ALL')
    .option('--page-size <count>', `Asset page size, from 1 to ${ASSET_MONITORING_ASSETS_MAX}`)
    .allowExcessArguments(false)
    .action(async (options: { timeframe?: string; pageSize?: string }) => {
      const params: {
        timeframe?: AssetMonitoringTimeframe
        pageSize?: number
      } = {}
      const timeframe = parsePortfolioTimeframe(options.timeframe)
      if (timeframe !== undefined) params.timeframe = timeframe
      const pageSize = parseAssetMonitoringPageSize(options.pageSize)
      if (pageSize !== undefined) params.pageSize = pageSize
      await printDaemonResult(
        callDaemon({
          method: 'wallet.portfolio',
          ...(Object.keys(params).length ? { params } : {}),
        }),
      )
    })

  wallet
    .command('assets')
    .description('Show one page of display-only asset estimates; pass nextCursor to continue.')
    .option('--cursor <cursor>', 'Opaque nextCursor returned by a previous wallet assets page')
    .option('--page-size <count>', `Asset page size, from 1 to ${ASSET_MONITORING_ASSETS_MAX}`)
    .allowExcessArguments(false)
    .action(async (options: { cursor?: string; pageSize?: string }) => {
      const params: { cursor?: string; pageSize?: number } = {}
      if (options.cursor !== undefined) params.cursor = options.cursor
      const pageSize = parseAssetMonitoringPageSize(options.pageSize)
      if (pageSize !== undefined) params.pageSize = pageSize
      await printDaemonResult(
        callDaemon({
          method: 'wallet.assets',
          ...(Object.keys(params).length ? { params } : {}),
        }),
      )
    })

  const chain = wallet
    .command('onchain')
    .description('Deposit or withdraw Bitcoin.')
    .addHelpText(
      'after',
      '\nTo deposit:\n' +
        '  1. bitcaster-cli wallet onchain deposit --amount 20000\n' +
        '  2. Send the amount to the printed address. Pay the network fee on top.\n' +
        '  3. bitcaster-cli wallet onchain show <quoteRecordId>\n' +
        '  4. The daemon adds the ecash to the wallet after the confirmations that the mint requires.',
    )
  chain
    .command('withdraw')
    .description('Withdraw Bitcoin. Check a pending payment with wallet pay status <operationId>.')
    .requiredOption('--address <address>', 'Bitcoin address or BIP21 URI')
    .requiredOption('--amount <sat>', 'Whole sats', parseSafeIntegerOption('amount'))
    .option(
      '--fee <index>',
      'Mint fee index (required for multiple options)',
      parseSafeNonNegativeIntegerOption('fee'),
    )
    .allowExcessArguments(false)
    .action(async ({ address, amount, fee }) => {
      const params = { address: requiredArg(address, 'address'), amountSat: amount, feeIndex: fee }
      const method = 'wallet.onchain.quote'
      if (globalDryRun) return printDryRun(method, params)
      type Quote = {
        quoteId?: string
        consent?: WalletPaymentQuote
        feeOptions: { feeIndex: number; feeReserveMsat: number }[]
      }
      let response = await callDaemon<Quote>({ method, params })
      if (response.ok && fee === undefined) {
        const { quoteId, feeOptions } = response.result!
        if (!quoteId || !feeOptions?.length) throw new Error('Invalid withdrawal quote')
        if (feeOptions.length > 1)
          return printDaemonResult(
            Promise.resolve({
              ok: false,
              error: 'Choose a fee index with --fee.',
              result: { feeOptions },
            }),
          )
        fee = feeOptions[0]!.feeIndex
        response = await callDaemon<Quote>({
          method,
          params: { ...params, quoteId, feeIndex: fee },
        })
      }
      if (!response.ok) return printDaemonResult(Promise.resolve(response))
      const { consent, feeOptions } = response.result!
      if (
        !isWalletPaymentQuote(consent) ||
        consent.method !== 'onchain' ||
        !feeOptions?.some(
          (o) => o.feeIndex === fee && o.feeReserveMsat === consent.feeReserveMsat,
        ) ||
        consent.amountMsat !== amount * 1000 ||
        consent.feeIndex !== fee
      )
        throw new Error('Invalid withdrawal quote')
      const { feeIndex, feeReserveMsat, totalWalletDebitMsat, operationId } = consent
      const preview = { feeOptions, feeIndex, feeReserveMsat, totalWalletDebitMsat, operationId }
      await new Promise<void>((resolve, reject) => {
        process.stderr.write(JSON.stringify(preview) + '\n', (error) =>
          error ? reject(error) : resolve(),
        )
      })
      await printDaemonResult(callDaemon({ method: 'wallet.pay.execute', params: { consent } }))
    })
  chain
    .command('deposit')
    .description('Get a Bitcoin address for a deposit. Save the printed quoteId.')
    .requiredOption('--amount <sat>', 'Whole sats that you plan to send')
    .allowExcessArguments(false)
    .action(async ({ amount }) => {
      const params = { amountSat: parseSafeIntegerOption('amount')(amount) }
      const method = 'wallet.onchain.deposit'
      if (globalDryRun) return printDryRun(method, params)
      await printDaemonResult(callDaemon({ method, params }))
    })
  chain
    .command('recover')
    .description('Claim the ecash of a paid deposit, also when this wallet has no record of it.')
    .requiredOption('--quote <id>', 'The quoteId from the deposit output')
    .option(
      '--counter-start <n>',
      'First of 1000 quote keys to scan (default 0)',
      parseSafeNonNegativeIntegerOption('counter start'),
    )
    .allowExcessArguments(false)
    .action(async ({ quote, counterStart }) => {
      const params = { quoteId: requiredArg(quote, 'quote'), counterStart }
      const method = 'wallet.onchain.recover'
      if (globalDryRun) return printDryRun(method, params)
      await printDaemonResult(callDaemon({ method, params }))
    })
  chain
    .command('show')
    .description(
      'Show a deposit and the payments that the mint sees. The status stays unpaid until the payment has enough confirmations.',
    )
    .argument('<quoteRecordId>', 'The quoteRecordId from the deposit output')
    .allowExcessArguments(false)
    .action(async (quoteRecordId) => {
      const response = await callDaemon<{ quoteId: string }>({
        method: 'wallet.onchain.show',
        params: { quoteRecordId },
      })
      // The daemon owns the saved status. A failed display read must not hide it.
      if (!response.ok || !response.result || !globalMintUrl) {
        return printDaemonResult(Promise.resolve(response))
      }
      const payments = await readOnchainPayments(
        globalMintUrl,
        response.result.quoteId,
        quoteRecordId,
      ).catch(() => undefined)
      if (!payments?.length) return printDaemonResult(Promise.resolve(response))
      if (!globalJson) {
        for (const { outpoint, amountMsat, confirmations, eligible } of payments) {
          const unit = confirmations === 1 ? 'confirmation' : 'confirmations'
          process.stderr.write(
            `${outpoint} · ${formatAmount(amountMsat, 'sat')} · ${confirmations} ${unit}` +
              (eligible ? '\n' : ' · below minimum, no credit\n'),
          )
        }
      }
      await printDaemonResult(
        Promise.resolve({ ...response, result: { ...response.result, payments } }),
      )
    })

  const invoice = wallet
    .command('invoice')
    .description('Create and manage durable native BOLT11 invoices.')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet invoice create --amount-msat 25000\n' +
        '  bitcaster-cli wallet invoice show <quote-record-id>\n' +
        '  bitcaster-cli wallet invoice replace <quote-record-id> --amount-msat 30000',
    )

  invoice
    .command('create')
    .description('Create and save a native Lightning invoice for the exact msat amount.')
    .requiredOption('--amount-msat <amountMsat>', 'Invoice amount in millisatoshis')
    .allowExcessArguments(false)
    .action(async (options: { amountMsat: string }) => {
      const params = { amountMsat: parseSafeIntegerOption('amount msat')(options.amountMsat) }
      if (globalDryRun) {
        printDryRun('wallet.invoice.create', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.invoice.create', params }))
    })

  invoice
    .command('show <quoteRecordId>')
    .description('Show one saved invoice without exposing proofs or wallet secrets.')
    .allowExcessArguments(false)
    .action(async (quoteRecordId: string) => {
      await printDaemonResult(
        callDaemon({ method: 'wallet.invoice.show', params: { quoteRecordId } }),
      )
    })

  invoice
    .command('hide <quoteRecordId>')
    .description('Hide an invoice from presentation without disabling recovery.')
    .allowExcessArguments(false)
    .action(async (quoteRecordId: string) => {
      const params = { quoteRecordId }
      if (globalDryRun) {
        printDryRun('wallet.invoice.hide', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.invoice.hide', params }))
    })

  invoice
    .command('replace <quoteRecordId>')
    .description('Hide the previous invoice before creating its replacement.')
    .requiredOption('--amount-msat <amountMsat>', 'Replacement invoice amount in millisatoshis')
    .allowExcessArguments(false)
    .action(async (quoteRecordId: string, options: { amountMsat: string }) => {
      const params = {
        quoteRecordId,
        amountMsat: parseSafeIntegerOption('amount msat')(options.amountMsat),
      }
      if (globalDryRun) {
        printDryRun('wallet.invoice.replace', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.invoice.replace', params }))
    })

  const pay = wallet
    .command('pay')
    .description('Pay a BOLT11 invoice from the configured msat wallet.')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet pay quote --invoice-file invoice.txt > payment-quote.json\n' +
        '  bitcaster-cli wallet pay execute --fee-consent-file payment-quote.json\n' +
        '  bitcaster-cli wallet pay status wallet-melt:<operation-id>',
    )

  pay
    .command('quote')
    .description('Quote the exact wallet debit for a BOLT11 invoice file.')
    .requiredOption('--invoice-file <path>', 'Private file containing the BOLT11 invoice')
    .allowExcessArguments(false)
    .action(async (options: { invoiceFile: string }) => {
      const invoice = await readLightningInvoiceFile(
        requiredArg(options.invoiceFile, 'invoice-file'),
      )
      if (globalDryRun) {
        // The invoice is private. Print only its validated file path.
        printDryRun('wallet.pay.quote', { invoiceFile: options.invoiceFile })
        return
      }
      const response = await callDaemon<WalletPaymentQuote>({
        method: 'wallet.pay.quote',
        params: { invoice },
      })
      if (response.ok && !isWalletPaymentQuote(response.result)) {
        await printDaemonResult(
          Promise.resolve({ ok: false, error: 'daemon returned an invalid wallet payment quote' }),
        )
        return
      }
      await printDaemonResult(Promise.resolve(response))
    })

  pay
    .command('execute')
    .description('Pay the exact saved quote and approve its quoted total wallet debit.')
    .requiredOption(
      '--fee-consent-file <path>',
      'Successful wallet pay quote JSON envelope; required before payment',
    )
    .allowExcessArguments(false)
    .action(async (options: { feeConsentFile: string }) => {
      const consent = await readWalletPaymentQuoteFile(
        requiredArg(options.feeConsentFile, 'fee-consent-file'),
      )
      if (globalDryRun) {
        printDryRun('wallet.pay.execute', {
          operationId: consent.operationId,
          approvedMaxDebitMsat: consent.totalWalletDebitMsat,
        })
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.pay.execute', params: { consent } }))
    })

  pay
    .command('status <operationId>')
    .description('Read the local status of one saved wallet payment operation.')
    .allowExcessArguments(false)
    .action(async (operationId: string) => {
      await printDaemonResult(callDaemon({ method: 'wallet.pay.status', params: { operationId } }))
    })

  wallet
    .command('receive')
    .description('Swap a Cashu token into the wallet. The amount shown is after mint fees.')
    .option('--token-file <path>', 'Owner-only file containing the Cashu token')
    .option('--condition-id <id>', 'Condition id for outcome-token imports')
    .option('--outcome-set <id>', 'Outcome set id for outcome-token imports')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet receive --token-file ./token.cashu\n  bitcaster-cli wallet receive --token-file ./outcome.cashu --condition-id cond --outcome-set YES',
    )
    .allowExcessArguments(false)
    .action(async (options: { tokenFile?: string; conditionId?: string; outcomeSet?: string }) => {
      if (options.tokenFile === undefined) {
        throwUsage('wallet receive requires --token-file')
      }
      const importedToken = await readPrivateTokenFile(options.tokenFile)
      const outcome: { conditionId?: string; outcomeSetId?: string } = {}
      if (options.conditionId !== undefined) outcome.conditionId = options.conditionId
      if (options.outcomeSet !== undefined) outcome.outcomeSetId = options.outcomeSet
      if (!!outcome.conditionId !== !!outcome.outcomeSetId) {
        throwUsage(
          'wallet receive outcome-token imports require both --condition-id and --outcome-set',
        )
      }
      if (globalDryRun) {
        // The token is a bearer value. Print only its validated file path.
        printDryRun('wallet.receive', { tokenFile: options.tokenFile, ...outcome })
        return
      }
      await printDaemonResult(
        callDaemon({ method: 'wallet.receive', params: { token: importedToken, ...outcome } }),
      )
    })

  wallet
    .command('recover-seed')
    .description(
      'Recover regular msat proofs with an explicit gap limit, and market positions with --all-conditions or --condition-id. Supply exactly one owner-only seed or phrase file.',
    )
    .option(
      '--wallet-seed-hex-file <path>',
      'Owner-only file containing the 64-byte wallet seed as lowercase hex',
    )
    .option('--recovery-phrase-file <path>', 'Owner-only file containing an English BIP-39 phrase')
    .requiredOption(
      '--recovery-id <id>',
      'Stable recovery job id. Reuse it for later invocations until recovery completes',
    )
    .requiredOption('--mint <url>', 'Canonical mint origin')
    .option('--unit <unit>', 'Product mint unit: msat', 'msat')
    .option('--condition-id <id>', 'Selected condition (requires approved mint discovery support)')
    .option(
      '--all-conditions',
      'Also restore market positions: probe every catalogue market at the mint (discloses outputs of this seed to the mint)',
    )
    .option('--gap-limit <count>', 'Consecutive unsigned positions before stopping', '300')
    .option(
      '--acknowledge-seed-disclosure',
      'Acknowledge that recovery discloses deterministic proof candidates to the mint',
    )
    .allowExcessArguments(false)
    .action(
      async (options: {
        walletSeedHexFile?: string
        recoveryPhraseFile?: string
        recoveryId: string
        mint: string
        unit: string
        conditionId?: string
        allConditions?: boolean
        gapLimit: string
        acknowledgeSeedDisclosure?: boolean
      }) => {
        if (
          (options.walletSeedHexFile === undefined) ===
          (options.recoveryPhraseFile === undefined)
        ) {
          throwUsage(
            'wallet recover-seed requires exactly one of --wallet-seed-hex-file or --recovery-phrase-file',
          )
        }
        if (options.acknowledgeSeedDisclosure !== true) {
          throwUsage('wallet recover-seed requires --acknowledge-seed-disclosure')
        }
        if (options.unit !== 'msat') {
          throwUsage('wallet recover-seed unit must be msat')
        }
        if (!/^[1-9][0-9]*$/.test(options.gapLimit))
          throwUsage('recover-seed gap limit must be a positive integer')
        if (options.allConditions === true && options.conditionId !== undefined)
          throwUsage('wallet recover-seed accepts --condition-id or --all-conditions, not both')
        const scanPolicy = createSeedRecoveryScanPolicy({
          conditionId: options.conditionId,
          gapLimit: Number(options.gapLimit),
        })
        if (globalDryRun) {
          // Validate the seed or phrase file. Never print the seed.
          if (options.walletSeedHexFile !== undefined)
            await readPrivateWalletSeedFile(options.walletSeedHexFile)
          else
            seedRecoveryMnemonicBytes(
              await readOwnerPrivateRecoveryPhraseFile(options.recoveryPhraseFile!),
            )
          printDryRun('wallet.recover-seed', {
            recoveryId: options.recoveryId,
            mintUrl: options.mint,
            unit: options.unit,
            disclosureAcknowledged: true,
            scanPolicy,
            allConditions: options.allConditions === true,
          })
          return
        }
        await runDaemonCommand([
          'recover-seed',
          ...(options.walletSeedHexFile !== undefined
            ? ['--wallet-seed-hex-file', options.walletSeedHexFile]
            : ['--recovery-phrase-file', options.recoveryPhraseFile!]),
          '--recovery-id',
          options.recoveryId,
          '--mint',
          options.mint,
          '--unit',
          options.unit,
          '--acknowledge-seed-disclosure',
          '--gap-limit',
          String(scanPolicy.gapLimit),
          ...(scanPolicy.scope === 'condition' ? ['--condition-id', scanPolicy.conditionId] : []),
          ...(options.allConditions === true ? ['--all-conditions'] : []),
        ])
      },
    )

  const backup = wallet
    .command('backup')
    .description('Manage the encrypted recovery index of a seed at the engine.')
  backup
    .command('status')
    .description(
      'Show the recovery index writer of the daemon: the realm and whether the engine lists every keyset that this wallet used. The daemon writes the index when it starts and when the wallet first uses a keyset.',
    )
    .addHelpText('after', '\nExample:\n  bitcaster-cli wallet backup status')
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'wallet.backup.status' }))
    })
  backup
    .command('delete')
    .description(
      'Delete the engine recovery index of one seed. The engine keeps a tombstone. A browser that holds the seed writes the index again at its next upload. Supply exactly one owner-only seed or phrase file.',
    )
    .option(
      '--wallet-seed-hex-file <path>',
      'Owner-only file containing the 64-byte wallet seed as lowercase hex',
    )
    .option('--recovery-phrase-file <path>', 'Owner-only file containing an English BIP-39 phrase')
    .addOption(
      new Option(
        '--realm <realm>',
        'Recovery index realm of the engine. The default is the configured realm.',
      ).choices(Object.values(RECOVERY_INDEX_REALMS)),
    )
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli wallet backup delete --recovery-phrase-file ./phrase.txt',
    )
    .action(
      async (options: {
        walletSeedHexFile?: string
        recoveryPhraseFile?: string
        realm?: RecoveryIndexRealm
      }) => {
        if (
          (options.walletSeedHexFile === undefined) ===
          (options.recoveryPhraseFile === undefined)
        ) {
          throwUsage(
            'wallet backup delete requires exactly one of --wallet-seed-hex-file or --recovery-phrase-file',
          )
        }
        const seed =
          options.walletSeedHexFile !== undefined
            ? new Uint8Array(
                Buffer.from(await readPrivateWalletSeedFile(options.walletSeedHexFile), 'hex'),
              )
            : seedRecoveryMnemonicBytes(
                await readOwnerPrivateRecoveryPhraseFile(options.recoveryPhraseFile!),
              )
        const realm = options.realm ?? configuredRecoveryIndexRealm()
        const keys = deriveRecoveryIndexKeys(seed, realm)
        if (globalDryRun) {
          // The request key is public. Never print the seed.
          printDryRun('wallet.backup.delete', {
            realm,
            requestPublicKey: keys.locatorPublicKey,
          })
          return
        }
        if (globalEngineUrl === undefined) throw new Error('engine URL is not configured')
        // The seed signs this request, and the URL can come from any layer.
        await ensureTrustedAuthedEngineUrl('wallet backup delete')
        const result = await deleteRecoveryIndexDocument(
          createRecoveryIndexEngineStore({
            engineBaseUrl: globalEngineUrl,
            realm,
            keys,
            fetchImpl: (input, init) =>
              fetch(input, {
                ...init,
                signal: init?.signal ?? AbortSignal.timeout(DIRECT_ENGINE_READ_TIMEOUT_MS),
              }),
          }),
        )
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      },
    )

  wallet
    .command('send <amountSats>')
    .allowExcessArguments(false)
    .description('Prepare an ecash send operation for the requested amount.')
    .option('--mint <url>', 'Mint URL')
    .option('--operation-id <id>', 'Operation id')
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli --dry-run wallet send 25 --mint https://mint.example',
    )
    .action(async (amountSats: string, options: { mint?: string; operationId?: string }) => {
      const params: { amountMsat: number; mintUrl?: string; operationId?: string } = {
        amountMsat: parseSatsToMsat(amountSats),
      }
      if (options.mint !== undefined) params.mintUrl = options.mint
      if (options.operationId !== undefined) params.operationId = options.operationId
      if (globalDryRun) {
        printDryRun('wallet.send', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.send', params }))
    })

  wallet
    .command('reclaim <transferId>')
    .allowExcessArguments(false)
    .description('Cancel a bearer transfer or preview a rejected funding reclaim.')
    .option(
      '--fee-msat <amount>',
      'Reclaim rejected funding at this exact fee.',
      parseSafeNonNegativeIntegerOption('fee msat'),
    )
    .addHelpText('after', '\nExample:\n  bitcaster-cli wallet reclaim <transfer-id>')
    .action(async (transferId: string, options: { feeMsat?: number }) => {
      const params = { transferId, feeMsat: options.feeMsat }
      if (globalDryRun) {
        printDryRun('wallet.reclaim', params)
        return
      }
      await printDaemonResult(
        callDaemon({ method: 'wallet.reclaim', params }).then((response) => {
          if (
            !response.ok ||
            !isPlainRecord(response.result) ||
            response.result.recipientRejection !== 'market-funding-rejected'
          )
            return response
          const { deliveryState, returnedAmount, receiveFee } = response.result
          return { ...response, result: { deliveryState, returnedAmount, receiveFee } }
        }),
      )
    })

  registerWalletSplitCommand(wallet, 'split')
  registerConsolidateCommand(wallet, 'consolidate')

  wallet
    .command('retire-condition <conditionId>')
    .allowExcessArguments(false)
    .description('Redeem winning condition proofs and retain losing proofs for audit.')
    .option(
      '--acknowledge',
      'Acknowledge the current condition, action, and estimated mint fee, then execute.',
    )
    .addHelpText(
      'after',
      '\nRun without --acknowledge to preview the current action and fee.\n' +
        'The result comes from the mint record, or else from the oracle attestation on the\n' +
        'configured Nostr relays. The command verifies it and does not need the engine.\n' +
        'Example:\n  bitcaster-cli wallet retire-condition <condition-id>',
    )
    .action(async (conditionId: string, options: { acknowledge?: boolean }) => {
      const params = { conditionId, acknowledge: options.acknowledge === true }
      if (globalDryRun) {
        printDryRun('wallet.retireCondition', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.retireCondition', params }))
    })

  wallet
    .command('claim <conditionId> <outcomeCollection>')
    .allowExcessArguments(false)
    .description(
      'Claim one exact outcome collection. Return operation IDs and oracle verification status.',
    )
    .addHelpText(
      'after',
      '\nThe result comes from the mint record, or else from the oracle attestation on the\n' +
        'configured Nostr relays. The command does not need the engine.\n' +
        'Example:\n  bitcaster-cli wallet claim <condition-id> Alpha\n  bitcaster-cli wallet operations --kind ctf-redeem',
    )
    .action(async (conditionId: string, outcomeCollection: string) => {
      if (
        !/^[0-9a-f]{64}$/i.test(conditionId) ||
        outcomeCollection.length === 0 ||
        outcomeCollection.length > 16384 ||
        outcomeCollection
          .split('|')
          .some((outcome) => outcome.length === 0 || outcome.trim() !== outcome) ||
        new Set(outcomeCollection.split('|')).size !== outcomeCollection.split('|').length
      ) {
        throwUsage('wallet claim requires a condition id and an exact outcome collection')
      }
      const params = { conditionId: conditionId.toLowerCase(), outcomeCollection }
      if (globalDryRun) {
        printDryRun('wallet.claimPosition', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.claimPosition', params }))
    })

  wallet
    .command('remove-preview <conditionId> <outcomeCollection>')
    .description('Preview one exact verified losing batch. Keep the JSON for acknowledgement.')
    .allowExcessArguments(false)
    .action(async (conditionId: string, outcomeCollection: string) => {
      if (
        !/^[0-9a-f]{64}$/i.test(conditionId) ||
        !outcomeCollection ||
        outcomeCollection.length > 16384 ||
        outcomeCollection.split('|').some((part) => !part || part.trim() !== part) ||
        new Set(outcomeCollection.split('|')).size !== outcomeCollection.split('|').length
      )
        throwUsage('wallet remove-preview requires an exact condition and outcome collection')
      const params = { conditionId: conditionId.toLowerCase(), outcomeCollection }
      if (globalDryRun) {
        printDryRun('wallet.removePreview', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.removePreview', params }))
    })

  wallet
    .command('remove')
    .description(
      'Retire only the acknowledged preview batch. Keep raw proofs and operation history.',
    )
    .requiredOption(
      '--preview-file <path>',
      'File containing a successful remove-preview JSON result',
    )
    .requiredOption(
      '--acknowledge-loss',
      'Explicitly acknowledge retirement of this exact losing batch',
    )
    .allowExcessArguments(false)
    .action(async (options: { previewFile: string; acknowledgeLoss: boolean }) => {
      const preview = await readRemovalPreviewFile(options.previewFile)
      const params = { preview, acknowledge: true as const }
      if (options.acknowledgeLoss !== true) throwUsage('wallet remove requires --acknowledge-loss')
      if (globalDryRun) {
        printDryRun('wallet.removePosition', params)
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.removePosition', params }))
    })

  wallet
    .command('operations')
    .description('List prepared or recoverable wallet operations.')
    .option('--kind <kind>', 'Operation kind')
    .option('--state <state>', 'Operation state')
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli wallet operations --kind wallet-send --state prepared',
    )
    .action(async (options: { kind?: string; state?: string }) => {
      const params: { kind?: string; state?: string } = {}
      if (options.kind !== undefined) params.kind = options.kind
      if (options.state !== undefined) params.state = options.state
      await printDaemonResult(callDaemon({ method: 'wallet.operations', params }))
    })

  wallet
    .command('recover')
    .allowExcessArguments(false)
    .description('Resume or recover incomplete wallet operations.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli wallet recover')
    .action(async () => {
      if (globalDryRun) {
        printDryRun('wallet.recover')
        return
      }
      await printDaemonResult(callDaemon({ method: 'wallet.recover' }))
    })
}

function registerWalletActivitySyncCommand(wallet: Command): void {
  wallet
    .command('activity-sync')
    .description(
      'Import encrypted relay Activity for the selected wallet. Publish only with --publish.',
    )
    .option('--wallet-id <walletId>', 'Require the selected canonical wallet ID')
    .option(
      '--limit <count>',
      `Native rows in the sync window, 1..${DAEMON_ACTIVITY_SYNC_ROWS_MAX} (default: 100)`,
    )
    .option('--publish', 'Publish the bounded merged snapshot as an explicit best-effort action')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet activity-sync\n  bitcaster-cli wallet activity-sync --limit 50 --publish\n\nUses the selected enabled signer and configured relays. Default sync imports only.\nEach relay envelope contains at most 500 rows. Select at most 16 configured relays.\nNative history remains retained locally.\nPublication preserves observed other-wallet and legacy rows, or refuses an unsafe snapshot.\nThe encrypted payload is limited to 65535 bytes. Overflow refuses publication.\nThe JSON result separates imports from relay acknowledgements and reports truncation.\nPublication has a remaining read-to-publish race. Sync does not promise complete history.\nUse wallet activity for an offline local read.',
    )
    .action(async (options: { walletId?: string; limit?: string; publish?: boolean }) => {
      let params: ReturnType<typeof validateWalletActivitySyncParams>
      try {
        params = validateWalletActivitySyncParams({
          ...(options.walletId === undefined ? {} : { walletId: options.walletId }),
          ...(options.limit === undefined
            ? {}
            : { limit: /^\d+$/.test(options.limit) ? Number(options.limit) : NaN }),
          ...(options.publish === undefined ? {} : { publish: options.publish }),
        })
      } catch {
        throwUsage('Invalid Wallet Activity sync options')
      }
      const command: DaemonCommand = {
        method: 'wallet.activity-sync',
        ...(Object.keys(params).length === 0 ? {} : { params }),
      }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })
}

function registerWalletActivityCommand(wallet: Command): void {
  wallet
    .command('activity')
    .description('Read one local Activity page for the selected wallet as JSON.')
    .option('--wallet-id <walletId>', 'Require the selected canonical wallet ID')
    .option('--cursor <cursor>', 'Continue with the previous nextCursor')
    .option(
      '--page-size <count>',
      `Rows per page, 1..${DAEMON_ACTIVITY_PAGE_SIZE_MAX} (default: 25)`,
    )
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet activity --page-size 25\n' +
        '  bitcaster-cli wallet activity --cursor <nextCursor>\n' +
        '\nOutput: { ok, result: { items, nextCursor, hasMore } }.\n' +
        'Each item has id, walletId, type, amountSubunits (msats), baseAsset, date, and status.\n' +
        'score_purchase = Participation Score purchase / Participation Score の購入.\n' +
        'Optional identifiers can be unavailable. The read uses retained local display rows.\n' +
        'Activity is display data. It is not a spendable balance or a complete lifetime audit.',
    )
    .action(async (options: { walletId?: string; cursor?: string; pageSize?: string }) => {
      let params: ReturnType<typeof validateWalletActivityParams>
      try {
        params = validateWalletActivityParams({
          ...(options.walletId === undefined ? {} : { walletId: options.walletId }),
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
          ...(options.pageSize === undefined
            ? {}
            : { pageSize: /^\d+$/.test(options.pageSize) ? Number(options.pageSize) : NaN }),
        })
      } catch {
        throwUsage('Invalid Wallet Activity options')
      }
      const command: DaemonCommand = {
        method: 'wallet.activity',
        ...(Object.keys(params).length === 0 ? {} : { params }),
      }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })
}

function registerWalletRequestCommand(wallet: Command): void {
  const request = wallet
    .command('request')
    .description('Create or pay Cashu requests in msat at the configured mint.')
    .addHelpText(
      'after',
      '\nThe selected daemon profile owns the wallet, mint, and receive identity.\n' +
        'Pay reads a private file with the encoded request. Use --dry-run to review it.\n' +
        'Create returns encoded for sharing. Status reports durable receipt progress.\n' +
        '\nExamples:\n  bitcaster-cli wallet request create\n' +
        '  bitcaster-cli wallet request status <request-id>\n' +
        '  bitcaster-cli wallet request list --page-size 32\n' +
        '  bitcaster-cli wallet request recover <request-id>\n' +
        '  bitcaster-cli wallet request watch <request-id>',
    )
  request
    .command('pay')
    .description(
      'Pay a Cashu request over Nostr (NIP-17). Check the amount, unit and mint before you confirm.',
    )
    .requiredOption('--request-file <path>', 'Private file containing the encoded Cashu request')
    .option('--amount-sats <sats>', 'Amount in sats for an amountless request')
    .option('--operation-id <id>', 'Reuse the original transfer when retrying the same request')
    .option('--confirm', 'Send the payment after review')
    .allowExcessArguments(false)
    .action(payWalletRequest)
  registerWalletRequestCreate(request)
  registerWalletRequestStatusAndRecovery(request)
  registerWalletRequestList(request)
  registerWalletRequestWatch(request)
}

async function payWalletRequest(options: {
  requestFile: string
  operationId?: string
  amountSats?: string
  confirm?: boolean
}): Promise<void> {
  if (!globalMintUrl) throwValidation('Configure a mint before paying a request.')
  const encoded = await readPrivateTokenFile(options.requestFile).catch(() =>
    throwValidation('Use a readable private request file (mode 600).'),
  )
  let operationId = options.operationId
  let mintRefused = false
  // The SDK maps every send callback failure to CashuRequestError('send').
  let startupRefusal: CommanderError | undefined
  try {
    const input = {
      encoded,
      allowLoopbackRelay: isLoopbackHttpUrl(globalMintUrl),
      mintUrl: globalMintUrl,
      amountMsat:
        options.amountSats === undefined ? undefined : parseSatsToMsat(options.amountSats),
    }
    const preview = reviewCashuPaymentRequest(input)
    if (preview.amountMsat === null)
      throwValidation('Enter --amount-sats for an amountless payment request.')
    const suffix = sha256Hex(`${encoded}:${preview.amountMsat}`).slice(0, 16)
    if (
      operationId !== undefined &&
      (!/^wallet-send-[0-9a-f-]{36}-[0-9a-f]{16}$/.test(operationId) ||
        !operationId.endsWith(`-${suffix}`))
    )
      throwUsage('--operation-id must match this payment request and amount.')
    operationId ??= `wallet-send-${randomUUID()}-${suffix}`
    if (globalDryRun) {
      printDryRun('wallet.send', preview)
      return
    }
    process.stderr.write(`Pay ${preview.amountMsat} ${preview.unit} from ${preview.mintUrl}\n`)
    if (!options.confirm) throwUsage('Check the payment and use --confirm to send it.')
    await payCashuPaymentRequest(input, async ({ amountMsat, mintUrl }) => {
      const response = await callDaemon<{
        token: string
        operationId: string
        keysetIds: string[]
      }>({
        method: 'wallet.send',
        params: { amountMsat, mintUrl, operationId },
      }).catch((error) => {
        if (error instanceof CommanderError) startupRefusal = error
        throw error
      })
      mintRefused =
        !response.ok &&
        response.error === 'the mint refused this send; the funds are back in the wallet'
      if (!response.ok || !response.result || response.result.operationId !== operationId)
        throw new Error()
      return response.result
    })
    process.stdout.write(
      JSON.stringify({ ok: true, result: { ...preview, operationId, status: 'pending' } }) + '\n',
    )
  } catch (error) {
    if (error instanceof CommanderError) throw error
    if (startupRefusal) throw startupRefusal
    if (!(error instanceof CashuRequestError))
      throwValidation('Enter a valid amount in sats with up to three decimal places.')
    const messages: Record<CashuRequestError['code'], string> = {
      invalid: 'Invalid or unsupported Cashu payment request.',
      transport: 'Only Nostr requests with NIP-17 and valid relay hints are supported.',
      mint: 'The request must specify only the configured mint.',
      unit: 'The request must use msat.',
      amount: 'Use a positive amount. Do not change the requested amount.',
      send: mintRefused
        ? 'The mint refused this payment. Start a new run without --operation-id.'
        : 'Send unconfirmed. Check wallet activity before retrying with --operation-id.',
      pending: `Relay delivery unconfirmed. Retry only with the same --operation-id or reclaim the transfer.`,
    }
    const { code } = error
    if (code === 'send' || code === 'pending') {
      const status = code === 'pending' ? 'pending' : 'unconfirmed'
      process.stderr.write(messages[code] + '\n')
      printFailure({ code, operationId, status, error: messages[code] })
      return
    }
    throwValidation(messages[code])
  }
}

function registerWalletRequestCreate(request: Command): void {
  request
    .command('create')
    .description('Save an amountless msat request before returning its encoded sharing value.')
    .option('--request-id <requestId>', 'Use a request identity of 1..256 UTF-8 bytes')
    .allowExcessArguments(false)
    .action(async (options: { requestId?: string }) => {
      const command: DaemonCommand = {
        method: 'wallet.request.create',
        ...(options.requestId === undefined
          ? {}
          : { params: { requestId: parseNativeRequestId(options.requestId) } }),
      }
      await executeWalletRequestCommand(command)
    })
}

function registerWalletRequestStatusAndRecovery(request: Command): void {
  const commands = [
    {
      operation: 'status',
      description: 'Read the request status. The credited amountMsat is after mint fees.',
    },
    {
      operation: 'recover',
      description:
        'Recover one saved request through existing custody recovery, without creating a new request.',
    },
  ] as const
  for (const { operation, description } of commands) {
    request
      .command(`${operation} <requestId>`)
      .description(description)
      .allowExcessArguments(false)
      .action(async (requestId: string) => {
        await executeWalletRequestCommand({
          method: `wallet.request.${operation}`,
          params: { requestId: parseNativeRequestId(requestId) },
        })
      })
  }
}

async function executeWalletRequestCommand(
  command: Extract<DaemonCommand, { method: `wallet.request.${string}` }>,
): Promise<void> {
  if (globalDryRun) {
    printDryRun(command.method, command.params)
    return
  }
  await printDaemonResult(callDaemon(command))
}

function registerWalletRequestList(request: Command): void {
  request
    .command('list')
    .description(
      'List one bounded page of saved requests; receipt acceptance does not mean credit.',
    )
    .option(
      '--cursor <cursor>',
      'Opaque nextCursor from the previous page (at most 4096 UTF-8 bytes)',
    )
    .option('--page-size <pageSize>', 'Requests per page, 1..256 (daemon default: 32)')
    .allowExcessArguments(false)
    .action(async (options: { cursor?: string; pageSize?: string }) => {
      const params = {
        ...(options.cursor === undefined
          ? {}
          : { cursor: parseNativeRequestCursor(options.cursor) }),
        ...(options.pageSize === undefined
          ? {}
          : { pageSize: parseNativeRequestPageSize(options.pageSize) }),
      }
      await executeWalletRequestCommand({
        method: 'wallet.request.list',
        ...(Object.keys(params).length ? { params } : {}),
      })
    })
}

function registerWalletRequestWatch(request: Command): void {
  request
    .command('watch <requestId>')
    .description(
      'Watch durable receipt progress as bounded JSON lines until credited, failed, or cancelled.',
    )
    .addHelpText(
      'after',
      '\nStopping this watch does not cancel the saved request or daemon receiver.',
    )
    .allowExcessArguments(false)
    .action(async (requestId: string) => {
      const command = {
        method: 'wallet.request.watch' as const,
        params: { requestId: parseNativeRequestId(requestId) },
      }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      const controller = new AbortController()
      const cancel = () => controller.abort()
      process.once('SIGINT', cancel)
      process.once('SIGTERM', cancel)
      try {
        const result = await watchDaemonToOutput(command, output, { signal: controller.signal })
        switch (result) {
          case 'complete':
            break
          case 'error':
            process.exitCode = 1
            break
        }
      } catch (error) {
        if (error instanceof CommanderError || !controller.signal.aborted) throw error
      } finally {
        process.removeListener('SIGINT', cancel)
        process.removeListener('SIGTERM', cancel)
      }
    })
}

function parseNativeRequestId(value: string): string {
  if (value.length > 0 && Buffer.byteLength(value) <= NATIVE_REQUEST_ID_BYTES_MAX) return value
  throwUsage('Request ID must contain 1..256 UTF-8 bytes.')
}

function parseNativeRequestCursor(value: string): string {
  if (Buffer.byteLength(value) <= NATIVE_REQUEST_CURSOR_BYTES_MAX) return value
  throwUsage('Request cursor must contain at most 4096 UTF-8 bytes.')
}

function parseNativeRequestPageSize(value: string): number {
  const pageSize = Number(value)
  if (Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= NATIVE_REQUEST_PAGE_SIZE_MAX)
    return pageSize
  throwUsage('Request page size must be a safe integer in 1..256.')
}

function registerScoreCommand(program: Command): void {
  const score = program
    .command('score')
    .description('Inspect and purchase non-refundable Participation Score.')
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli score show\n  bitcaster-cli score quote 25 > score-quote.json\n  bitcaster-cli score buy --fee-consent-file score-quote.json\n  bitcaster-cli score status --fee-consent-file score-quote.json',
    )

  score
    .command('show')
    .description('Show the authenticated Participation Score balance and totals.')
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'score.show' }))
    })

  score
    .command('history')
    .description(
      'Show the authenticated Participation Score balance and its most recent changes, newest first.',
    )
    .addHelpText(
      'after',
      '\nEach entry has kind purchase, capability-binding, invalid-capability-validation or reused-output-penalty.',
    )
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'score.history' }))
    })

  score
    .command('quote <scorePoints>')
    .allowExcessArguments(false)
    .description('Preview the exact wallet debit for one Score purchase.')
    .addHelpText(
      'after',
      '\nThe quote output is the approval file. Score is non-refundable. Save it unchanged before `score buy`.',
    )
    .action(async (scorePointsText: string) => {
      const scorePoints = parseSafeIntegerOption('score points')(scorePointsText)
      const params = { deliveryId: randomUUID(), scorePoints }
      if (globalDryRun) {
        printDryRun('score.quote', params)
        return
      }
      const response = await callDaemon<ScorePurchaseConsent>({ method: 'score.quote', params })
      if (!response.ok) {
        await printDaemonResult(Promise.resolve(response))
        return
      }
      if (!isScorePurchaseConsent(response.result)) {
        await printDaemonResult(
          Promise.resolve({ ok: false, error: 'daemon returned an invalid Score purchase quote' }),
        )
        return
      }
      await printDaemonResult(Promise.resolve(response))
    })

  score
    .command('buy')
    .allowExcessArguments(false)
    .description('Pay for the exact Score purchase in a saved quote file.')
    .requiredOption(
      '--fee-consent-file <path>',
      'Successful score quote JSON envelope; required before payment',
    )
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli score buy --fee-consent-file score-quote.json',
    )
    .action(async (options: { feeConsentFile: string }) => {
      const consent = await readScorePurchaseConsentFile(
        requiredArg(options.feeConsentFile, 'fee-consent-file'),
      )
      if (globalDryRun) {
        printDryRun('score.buy', { consent })
        return
      }
      await printDaemonResult(callDaemon({ method: 'score.buy', params: { consent } }))
    })

  score
    .command('status')
    .description('Read the recipient status for one saved Score purchase quote.')
    .requiredOption(
      '--fee-consent-file <path>',
      'Successful score quote JSON envelope with the original purchase identity',
    )
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli score status --fee-consent-file score-quote.json',
    )
    .action(async (options: { feeConsentFile: string }) => {
      const consent = await readScorePurchaseConsentFile(
        requiredArg(options.feeConsentFile, 'fee-consent-file'),
      )
      await printDaemonResult(callDaemon({ method: 'score.status', params: { consent } }))
    })
}

function registerWalletSplitCommand(wallet: Command, name: string, hidden = false): void {
  wallet
    .command(`${name} <conditionId> <amountSats>`, { hidden })
    .allowExcessArguments(false)
    .description('Split regular ecash into a complete conditional outcome set.')
    .option('--mint <url>', 'Mint URL')
    .option('--operation-id <id>', 'Operation id')
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli --dry-run wallet split <condition-id> 100 --mint https://mint.example',
    )
    .action(
      async (
        conditionId: string,
        amountSats: string,
        options: { mint?: string; operationId?: string },
      ) => {
        const amountMsat = parsePositiveSatsToMsat(amountSats)
        const params: {
          conditionId: string
          amountMsat: number
          mintUrl?: string
          operationId?: string
        } = { conditionId, amountMsat }
        if (options.mint !== undefined) params.mintUrl = options.mint
        if (options.operationId !== undefined) params.operationId = options.operationId
        if (globalDryRun) {
          printDryRun('wallet.splitCompleteSet', params)
          return
        }
        await printDaemonResult(callDaemon({ method: 'wallet.splitCompleteSet', params }))
      },
    )
}

function registerConsolidateCommand(parent: Command, name: string, hidden = false): void {
  parent
    .command(`${name} [marketId]`, { hidden })
    .allowExcessArguments(false)
    .description(
      'Consolidate pending CTF market positions. With --dry-run, the running daemon reads the mint and returns the next conversion amounts in result.',
    )
    .option('--all', 'Sweep every market id found in wallet balance')
    .addOption(
      new Option(
        '--strategy <type>',
        'Consolidation strategy:\n' +
          '                       merge    - Merge singletons + collateral into the missing complement set\n' +
          '                       sweep    - Extract collateral from overlapping complement collections\n' +
          '                       reclaim  - Extract collateral from all mixed positions (default)',
      )
        .argParser(parseConsolidationStrategy)
        .default('t3', 'reclaim'),
    )
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli wallet consolidate <market-id> --strategy merge\n  bitcaster-cli --dry-run wallet consolidate --all --strategy reclaim',
    )
    .action(
      async (
        marketId: string | undefined,
        options: { all?: boolean; strategy: 't1' | 't2' | 't3' },
      ) => {
        await handleConsolidate({
          all: options.all === true,
          marketId: marketId ?? '',
          type: options.strategy,
        })
      },
    )
}

async function handleConsolidate(parsed: ConsolidateArgs): Promise<void> {
  if (parsed.all && parsed.marketId) {
    throwUsage('wallet consolidate --all cannot be combined with a market id')
  }
  if (!parsed.all && !parsed.marketId) {
    throwUsage(
      'Usage: bitcaster-cli wallet consolidate <market-id> [--strategy merge|sweep|reclaim]',
    )
  }
  const print = (marketId: string, response: DaemonResponse<ConsolidationResult>) => {
    const params = { marketId, type: parsed.type }
    if (!response.ok) response = { code: 'cli-error', error: 'Consolidation failed.', ...response }
    if (globalDryRun) printDryRun('wallet.consolidateMarket', params, { ...response })
    else process.stdout.write(`${JSON.stringify(response, null, 2)}\n`)
    writeConsolidationWarnings(response, { sweep: parsed.all, marketId })
  }
  if (parsed.all) {
    const bulk = await callDaemon<WalletBulkConsolidationResult>({
      method: globalDryRun ? 'wallet.consolidateAllPreview' : 'wallet.consolidateAll',
      params: { type: parsed.type },
    })
    if (!bulk.ok || !bulk.result) return printDaemonResult(Promise.resolve(bulk))
    for (const { marketId, response } of bulk.result) print(marketId, response)
    return
  }
  const response = await callDaemon<ConsolidationResult>({
    method: globalDryRun ? 'wallet.consolidatePreview' : 'wallet.consolidateMarket',
    params: { marketId: parsed.marketId, type: parsed.type },
  })
  print(parsed.marketId, response)
}

function registerOrderCommand(program: Command): void {
  const order = program
    .command('order')
    .description(
      'Preview, submit, inspect, wait for, list, and cancel orders and read order books.',
    )
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli order preview --market cond-YES --side Buy --price 420 --amount-msat 1000\n  bitcaster-cli order capacity --market cond-YES --side Buy\n  bitcaster-cli order fee-preview --market cond-YES --outcome YES --side Buy --price 420 --amount-msat 1000\n  bitcaster-cli order submit --market cond-YES --outcome YES --side Buy --price 420 --amount-msat 1000 --fee-consent-file fees.json\n  bitcaster-cli order wait <market-id> <order-id> --timeout-ms 30000\n  bitcaster-cli order book <market-id>',
    )

  order
    .command('rolls')
    .description('List numeric rolls and their wallet results in msat.')
    .action(async () => printDaemonResult(callDaemon({ method: 'order.rolls' })))

  order
    .command('roll')
    .allowExcessArguments(false)
    .description(
      'Sell held shares and buy the same side in the current market. Continue a stopped roll.',
    )
    .requiredOption('--market <id>', 'Source market ending in -HI or -LO')
    .option(
      '--shares <n>',
      'Whole shares. Defaults to the available position.',
      parseSafeIntegerOption('shares'),
    )
    .option('--yes', 'Accept ordinary fees and Score charges for each order without a prompt')
    .action(async ({ market: marketId, shares, yes }) => {
      if (shares !== undefined && shares < 1) throwUsage('Shares must be positive.')
      const params = { marketId, shares }
      if (globalDryRun) return printDryRun('order.roll', params)
      const preview = await callDaemon<
        RollProgress & { consent: unknown; order: RollOrder | null }
      >({
        method: 'order.roll',
        params,
      })
      const p = preview.result
      if (!preview.ok || !p?.canContinue) return printDaemonResult(Promise.resolve(preview))
      if (!p.consent) throw new Error('Missing roll preview')
      writeDaemonWarnings(preview)
      process.stderr.write(
        `Roll ${p.shares} ${p.side} shares to ${p.targetConditionId}. Sold ${p.sold}, bought ${p.bought}, cash ${p.cash} msat.\n` +
          (p.order
            ? `Next ${p.order.ticket.request.side} limit ${p.order.ticket.request.price} msat per share. Net bound ${p.order.bound} msat.\n`
            : 'Waiting for flow capacity.\n') +
          'Each order pays ordinary fees and uses available Score. A sale can settle without a purchase.\n',
      )
      if (!yes) {
        if (!process.stdin.isTTY) throwUsage('Use --yes to confirm a roll without a terminal.')
        const prompt = createInterface({ input: process.stdin, output: process.stderr })
        try {
          if (!/^y(es)?$/i.test((await prompt.question('Continue? [y/N] ')).trim())) return
        } finally {
          prompt.close()
        }
      }
      await printDaemonResult(
        callDaemon({ method: 'order.roll', params: { ...params, confirm: p.consent } }),
      )
    })

  order
    .command('preview')
    .description('Preview a public FOK book estimate; wallet preparation fees are not included.')
    .option('--market <id>', 'Primitive outcome market id')
    .option('--side <side>', 'Order side: Buy or Sell', parseSide)
    .option('--token-side <side>', 'Token side: Outcome or Complement', parseTokenSide)
    .option(
      '--price <n>',
      `Custom selected-token limit; omit to use the server Auto limit. ${NUMERIC_PRICE_HELP}`,
      parseSafeIntegerOption('price'),
    )
    .option(
      '--amount-msat <msat>',
      `Order face amount in msat (sent as faceAmountSubunits). ${NUMERIC_AMOUNT_HELP}`,
      parseSafeIntegerOption('amount msat'),
    )
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli order preview --market cond-YES --side Buy --amount-msat 1000\n  bitcaster-cli order preview --market cond-YES --side Buy --price 420 --amount-msat 1000',
    )
    .action(async (options: OrderPreviewOptions, command: Command) => {
      const input = orderPreviewInput(options, command.args)
      const client = directEngineClient()
      await printPublicEngineResult(async () => {
        if (await isNumericMarket(client, input.marketId)) {
          const price = input.price ?? discoveryLimitPrice(input.side, NUMERIC_MARKET_DIVISIBILITY)
          const request = { ...input, price }
          return { request, preview: await client.previewNumericOrder(request) }
        }
        const { faceAmountSubunits, ...route } = input
        let capacity =
          input.price === undefined ? await client.previewFokOrderCapacity(route) : null
        const price = input.price ?? capacity?.effectiveLimitPrice
        if (price == null) return { request: input, capacity, preview: null }

        const request =
          input.price === undefined ? { ...route, price, faceAmountSubunits } : { ...input, price }
        const preview = await client.previewFokOrder(request)
        if (preview.reason === 'insufficient_liquidity' && preview.previewRevision !== null) {
          // A failed optional depth read must preserve the original preview.
          capacity ??= await client.previewFokOrderCapacity(route).catch(() => null)
          if (fokMinimumHintShares(request, preview, capacity) !== null) {
            process.stderr.write('This order may be below a maker’s minimum. Try more shares.\n')
          }
        }
        return { request, preview }
      })
    })

  order
    .command('capacity')
    .description('Observe public FOK capacity; this is not a reservation or wallet balance.')
    .option('--market <id>', 'Primitive outcome market id')
    .option('--side <side>', 'Order side: Buy or Sell', parseSide)
    .option('--token-side <side>', 'Token side: Outcome or Complement', parseTokenSide)
    .option(
      '--price <n>',
      'Custom selected-token limit; omit to use the server Auto limit',
      parseSafeIntegerOption('price'),
    )
    .addHelpText(
      'after',
      '\nExamples:\n  bitcaster-cli order capacity --market cond-YES --side Buy\n  bitcaster-cli order capacity --market cond-YES --side Buy --token-side Complement --price 420',
    )
    .action(async (options: OrderCapacityOptions, command: Command) => {
      const request = orderCapacityRequest(options, command.args)
      await printPublicEngineResult(() => directEngineClient().previewFokOrderCapacity(request))
    })

  order
    .command('fee-preview')
    .description('Preview the exact fee facts for a public FOK order draft.')
    .option('--market <id>', 'Market id')
    .option('--outcome <id>', 'Outcome id')
    .option('--side <side>', 'Order side: Buy or Sell', parseSide)
    .option(
      '--max-quote-payment-msat <msat>',
      'Accepted Buy maximum trade payment in msat',
      parseNonNegativeIntegerOption('max quote payment msat'),
    )
    .option(
      '--min-quote-payment-msat <msat>',
      'Accepted Sell minimum trade payment in msat',
      parseNonNegativeIntegerOption('min quote payment msat'),
    )
    .option(
      '--price <n>',
      `Limit price; omit to use the server Auto limit. ${NUMERIC_PRICE_HELP}`,
      parseSafeIntegerOption('price'),
    )
    .option(
      '--amount-msat <msat>',
      `Order face amount in msat. ${NUMERIC_AMOUNT_HELP}`,
      parseSafeIntegerOption('amount msat'),
    )
    .option(
      '--min-fill-msat <msat>',
      'Minimum fill in msat (default: one whole share, 1000 msat). Numeric market: always the whole order',
      parseSafeIntegerOption('minimum fill msat'),
    )
    .option('--token-side <side>', 'Token side: Outcome or Complement', parseTokenSide)
    .option('--consolidate-proofs', 'Allow bounded proof consolidation before this order')
    .addHelpText(
      'after',
      '\nThe output is the successful daemon envelope. Save it unchanged for `order submit --fee-consent-file`. Auto limits are resolved by the daemon.',
    )
    .action(async (options: OrderDraftOptions, command: Command) => {
      const params = orderDraftParams(options, command.args)
      await printDaemonResult(callDaemon({ method: 'order.fee-preview', params }))
    })

  order
    .command('submit')
    .allowExcessArguments(false)
    .description('Submit a buy or sell order to the matching engine.')
    .option('--market <id>', 'Market id')
    .option('--outcome <id>', 'Outcome id')
    .option('--side <side>', 'Order side: buy or sell', parseSide)
    .option(
      '--max-quote-payment-msat <msat>',
      'Accepted Buy maximum trade payment in msat',
      parseNonNegativeIntegerOption('max quote payment msat'),
    )
    .option(
      '--min-quote-payment-msat <msat>',
      'Accepted Sell minimum trade payment in msat',
      parseNonNegativeIntegerOption('min quote payment msat'),
    )
    .option(
      '--price <n>',
      `Limit price; omit to use the server Auto limit. ${NUMERIC_PRICE_HELP}`,
      parseSafeIntegerOption('price'),
    )
    .option(
      '--amount-msat <msat>',
      `Order face amount in msat. ${NUMERIC_AMOUNT_HELP}`,
      parseSafeIntegerOption('amount msat'),
    )
    .option(
      '--min-fill-msat <msat>',
      'Minimum fill in msat (default: one whole share, 1000 msat). Numeric market: always the whole order',
      parseSafeIntegerOption('minimum fill msat'),
    )
    .option(
      '--consolidate-proofs',
      'Allow bounded proof consolidation before this order (default: off)',
    )
    .option('--token-side <side>', 'Token side: Outcome or Complement', parseTokenSide)
    .option(
      '--fee-consent-file <path>',
      'Successful order fee-preview JSON envelope; required to submit',
    )
    .option('--comment <content>', 'Optional order comment content')
    .option('--market-url <url>', 'Market URL to include with the optional order comment')
    .option('--no-nostr-note', 'Send the comment as a plain comment, with no super chat note')
    .option(
      '--note-language <language>',
      'Language of the super chat note: en or ja (default: en)',
      parseNoteLanguage,
    )
    .addHelpText(
      'after',
      '\nSuper chat note: with --comment and --market-url, the daemon also signs the comment as a public Nostr note ("I bet ...") and its deletion request. The engine posts the note to its relays after the first confirmed fill. The daemon sends a plain comment when the engine does not publish notes, or when the note is not possible. The result field nostrNote gives the note ID, or the reason for a plain comment. --no-nostr-note or `config set --trade-notes off` sends a plain comment. With --dry-run and the --fee-consent-file of this order, the output field nostrNote gives the note content. Without that file, it gives the reason and no content, because the note states the accepted payment.',
    )
    .addHelpText(
      'after',
      '\nThe daemon sends one order request that carries the settlement capability. While you wait, it sends the same request again only when the engine answers that the order book changed, quotes are updating, the price of a numeric market is not available, or its flow limit is reached; it stops after 60 seconds or 30 attempts. If the answer is lost, recovery only reads the order and never sends it again. Reserved funds return after the authorization expires.\n\nExample:\n  bitcaster-cli order submit --market cond-YES --outcome YES --side Buy --price 420 --amount-msat 1000 --fee-consent-file fees.json\n  bitcaster-cli --dry-run order submit --market cond-YES --outcome YES --side Buy --amount-msat 1000',
    )
    .action(async (options: OrderSubmitOptions, command: Command) => {
      const draft = orderDraftParams(options, command.args)
      const comment = orderSubmitComment(options)
      const nostrNote = orderSubmitNote(options, comment)
      const commentParams = {
        ...(comment === undefined ? {} : { comment }),
        ...(nostrNote === undefined ? {} : { nostrNote }),
      }
      if (globalDryRun) {
        await printOrderSubmitDryRun({ ...draft, ...commentParams }, options.feeConsentFile)
        return
      }
      const consentPath = requiredArg(options.feeConsentFile, 'fee-consent-file')
      const feeConsent = await readOrderFeeConsentFile(consentPath)
      const params: SubmitOrderParams = { ...draft, feeConsent, ...commentParams }
      const controller = new AbortController()
      const cancel = () => controller.abort()
      process.once('SIGINT', cancel)
      process.once('SIGTERM', cancel)
      try {
        await printDaemonResult(
          submitOrderWithProgress(
            { method: 'order.submit', params },
            {
              signal: controller.signal,
              onWaiting: () => {
                process.stderr.write(
                  'The engine cannot take the order yet; sending the same order again. Press Ctrl-C to stop waiting.\n',
                )
              },
            },
          ),
        )
      } catch (error) {
        if (error instanceof CommanderError || !controller.signal.aborted) throw error
        printFailure(
          {
            code: ORDER_SUBMISSION_UNCERTAIN_CODE,
            error:
              'Stopped waiting. The original order and reserved funds stay with recovery, which reads the order and never sends it again; it appears in `order list` once found.',
          },
          130,
        )
      } finally {
        process.removeListener('SIGINT', cancel)
        process.removeListener('SIGTERM', cancel)
      }
    })

  order
    .command('status <marketId> <orderId>')
    .description('Show one order by market id and order id.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli order status <market-id> <order-id>')
    .action(async (marketId: string, orderId: string) => {
      await printDaemonResult(callDaemon({ method: 'order.status', params: { marketId, orderId } }))
    })

  order
    .command('settlement-failure <marketId> <orderId>')
    .description(
      'Show why the settlement of a failed order failed. The result is null when no reason is recorded.',
    )
    .addHelpText(
      'after',
      '\nReasons: OwnOutputReused (an output of this order was already used by another operation of the same wallet; a Score penalty was charged) and GroupOutputReused (an output in the same settlement was already used; no penalty for this order).\nExample:\n  bitcaster-cli order settlement-failure <market-id> <order-id>',
    )
    .action(async (marketId: string, orderId: string) => {
      await printDaemonResult(
        callDaemon({ method: 'order.settlement-failure', params: { marketId, orderId } }),
      )
    })

  order
    .command('wait <marketId> <orderId>')
    .description(
      'Wait for terminal engine order status. This does not cancel the order or confirm wallet recovery.',
    )
    .option(
      '--timeout-ms <milliseconds>',
      `Maximum wait in milliseconds (default: ${DEFAULT_ORDER_WAIT_TIMEOUT_MS}; max: ${MAX_ORDER_WAIT_TIMEOUT_MS})`,
      parseOrderWaitTimeout,
      DEFAULT_ORDER_WAIT_TIMEOUT_MS,
    )
    .addHelpText(
      'after',
      '\nThe timeout bounds status polling only. It does not cancel the order, undo preparation, or make funds usable.',
    )
    .action(async (marketId: string, orderId: string, options: OrderWaitOptions) => {
      await waitForOrderStatus(marketId, orderId, options.timeoutMs)
    })

  order
    .command('list')
    .description('List orders, optionally filtered by market or status.')
    .option('--market <market-id>', 'Market id')
    .option('--status <status>', 'Order status')
    .addHelpText(
      'after',
      '\nExample:\n  bitcaster-cli order list --market <market-id> --status resting',
    )
    .action(async (options: { market?: string; status?: string }) => {
      const params: { marketId?: string; status?: string } = {}
      if (options.market !== undefined) params.marketId = options.market
      if (options.status !== undefined) params.status = options.status
      await printDaemonResult(callDaemon({ method: 'order.list', params }))
    })

  order
    .command('cancel <marketId> <orderId>')
    .allowExcessArguments(false)
    .description('Cancel an open order.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli order cancel <market-id> <order-id>')
    .action(async (marketId: string, orderId: string) => {
      const command = { method: 'order.cancel' as const, params: { marketId, orderId } }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })

  order
    .command('recovery')
    .description(
      'Show order operations that the daemon still recovers, and order attempts that a mint refusal ended.',
    )
    .addHelpText(
      'after',
      '\nAn entry with "halted": true stopped its automatic retries after repeated identical mint refusals of one request, or because its refund outputs match only an earlier output plan. Its "retryCommand" sends one more check.\n\nExample:\n  bitcaster-cli order recovery',
    )
    .action(async () => {
      await printDaemonResult(callDaemon({ method: 'order.recovery' }))
    })

  order
    .command('retry <operationId>')
    .allowExcessArguments(false)
    .description(
      'Send one more recovery check for an order operation whose automatic retries stopped.',
    )
    .addHelpText(
      'after',
      '\nThe reserved funds stay reserved until the mint answers. Get the operation id from order recovery.\n\nExample:\n  bitcaster-cli order retry <operation-id>',
    )
    .action(async (operationId: string) => {
      const command = { method: 'order.retry' as const, params: { operationId } }
      if (globalDryRun) {
        printDryRun(command.method, command.params)
        return
      }
      await printDaemonResult(callDaemon(command))
    })

  order
    .command('book <marketId>')
    .description('Show the order book for one market.')
    .addHelpText('after', '\nExample:\n  bitcaster-cli order book <market-id>')
    .action(async (marketId: string) => {
      await printDirectEngineResultOrDaemon(
        () => fetchOrderBookFromEngine(marketId),
        () => callDaemon({ method: 'order.book', params: { marketId } }),
      )
    })
}

interface OrderReadOptions {
  market?: string
  side?: 'Buy' | 'Sell'
  tokenSide?: 'Outcome' | 'Complement'
  price?: number
}

interface OrderPreviewOptions extends OrderReadOptions {
  amountMsat?: number
}

type OrderCapacityOptions = OrderReadOptions

type OrderPreviewInput = Omit<PreviewFokOrderRequest, 'price'> & { price?: number }

function orderPreviewInput(options: OrderPreviewOptions, positionals: string[]): OrderPreviewInput {
  if (positionals.length > 0) {
    throwUsage(`Unexpected order preview argument: ${positionals[0]}`)
  }
  const input = {
    marketId: requiredArg(options.market, 'market'),
    side: requiredParsedOption(options.side, 'side'),
    tokenSide: options.tokenSide ?? 'Outcome',
    faceAmountSubunits: requiredParsedOption(options.amountMsat, 'amount msat'),
  }
  return options.price === undefined ? input : { ...input, price: options.price }
}

function orderCapacityRequest(
  options: OrderCapacityOptions,
  positionals: string[],
): PreviewFokOrderCapacityRequest {
  if (positionals.length > 0) {
    throwUsage(`Unexpected order capacity argument: ${positionals[0]}`)
  }
  return {
    marketId: requiredArg(options.market, 'market'),
    side: requiredParsedOption(options.side, 'side'),
    tokenSide: options.tokenSide ?? 'Outcome',
    ...(options.price === undefined ? {} : { price: options.price }),
  }
}

interface OrderWaitOptions {
  timeoutMs?: number
}

interface OrderStatusCommandResult {
  engine: OrderStatusResponse | null
  local: unknown
}

type OrderWaitState = 'terminal' | 'timed_out'

function isOrderStatusCommandResult(value: unknown): value is OrderStatusCommandResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'engine' in value &&
    (value.engine === null || (typeof value.engine === 'object' && value.engine !== null)) &&
    'local' in value
  )
}

function isTerminalOrderStatus(status: OrderStatusResponse | null): boolean {
  if (status === null || status.activeSettlementGroup !== null) return false
  switch (status.status) {
    case 'filled':
    case 'cancelled':
    case 'expired':
    case 'evicted_capacity':
    case 'rejected_capacity':
    case 'failed':
      return true
    case 'resting':
    case 'matched':
    case 'partially_filled':
      return false
    default:
      return assertNeverOrderStatus(status.status)
  }
}

function assertNeverOrderStatus(status: never): never {
  throw new Error(`Unknown order status: ${String(status)}`)
}

async function waitForOrderStatus(
  marketId: string,
  orderId: string,
  timeoutMs = DEFAULT_ORDER_WAIT_TIMEOUT_MS,
): Promise<void> {
  const startedAt = performance.now()
  const deadline = startedAt + timeoutMs
  const signal = AbortSignal.timeout(timeoutMs)
  let pollCount = 0
  let latest: OrderStatusCommandResult | null = null

  while (!signal.aborted) {
    const remainingMs = deadline - performance.now()
    if (remainingMs <= 0) break
    pollCount += 1

    let response: DaemonResponse<OrderStatusCommandResult>
    try {
      response = await callDaemon(
        { method: 'order.status', params: { marketId, orderId } },
        { signal },
      )
    } catch (error) {
      if (error instanceof CommanderError) throw error
      if (signal.aborted || performance.now() >= deadline) break
      throw error
    }

    if (signal.aborted || performance.now() >= deadline) break
    if (!response.ok) {
      await printDaemonResult(Promise.resolve(response))
      return
    }
    if (!isOrderStatusCommandResult(response.result)) {
      throw new Error('order.status response did not include engine and local status')
    }
    latest = response.result
    if (isTerminalOrderStatus(latest.engine)) {
      printOrderWaitResult('terminal', marketId, orderId, timeoutMs, pollCount, latest)
      return
    }

    const remainingAfterPollMs = deadline - performance.now()
    if (remainingAfterPollMs <= 0) break
    try {
      await sleepWithSignal(Math.min(ORDER_WAIT_POLL_INTERVAL_MS, remainingAfterPollMs), signal)
    } catch (error) {
      if (signal.aborted || performance.now() >= deadline) break
      throw error
    }
  }

  printOrderWaitResult('timed_out', marketId, orderId, timeoutMs, pollCount, latest)
}

function printOrderWaitResult(
  status: OrderWaitState,
  marketId: string,
  orderId: string,
  timeoutMs: number,
  pollCount: number,
  latest: OrderStatusCommandResult | null,
): void {
  const timedOut = status === 'timed_out'
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: !timedOut,
        ...(timedOut
          ? {
              code: 'cli-error',
              error: 'order wait timed out before terminal engine status was observed',
            }
          : {}),
        result: {
          marketId,
          orderId,
          wait: { status, timeoutMs, pollCount },
          engine: latest?.engine ?? null,
          local: latest?.local ?? null,
        },
      },
      null,
      2,
    )}\n`,
  )
  if (timedOut) process.exitCode = 1
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('order wait aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

interface OrderDraftOptions {
  market?: string
  outcome?: string
  side?: 'Buy' | 'Sell'
  price?: number
  maxQuotePaymentMsat?: number
  minQuotePaymentMsat?: number
  amountMsat?: number
  minFillMsat?: number
  consolidateProofs?: boolean
  expiresAt?: string
  tokenSide?: 'Outcome' | 'Complement'
}

interface OrderSubmitOptions extends OrderDraftOptions {
  feeConsentFile?: string
  comment?: string
  marketUrl?: string
  /** False with --no-nostr-note. */
  nostrNote: boolean
  noteLanguage?: TradeNoteLanguage
}

function orderDraftParams(options: OrderDraftOptions, positionals: string[]): OrderDraftParams {
  if (positionals.length > 0) {
    throwUsage(`Unexpected order submit argument: ${positionals[0]}`)
  }

  const minimumFillAmountSubunits = options.minFillMsat
  if (options.maxQuotePaymentMsat !== undefined || options.minQuotePaymentMsat !== undefined) {
    decodeOrderQuotePaymentBounds(requiredParsedOption(options.side, 'side'), {
      maxQuotePaymentSubunits: options.maxQuotePaymentMsat,
      minQuotePaymentSubunits: options.minQuotePaymentMsat,
    })
  }
  if (options.expiresAt !== undefined) {
    throwUsage('expires-at is not available for public FOK orders')
  }
  return {
    marketId: requiredArg(options.market, 'market'),
    outcomeId: requiredArg(options.outcome, 'outcome'),
    tokenSide: options.tokenSide ?? 'Outcome',
    side: requiredParsedOption(options.side, 'side'),
    ...(options.price === undefined ? {} : { price: options.price }),
    ...(options.maxQuotePaymentMsat === undefined
      ? {}
      : { maxQuotePaymentSubunits: options.maxQuotePaymentMsat }),
    ...(options.minQuotePaymentMsat === undefined
      ? {}
      : { minQuotePaymentSubunits: options.minQuotePaymentMsat }),
    amountSubunits: requiredParsedOption(options.amountMsat, 'amount msat'),
    ...(minimumFillAmountSubunits === undefined ? {} : { minimumFillAmountSubunits }),
    consolidateProofs: options.consolidateProofs === true,
    timeInForce: 'FOK',
    expiresAt: options.expiresAt ?? null,
  }
}

function orderSubmitComment(
  options: OrderSubmitOptions,
): { content: string; marketUrl: string } | undefined {
  if (options.comment === undefined && options.marketUrl === undefined) return undefined
  if (options.comment === undefined || options.marketUrl === undefined) {
    throwUsage('--comment and --market-url must be used together')
  }
  return { content: options.comment, marketUrl: options.marketUrl }
}

/** A note request goes with a comment, unless this order or the config turns notes off. */
function orderSubmitNote(
  options: OrderSubmitOptions,
  comment: SubmitOrderParams['comment'],
): SubmitOrderParams['nostrNote'] {
  if (options.noteLanguage !== undefined && comment === undefined) {
    throwUsage('--note-language needs --comment and --market-url')
  }
  if (options.noteLanguage !== undefined && !options.nostrNote) {
    throwUsage('Specify --note-language or --no-nostr-note, not both.')
  }
  if (comment === undefined || !options.nostrNote) return undefined
  const setting = requireSettings().tradeNotes.value
  switch (setting) {
    case 'on':
      return { language: options.noteLanguage ?? 'en' }
    case 'off':
      return undefined
    default:
      throw new Error(`unknown tradeNotes setting: ${String(setting satisfies never)}`)
  }
}

type OrderSubmitDryRunParams = OrderDraftParams & Pick<SubmitOrderParams, 'comment' | 'nostrNote'>

/** A dry run with a note request reads the public policy and title, and prints the note content. */
async function printOrderSubmitDryRun(
  params: OrderSubmitDryRunParams,
  feeConsentFile: string | undefined,
): Promise<void> {
  if (params.comment === undefined || params.nostrNote === undefined) {
    printDryRun('order.submit', params)
    return
  }
  printDryRun('order.submit', params, {
    nostrNote: await previewOrderNote(params, params.comment, params.nostrNote, feeConsentFile),
  })
}

/**
 * The note states the accepted preview payment, so only the fee consent of
 * this order gives the content. Without it, the preview reads nothing and
 * gives a CLI reason.
 */
async function previewOrderNote(
  draft: OrderDraftParams,
  comment: NonNullable<SubmitOrderParams['comment']>,
  nostrNote: NonNullable<SubmitOrderParams['nostrNote']>,
  feeConsentFile: string | undefined,
): Promise<
  | { content: string }
  | {
      content: null
      reason: TradeNoteSkipReason | 'fee-consent-file-needed' | 'fee-consent-mismatch'
    }
> {
  if (feeConsentFile === undefined) return { content: null, reason: 'fee-consent-file-needed' }
  const { request } = await readOrderFeeConsentFile(feeConsentFile)
  if (
    request.marketId !== draft.marketId ||
    request.outcomeId !== draft.outcomeId ||
    request.tokenSide !== (draft.tokenSide ?? 'Outcome') ||
    request.side !== draft.side
  ) {
    return { content: null, reason: 'fee-consent-mismatch' }
  }
  const plan = await planTradeNote(directEngineClient(), {
    language: nostrNote.language,
    conditionId: conditionIdFromMarketId(request.marketId),
    marketUrl: comment.marketUrl,
    comment: comment.content,
    side: request.side,
    outcomeId: request.outcomeId,
    tokenSide: request.tokenSide,
    maxQuotePaymentSubunits: request.maxQuotePaymentSubunits,
    minQuotePaymentSubunits: request.minQuotePaymentSubunits,
  })
  return plan.kind === 'note' ? { content: plan.content } : { content: null, reason: plan.reason }
}

function parseNoteLanguage(value: string): TradeNoteLanguage {
  if (isTradeNoteLanguage(value)) return value
  throwUsage('The note language must be en or ja')
}

function requiredParsedOption<T>(value: T | undefined, name: string): T {
  if (value !== undefined) return value
  throwUsage(`Missing ${name}`)
}

function printConfigValue(key: string | undefined): void {
  const settings = requireSettings()
  if (key === undefined) {
    process.stdout.write(`${JSON.stringify(settings, null, 2)}\n`)
    return
  }
  if (!isNativeSettingKey(key)) throwUsage(`Unknown config key: ${key}`)
  process.stdout.write(`${JSON.stringify(settings[key], null, 2)}\n`)
}

async function setCliConfig(
  command: 'config set' | 'daemon config',
  options: { assetMonitoring?: string },
): Promise<void> {
  const values: { -readonly [K in keyof NativeSettingOverrides]: NativeSettingOverrides[K] } = {
    ...globalConfigWrite,
  }
  const assetMonitoringEnabled = parseAssetMonitoringOption(options.assetMonitoring)
  if (assetMonitoringEnabled !== undefined) {
    if (values.assetMonitoringEnabled !== undefined) {
      throwUsage('Specify --asset-monitoring or --asset-monitoring-enabled, not both.')
    }
    values.assetMonitoringEnabled = assetMonitoringEnabled
  }
  if (Object.keys(values).length === 0) {
    throwUsage(
      'Usage: bitcaster-cli config set <setting option>... See bitcaster-cli config set --help.',
    )
  }
  if (globalTrustWrittenEngineUrl && values.engineUrl === undefined) {
    throwUsage(
      `${command} --trust-engine-url needs --engine-url. The option trusts only the engine URL that ${command} writes.`,
    )
  }
  if (globalDryRun) {
    validateConfigSettingsWrite(values)
    printDryRun('config.set', values)
    return
  }
  let config = writeConfigSettings(values)
  if (globalTrustWrittenEngineUrl && values.engineUrl !== undefined) {
    trustWrittenEngineUrl(values.engineUrl)
    config = readConfig()
  }
  const settings = requireSettings()
  for (const key of NATIVE_SETTING_KEYS) {
    if (values[key] !== undefined && settings[key].source === 'environment') {
      process.stderr.write(
        `${nativeSettingEnvironmentVariable(key)} overrides ${key} of the config file.\n`,
      )
    }
  }
  await applySavedSettings()
  process.stdout.write(`${JSON.stringify({ ok: true, result: { config } }, null, 2)}\n`)
}

/** The realm of `wallet backup delete` without `--realm`. */
function configuredRecoveryIndexRealm(): RecoveryIndexRealm {
  const setting = requireSettings().recoveryIndexRealm.value
  if (setting === RECOVERY_INDEX_DISABLED) {
    throwUsage(
      'The recovery index realm setting is disabled; pass --realm <realm> to delete the backup.',
    )
  }
  return setting
}

function parseAssetMonitoringOption(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  if (value === 'enabled') return true
  if (value === 'disabled') return false
  throwUsage('asset monitoring must be enabled or disabled')
}

type ConsolidationResult = WalletConsolidationResult | { status: 'planned' }

interface ConsolidateArgs {
  all: boolean
  marketId: string
  type: 't1' | 't2' | 't3'
}

function parseConsolidationStrategy(value: string): 't1' | 't2' | 't3' {
  const lower = value.toLowerCase()
  switch (lower) {
    case 'merge':
      return 't1'
    case 'sweep':
      return 't2'
    case 'reclaim':
      return 't3'
  }
  throwUsage(`Invalid consolidation strategy: ${value}`)
}

function writeConsolidationWarnings(
  response: DaemonResponse<ConsolidationResult>,
  options: { sweep: boolean; marketId: string },
): void {
  writeDaemonWarnings(response)
  if (response.ok) {
    if (response.result?.status === 'skipped') {
      process.stderr.write(
        `Warning: skipped ${options.marketId}: ${response.result.reason ?? 'no matching consolidation'}\n`,
      )
    }
    return
  }
  if (response.code === 'ctf-consolidation-no-gain') {
    process.stderr.write(
      `Warning: skipped ${options.marketId}: ${response.error ?? 'no net collateral gain'}\n`,
    )
    return
  }
  if (options.sweep && response.code === 'market-not-pending') {
    process.stderr.write(
      `Warning: skipped ${options.marketId}: ${response.error ?? 'market is not pending'}\n`,
    )
    return
  }
  process.stderr.write(`${response.error ?? 'consolidation failed'}\n`)
  process.exitCode = 1
}

async function printDirectEngineResultOrDaemon<T>(
  engineCall: () => Promise<unknown>,
  daemonCall: () => Promise<T>,
): Promise<void> {
  if (globalEngineUrl === undefined) {
    await printDaemonResult(daemonCall())
    return
  }
  try {
    const result = await engineCall()
    if (isDaemonFailure(result)) return printFailure(result)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } catch (err) {
    const cause = err instanceof EngineFetchError ? err.cause : err
    if (!isNetworkFailure(cause) && !isTimeoutFailure(cause)) throw err
    process.stderr.write(
      `Warning: engine read failed at ${globalEngineUrl}: ${errorMessage(cause)}; falling back to daemon\n`,
    )
    await printDaemonResult(daemonCall())
  }
}

async function printPublicEngineResult<T>(
  engineCall: () => Promise<T>,
  toOutput: (result: T) => unknown | Promise<unknown> = (result) => result,
): Promise<void> {
  const result = await toOutput(await engineCall())
  if (isDaemonFailure(result)) return printFailure(result)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

async function fetchMarketListFromEngine(params: {
  numeric?: QueryMarketsParams['numeric']
  search?: string
  limit?: number
  state?: QueryMarketsParams['state']
  sort?: string
  tag?: string[]
  creator?: string
  cursor?: string
}): Promise<unknown> {
  return directEngineClient().queryMarkets({
    numeric: params.numeric,
    search: params.search,
    pageSize: params.limit,
    state: params.state,
    sort: daemonMarketSort(params.sort),
    tag: params.tag,
    creatorPubkey: params.creator,
    cursor: params.cursor,
  })
}

async function fetchMarketShowFromEngine(conditionId: string): Promise<unknown> {
  return (await directEngineClient().getMarket(conditionId)) ?? { ok: true, result: null }
}

async function fetchOrderBookFromEngine(marketId: string): Promise<unknown> {
  const client = directEngineClient()
  if (await isNumericMarket(client, marketId)) return numericMarketNoBook()
  return client.getOrderBook(marketId)
}

function isNumericMarket(client: BitcasterEngineClient, marketId: string): Promise<boolean> {
  return isNumericMarketRoute(marketId, (id) => client.getMarketRegistration(id))
}

/** An engine client that signs with the selected signer, after the engine URL checks. */
async function signedEngineClient(purpose: string): Promise<BitcasterEngineClient> {
  if (globalEngineUrl === undefined)
    throwUsage(
      `${purpose} requires an engine URL. Run bitcaster-cli config set --engine-url <url>.`,
    )
  await ensureTrustedAuthedEngineUrl(purpose)
  const { selectedSignerAuthorization } = await import('@bitcaster-market/daemon/nativeMarketChat')
  return directEngineClient(await selectedSignerAuthorization())
}

function directEngineClient(
  authorization?: EngineClientOptions['authorization'],
): BitcasterEngineClient {
  if (globalEngineUrl === undefined) throw new Error('engine URL is not configured')
  return new BitcasterEngineClient({
    baseUrl: globalEngineUrl,
    authorization,
    fetchImpl: (input, init) =>
      fetch(input, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(DIRECT_ENGINE_READ_TIMEOUT_MS),
      }).catch((cause) => {
        if (isTimeoutFailure(cause)) throw cause
        throw new EngineFetchError('Engine request failed', { cause })
      }),
  })
}

function isEngineHttpError(value: unknown): value is EngineClientError {
  return (
    value instanceof EngineClientError ||
    (value instanceof Error && value.name === 'EngineClientError')
  )
}

function engineHttpErrorMessage(error: EngineClientError): string {
  return `engine returned HTTP ${error.status}${error.detail.length > 0 ? `: ${error.detail}` : ''}`
}

function isTimeoutFailure(value: unknown): boolean {
  return value instanceof Error && (value.name === 'TimeoutError' || value.name === 'AbortError')
}

async function readRemovalPreviewFile(path: string): Promise<WalletRemovePreview> {
  if (process.platform === 'win32')
    throw new Error('--preview-file requires supported owner-only file validation')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await file.stat()
    if (
      !metadata.isFile() ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.size > MAX_CASHU_TOKEN_FILE_BYTES
    )
      throw new Error('invalid preview file')
    const envelope: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedFile(file)),
    )
    if (
      !isPlainRecord(envelope) ||
      envelope.ok !== true ||
      !isPlainRecord(envelope.result) ||
      envelope.result.version !== 1 ||
      !Array.isArray(envelope.result.targets) ||
      envelope.result.targets.length < 1 ||
      envelope.result.targets.length > 256 ||
      typeof envelope.result.batchDigest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(envelope.result.batchDigest)
    ) {
      throw new Error('invalid preview')
    }
    return envelope.result as unknown as WalletRemovePreview
  } catch {
    throw new Error(
      '--preview-file must contain a successful exact removal preview in an owner-only bounded regular file',
    )
  } finally {
    await file.close()
  }
}

async function readPrivateTokenFile(path: string): Promise<string> {
  if (process.platform === 'win32') {
    throw new Error(
      '--token-file is not supported on Windows until ACL and reparse-point validation is available',
    )
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new Error('--token-file must name a regular file')
    if ((metadata.mode & 0o077) !== 0) {
      throw new Error('--token-file must not be accessible by group or other users')
    }
    if (metadata.size > MAX_CASHU_TOKEN_FILE_BYTES) {
      throw new Error(`--token-file exceeds ${MAX_CASHU_TOKEN_FILE_BYTES} bytes`)
    }
    const token = (await readBoundedFile(file)).toString('utf8').trim()
    if (!token) throw new Error('--token-file was empty')
    return token
  } finally {
    await file.close()
  }
}

async function readOrderFeeConsentFile(path: string): Promise<OrderFeeConsent> {
  if (process.platform === 'win32') {
    throw new Error(
      '--fee-consent-file is not supported on Windows until reparse-point validation is available',
    )
  }

  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    throw new Error('--fee-consent-file must be a readable regular file, not a symbolic link')
  }

  try {
    let bytes: Buffer
    try {
      const metadata = await file.stat()
      if (!metadata.isFile()) {
        throw new Error('--fee-consent-file must name a regular file')
      }
      if (metadata.size > MAX_FEE_CONSENT_FILE_BYTES) {
        throw new Error(`--fee-consent-file exceeds ${MAX_FEE_CONSENT_FILE_BYTES} bytes`)
      }
      bytes = await readBoundedFeeConsentFile(file)
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith('--fee-consent-file must name') ||
          error.message.startsWith('--fee-consent-file exceeds'))
      ) {
        throw error
      }
      throw new Error('--fee-consent-file could not be read safely')
    }

    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      const envelope: unknown = JSON.parse(text)
      if (
        !isPlainRecord(envelope) ||
        envelope.ok !== true ||
        !isPlainRecord(envelope.result) ||
        !isPlainRecord(envelope.result.request)
      ) {
        throw new Error('invalid order fee-preview envelope')
      }
      const feeFacts: CtfRangeOrderFeeFacts = decodeCtfRangeOrderFeeFacts(envelope.result.feeFacts)
      return {
        request: envelope.result.request as unknown as OrderFeeConsent['request'],
        ...('purchaseScore' in envelope.result && {
          purchaseScore: envelope.result.purchaseScore as number,
        }),
        feeFacts,
      }
    } catch {
      throw new Error(
        '--fee-consent-file must contain a successful order fee-preview JSON envelope',
      )
    }
  } finally {
    await file.close().catch(() => undefined)
  }
}

async function readLightningInvoiceFile(path: string): Promise<string> {
  if (process.platform === 'win32') {
    throw new Error(
      '--invoice-file is not supported on Windows until reparse-point validation is available',
    )
  }
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    throw new Error('--invoice-file must be a readable private regular file')
  }
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new Error('--invoice-file must be a regular file')
    if ((metadata.mode & 0o077) !== 0) {
      throw new Error('--invoice-file must not be accessible by group or other users')
    }
    const bytes = await readBoundedLightningInvoiceFile(file)
    let invoice: string
    try {
      invoice = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
    } catch {
      throw new Error('--invoice-file must contain a valid BOLT11 invoice')
    }
    if (
      invoice.length === 0 ||
      invoice.length > MAX_LIGHTNING_INVOICE_FILE_BYTES ||
      /\s/.test(invoice)
    ) {
      throw new Error('--invoice-file must contain a valid BOLT11 invoice')
    }
    return invoice
  } finally {
    await file.close().catch(() => undefined)
  }
}

async function readWalletPaymentQuoteFile(path: string): Promise<WalletPaymentQuote> {
  if (process.platform === 'win32') {
    throw new Error(
      '--fee-consent-file is not supported on Windows until reparse-point validation is available',
    )
  }
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    throw new Error('--fee-consent-file must be a readable regular file, not a symbolic link')
  }
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new Error('--fee-consent-file must name a regular file')
    if (metadata.size > MAX_WALLET_PAYMENT_CONSENT_FILE_BYTES) {
      throw new Error(`--fee-consent-file exceeds ${MAX_WALLET_PAYMENT_CONSENT_FILE_BYTES} bytes`)
    }
    const bytes = await readBoundedWalletPaymentConsentFile(file)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const envelope: unknown = JSON.parse(text)
    if (
      !isPlainRecord(envelope) ||
      envelope.ok !== true ||
      !isWalletPaymentQuote(envelope.result) ||
      envelope.result.method !== 'bolt11'
    ) {
      throw new Error('invalid wallet payment quote envelope')
    }
    return envelope.result
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('--fee-consent-file must name') ||
        error.message.startsWith('--fee-consent-file exceeds'))
    ) {
      throw error
    }
    throw new Error('--fee-consent-file must contain a successful wallet pay quote JSON envelope')
  } finally {
    await file.close().catch(() => undefined)
  }
}

async function readScorePurchaseConsentFile(path: string): Promise<ScorePurchaseConsent> {
  if (process.platform === 'win32') {
    throw new Error(
      '--fee-consent-file is not supported on Windows until reparse-point validation is available',
    )
  }

  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    throw new Error('--fee-consent-file must be a readable regular file, not a symbolic link')
  }
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new Error('--fee-consent-file must name a regular file')
    if (metadata.size > MAX_FEE_CONSENT_FILE_BYTES) {
      throw new Error(`--fee-consent-file exceeds ${MAX_FEE_CONSENT_FILE_BYTES} bytes`)
    }
    const bytes = await readBoundedFeeConsentFile(file)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const envelope: unknown = JSON.parse(text)
    if (
      !isPlainRecord(envelope) ||
      envelope.ok !== true ||
      !isScorePurchaseConsent(envelope.result)
    ) {
      throw new Error('invalid Score purchase quote envelope')
    }
    return envelope.result
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith('--fee-consent-file must name') ||
        error.message.startsWith('--fee-consent-file exceeds'))
    ) {
      throw error
    }
    throw new Error('--fee-consent-file must contain a successful score quote JSON envelope')
  } finally {
    await file.close().catch(() => undefined)
  }
}

async function readBoundedFeeConsentFile(file: Awaited<ReturnType<typeof open>>): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(MAX_FEE_CONSENT_FILE_BYTES + 1)
  let total = 0
  while (total < buffer.length) {
    const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  if (total > MAX_FEE_CONSENT_FILE_BYTES) {
    throw new Error(`--fee-consent-file exceeds ${MAX_FEE_CONSENT_FILE_BYTES} bytes`)
  }
  return buffer.subarray(0, total)
}

async function readBoundedWalletPaymentConsentFile(
  file: Awaited<ReturnType<typeof open>>,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(MAX_WALLET_PAYMENT_CONSENT_FILE_BYTES + 1)
  let total = 0
  while (total < buffer.length) {
    const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  if (total > MAX_WALLET_PAYMENT_CONSENT_FILE_BYTES) {
    throw new Error(`--fee-consent-file exceeds ${MAX_WALLET_PAYMENT_CONSENT_FILE_BYTES} bytes`)
  }
  return buffer.subarray(0, total)
}

async function readBoundedLightningInvoiceFile(
  file: Awaited<ReturnType<typeof open>>,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(MAX_LIGHTNING_INVOICE_FILE_BYTES + 1)
  let total = 0
  while (total < buffer.length) {
    const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
    if (bytesRead === 0) break
    total += bytesRead
  }
  if (total > MAX_LIGHTNING_INVOICE_FILE_BYTES) {
    throw new Error(`--invoice-file exceeds ${MAX_LIGHTNING_INVOICE_FILE_BYTES} bytes`)
  }
  return buffer.subarray(0, total)
}

async function readPrivateWalletSeedFile(path: string): Promise<string> {
  if (process.platform === 'win32') {
    throw new Error(
      '--wallet-seed-hex-file is not supported on Windows until ACL and reparse-point validation is available',
    )
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) {
      throw new Error('--wallet-seed-hex-file must name a regular file')
    }
    if ((metadata.mode & 0o077) !== 0) {
      throw new Error('--wallet-seed-hex-file must not be accessible by group or other users')
    }
    if (metadata.size > MAX_WALLET_SEED_FILE_BYTES) {
      throw new Error(`--wallet-seed-hex-file exceeds ${MAX_WALLET_SEED_FILE_BYTES} bytes`)
    }
    const seed = (await file.readFile('utf8')).trim()
    if (!/^[0-9a-f]{128}$/.test(seed)) {
      throw new Error('--wallet-seed-hex-file must contain exactly 128 lowercase hex characters')
    }
    return seed
  } finally {
    await file.close()
  }
}

async function readBoundedFile(file: Awaited<ReturnType<typeof open>>): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  while (total <= MAX_CASHU_TOKEN_FILE_BYTES) {
    const remaining = MAX_CASHU_TOKEN_FILE_BYTES + 1 - total
    const buffer = Buffer.allocUnsafe(Math.min(TOKEN_FILE_READ_CHUNK_BYTES, remaining))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, total)
    if (bytesRead === 0) break
    chunks.push(buffer.subarray(0, bytesRead))
    total += bytesRead
  }
  if (total > MAX_CASHU_TOKEN_FILE_BYTES) {
    throw new Error(`--token-file exceeds ${MAX_CASHU_TOKEN_FILE_BYTES} bytes`)
  }
  return Buffer.concat(chunks, total)
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

async function printDaemonResult<T>(promise: Promise<T>): Promise<void> {
  const result = await promise
  writeDaemonWarnings(result)
  if (isDaemonFailure(result)) return printFailure(result)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

/** The JSON on stdout keeps each warning. A person reads one line for each on stderr. */
function writeDaemonWarnings(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('warnings' in value)) return
  const warnings = (value as DaemonResponse).warnings
  if (!Array.isArray(warnings)) throw new Error('daemon warnings are invalid')
  for (const warning of warnings) process.stderr.write(`${daemonWarningText(warning)}\n`)
}

function daemonWarningText(warning: DaemonWarning): string {
  switch (warning.code) {
    case CONDITIONAL_KEYSET_FINAL_EXPIRY_WARNING_CODE:
      return (
        `Warning: conditional keyset ${warning.keysetId} of condition ${warning.conditionId} ` +
        `reaches its final expiry at ${warning.finalExpiryAt}. After that time, the mint does ` +
        'not have to honor its proofs.'
      )
    default:
      return assertNeverDaemonWarning(warning.code)
  }
}

function assertNeverDaemonWarning(code: never): never {
  throw new Error(`Unknown daemon warning: ${String(code)}`)
}

async function printDaemonLogs(lines: number): Promise<void> {
  const path = daemonLogPath()
  if (!existsSync(path)) {
    process.stdout.write(`no daemon log file found at ${path}\n`)
    return
  }
  const text = await readFile(path, 'utf8')
  const allLines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
  const selected = lines === 0 ? [] : allLines.slice(-lines)
  if (selected.length > 0) process.stdout.write(`${selected.join('\n')}\n`)
}

function isDaemonFailure(value: unknown): value is DaemonResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'ok' in value &&
    (value as { ok?: unknown }).ok === false
  )
}

function parseIntegerOption(name: string): (value: string) => number {
  return (value: string) => parseIntegerArg(value, name)
}

function parseSafeIntegerOption(name: string): (value: string) => number {
  return (value: string) => {
    const raw = requiredArg(value, name)
    const parsed = Number(raw)
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
    throwUsage(`Invalid ${name}: ${raw}`)
  }
}

function parsePortfolioTimeframe(value: string | undefined): AssetMonitoringTimeframe | undefined {
  if (value === undefined) return undefined
  switch (value) {
    case '1D':
    case '1W':
    case '1M':
    case 'ALL':
      return value
    default:
      throwUsage(`Invalid portfolio timeframe: ${value}`)
  }
}

function parseAssetMonitoringPageSize(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const pageSize = parseSafeIntegerOption('page size')(value)
  if (pageSize > ASSET_MONITORING_ASSETS_MAX) {
    throwUsage(`Invalid page size: ${value} (must be 1..${ASSET_MONITORING_ASSETS_MAX})`)
  }
  return pageSize
}

function parseOrderWaitTimeout(value: string): number {
  const parsed = Number(value)
  if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_ORDER_WAIT_TIMEOUT_MS) {
    return parsed
  }
  throwUsage(`Invalid timeout ms: ${value} (must be 1..${MAX_ORDER_WAIT_TIMEOUT_MS})`)
}

function parseNonNegativeIntegerOption(name: string): (value: string) => number {
  return (value: string) => parseNonNegativeIntegerArg(value, name)
}

function parseIntegerArg(value: string | undefined, name: string): number {
  const raw = requiredArg(value, name)
  const parsed = Number(raw)
  if (Number.isInteger(parsed) && parsed > 0) return parsed
  throwUsage(`Invalid ${name}: ${raw}`)
}

function parsePositiveSatsToMsat(value: string | undefined): number {
  const raw = requiredArg(value, 'amount sats')
  try {
    const parsed = parseSatsToMsat(raw)
    if (parsed > 0) return parsed
  } catch {
    // Convert parser failures into the CLI's standard usage error below.
  }
  throwUsage(`Invalid amount sats: ${raw}`)
}

function parseNonNegativeIntegerArg(value: string | undefined, name: string): number {
  const raw = requiredArg(value, name)
  const parsed = Number(raw)
  if (Number.isInteger(parsed) && parsed >= 0) return parsed
  throwUsage(`Invalid ${name}: ${raw}`)
}

function requiredArg(value: string | undefined, name: string): string {
  if (value) return value
  throwUsage(`Missing ${name}`)
}

function parseSide(value: string): 'Buy' | 'Sell' {
  if (value === 'Buy') return 'Buy'
  if (value === 'Sell') return 'Sell'
  throwUsage(`Invalid side: ${value}`)
}

function parseTokenSide(value: string): 'Outcome' | 'Complement' {
  if (value === 'Outcome') return 'Outcome'
  if (value === 'Complement') return 'Complement'
  throwUsage(`Invalid token side: ${value}`)
}

function parseMarketState(value: string): NonNullable<QueryMarketsParams['state']> {
  if (value === 'Open' || value === 'Closed' || value === 'All') return value
  throwUsage(`Invalid market state: ${value}`)
}

function parsePriceHistoryTimeframe(value: string): PriceHistoryTimeframe {
  switch (value) {
    case '1h':
    case '24h':
    case '7d':
    case '30d':
    case 'all':
      return value
    default:
      throwUsage(`Invalid market history timeframe: ${value}`)
  }
}

function parseMarketSort(value: string): string {
  if (isMarketSort(value)) {
    return value
  }
  throwUsage(`Invalid market sort: ${value}`)
}

function parseOutcomeList(value: string): string[] {
  const outcomes = value
    .split(',')
    .map((outcome) => outcome.trim())
    .filter((outcome) => outcome.length > 0)
  if (outcomes.length < 2) {
    throwUsage('market create requires at least two comma-separated outcomes')
  }
  return outcomes
}

function parseMarketCreationOutcomeType(value: string): SupportedMarketCreationOutcomeType {
  if (value === 'yesno' || value === 'categorical') return value
  throwUsage(`Invalid market outcome type: ${value}`)
}

function parseMarketMaturityEpoch(value: string): number {
  const raw = requiredArg(value, 'maturity epoch')
  const parsed = Number(raw)
  if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_MARKET_CREATION_MATURITY_EPOCH) {
    return parsed
  }
  throwUsage(`Invalid maturity epoch: ${raw} (must be a positive U32)`)
}

function parseSafeNonNegativeIntegerOption(name: string): (value: string) => number {
  return (value: string) => {
    const raw = requiredArg(value, name)
    const parsed = Number(raw)
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
    throwUsage(`Invalid ${name}: ${raw}`)
  }
}

function collectRepeatedOption(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

function requireNonEmptyCliValue(value: string, name: string): string {
  if (value.trim().length === 0) throwUsage(`${name} must not be empty.`)
  return value
}

/**
 * The daemon keeps the working directory of the command that started it. Send an absolute path,
 * and check the file before any effect. The daemon reads the file again and stays the authority.
 */
async function marketThumbnailPath(value: string): Promise<string> {
  const path = resolve(requireNonEmptyCliValue(value, 'thumbnail path'))
  try {
    await checkMarketThumbnailFile(path)
  } catch (error) {
    throwUsage(`Cannot use --thumbnail ${path}: ${marketThumbnailRefusal(error)}`)
  }
  return path
}

function marketThumbnailRefusal(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'the file does not exist.'
  if (code === 'EACCES' || code === 'EPERM') return 'the file is not readable.'
  return error instanceof Error ? error.message : String(error)
}

function nativeMarketCreationInput(options: MarketCreateOptions): MarketCreationInput {
  const outcomeType =
    options.outcomeType ??
    (options.outcomes.length === 2 && options.outcomes[0] === 'Yes' && options.outcomes[1] === 'No'
      ? 'yesno'
      : 'categorical')
  const colors = new Map<string, string>()
  for (const entry of options.outcomeColor ?? []) {
    const separator = entry.indexOf('=')
    const name = separator < 0 ? '' : entry.slice(0, separator)
    const color = separator < 0 ? '' : entry.slice(separator + 1)
    if (name.length === 0 || !/^#[0-9A-Fa-f]{6}$/.test(color)) {
      throwUsage(`Invalid outcome color: ${entry} (expected name=#RRGGBB)`)
    }
    if (!options.outcomes.includes(name)) {
      throwUsage(`Outcome color does not match an outcome: ${name}`)
    }
    if (colors.has(name)) throwUsage(`Outcome color was supplied more than once: ${name}`)
    colors.set(name, color)
  }
  if (outcomeType === 'yesno' && colors.size > 0) {
    throwUsage('Outcome colors are supported only for categorical markets.')
  }
  if (options.maturityEpoch === undefined) {
    throwUsage('Native market creation requires --maturity-epoch.')
  }

  const normalized = assertNewMarketCreationInput({
    title: options.title,
    description: options.description,
    outcomeType,
    outcomeDetails: options.outcomes.map((name) => ({
      name,
      ...(colors.has(name) ? { color: colors.get(name)! } : {}),
    })),
    maturityEpoch: options.maturityEpoch,
    categoryTags: options.tag ?? [],
    baseAsset: 'sat',
  })
  return {
    title: normalized.metadata.title,
    description: normalized.metadata.description,
    outcomeType: normalized.metadata.outcomeType,
    outcomeDetails: normalized.metadata.outcomes,
    maturityEpoch: normalized.maturityEpoch,
    categoryTags: normalized.metadata.categoryTags,
    baseAsset: normalized.metadata.baseAsset,
  }
}

async function ensureTrustedAuthedEngineUrl(purpose = 'market create'): Promise<void> {
  if (globalEngineUrl === undefined) return
  validateAuthedEngineUrl(globalEngineUrl, purpose)
  await ensureListedEngineUrlTrusted(globalEngineUrl, purpose)
}

function validateAuthedEngineUrl(value: string, purpose: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throwValidation(`Invalid engine URL: ${value}`)
  }
  const validation = validateMarketCreateEngineUrl(url.toString(), true)
  if (validation.ok) return
  throwValidation(
    `Refusing insecure engine URL for ${purpose}: ${value}. Use https:// or a loopback URL.`,
  )
}

async function parseOracleAttestationOption(
  value: string,
): Promise<MarketCloseParams['attestationEvent']> {
  const fromFile = value.startsWith('@')
  const raw = fromFile ? await readAttestationFile(value.slice(1)) : value
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    if (fromFile) {
      throwValidation(
        `Oracle attestation file is not valid JSON (first 80 chars: ${firstChars(raw, 80)})`,
      )
    }
    throwValidation('Oracle attestation must be valid JSON')
  }
  if (!isKind89NostrEvent(parsed)) {
    throwValidation('Oracle attestation must be a kind-89 Nostr event')
  }
  return parsed
}

async function readAttestationFile(path: string): Promise<string> {
  if (!path) throwValidation('Missing attestation file path after @')
  if (pathContainsParentTraversal(path)) {
    throwValidation('Attestation @file path must not contain .. segments')
  }
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    throwValidation(`Unable to read attestation file: ${errorMessage(err)}`)
  }
}

async function readOracleExplanationOption(value: string): Promise<string> {
  let content = value
  if (value.startsWith('@')) {
    const path = value.slice(1)
    if (!path || pathContainsParentTraversal(path))
      throwValidation('Explanation @file path is invalid.')
    let file: Awaited<ReturnType<typeof open>> | undefined
    try {
      file = await open(path, 'r')
      const bytes = Buffer.alloc(ORACLE_EXPLANATION_UTF8_BYTES_MAX + 1)
      const info = await file.stat()
      if (!info.isFile() || info.size > ORACLE_EXPLANATION_UTF8_BYTES_MAX) throw new Error()
      let count = 0
      while (count < bytes.length) {
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, null)
        if (bytesRead === 0) break
        count += bytesRead
      }
      if (count > ORACLE_EXPLANATION_UTF8_BYTES_MAX) throw new Error()
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, count),
      )
    } catch {
      throwValidation('Explanation file is invalid or exceeds 4096 UTF-8 bytes.')
    } finally {
      await file?.close()
    }
  }
  try {
    assertOracleExplanationText(content)
  } catch {
    throwValidation('Explanation must be non-empty and at most 4096 UTF-8 bytes.')
  }
  return content
}

function pathContainsParentTraversal(path: string): boolean {
  const normalized = normalize(path)
  const candidates = [path, normalized]
  return candidates.some((candidate) =>
    candidate.split(/[\\/]/).some((segment) => segment === '..'),
  )
}

function marketCloseDryRunTemplate(params: MarketCloseParams): unknown {
  const event = params.attestationEvent as unknown as Record<string, unknown>
  return {
    conditionId: params.conditionId,
    attestationTemplate: {
      kind: event.kind,
      createdAt: event.createdAt,
      tags: event.tags,
      contentHash: sha256Hex(typeof event.content === 'string' ? event.content : ''),
    },
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function firstChars(value: string, max: number): string {
  return value.slice(0, max).replace(/[\r\n\t]+/g, ' ')
}

function commanderExitCode(error: CommanderError): number {
  if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
    return 0
  }
  return error.code.startsWith('commander.') ? 2 : error.exitCode
}

function throwValidation(message: string): never {
  throw new CommanderError(3, 'cli.input', message)
}

function throwUsage(message: string): never {
  throw new CommanderError(2, 'cli.input', message)
}

async function runDaemonCommand(args: string[]): Promise<void> {
  const daemonMain = fileURLToPath(import.meta.resolve('@bitcaster-market/daemon'))
  let result: { stdout: string; stderr: string }
  try {
    result = await execFileAsync(
      process.execPath,
      ['--experimental-strip-types', daemonMain, `--datadir=${dataDir()}`, ...args],
      { env: process.env },
    )
  } catch (error) {
    // A failed command can still print its report, such as the failed markets of a recovery.
    const stdout = (error as { stdout?: unknown }).stdout
    if (typeof stdout === 'string' && stdout.trim()) {
      let report: unknown
      try {
        report = JSON.parse(stdout)
      } catch {
        // Plain text belongs on stderr.
      }
      if (!isPlainRecord(report)) process.stderr.write(stdout)
      throw new DaemonCommandFailure('Daemon command failed', { cause: report })
    }
    throw error
  }
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
}
