import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { Command } from 'commander'
import { printDryRun } from './dryRunPolicy.ts'

interface SignerCommandContext {
  readonly engineUrl: () => string | undefined
  readonly isDryRun: () => boolean
}

interface ProfileOptions {
  readonly name?: string
  readonly displayName?: string
  readonly about?: string
  readonly picture?: string
}

export function registerSignerCommands(program: Command, context: SignerCommandContext): void {
  const signer = program
    .command('signer')
    .description('Manage the login signer without replacing the wallet.')
  signer
    .command('profile')
    .description(
      'Read public profile metadata from selected relays. No stored cache for reads. Edit supplied fields and retain acknowledged edits.',
    )
    .option('--name <text>', 'Set the canonical name; an empty string clears it')
    .option('--display-name <text>', 'Set display_name; an empty string clears it')
    .option('--about <text>', 'Set the description; an empty string clears it')
    .option('--picture <url>', 'Set the picture URL; an empty string clears it')
    .action(async (options: ProfileOptions) => {
      // Each flag writes the kind-0 key that it names.
      const patch = Object.fromEntries(
        Object.entries({
          name: options.name,
          display_name: options.displayName,
          about: options.about,
          picture: options.picture,
        }).filter(([, value]) => value !== undefined),
      )
      if (Object.keys(patch).length === 0) {
        if (context.isDryRun()) return printDryRun('signer.profile')
        const { readNativeSignerProfile } =
          await import('@bitcaster-market/daemon/nativeSignerProfile')
        return print(await readNativeSignerProfile())
      }
      const { validateNostrProfilePatch } =
        await import('@bitcaster-market/client-sdk/nostrProfile')
      const validated = validateNostrProfilePatch(patch)
      if (context.isDryRun()) return printDryRun('signer.profile.edit', validated)
      const { editNativeSignerProfile } =
        await import('@bitcaster-market/daemon/nativeSignerProfile')
      const result = await editNativeSignerProfile(validated, { engineUrl: context.engineUrl() })
      print(result)
      switch (result.status) {
        case 'saved':
          break
        case 'not-acknowledged':
        case 'published-retention-failed':
        case 'selection-changed':
          process.exitCode = 1
          break
      }
    })
  signer
    .command('show')
    .description('Read public signer status. Never print its private key.')
    .action(async () => {
      const { readSelectedDaemonSigner } = await import('@bitcaster-market/daemon/secrets')
      print(await readSelectedDaemonSigner())
    })
  for (const action of ['disconnect', 'connect'] as const) {
    signer
      .command(action)
      .description(
        `${action === 'connect' ? 'Enable' : 'Disable'} the saved signer. Stop the daemon first.`,
      )
      .requiredOption('--expected-revision <revision>', 'Revision returned by signer show')
      .action(async (options: { expectedRevision: string }) => {
        const revision = parseRevision(options.expectedRevision)
        if (context.isDryRun())
          return printDryRun(`signer.${action}`, { expectedRevision: revision })
        const { reconnectDaemonSigner, disconnectDaemonSigner } =
          await import('@bitcaster-market/daemon/secrets')
        print(
          await (action === 'connect'
            ? reconnectDaemonSigner(revision)
            : disconnectDaemonSigner(revision)),
        )
      })
  }
  signer
    .command('import')
    .description(
      'Import nsec, ncryptsec, or private hex from an owner-only file. Stop the daemon first.',
    )
    .requiredOption('--key-file <path>', 'Private key input file')
    .option(
      '--key-passphrase-file <path>',
      'Separate owner-only ncryptsec decryption passphrase file',
    )
    .requiredOption('--expected-revision <revision>', 'Revision returned by signer show')
    .action(
      async (options: {
        keyFile: string
        keyPassphraseFile?: string
        expectedRevision: string
      }) => {
        const expectedRevision = parseRevision(options.expectedRevision)
        const keyText = await readPrivateText(options.keyFile, 512)
        const passphrase =
          options.keyPassphraseFile === undefined
            ? undefined
            : (await readPrivateText(options.keyPassphraseFile, 4096)).replace(/\r?\n$/, '')
        const { decodePrivateNostrSignerKey } =
          await import('@bitcaster-market/client-sdk/nostrSignerKey')
        const key = decodePrivateNostrSignerKey(keyText, passphrase)
        if (context.isDryRun())
          return printDryRun('signer.import', { expectedRevision, publicKeyHex: key.publicKeyHex })
        const { replaceDaemonSigner } = await import('@bitcaster-market/daemon/secrets')
        print(await replaceDaemonSigner({ expectedRevision, nostrSecretKeyHex: key.secretKeyHex }))
      },
    )
  signer
    .command('generate')
    .description(
      'Replace the signer with a new key. Back it up with signer export. Stop the daemon first.',
    )
    .requiredOption('--expected-revision <revision>', 'Revision returned by signer show')
    .action(async (options: { expectedRevision: string }) => {
      const expectedRevision = parseRevision(options.expectedRevision)
      if (context.isDryRun()) return printDryRun('signer.generate', { expectedRevision })
      const { replaceDaemonSigner } = await import('@bitcaster-market/daemon/secrets')
      const { generatePrivateNostrSignerKey } =
        await import('@bitcaster-market/client-sdk/nostrSignerKey')
      print(
        await replaceDaemonSigner({
          expectedRevision,
          nostrSecretKeyHex: generatePrivateNostrSignerKey().secretKeyHex,
        }),
      )
    })
  signer
    .command('export')
    .description('Write the private nsec to a new owner-only file. Never print it.')
    .requiredOption(
      '--output-file <path>',
      'New private file; existing files are never overwritten',
    )
    .action(async (options: { outputFile: string }) => {
      if (context.isDryRun())
        return printDryRun('signer.export', { outputFile: options.outputFile })
      const { readSecrets } = await import('@bitcaster-market/daemon/secrets')
      const { decodePrivateNostrSignerKey } =
        await import('@bitcaster-market/client-sdk/nostrSignerKey')
      const secrets = await readSecrets()
      if (secrets === null) throw new Error('Daemon signer is not initialized.')
      const key = decodePrivateNostrSignerKey(secrets.nostrSecretKeyHex)
      await writePrivateKey(options.outputFile, key.nsec)
      print({ publicKeyHex: key.publicKeyHex, exported: true })
    })
}

function parseRevision(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Signer revision must be a non-negative safe integer.')
  return Number(value)
}

async function readPrivateText(path: string, maxBytes: number): Promise<string> {
  assertPrivateFilesSupported()
  let file: Awaited<ReturnType<typeof open>> | undefined
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const metadata = await file.stat()
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0 || metadata.uid !== process.getuid!())
      throw new Error('unsafe private input')
    const buffer = Buffer.alloc(maxBytes + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size === 0 || size > maxBytes) throw new Error('invalid private input size')
    return buffer.subarray(0, size).toString('utf8')
  } catch {
    throw new Error('Private input must be a readable, bounded, owner-only regular file.')
  } finally {
    await file?.close()
  }
}

async function writePrivateKey(path: string, nsec: string): Promise<void> {
  assertPrivateFilesSupported()
  let file: Awaited<ReturnType<typeof open>> | undefined
  try {
    file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    await file.writeFile(`${nsec}\n`, 'utf8')
    await file.sync()
  } catch {
    throw new Error('Private key export failed. Use a new private file path.')
  } finally {
    await file?.close()
  }
}

function assertPrivateFilesSupported(): void {
  if (process.platform === 'win32' || process.getuid === undefined)
    throw new Error('Private signer files require POSIX owner and permission checks.')
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}
