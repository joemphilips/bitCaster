import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  calculateSettlementCapabilityTariff,
  calculateSettlementCapabilityV1Tariff,
  calculateSettlementCapabilityV2Tariff,
  CURRENT_SETTLEMENT_CAPABILITY_TARIFF_RULE_ID,
  bindParticipationScoreTopUp,
  orderScoreDeposit,
  ParticipationScoreConsentChangedError,
  SETTLEMENT_CAPABILITY_V2_TARIFF_DIVISOR,
  planExactParticipationScoreTopUp,
  planParticipationScoreTopUp,
} from '../src/participationScore.ts'

test('planParticipationScoreTopUp disables payment when Score is off', () => {
  assert.deepEqual(planParticipationScoreTopUp({ enabled: false, balance: -10 }, 7), {
    kind: 'disabled',
  })
})

test('planParticipationScoreTopUp accepts an existing sufficient balance', () => {
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: 2 }, 2), {
    kind: 'sufficient',
    requiredScore: 2,
  })
})

test('one purchase fills the balance to 20 Score and always covers the shortfall', () => {
  for (const [balance, tariff, purchase] of [
    [0, 2, 20],
    [1, 3, 19],
    [-1, 3, 21],
    [2, 3, 18],
    [0, 20, 20],
    [0, 25, 25],
    [-10, 14, 30],
  ] as const) {
    const plan = planParticipationScoreTopUp({ enabled: true, balance }, tariff)
    assert.equal(plan.kind, 'needs-top-up')
    assert.equal(plan.topUpScore, purchase, `balance=${balance}, tariff=${tariff}`)
  }
})

test('the deposit of a numeric order is 0.25% of its face and at least 100', () => {
  const share = 1_000_000
  for (const [amountSubunits, deposit] of [
    [1, 100],
    [3 * share, 100],
    [40 * share, 100],
    [40 * share + 1, 101],
    [41 * share, 103],
    [99 * share, 248],
    [1_000 * share, 2_500],
  ] as const) {
    assert.equal(orderScoreDeposit({ divisibility: share, amountSubunits }), deposit)
    assert.equal(orderScoreDeposit({ divisibility: 1_000, amountSubunits }), 0)
  }
})

test('an order with a deposit needs both and buys another 20 only on a shortfall', () => {
  for (const [tariff, deposit] of [
    [1, 100],
    [3, 100],
    [14, 100],
    [3, 248],
  ] as const) {
    for (let balance = -300; balance <= 300; balance++) {
      const plan = planParticipationScoreTopUp({ enabled: true, balance }, tariff, deposit)
      const ordinary = planParticipationScoreTopUp({ enabled: true, balance }, tariff)
      assert.equal(
        ordinary.kind === 'needs-top-up' ? ordinary.topUpScore : 0,
        balance < tariff ? 20 - balance : 0,
      )
      const requiredScore = tariff + deposit
      if (balance >= requiredScore) {
        assert.deepEqual(plan, { kind: 'sufficient', requiredScore })
      } else {
        assert.deepEqual(plan, {
          kind: 'needs-top-up',
          requiredScore,
          deficitScore: requiredScore - balance,
          topUpScore: requiredScore + 20 - balance,
        })
      }
    }
  }
  assert.equal(planParticipationScoreTopUp({ enabled: false, balance: 0 }, 2, 100).kind, 'disabled')
  assert.throws(() => planParticipationScoreTopUp({ enabled: true, balance: 0 }, 0, 100))
})

test('a reviewed purchase caps the new plan and requires consent for a larger shortfall', () => {
  const plan = planParticipationScoreTopUp({ enabled: true, balance: 0 }, 3)
  assert.equal(plan.kind, 'needs-top-up')
  for (const [reviewed, expected] of [
    [100, 20],
    [20, 20],
    [4, 4],
    [3, 3],
    [undefined, 3],
  ] as const) {
    assert.deepEqual(bindParticipationScoreTopUp(plan, reviewed), { ...plan, topUpScore: expected })
  }
  for (const reviewed of [0, 2, NaN]) {
    assert.throws(
      () => bindParticipationScoreTopUp(plan, reviewed),
      ParticipationScoreConsentChangedError,
    )
  }
})

test('planExactParticipationScoreTopUp buys only the shortfall, bounded by the maximum', () => {
  // An order plan would buy 17.
  const order = planParticipationScoreTopUp({ enabled: true, balance: 3 }, 10)
  assert.equal(order.kind === 'needs-top-up' ? order.topUpScore : null, 17)
  assert.deepEqual(planExactParticipationScoreTopUp({ enabled: true, balance: 3 }, 10, 7), {
    kind: 'needs-top-up',
    requiredScore: 10,
    deficitScore: 7,
    topUpScore: 7,
  })
  // Score spent after the refusal makes the shortfall larger. The plan never buys more.
  assert.deepEqual(planExactParticipationScoreTopUp({ enabled: true, balance: 1 }, 10, 7), {
    kind: 'needs-top-up',
    requiredScore: 10,
    deficitScore: 9,
    topUpScore: 7,
  })
  assert.deepEqual(planExactParticipationScoreTopUp({ enabled: true, balance: 10 }, 10, 7), {
    kind: 'sufficient',
    requiredScore: 10,
  })
  assert.deepEqual(planExactParticipationScoreTopUp({ enabled: false, balance: 3 }, 10, 7), {
    kind: 'disabled',
  })
  for (const maxTopUpScore of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => planExactParticipationScoreTopUp({ enabled: true, balance: 3 }, 10, maxTopUpScore),
      /Participation Score purchase maximum is invalid/,
    )
  }
})

test('planParticipationScoreTopUp rejects an invalid explicit tariff', () => {
  assert.throws(
    () => planParticipationScoreTopUp({ enabled: true, balance: 0 }, 0),
    /tariff is invalid/,
  )
})

test('calculateSettlementCapabilityV1Tariff applies the immutable formula', () => {
  assert.equal(
    calculateSettlementCapabilityV1Tariff({
      inputCount: 17,
      manifestCount: 17,
      artifactByteCount: 4_097,
    }),
    22,
  )
})

test('new capability admissions use the settlement-capability-v2 tariff', () => {
  assert.equal(CURRENT_SETTLEMENT_CAPABILITY_TARIFF_RULE_ID, 'settlement-capability-v2')
  // The operator may change the divisor. The cases below assume a divisor of 10.
  assert.equal(SETTLEMENT_CAPABILITY_V2_TARIFF_DIVISOR, 10)
})

test('calculateSettlementCapabilityV2Tariff charges a tenth of v1, rounded up', () => {
  // Each case states its v1 sum: 1 + inputs + ceil(manifest/16) + ceil(bytes/4096).
  const cases = [
    { facts: { inputCount: 1, manifestCount: 0, artifactByteCount: 1 }, v1: 3, v2: 1 },
    { facts: { inputCount: 2, manifestCount: 12, artifactByteCount: 5_251 }, v1: 6, v2: 1 },
    { facts: { inputCount: 7, manifestCount: 16, artifactByteCount: 4_096 }, v1: 10, v2: 1 },
    // A typical 5-share Buy uses about 7 inputs: v1 11 to 13.
    { facts: { inputCount: 7, manifestCount: 17, artifactByteCount: 4_096 }, v1: 11, v2: 2 },
    { facts: { inputCount: 7, manifestCount: 16, artifactByteCount: 16_384 }, v1: 13, v2: 2 },
    { facts: { inputCount: 14, manifestCount: 16, artifactByteCount: 16_384 }, v1: 20, v2: 2 },
    { facts: { inputCount: 14, manifestCount: 16, artifactByteCount: 16_385 }, v1: 21, v2: 3 },
    { facts: { inputCount: 17, manifestCount: 17, artifactByteCount: 4_097 }, v1: 22, v2: 3 },
    { facts: { inputCount: 64, manifestCount: 128, artifactByteCount: 262_144 }, v1: 137, v2: 14 },
  ]
  for (const { facts, v1, v2 } of cases) {
    assert.equal(calculateSettlementCapabilityV1Tariff(facts), v1)
    assert.equal(calculateSettlementCapabilityV2Tariff(facts), v2)
  }
})

test('calculateSettlementCapabilityTariff keeps each stored rule by its ID', () => {
  const facts = { inputCount: 17, manifestCount: 17, artifactByteCount: 4_097 }
  assert.equal(calculateSettlementCapabilityTariff('settlement-capability-v1', facts), 22)
  assert.equal(calculateSettlementCapabilityTariff('settlement-capability-v2', facts), 3)
  for (const ruleId of ['settlement-capability-v3', 'SETTLEMENT-CAPABILITY-V2', '', null]) {
    assert.throws(
      () => calculateSettlementCapabilityTariff(ruleId as never, facts),
      /tariff rule is unsupported/,
    )
  }
})

test('calculateSettlementCapabilityV2Tariff enforces server work bounds', () => {
  for (const facts of [
    { inputCount: 0, manifestCount: 0, artifactByteCount: 1 },
    { inputCount: 65, manifestCount: 0, artifactByteCount: 1 },
    { inputCount: 1, manifestCount: 129, artifactByteCount: 1 },
    { inputCount: 1, manifestCount: 0, artifactByteCount: 0 },
    { inputCount: 1, manifestCount: 0, artifactByteCount: 262_145 },
    { inputCount: 1.5, manifestCount: 0, artifactByteCount: 1 },
  ]) {
    assert.throws(() => calculateSettlementCapabilityV2Tariff(facts), /is invalid/)
  }
})

test('calculateSettlementCapabilityV1Tariff enforces server work bounds', () => {
  assert.throws(
    () =>
      calculateSettlementCapabilityV1Tariff({
        inputCount: 65,
        manifestCount: 0,
        artifactByteCount: 1,
      }),
    /input count is invalid/,
  )
  assert.throws(
    () =>
      calculateSettlementCapabilityV1Tariff({
        inputCount: 1,
        manifestCount: 129,
        artifactByteCount: 1,
      }),
    /manifest count is invalid/,
  )
  assert.throws(
    () =>
      calculateSettlementCapabilityV1Tariff({
        inputCount: 1,
        manifestCount: 0,
        artifactByteCount: 262_145,
      }),
    /artifact byte count is invalid/,
  )
})
