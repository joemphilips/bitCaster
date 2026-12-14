import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  classifyPublicOrderStatus,
  publicOrderBlocksRefund,
  publicOrderCanStillSettle,
  type OrderLifecycleStatus,
} from '../src/engineClient.ts'

// The wire enum of OpenAPI `OrderLifecycleStatus`, with the class that each client check needs.
const EXPECTED = [
  ['resting', 'active'],
  ['matched', 'active'],
  ['partially_filled', 'active'],
  ['filled', 'settling'],
  ['cancelled', 'ended-without-fill'],
  ['expired', 'ended-without-fill'],
  ['evicted_capacity', 'ended-without-fill'],
  ['rejected_capacity', 'ended-without-fill'],
  ['failed', 'ended-without-fill'],
] as const

for (const [status, expected] of EXPECTED) {
  test(`public order status ${status} is ${expected}`, () => {
    assert.equal(classifyPublicOrderStatus(status), expected)
    assert.equal(
      publicOrderCanStillSettle({ status, activeSettlementGroup: null }),
      expected !== 'ended-without-fill',
    )
    assert.equal(
      publicOrderBlocksRefund({ status, activeSettlementGroup: null }),
      expected === 'active',
    )
  })
}

test('an order with an active settlement group can still settle after its status ended', () => {
  const activeSettlementGroup = {
    groupId: '00000000-0000-4000-8000-000000000004',
    status: 'SubmissionPending' as const,
    revision: 1,
    coalescingDeadline: new Date(0).toISOString(),
    frozenAt: null,
  }
  assert.equal(publicOrderCanStillSettle({ status: 'cancelled', activeSettlementGroup }), true)
  // The refund waits for the group. A filled order goes to settlement classification instead.
  assert.equal(publicOrderBlocksRefund({ status: 'cancelled', activeSettlementGroup }), true)
  assert.equal(publicOrderBlocksRefund({ status: 'filled', activeSettlementGroup }), false)
})

test('an unknown public order status is refused', () => {
  assert.throws(
    () => classifyPublicOrderStatus('settled' as OrderLifecycleStatus),
    /order response status is invalid/,
  )
})
