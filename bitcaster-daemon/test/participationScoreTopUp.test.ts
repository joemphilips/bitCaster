import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  InsufficientParticipationScoreBackingError,
  planDaemonParticipationScoreTopUp,
} from '../src/participationScoreTopUp.ts'

function fixture(input: { availableMsat: number; resumes?: boolean }) {
  const calls = { reads: 0 }
  return {
    calls,
    resumesDelivery: async () => input.resumes === true,
    readAvailableMsat: async () => {
      calls.reads += 1
      return input.availableMsat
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
  assert.equal(io.calls.reads, 0)
})

test('daemon Score top-up fills the balance to the target', async () => {
  for (const [balance, requiredScore, purchase] of [
    [0, 2, 20],
    [1, 2, 19],
    [-1, 2, 21],
    [0, 25, 25],
  ] as const) {
    const plan = await planDaemonParticipationScoreTopUp({
      score: { enabled: true, balance },
      requiredScore,
      ...fixture({ availableMsat: purchase * 1_000 }),
    })
    assert.equal(plan.kind === 'needs-top-up' ? plan.topUpScore : null, purchase)
  }
})

test('daemon Score top-up reports the purchase when the sats do not cover it', async () => {
  await assert.rejects(
    planDaemonParticipationScoreTopUp({
      score: { enabled: true, balance: 0 },
      requiredScore: 2,
      ...fixture({ availableMsat: 19_999 }),
    }),
    (error: unknown) =>
      error instanceof InsufficientParticipationScoreBackingError &&
      error.message ===
        'insufficient Participation Score backing: have 19999 msat, need 20000 msat',
  )
})

test('daemon Score top-up resumes an active delivery without a new backing check', async () => {
  const io = fixture({ availableMsat: 0, resumes: true })

  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: -1 },
    requiredScore: 1,
    ...io,
  })

  assert.equal(plan.kind, 'needs-top-up')
  assert.equal(io.calls.reads, 0)
})

test('the reviewed amount caps the numeric purchase before the backing check', async () => {
  const plan = await planDaemonParticipationScoreTopUp({
    score: { enabled: true, balance: 18 },
    requiredScore: 2,
    numeric: true,
    purchaseScore: 102,
    ...fixture({ availableMsat: 102_000 }),
  })
  assert.deepEqual(plan, {
    kind: 'needs-top-up',
    requiredScore: 102,
    deficitScore: 84,
    topUpScore: 102,
  })
})
