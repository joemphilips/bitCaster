import { constants } from 'node:fs'
import { lstat, open, readFile, unlink } from 'node:fs/promises'
import { runLockPath } from './dataDir.ts'
import { assertUpgradeableProfile } from './profileSchemaUpgrade.ts'
import { ensureProfileDir, openProfileDatabase, profileDir } from './profile.ts'

export interface DaemonRunLock {
  path: string
  release(): Promise<void>
}

export { runLockPath }

const held = new Set<string>()

export class DaemonRunLockBusyError extends Error {
  constructor() {
    super(`bitcaster-daemon is already running for profile ${profileDir()}`)
  }
}

export async function acquireDaemonRunLock(forUpgrade = false): Promise<DaemonRunLock> {
  try {
    await ensureProfileDir()
  } catch (error) {
    if (!forUpgrade) throw error
    await assertUpgradeableProfile(profileDir(), error, forUpgrade)
  }
  const path = runLockPath()

  // SQLite takes the profile's OS writer lock. Recheck the owner under that lock
  // and replace the stale PID in place. A crash releases the writer lock.
  const database = openProfileDatabase()
  try {
    database.exec('BEGIN IMMEDIATE')
    const stale = await readPlainLockIdentity(path)
    if (stale && (held.has(`${stale.dev}:${stale.ino}`) || (await lockOwnerIsAlive(path))))
      throw new DaemonRunLockBusyError()
    const lock = await createLock(path, stale, forUpgrade ? () => database.close() : undefined)
    // Closing the last connection would checkpoint a partial upgrade before validation.
    if (forUpgrade) database.exec('ROLLBACK')
    else database.close()
    return lock
  } catch (err) {
    database.close()
    const code = err instanceof Error && 'errcode' in err ? Number(err.errcode) : 0
    if (isFileExistsError(err) || (code & 0xff) === 5) throw new DaemonRunLockBusyError()
    throw err
  }
}

async function createLock(
  path: string,
  stale: { dev: bigint; ino: bigint } | null,
  close?: () => void,
): Promise<DaemonRunLock> {
  const handle = await open(path, stale ? constants.O_RDWR | constants.O_NOFOLLOW : 'wx', 0o600)
  let identity: { dev: bigint; ino: bigint }
  try {
    const metadata = await handle.stat({ bigint: true })
    identity = { dev: metadata.dev, ino: metadata.ino }
    if (
      stale &&
      (metadata.nlink !== 1n || stale.dev !== identity.dev || stale.ino !== identity.ino)
    )
      throw new DaemonRunLockBusyError()
    const owner = { pid: process.pid, startedAt: new Date().toISOString() }
    const body = JSON.stringify(owner, null, 2) + '\n'
    if (stale) await handle.truncate()
    await handle.writeFile(body)
  } finally {
    await handle.close()
  }
  const key = `${identity.dev}:${identity.ino}`
  held.add(key)
  let released = false
  return {
    path,
    async release() {
      if (released) return
      released = true
      close?.()
      await unlinkIfIdentityMatches(path, identity)
      held.delete(key)
    },
  }
}

async function readPlainLockIdentity(
  path: string,
): Promise<{ readonly dev: bigint; readonly ino: bigint } | null> {
  try {
    const metadata = await lstat(path, { bigint: true })
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null
    return { dev: metadata.dev, ino: metadata.ino }
  } catch (error) {
    if (isNotFoundError(error)) return null
    throw error
  }
}

async function unlinkIfIdentityMatches(
  path: string,
  identity: { readonly dev: bigint; readonly ino: bigint },
): Promise<void> {
  const current = await readPlainLockIdentity(path)
  if (current !== null && current.dev === identity.dev && current.ino === identity.ino) {
    await unlink(path)
  }
}

async function lockOwnerIsAlive(path: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown }
    if (typeof parsed?.pid !== 'number' || !Number.isInteger(parsed.pid)) {
      return false
    }
    if (parsed.pid <= 0 || parsed.pid === process.pid) return false
    try {
      process.kill(parsed.pid, 0)
      return true
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ESRCH') {
        return false
      }
      return true
    }
  } catch (err) {
    if (err instanceof SyntaxError || isNotFoundError(err)) return false
    return true
  }
}

function isFileExistsError(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'EEXIST'
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT'
}
