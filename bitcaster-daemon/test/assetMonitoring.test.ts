import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildDaemonAssetMonitoringHoldings,
  createDaemonAssetMonitoring,
} from '../src/assetMonitoring.ts'

const scopeId = 'custody:wallet:test'
const proofId = 'a'.repeat(64)

test('native asset monitoring reads metadata only and counts available and pending exact units', async () => {
  let query = ''
  const holdings = await buildDaemonAssetMonitoringHoldings(
    async (action) =>
      action({
        prepare: (sql: string) => ({
          all: () => {
            query = sql
            return [
              row({ proofId, amount: 7, state: 'available' }),
              row({ proofId: 'b'.repeat(64), amount: 11, state: 'reserved' }),
            ]
          },
        }),
      } as never),
    {
      scopeId,
      engineBaseUrl: 'https://engine.example',
      fetchImpl: async () => new Response(JSON.stringify({ markets: [] })),
    },
  )
  assert.equal(/proof_body|secret|signature/i.test(query), false)
  assert.deepEqual(
    holdings?.map((holding) => [holding.availableSubunits, holding.pendingOutgoingSubunits]),
    [[7, 11]],
  )
})

test('native asset monitoring refuses a complete report containing a sat holding', async () => {
  const holdings = await buildDaemonAssetMonitoringHoldings(
    async (action) =>
      action({
        prepare: () => ({
          all: () => [row({ proofId }), row({ proofId: 'b'.repeat(64), unit: 'sat' })],
        }),
      } as never),
    {
      scopeId,
      engineBaseUrl: 'https://engine.example',
      fetchImpl: async () => new Response(JSON.stringify({ markets: [] })),
    },
  )
  assert.equal(holdings, null)
})

test('native asset monitoring sorts a collection that the mint lists in the order of the market', async () => {
  const conditionId = 'c'.repeat(64)
  const holdings = await buildDaemonAssetMonitoringHoldings(
    async (action) =>
      action({
        prepare: () => ({ all: () => [row({ proofId, conditionId, outcomeSetId: 'C|A' })] }),
      } as never),
    {
      scopeId,
      engineBaseUrl: 'https://engine.example',
      fetchImpl: async () =>
        new Response(JSON.stringify({ markets: [{ conditionId, outcomes: ['C', 'A', 'B'] }] })),
    },
  )
  const asset = holdings?.[0]?.asset
  assert.equal(asset?.kind === 'conditional' && asset.internalOutcomeSetId, 'A|C')
})

test('native asset monitoring skips a complete report on duplicate metadata conflict', async () => {
  const holdings = await buildDaemonAssetMonitoringHoldings(
    async (action) =>
      action({
        prepare: () => ({
          all: () => [
            row({ proofId, amount: 7, state: 'available' }),
            row({ proofId, amount: 8, state: 'available' }),
          ],
        }),
      } as never),
    {
      scopeId,
      engineBaseUrl: 'https://engine.example',
      fetchImpl: async () => new Response(JSON.stringify({ markets: [] })),
    },
  )
  assert.equal(holdings, null)
})

test('native asset monitoring submits after startup and each successful scoped commit', async () => {
  let onCommit: (() => void) | undefined
  let amount = 7
  let accepted = 0
  const requests: unknown[] = []
  const monitoring = createDaemonAssetMonitoring({
    directory: '/profile-a',
    scopeId,
    walletId: 'b'.repeat(64),
    engineBaseUrl: 'https://engine.example',
    remote: {
      submitAssetMonitoringReport: async (request) => {
        requests.push(request)
      },
    },
    onAccepted: () => {
      accepted++
    },
    fetchImpl: async () => new Response(JSON.stringify({ markets: [] })),
    hasPendingSubmittedOrder: async () => false,
    storage: monitoringStorage(() => amount),
    subscribeToCommits: (callback) => {
      onCommit = callback
      return () => {
        onCommit = undefined
      }
    },
  })

  monitoring.start()
  await waitFor(() => accepted === 1)
  amount = 8
  onCommit?.()
  await waitFor(() => accepted === 2)
  await new Promise((resolve) => setTimeout(resolve, 0))
  onCommit?.()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(requests.length, 2)
  assert.equal(accepted, 2)
  monitoring.stop()
})

for (const outcome of ['accepted', 'refused', 'stopped'] as const) {
  test(`a ${outcome} report notifies the live view only after current-profile acceptance`, async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    let submitted = false
    let accepted = 0
    const monitoring = createDaemonAssetMonitoring({
      directory: '/profile-a',
      scopeId,
      walletId: 'b'.repeat(64),
      engineBaseUrl: 'https://engine.example',
      remote: {
        submitAssetMonitoringReport: async () => {
          submitted = true
          await pending
          if (outcome === 'refused') throw new Error('fixture refusal')
        },
      },
      onAccepted: () => {
        accepted++
      },
      fetchImpl: async () => new Response(JSON.stringify({ markets: [] })),
      hasPendingSubmittedOrder: async () => false,
      storage: monitoringStorage(),
      subscribeToCommits: () => () => {},
    })
    try {
      monitoring.start()
      await waitFor(() => submitted)
      assert.equal(accepted, 0)
      if (outcome === 'stopped') monitoring.stop()
      finish()
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(accepted, outcome === 'accepted' ? 1 : 0)
    } finally {
      finish()
      monitoring.stop()
    }
  })
}

test('native asset monitoring ignores rolled-back changes and stops future commit activity', async () => {
  let onCommit: (() => void) | undefined
  let requests = 0
  const monitoring = createDaemonAssetMonitoring({
    directory: '/profile-a',
    scopeId,
    walletId: 'b'.repeat(64),
    engineBaseUrl: 'https://engine.example',
    remote: { submitAssetMonitoringReport: async () => void (requests += 1) },
    fetchImpl: async () => new Response(JSON.stringify({ markets: [] })),
    hasPendingSubmittedOrder: async () => false,
    storage: monitoringStorage(),
    subscribeToCommits: (callback) => {
      onCommit = callback
      return () => {
        onCommit = undefined
      }
    },
  })

  monitoring.start()
  await waitFor(() => requests === 1)
  // A rolled-back custody transaction does not invoke the successful-commit observer.
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(requests, 1)
  monitoring.stop()
  onCommit?.()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(requests, 1)
})

function row(overrides: {
  proofId: string
  amount?: number
  state?: string
  unit?: string
  conditionId?: string
  outcomeSetId?: string
}) {
  return {
    amount: 7,
    state: 'available',
    normalizedMint: 'https://mint.example',
    unit: 'msat',
    keysetId: `00${'a'.repeat(14)}`,
    baseAsset: 'sat',
    conditionId: null,
    outcomeSetId: null,
    source: 'target',
    selectability: null,
    nut07State: null,
    ...overrides,
  }
}

function monitoringStorage(amount: () => number = () => 7) {
  return {
    read: async <T>(action: (database: never) => T) =>
      action({
        prepare: () => ({ all: () => [row({ proofId, amount: amount(), state: 'available' })] }),
      } as never),
    transaction: async <T>(_action: (database: never) => T) => {
      throw new Error('monitoring must not mutate custody storage')
    },
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  throw new Error('condition did not become true')
}
