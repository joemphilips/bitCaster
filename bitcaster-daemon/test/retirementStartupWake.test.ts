import assert from 'node:assert/strict'
import { test, mock } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { updateNativeConfig } from '../src/nativeConfig.ts'
import { createRequire } from 'node:module'
import { SignalRMarketHubConnection } from '../src/marketHubConnection.ts'
import { addAvailableProofs, updateState, writeState, emptyDaemonState } from '../src/state.ts'
import type { DaemonServerOptions } from '../src/server.ts'

test('startup defers the first scan and numeric end or result wakes a due condition immediately', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-retirement-startup-wake-')),
    directory = join(root, 'profile')
  const previousArgv = process.argv,
    previousHome = process.env.BITCASTER_DAEMON_HOME
  process.env.BITCASTER_DAEMON_HOME = directory
  let options: DaemonServerOptions | undefined
  let listening = false
  const exits: number[] = [],
    signals = new Map<string, () => void>()
  const realRetirement = await import('../src/managedConditionRetirement.ts')
  const realWalletOps = await import('../src/walletOps.ts')
  let recoveredReceives = 0
  let recoveryPasses = 0
  // The startup range recovery defers work, so its loop runs again at once and
  // wakes the retirement scan while startup still resumes the retirements.
  let rangePasses = 0
  let markRangeRerun!: () => void
  const rangeRerun = new Promise<void>((resolve) => (markRangeRerun = resolve))
  const discoveryListening: boolean[] = []
  let markDiscovered!: () => void
  const discovered = new Promise<void>((resolve) => (markDiscovered = resolve))
  try {
    await bootstrapFreshDaemonProfile({
      directory,
      engineBaseUrl: 'http://localhost:5000',
      mintUrl: 'http://localhost:8085',
      walletSeedHex: '11'.repeat(64),
      nostrSecretKeyHex: '22'.repeat(32),
      nativeOracleNonceSeedHex: '33'.repeat(32),
    })
    await writeState(emptyDaemonState())
    updateNativeConfig((config) => ({
      ...config,
      daemon: { ...config.daemon, recoveryIndexRealm: 'disabled' },
    }))
    type Options = ConstructorParameters<typeof SignalRMarketHubConnection>[0]
    let numericStatusChanged!: NonNullable<Options['onNumericMarketStatusChanged']>
    const scans: string[][] = []
    const second = 'cd'.repeat(32)
    const lists: string[][] = [],
      calls: string[][] = []
    const joined = Promise.withResolvers<void>(),
      left = Promise.withResolvers<void>()
    class Hub {
      async start() {
        await addAvailableProofs(
          'http://localhost:8085',
          [{ id: '01' + 'aa'.repeat(32), amount: 1, secret: 'held', C: '02' + '11'.repeat(32) }],
          {
            kind: 'Outcome',
            conditionId: second,
            outcomeSetId: 'HI',
            baseAsset: 'sat',
            unit: 'msat',
          },
        )
      }
      async stop() {}
      async trackOrder() {}
    }
    const { HubConnectionBuilder } = createRequire(import.meta.url)('@microsoft/signalr')
    mock.method(HubConnectionBuilder.prototype, 'build', () => ({
      on() {},
      start: async () => joined.resolve(),
      async stop() {},
      async invoke(method: string, id: string) {
        calls.push([method, id])
      },
    }))
    class MarketHub extends SignalRMarketHubConnection {
      constructor(options: Options) {
        super({ ...options, readRegistration: async () => ({ numeric: {} }) })
        numericStatusChanged = options.onNumericMarketStatusChanged!
      }
      async setManagedMarkets(ids: readonly string[]) {
        lists.push([...ids])
        await super.setManagedMarkets(ids)
        if (!ids.length) left.resolve()
      }
    }
    mock.module(new URL('../src/orderHubConnection.ts', import.meta.url).href, {
      namedExports: { SignalROrderLifecycleConnection: Hub },
    })
    mock.module(new URL('../src/marketHubConnection.ts', import.meta.url).href, {
      namedExports: { SignalRMarketHubConnection: MarketHub },
    })
    class Range {
      async recover() {
        rangePasses += 1
        if (rangePasses === 1) return { recovered: [], pending: [], deferredCount: 1 }
        // The loop calls its result handler in the same microtask chain, before this callback.
        setImmediate(markRangeRerun)
        return { recovered: [], pending: [] }
      }
      recoveryStatus() {
        return { pending: [] }
      }
    }
    mock.module(new URL('../src/ctfRangeOrderCoordinator.ts', import.meta.url).href, {
      namedExports: { DaemonCtfRangeOrderCoordinator: Range },
    })
    mock.module(new URL('../src/managedConditionRetirement.ts', import.meta.url).href, {
      namedExports: {
        ...realRetirement,
        // Startup waits here until the range loop has run again and has woken the scan.
        resumeDaemonConditionRetirements: async () => {
          await rangeRerun
          return []
        },
        retireResolvedDaemonConditions: async ({
          closedConditionIds,
        }: {
          closedConditionIds: Set<string>
        }) => {
          scans.push([...closedConditionIds])
          discoveryListening.push(listening)
          markDiscovered()
          const retire = closedConditionIds.has(second)
          if (retire) await updateState((state) => state.wallet.proofs.splice(0))
          return {
            results: retire ? [{ conditionId: second, error: null }] : [],
            awaitingAttestation: [],
            discoveryFailures: [],
            nextMaturityMs: null,
          }
        },
      },
    })
    mock.module(new URL('../src/walletOps.ts', import.meta.url).href, {
      namedExports: {
        ...realWalletOps,
        recoverDurableWalletReceives: async () => {
          recoveryPasses += 1
          return {
            recovered: [],
            recoveredCount: recoveredReceives,
            pending: [],
            pendingCount: 0,
            hasMore: false,
          }
        },
      },
    })
    mock.module(new URL('../src/conditionRetirementRetry.ts', import.meta.url).href, {
      namedExports: {
        createConditionRetirementRetry: () => ({
          schedule() {},
          wakeAt() {},
          reset() {},
          stop() {},
        }),
      },
    })
    mock.module(new URL('../src/server.ts', import.meta.url).href, {
      namedExports: {
        startDaemonServer: async (input: DaemonServerOptions) => {
          options = input
          listening = true
          return {
            close(done: () => void) {
              done()
            },
          }
        },
      },
    })
    mock.method(globalThis, 'fetch', async () => {
      throw new Error('this test sends no network request')
    })
    const once = process.once
    mock.method(
      process,
      'once',
      function (this: typeof process, event: string, listener: () => void) {
        if (event === 'SIGTERM' || event === 'SIGINT') {
          signals.set(event, listener)
          return this
        }
        return once.call(this, event, listener)
      },
    )
    mock.method(process, 'exit', (code: number) => {
      exits.push(code)
    })
    process.argv = [
      process.argv[0],
      new URL('../src/main.ts', import.meta.url).pathname,
      '--datadir',
      directory,
      'run',
    ]
    await bounded(import('../src/main.ts'), 'daemon startup did not finish')
    assert.ok(options, 'main did not compose daemon server')
    assert.ok(rangePasses >= 2, 'the startup range loop did not run again')
    await bounded(discovered, 'no retirement scan ran after the listen')
    assert.deepEqual(
      discoveryListening.filter((afterListen) => !afterListen),
      [],
      'a retirement scan read the mint before the listen',
    )

    await new Promise((resolve) => setImmediate(resolve))
    await bounded(joined.promise, 'market hub never started')
    assert.deepEqual(lists[0], [second + '-HI'], 'first list missed the fill during startup')
    const before = scans.length
    const status = { end: null, resultValue: null, currentConditionId: null, index: null }
    const first = 'ab'.repeat(32)
    await numericStatusChanged({ conditionId: first, numericStatus: status })
    assert.equal(scans.length, before)
    const end = {
      reason: 'knock-out' as const,
      endedAt: '2026-12-30T11:20:04.600Z',
      print: { number: 8990000115, time: 1798000023001, index: 1100200 },
    }
    await numericStatusChanged({ conditionId: first, numericStatus: { ...status, end } })
    assert.deepEqual(scans.slice(before), [[first]])
    await numericStatusChanged({
      conditionId: second,
      numericStatus: { ...status, resultValue: 0 },
    })
    assert.deepEqual(scans.slice(before), [[first], [first, second]])

    await bounded(left.promise, 'retiring the last holding did not leave the group')
    assert.deepEqual(calls, [
      ['JoinNumericMarket', second],
      ['LeaveNumericMarket', second],
    ])
    // A receive that recovery completes later can add outcome tokens. Only that pass wakes the scan.
    const beforeRecovery = scans.length
    for (const count of [0, 1]) {
      recoveredReceives = count
      const pass = recoveryPasses
      options.triggerCustodyRecovery!()
      await bounded(
        until(() => recoveryPasses > pass),
        'no custody recovery pass ran',
      )
    }
    recoveredReceives = 0
    await bounded(
      until(() => scans.length > beforeRecovery),
      'a recovered receive did not wake the retirement scan',
    )
    assert.equal(scans.length, beforeRecovery + 1)
    signals.get('SIGTERM')!()
    await bounded(
      new Promise<void>((resolve) => {
        const check = () => (exits.length > 0 ? resolve() : setImmediate(check))
        check()
      }),
      'daemon shutdown did not finish',
    )
    assert.deepEqual(exits, [0])
  } finally {
    markRangeRerun()
    process.argv = previousArgv
    if (previousHome === undefined) delete process.env.BITCASTER_DAEMON_HOME
    else process.env.BITCASTER_DAEMON_HOME = previousHome
    mock.restoreAll()
    await rm(root, { recursive: true, force: true })
  }
})

async function until(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setImmediate(resolve))
}

/** A failed wait ends after 10 seconds instead of holding the test. */
async function bounded<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 10_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
