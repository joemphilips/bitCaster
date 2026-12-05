import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  calculateSettlementCapabilityTariff,
  calculateSettlementCapabilityV1Tariff,
  calculateSettlementCapabilityV2Tariff,
  CURRENT_SETTLEMENT_CAPABILITY_TARIFF_RULE_ID,
  PARTICIPATION_SCORE_TOP_UP_BUFFER,
  SETTLEMENT_CAPABILITY_V2_TARIFF_DIVISOR,
  PARTICIPATION_SCORE_TOP_UP_BUFFER_MINIMUM_SPARE,
  planExactParticipationScoreTopUp,
  planParticipationScoreTopUp,
  planParticipationScoreTopUpFromWallet,
} from '../src/participationScore.ts'

test('planParticipationScoreTopUp disables payment when Score is off', () => {
  assert.deepEqual(planParticipationScoreTopUp({ enabled: false, balance: -10 }, 7), {
    kind: 'disabled',
  })
  assert.deepEqual(planParticipationScoreTopUp({ enabled: false, balance: -10 }, 7, 0), {
    kind: 'disabled',
  })
})

test('planParticipationScoreTopUp accepts an existing sufficient balance', () => {
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: 2 }, 2), {
    kind: 'sufficient',
    requiredScore: 2,
  })
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: 2 }, 2, 0), {
    kind: 'sufficient',
    requiredScore: 2,
  })
})

test('the Score top-up buffer is 20 Score units and still needs 200 spare', () => {
  assert.equal(PARTICIPATION_SCORE_TOP_UP_BUFFER, 20)
  assert.equal(PARTICIPATION_SCORE_TOP_UP_BUFFER_MINIMUM_SPARE, 200)
})

test('planParticipationScoreTopUp buys only the shortfall without a payable Score', () => {
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: -2 }, 1), {
    kind: 'needs-top-up',
    requiredScore: 1,
    deficitScore: 3,
    topUpScore: 3,
  })
})

test('planParticipationScoreTopUp buys the buffer when the wallet keeps enough spare', () => {
  for (const availableScore of [200, 10_000]) {
    assert.deepEqual(
      planParticipationScoreTopUp({ enabled: true, balance: 0 }, 3, availableScore),
      {
        kind: 'needs-top-up',
        requiredScore: 3,
        deficitScore: 3,
        topUpScore: 20,
      },
    )
  }
})

test('planParticipationScoreTopUp keeps a small wallet for trades', () => {
  for (const availableScore of [0, 2, 20, 199]) {
    assert.deepEqual(
      planParticipationScoreTopUp({ enabled: true, balance: 1 }, 4, availableScore),
      {
        kind: 'needs-top-up',
        requiredScore: 4,
        deficitScore: 3,
        topUpScore: 3,
      },
    )
  }
})

test('planParticipationScoreTopUp buys the full shortfall when it exceeds the buffer', () => {
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: -1 }, 20, 10_000), {
    kind: 'needs-top-up',
    requiredScore: 20,
    deficitScore: 21,
    topUpScore: 21,
  })
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: -680 }, 20), {
    kind: 'needs-top-up',
    requiredScore: 20,
    deficitScore: 700,
    topUpScore: 700,
  })
  assert.deepEqual(planParticipationScoreTopUp({ enabled: true, balance: -680 }, 20, 10_000), {
    kind: 'needs-top-up',
    requiredScore: 20,
    deficitScore: 700,
    topUpScore: 700,
  })
})

test('planParticipationScoreTopUp rejects an invalid payable Score', () => {
  for (const availableScore of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => planParticipationScoreTopUp({ enabled: true, balance: 0 }, 1, availableScore),
      /payable Score is invalid/,
    )
  }
})

test('planParticipationScoreTopUpFromWallet reads the wallet only for a shortfall', async () => {
  let reads = 0
  const readAvailableScore = async () => {
    reads += 1
    return 20
  }
  assert.deepEqual(
    await planParticipationScoreTopUpFromWallet(
      { enabled: false, balance: -10 },
      7,
      readAvailableScore,
    ),
    { kind: 'disabled' },
  )
  assert.deepEqual(
    await planParticipationScoreTopUpFromWallet(
      { enabled: true, balance: 2 },
      2,
      readAvailableScore,
    ),
    { kind: 'sufficient', requiredScore: 2 },
  )
  assert.equal(reads, 0)
  assert.deepEqual(
    await planParticipationScoreTopUpFromWallet(
      { enabled: true, balance: 1 },
      4,
      readAvailableScore,
    ),
    { kind: 'needs-top-up', requiredScore: 4, deficitScore: 3, topUpScore: 3 },
  )
  assert.equal(reads, 1)
})

test('planExactParticipationScoreTopUp buys only the shortfall, bounded by the maximum', () => {
  // A buffered plan with this much spare would buy 20.
  const buffered = planParticipationScoreTopUp({ enabled: true, balance: 3 }, 10, 10_000)
  assert.equal(buffered.kind === 'needs-top-up' ? buffered.topUpScore : null, 20)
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
