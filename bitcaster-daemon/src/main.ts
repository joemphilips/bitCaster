#!/usr/bin/env node
import {
  createSeedRecoveryScanPolicy,
  type SeedRecoveryScanPolicy,
} from '@bitcaster-market/client-sdk/seedRecoveryScanPolicy'

import {
  generateSeedRecoveryMnemonic,
  seedRecoveryMnemonicBytes,
} from '@bitcaster-market/client-sdk/seedRecoveryMnemonic'
import {
  createOwnerPrivateRecoveryPhraseFile,
  readOwnerPrivateRecoveryPhraseFile,
} from '@bitcaster-market/client-sdk/seedRecoveryPhraseFile'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { profileDir } from './profile.ts'
import { createDaemonSecrets, createDaemonSecretsFromImport } from './secrets.ts'
import {
  assertFreshDaemonProfileDirectory,
  bootstrapFreshDaemonProfile,
} from './profileBootstrap.ts'
import { configureDataDir } from './dataDir.ts'
import { readNativeConfig } from './nativeConfig.ts'
import { rpcSocketPath } from './rpcAuth.ts'
import { DAEMON_RUN_LOCK_BUSY_EXIT_CODE } from './protocol.ts'
import { DaemonRunLockBusyError } from './runLock.ts'

const MAX_SECRET_HEX_FILE_BYTES = 256
const SECRET_FILE_READ_CHUNK_BYTES = 128

const { command, args, dataDir } = parseInvocation(process.argv.slice(2))
configureDataDir(dataDir)
// The daemon listens on a Unix socket in the data directory. Refuse a socket
// path that the platform cannot bind before init writes a profile or run
// starts recovery.
if ((command === 'init' || command === 'run') && process.platform !== 'win32') rpcSocketPath()

switch (command) {
  case 'init': {
    const initOptions = parseInitOptions(args)
    const config = readNativeConfig(true).config
    const newPhraseFile =
      initOptions.newRecoveryPhraseFile === undefined
        ? undefined
        : {
            path: resolve(initOptions.newRecoveryPhraseFile),
            phrase: generateSeedRecoveryMnemonic(),
          }
    const importedSecrets = await resolveImportedSecrets(initOptions, newPhraseFile?.phrase)
    const secrets =
      importedSecrets === null
        ? createDaemonSecrets()
        : createDaemonSecretsFromImport(importedSecrets)
    if (newPhraseFile !== undefined) {
      await assertOutsideProfileDirectory(newPhraseFile.path)
      // Refuse an unusable profile first, so that a refused init leaves no unused phrase.
      await assertFreshDaemonProfileDirectory(profileDir())
      await createOwnerPrivateRecoveryPhraseFile(newPhraseFile.path, newPhraseFile.phrase)
    }
    await bootstrapFreshDaemonProfile({
      directory: profileDir(),
      engineBaseUrl: config.daemon.engineUrl,
      mintUrl: config.daemon.mintUrl,
      walletSeedHex: secrets.walletSeedHex,
      nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      nostrPublicKeyHex: secrets.nostrPublicKeyHex,
      nativeOracleNonceSeedHex: secrets.nativeOracleNonceSeedHex,
      passphrase: process.env.BITCASTER_DAEMON_PASSPHRASE || undefined,
    }).catch((error: unknown) => {
      // The user can need the phrase if the failed init still published the profile.
      if (newPhraseFile !== undefined) {
        process.stderr.write(
          `init failed after it wrote the recovery phrase file ${newPhraseFile.path}. The file was kept.\n`,
        )
      }
      throw error
    })
    process.stdout.write('bitcaster-daemon profile initialized\n')
    if (newPhraseFile !== undefined) {
      process.stdout.write(
        `Recovery phrase file: ${newPhraseFile.path}\n` +
          'Write the recovery phrase on paper. Then delete the file.\n',
      )
    } else if (importedSecrets !== null) {
      // An imported seed can hold funds and positions at the mint already.
      const { importedSeedRestoreHint } = await import('./allConditionsSeedRecovery.ts')
      process.stdout.write(
        importedSeedRestoreHint(
          config.daemon.mintUrl,
          initOptions.walletSeedHexFile === undefined
            ? '--recovery-phrase-file'
            : '--wallet-seed-hex-file',
        ),
      )
    }
    break
  }
  case 'recover-seed': {
    const options = parseRecoverSeedOptions(args)
    if (options.allConditions) {
      const { runOfflineDaemonSeedRecoveryAllConditions } =
        await import('./allConditionsSeedRecovery.ts')
      const result = await runOfflineDaemonSeedRecoveryAllConditions(options)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      // The report lists each failed market; run the command again for them.
      if (result.failed > 0) process.exitCode = 1
      break
    }
    const { runOfflineDaemonSeedRecovery } = await import('./emergencySeedRecovery.ts')
    const result = await runOfflineDaemonSeedRecovery(options)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    break
  }
  case 'run': {
    // The CLI that starts the daemon passes the settings of its environment
    // and options. The daemon reads no environment variable for a setting.
    const { parseNativeSettingLaunchArguments } = await import('./nativeConfigLayers.ts')
    const settingOverrides = parseNativeSettingLaunchArguments(args)
    const { runDaemonRuntime } = await import('./daemonRuntime.ts')
    try {
      await runDaemonRuntime({ settingOverrides })
    } catch (error) {
      if (!(error instanceof DaemonRunLockBusyError)) throw error
      process.stderr.write(`${error.message}\n`)
      process.exitCode = DAEMON_RUN_LOCK_BUSY_EXIT_CODE
    }
    break
  }
  default:
    process.stderr.write(`Unknown command: ${command}\n`)
    process.stderr.write(`Usage:
  bitcaster-daemon [--datadir <path>] init [--wallet-seed-hex-file <path>
                         | --recovery-phrase-file <path> | --new-recovery-phrase-file <path>]
                         [--nostr-secret-key-hex-file <path>]
  bitcaster-daemon [--datadir <path>] recover-seed --wallet-seed-hex-file <path>
                         OR --recovery-phrase-file <path>
                         --recovery-id <id> --mint <url> [--unit msat] [--gap-limit 300]
                         [--condition-id <id> | --all-conditions]
                         --acknowledge-seed-disclosure
  bitcaster-daemon [--datadir <path>] run [--engine-url <url>] [--mint-url <url>]
                         [--asset-monitoring-enabled <true|false>]
                         [--auto-retire-resolved-condition-inventory <true|false>]
                         [--recovery-index-realm <realm>]
`)
    process.exitCode = 1
}

function parseRecoverSeedOptions(args: readonly string[]): {
  recoveryId: string
  mintUrl: string
  unit: 'sat' | 'msat'
  walletSeedHexFile?: string
  recoveryPhraseFile?: string
  disclosureAcknowledged: true
  scanPolicy: SeedRecoveryScanPolicy
  allConditions: boolean
} {
  let allConditions = false
  let recoveryId: string | undefined
  let mintUrl: string | undefined
  let unit: 'sat' | 'msat' = 'msat'
  let conditionId: string | undefined
  let gapLimitText = '300'
  let walletSeedHexFile: string | undefined
  let recoveryPhraseFile: string | undefined
  let disclosureAcknowledged = false
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    if (option === '--acknowledge-seed-disclosure') {
      disclosureAcknowledged = true
      continue
    }
    if (option === '--all-conditions') {
      allConditions = true
      continue
    }
    const value = requiredArg(args[++index], option ?? 'recover-seed option')
    if (option === '--recovery-id') recoveryId = value
    else if (option === '--mint') mintUrl = value
    else if (option === '--unit' && value === 'msat') unit = value
    else if (option === '--unit') throw new Error('recover-seed unit must be msat')
    else if (option === '--condition-id') conditionId = value
    else if (option === '--gap-limit') gapLimitText = value
    else if (option === '--wallet-seed-hex-file') walletSeedHexFile = value
    else if (option === '--recovery-phrase-file') recoveryPhraseFile = value
    else throw new Error(`Unknown recover-seed option: ${option}`)
  }
  if ((walletSeedHexFile === undefined) === (recoveryPhraseFile === undefined)) {
    throw new Error(
      'recover-seed requires exactly one of --wallet-seed-hex-file or --recovery-phrase-file',
    )
  }
  if (!disclosureAcknowledged) {
    throw new Error('recover-seed requires --acknowledge-seed-disclosure')
  }
  if (!/^[1-9][0-9]*$/.test(gapLimitText))
    throw new Error('recover-seed gap limit must be a positive integer')
  if (allConditions && conditionId !== undefined) {
    throw new Error('recover-seed accepts --condition-id or --all-conditions, not both')
  }
  const scanPolicy = createSeedRecoveryScanPolicy({ conditionId, gapLimit: Number(gapLimitText) })
  return {
    recoveryId: requiredArg(recoveryId, '--recovery-id'),
    mintUrl: requiredArg(mintUrl, '--mint'),
    unit,
    ...(walletSeedHexFile !== undefined
      ? { walletSeedHexFile }
      : { recoveryPhraseFile: requiredArg(recoveryPhraseFile, '--recovery-phrase-file') }),
    disclosureAcknowledged: true,
    scanPolicy,
    allConditions,
  }
}

function parseInvocation(argv: string[]): {
  command: string
  args: string[]
  dataDir?: string
} {
  const args = [...argv]
  let dataDir: string | undefined
  if (args[0]?.startsWith('--datadir=')) {
    dataDir = requiredArg(args[0].slice('--datadir='.length), '--datadir')
    args.splice(0, 1)
  } else if (args[0] === '--datadir') {
    dataDir = requiredArg(args[1], '--datadir')
    args.splice(0, 2)
  }
  return {
    command: args.shift() ?? 'run',
    args,
    ...(dataDir === undefined ? {} : { dataDir }),
  }
}

interface InitOptions {
  walletSeedHexFile?: string
  recoveryPhraseFile?: string
  newRecoveryPhraseFile?: string
  nostrSecretKeyHexFile?: string
}

function parseInitOptions(args: string[]): InitOptions {
  const options: InitOptions = {}
  const seen = new Set<string>()
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    // A repeated file option must not silently select the last file.
    if (seen.has(arg)) throw new Error(`init accepts ${arg} only once`)
    seen.add(arg)
    if (arg === '--wallet-seed-hex-file') {
      options.walletSeedHexFile = requiredArg(args[++i], '--wallet-seed-hex-file')
    } else if (arg === '--recovery-phrase-file') {
      options.recoveryPhraseFile = requiredArg(args[++i], '--recovery-phrase-file')
    } else if (arg === '--new-recovery-phrase-file') {
      options.newRecoveryPhraseFile = requiredArg(args[++i], '--new-recovery-phrase-file')
    } else if (arg === '--nostr-secret-key-hex-file') {
      options.nostrSecretKeyHexFile = requiredArg(args[++i], '--nostr-secret-key-hex-file')
    } else {
      throw new Error(`Unknown init option: ${arg}`)
    }
  }
  const seedSources = [
    options.walletSeedHexFile,
    options.recoveryPhraseFile,
    options.newRecoveryPhraseFile,
  ].filter((path) => path !== undefined)
  if (seedSources.length > 1) {
    throw new Error(
      'init accepts only one of --wallet-seed-hex-file, --recovery-phrase-file or --new-recovery-phrase-file',
    )
  }
  if (seedSources.length === 0 && options.nostrSecretKeyHexFile !== undefined) {
    throw new Error('--nostr-secret-key-hex-file needs a wallet seed source')
  }
  if (options.walletSeedHexFile !== undefined && options.nostrSecretKeyHexFile === undefined) {
    throw new Error(
      '--wallet-seed-hex-file and --nostr-secret-key-hex-file must be supplied together',
    )
  }
  return options
}

/** Return null when init creates both secrets. A phrase holds no Nostr key (no NIP-06). */
async function resolveImportedSecrets(
  options: InitOptions,
  newRecoveryPhrase: string | undefined,
): Promise<{ walletSeedHex: string; nostrSecretKeyHex: string | undefined } | null> {
  const walletSeedHex = await readWalletSeedHex(options, newRecoveryPhrase)
  if (walletSeedHex === undefined) return null
  return {
    walletSeedHex,
    nostrSecretKeyHex:
      options.nostrSecretKeyHexFile === undefined
        ? undefined
        : await readSecretHexFile(options.nostrSecretKeyHexFile, '--nostr-secret-key-hex-file'),
  }
}

async function readWalletSeedHex(
  options: InitOptions,
  newRecoveryPhrase: string | undefined,
): Promise<string | undefined> {
  if (options.walletSeedHexFile !== undefined) {
    return readSecretHexFile(options.walletSeedHexFile, '--wallet-seed-hex-file')
  }
  const phrase =
    options.recoveryPhraseFile === undefined
      ? newRecoveryPhrase
      : await readOwnerPrivateRecoveryPhraseFile(options.recoveryPhraseFile)
  return phrase === undefined
    ? undefined
    : Buffer.from(seedRecoveryMnemonicBytes(phrase)).toString('hex')
}

/**
 * The profile directory admits no other file, and an agent can read it. Compare
 * canonical paths, so that a symlinked alias of the directory is refused too.
 */
async function assertOutsideProfileDirectory(path: string): Promise<void> {
  const [file, profile] = await Promise.all([canonicalPath(path), canonicalPath(profileDir())])
  if (file === profile || file.startsWith(`${profile}${sep}`)) {
    throw new Error('--new-recovery-phrase-file must name a file outside the data directory')
  }
}

/** Resolve the symlinks of the longest existing prefix, and keep the missing components. */
async function canonicalPath(path: string): Promise<string> {
  const missing: string[] = []
  for (let existing = resolve(path); ; existing = dirname(existing)) {
    try {
      return join(await realpath(existing), ...missing)
    } catch (error) {
      const notFound = (error as NodeJS.ErrnoException).code === 'ENOENT'
      if (!notFound || dirname(existing) === existing) throw error
      missing.unshift(basename(existing))
    }
  }
}

async function readSecretHexFile(path: string, option: string): Promise<string> {
  if (process.platform === 'win32') {
    throw new Error(
      `${option} is not supported on Windows until ACL and reparse-point validation is available`,
    )
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new Error(`${option} must name a regular file`)
    if ((metadata.mode & 0o077) !== 0) {
      throw new Error(`${option} must not be accessible by group or other users`)
    }
    if (metadata.size > MAX_SECRET_HEX_FILE_BYTES) {
      throw new Error(`${option} exceeds ${MAX_SECRET_HEX_FILE_BYTES} bytes`)
    }
    const value = (await readBoundedSecretFile(file, option)).toString('utf8').trim()
    if (!value) throw new Error(`${option} was empty`)
    return value
  } finally {
    await file.close()
  }
}

async function readBoundedSecretFile(
  file: Awaited<ReturnType<typeof open>>,
  option: string,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  while (total <= MAX_SECRET_HEX_FILE_BYTES) {
    const remaining = MAX_SECRET_HEX_FILE_BYTES + 1 - total
    const buffer = Buffer.allocUnsafe(Math.min(SECRET_FILE_READ_CHUNK_BYTES, remaining))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, total)
    if (bytesRead === 0) break
    chunks.push(buffer.subarray(0, bytesRead))
    total += bytesRead
  }
  if (total > MAX_SECRET_HEX_FILE_BYTES) {
    throw new Error(`${option} exceeds ${MAX_SECRET_HEX_FILE_BYTES} bytes`)
  }
  return Buffer.concat(chunks, total)
}

function requiredArg(value: string | undefined, option: string): string {
  if (value) return value
  throw new Error(`Missing value for ${option}`)
}
