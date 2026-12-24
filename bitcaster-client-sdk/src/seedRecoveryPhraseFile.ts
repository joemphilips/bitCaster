import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

const MAX_RECOVERY_PHRASE_FILE_BYTES = 1_024

/** Read one bounded owner-only phrase file without following links or blocking on special files. */
export async function readOwnerPrivateRecoveryPhraseFile(path: string): Promise<string> {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    throw new Error(
      '--recovery-phrase-file is not supported on this platform until owner ACL validation is available',
    )
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await file.stat()
    if (!metadata.isFile()) throw new Error('--recovery-phrase-file must name a regular file')
    if (metadata.uid !== process.getuid()) {
      throw new Error('--recovery-phrase-file must be owned by the current user')
    }
    if ((metadata.mode & 0o077) !== 0) {
      throw new Error('--recovery-phrase-file must not be accessible by group or other users')
    }
    if (metadata.size > MAX_RECOVERY_PHRASE_FILE_BYTES) {
      throw new Error(`--recovery-phrase-file exceeds ${MAX_RECOVERY_PHRASE_FILE_BYTES} bytes`)
    }
    const bytes = Buffer.allocUnsafe(MAX_RECOVERY_PHRASE_FILE_BYTES + 1)
    let total = 0
    while (total < bytes.length) {
      const { bytesRead } = await file.read(bytes, total, bytes.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total > MAX_RECOVERY_PHRASE_FILE_BYTES) {
      throw new Error(`--recovery-phrase-file exceeds ${MAX_RECOVERY_PHRASE_FILE_BYTES} bytes`)
    }
    let phrase: string
    try {
      phrase = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total))
    } catch {
      throw new Error('--recovery-phrase-file must contain valid UTF-8')
    }
    return phrase
  } finally {
    await file.close()
  }
}

/**
 * Write a new phrase to a new owner-only file, then make the file and its
 * directory entry durable. Refuse an existing path, which includes a symlink.
 * Before success, check that the path still names the written file with the
 * exact content. On failure, remove only the file that this call created.
 */
export async function createOwnerPrivateRecoveryPhraseFile(
  path: string,
  phrase: string,
): Promise<void> {
  if (process.platform === 'win32') {
    throw new Error(
      '--new-recovery-phrase-file is not supported on Windows until ACL and reparse-point validation is available',
    )
  }
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('--new-recovery-phrase-file must name a path that does not exist')
    }
    throw error
  }
  const content = Buffer.from(`${phrase}\n`, 'utf8')
  let created: BigIntStats | undefined
  try {
    try {
      created = await file.stat({ bigint: true })
      await file.writeFile(content)
      await file.sync()
    } finally {
      await file.close()
    }
    await assertCreatedFileContent(path, created, content)
    await syncDirectory(dirname(path))
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const result = await removeCreatedFile(path, created)
    throw new Error(
      `--new-recovery-phrase-file ${path} could not be written safely (${reason}). ${result}`,
      { cause: error },
    )
  }
}

/** Read through a new descriptor, so that the check sees the file that the path names now. */
async function assertCreatedFileContent(
  path: string,
  created: BigIntStats,
  content: Buffer,
): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!isSameFile(await file.stat({ bigint: true }), created)) {
      throw new Error('the path no longer names the created file')
    }
    if (!content.equals(await file.readFile())) {
      throw new Error('the file content differs from the phrase')
    }
  } finally {
    await file.close()
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

/** Describe the result. Never remove a file that this call did not create. */
async function removeCreatedFile(path: string, created: BigIntStats | undefined): Promise<string> {
  const kept = 'The file could not be removed. Its content may be incomplete.'
  if (created === undefined) return kept
  let current: BigIntStats
  try {
    current = await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'The path no longer names the created file, so it was not removed.'
    }
    return 'The file could not be checked, so it was not removed. It can still exist, and its content may be incomplete.'
  }
  if (!isSameFile(current, created)) {
    return 'The path no longer names the created file, so it was not removed.'
  }
  return unlink(path).then(
    () => 'The file was removed.',
    () => kept,
  )
}

function isSameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}
