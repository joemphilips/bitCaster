import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureDataDirForTest } from '../src/dataDir.ts'

// A test that runs inside withTestDataDir keeps its own directory, also when a
// timed-out earlier test still runs. Other tests select it through the environment.
const testDataDir = new AsyncLocalStorage<string>()

configureDataDirForTest(() => testDataDir.getStore() ?? process.env.BITCASTER_DAEMON_HOME)

/** Run with a new data directory that only this async context selects, then remove it. */
export async function withTestDataDir(
  prefix: string,
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  try {
    await testDataDir.run(directory, run, directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
