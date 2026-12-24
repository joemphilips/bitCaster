import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chown,
  chmod,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  createOwnerPrivateRecoveryPhraseFile,
  readOwnerPrivateRecoveryPhraseFile,
} from '../src/seedRecoveryPhraseFile.ts'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

test('owner phrase reader accepts the current owner private regular file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-recovery-phrase-file-'))
  try {
    const path = join(directory, 'phrase.txt')
    await writeFile(path, `${PHRASE}\n`, { mode: 0o600 })
    assert.equal(await readOwnerPrivateRecoveryPhraseFile(path), `${PHRASE}\n`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('owner phrase reader rejects symlinks, nonprivate mode, invalid UTF-8, and oversized files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-recovery-phrase-file-'))
  try {
    const path = join(directory, 'phrase.txt')
    await writeFile(path, `${PHRASE}\n`, { mode: 0o600 })
    const link = join(directory, 'phrase-link.txt')
    await symlink(path, link)
    await assert.rejects(readOwnerPrivateRecoveryPhraseFile(link), /ELOOP|symbolic/)

    await chmod(path, 0o640)
    await assert.rejects(readOwnerPrivateRecoveryPhraseFile(path), /group or other users/)
    await chmod(path, 0o600)

    await writeFile(path, Buffer.from([0xff]), { mode: 0o600 })
    await assert.rejects(readOwnerPrivateRecoveryPhraseFile(path), /valid UTF-8/)

    await writeFile(path, Buffer.alloc(1_025, 0x61), { mode: 0o600 })
    await assert.rejects(readOwnerPrivateRecoveryPhraseFile(path), /exceeds 1024 bytes/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

async function inPhraseDirectory(
  t: TestContext,
  run: (path: string, directory: string) => Promise<void>,
): Promise<void> {
  if (process.platform === 'win32') return t.skip('owner-only files are not supported on Windows')
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-recovery-phrase-new-'))
  try {
    await run(join(directory, 'phrase.txt'), directory)
  } finally {
    await chmod(directory, 0o700)
    await rm(directory, { recursive: true, force: true })
  }
}

test('a new phrase file is owner-only and refuses an existing path or a symlink', (t) =>
  inPhraseDirectory(t, async (path, directory) => {
    const link = join(directory, 'link.txt')
    await createOwnerPrivateRecoveryPhraseFile(path, PHRASE)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal(await readOwnerPrivateRecoveryPhraseFile(path), `${PHRASE}\n`)
    await symlink(join(directory, 'target.txt'), link)
    for (const existing of [path, link]) {
      await assert.rejects(
        createOwnerPrivateRecoveryPhraseFile(existing, 'other'),
        /--new-recovery-phrase-file must name a path that does not exist/,
      )
    }
    assert.equal(await readFile(path, 'utf8'), `${PHRASE}\n`)
    await assert.rejects(stat(join(directory, 'target.txt')), { code: 'ENOENT' })
  }))

// FileHandle has no public constructor. The test reads its prototype to inject I/O faults.
const handle = await open(import.meta.filename, 'r')
const FileHandleMethods = Object.getPrototypeOf(handle) as Pick<FileHandle, 'writeFile' | 'sync'>
await handle.close()
const { writeFile: writeFileMethod, sync: syncMethod } = FileHandleMethods
const FAULT = 'could not be written safely \\(injected fault\\)\\.'

function failSync(t: TestContext, kind: 'file' | 'directory', before = async () => {}): void {
  t.mock.method(FileHandleMethods, 'sync', async function (this: FileHandle) {
    if ((await this.stat()).isDirectory() !== (kind === 'directory')) return syncMethod.call(this)
    await before()
    throw new Error('injected fault')
  })
}

const FAULTS: Record<string, (t: TestContext) => void> = {
  write: (t) =>
    t.mock.method(FileHandleMethods, 'writeFile', () =>
      Promise.reject(new Error('injected fault')),
    ),
  'file sync': (t) => failSync(t, 'file'),
  'directory sync': (t) => failSync(t, 'directory'),
  close: (t) =>
    t.mock.method(FileHandleMethods, 'writeFile', async function (this: FileHandle, data: Buffer) {
      // close is an own property of each handle, so the fault replaces it on the handle.
      const close = this.close
      this.close = () => close().then(() => Promise.reject(new Error('injected fault')))
      return writeFileMethod.call(this, data)
    }),
}

for (const [name, inject] of Object.entries(FAULTS)) {
  test(`a ${name} failure removes the new phrase file`, (t) =>
    inPhraseDirectory(t, async (path) => {
      inject(t)
      await assert.rejects(
        createOwnerPrivateRecoveryPhraseFile(path, PHRASE),
        new RegExp(`${FAULT} The file was removed\\.`),
      )
      await assert.rejects(stat(path), { code: 'ENOENT' })
    }))
}

test('a changed path fails the new phrase file and keeps the other file', (t) =>
  inPhraseDirectory(t, async (path) => {
    t.mock.method(FileHandleMethods, 'sync', async function (this: FileHandle) {
      if ((await this.stat()).isFile()) {
        await rename(path, `${path}.moved`)
        await writeFile(path, 'other\n', { mode: 0o600 })
      }
      return syncMethod.call(this)
    })
    await assert.rejects(
      createOwnerPrivateRecoveryPhraseFile(path, PHRASE),
      /no longer names the created file, so it was not removed/,
    )
    assert.equal(await readFile(path, 'utf8'), 'other\n')
    assert.equal(await readFile(`${path}.moved`, 'utf8'), `${PHRASE}\n`)
  }))

test('a failed removal names the file and its uncertain content', (t) => {
  if (process.getuid?.() === 0) return t.skip('directory permissions do not apply to root')
  return inPhraseDirectory(t, async (path, directory) => {
    failSync(t, 'file', () => chmod(directory, 0o500))
    await assert.rejects(
      createOwnerPrivateRecoveryPhraseFile(path, PHRASE),
      new RegExp(`${FAULT} The file could not be removed\\. Its content may be incomplete\\.`),
    )
  })
})

test('a failed check keeps the new phrase file and says that it can still exist', (t) => {
  if (process.getuid?.() === 0) return t.skip('directory permissions do not apply to root')
  return inPhraseDirectory(t, async (path, directory) => {
    failSync(t, 'file', () => chmod(directory, 0o600))
    await assert.rejects(
      createOwnerPrivateRecoveryPhraseFile(path, PHRASE),
      new RegExp(
        `${FAULT} The file could not be checked, so it was not removed\\. It can still exist`,
      ),
    )
    await chmod(directory, 0o700)
    assert.equal((await stat(path)).isFile(), true)
  })
})

test('owner phrase reader rejects a FIFO without waiting for a writer', async (t) => {
  if (process.platform === 'win32') return t.skip('FIFO is not supported on Windows')
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-recovery-phrase-fifo-'))
  try {
    const path = join(directory, 'phrase.pipe')
    try {
      execFileSync('mkfifo', [path])
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOENT') {
        return t.skip('the test environment cannot create a FIFO')
      }
      throw error
    }
    await assert.rejects(readOwnerPrivateRecoveryPhraseFile(path), /regular file/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('owner phrase reader rejects files owned by a different uid when chown is available', async (t) => {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') {
    return t.skip('POSIX file ownership is not available')
  }
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-recovery-phrase-owner-'))
  try {
    const path = join(directory, 'phrase.txt')
    await writeFile(path, `${PHRASE}\n`, { mode: 0o600 })
    try {
      await chown(path, process.getuid() + 1, process.getgid())
    } catch {
      return t.skip('the test process cannot change file ownership')
    }
    await assert.rejects(readOwnerPrivateRecoveryPhraseFile(path), /owned by the current user/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
