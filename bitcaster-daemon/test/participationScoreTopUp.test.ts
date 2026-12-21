import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  InsufficientParticipationScoreBackingError,
  planDaemonParticipationScoreTopUp,
} from '../src/participationScoreTopUp.ts'

function fixture(input: {
  availableMsat: number
  feeMsat?: number | null
  quoteFails?: boolean
  resumes?: boolean
}) {
  const calls = { reads: 0, quotedMsat: [] as number[] }
  return {
    calls,
    resumesDelivery: async () => input.resumes === true,
    readAvailableMsat: async () => {
      calls.reads += 1
      return input.availableMsat
    },
    mintUrl: 'https://mint.example',
    readCandidates: async () => [{ amount: input.availableMsat }],
    createWallet: () => ({
      loadMint: async () => {},
      getFeesForProofs: () => {
        if (input.feeMsat === null) throw new Error('missing keyset')
        return input.feeMsat ?? 0
      },
    }),
    quoteSend: async (amountMsat: number) => {
      calls.quotedMsat.push(amountMsat)
      if (input.quoteFails === true) throw new Error('Not enough funds available for swap')
    },
  }
}

test('daemon Score top-up reads no balance when Score is disabled or sufficient', async () => {
  const io = fixture({ availableMsat: 900_000 })

  assert.deepEqual(
    await planDaemonParticipationScoreTopUp({
      score: { enabled: false, balance: -10 },
      requiredScore: 7,
      ...io,
    }),
    { kind: 'disabled' },
  )
  assert.deepEqual(
    await planDaemonParticipationScoreTopUp({
      score: { enabled: true, balance: 7 },
      requiredScore: 7,
      ...io,
    }),
    { kind: 'sufficient', requiredScore: 7 },
  )
  assert.deepEqual(io.calls, { reads: 0, quotedMsat: [] })
})

test('daemon buys the SDK purchase after all candidate input fees', async () => {
  for (const [availableMsat, feeMsat, balance, requiredScore, expected] of [
    [7_000, 0, 0, 2, 2],
    [8_000, 0, 1, 2, 2],
    [15_000, 0, 1, 2, 2],
    [16_000, 0, 0, 2, 4],
    [16_000, 1, 0, 2, 2],
    [199_999, 0, 0, 2, 48],
    [200_000, 0, 0, 2, 50],
    [399_000, 0, 0, 2, 98],
    [400_000, 1, 0, 2, 98],
    [400_000, 0, 0, 2, 100],
    [401_000, 0, 0, 2, 100],
    [1_000_000, 0, 0, 2, 100],
    [10_000_000, 0, 1, 3, 99],
    [10_000_000, 0, -1, 3, 101],
    [10_000_000, null, 0, 2, 2],
    [16_000, 0, -2, 14, 16],
  ] as const) {
    const io = fixture({ availableMsat, feeMsat })
    const plan = await planDaemonParticipationScoreTopUp({
      score: { enabled: true, balance },
      requiredScore,
      ...io,
    })
    assert.equal(plan.kind, 'needs-top-up')
    assert.equal(plan.topUpScore, expected)
    assert.deepEqual(io.calls.quotedMsat, expected > plan.deficitScore ? [expected * 1_000] : [])
  }
})

test('daemon keeps the shortfall if the mint cannot supply fees', async () => {
  const io = fixture({ availableMsat: 1_000_000 })
  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: 0 },
    requiredScore: 2,
    ...io,
    createWallet: () => ({
      loadMint: async () => {
        throw new Error('offline')
      },
    }),
  })
  assert.equal(plan.kind === 'needs-top-up' ? plan.topUpScore : null, 2)
  assert.deepEqual(io.calls.quotedMsat, [])
})

test('daemon Score top-up buys the exact shortfall when the planned purchase does not fit', async () => {
  const io = fixture({ availableMsat: 500_000, quoteFails: true })

  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: -1 },
    requiredScore: 1,
    ...io,
  })

  assert.deepEqual(plan, {
    kind: 'needs-top-up',
    requiredScore: 1,
    deficitScore: 2,
    topUpScore: 2,
  })
  assert.deepEqual(io.calls.quotedMsat, [101_000])
})

test('daemon Score top-up does not quote a shortfall that already exceeds a quarter of spare sats', async () => {
  const io = fixture({ availableMsat: 900_000 })

  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: -690 },
    requiredScore: 10,
    ...io,
  })

  assert.equal(plan.kind === 'needs-top-up' ? plan.topUpScore : null, 700)
  assert.deepEqual(io.calls, { reads: 1, quotedMsat: [] })
})

test('daemon Score top-up reports the shortfall when backing is insufficient', async () => {
  const io = fixture({ availableMsat: 1_500 })

  await assert.rejects(
    planDaemonParticipationScoreTopUp({
      score: { enabled: true, balance: -1 },
      requiredScore: 1,
      ...io,
    }),
    (error: unknown) =>
      error instanceof InsufficientParticipationScoreBackingError &&
      error.message === 'insufficient Participation Score backing: have 1500 msat, need 2000 msat',
  )
  assert.deepEqual(io.calls.quotedMsat, [])
})

test('daemon Score top-up resumes an active delivery without a new backing check', async () => {
  const io = fixture({ availableMsat: 0, resumes: true })

  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: -1 },
    requiredScore: 1,
    ...io,
  })

  assert.deepEqual(plan, {
    kind: 'needs-top-up',
    requiredScore: 1,
    deficitScore: 2,
    topUpScore: 2,
  })
  assert.deepEqual(io.calls, { reads: 0, quotedMsat: [] })
})

test('daemon Score top-up buys only the shortfall while another order is prepared', async () => {
  const io = fixture({ availableMsat: 900_000 })

  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: -1 },
    requiredScore: 1,
    buffer: false,
    ...io,
    readCandidates: async () => assert.fail('another order is in preparation'),
  })

  assert.deepEqual(plan, {
    kind: 'needs-top-up',
    requiredScore: 1,
    deficitScore: 2,
    topUpScore: 2,
  })
  assert.deepEqual(io.calls, { reads: 1, quotedMsat: [] })
})
