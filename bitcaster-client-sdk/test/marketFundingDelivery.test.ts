import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertMarketFundingOutcomeTransition,
  createMarketFundingDeliveryMetadata,
  createMarketFundingDeliverySubmission,
  deriveMarketFundingProductBinding,
  executeMarketFundingDelivery,
  marketFundingDeliveryIntent,
  requireMarketFundingActivationAmount,
  resolveMarketFundingReceipt,
  type MarketFundingDeliveryPorts,
} from '../src/marketFundingDelivery.ts'
import type { DurableOutgoingCashuTransfer } from '../src/durableOutgoingCashuTransfer.ts'
import {
  MarketFundingRejectedError,
  decodeDurableRecipientDeliveryStatus,
  deriveDurableRecipientTupleFingerprint,
} from '../src/durableRecipientDelivery.ts'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

const input = {
  deliveryId: '123e4567-e89b-42d3-a456-426614174000',
  accountSubject: 'a'.repeat(64),
  conditionId: 'b'.repeat(64),
  mintUrl: 'https://mint.example',
  unit: 'msat' as const,
  requestedAmount: '100000000',
  divisibility: 1_000,
}

for (const [outcomeCount, minimumNetMsat] of [
  [2, 1],
  [3, 2],
  [4, 2],
  [5, 2],
  [6, 2],
  [7, 2],
  [8, 3],
]) {
  test(`funding preview preserves the first-activation boundary for ${outcomeCount} outcomes`, () => {
    const grossMsat = 1000
    assert.equal(
      requireMarketFundingActivationAmount({
        grossMsat,
        receiveFeeMsat: grossMsat - minimumNetMsat,
        outcomeCount,
      }),
      minimumNetMsat,
    )
    assert.throws(
      () =>
        requireMarketFundingActivationAmount({
          grossMsat,
          receiveFeeMsat: grossMsat - minimumNetMsat + 1,
          outcomeCount,
        }),
      /too small/,
    )
  })
}

test('funding preview rejects malformed amounts, fees, and outcome counts', () => {
  const valid = { grossMsat: 1000, receiveFeeMsat: 1, outcomeCount: 2 }
  for (const invalid of [
    { grossMsat: 0 },
    { grossMsat: Number.MAX_SAFE_INTEGER + 1 },
    { receiveFeeMsat: -1 },
    { receiveFeeMsat: 0.5 },
    { outcomeCount: 1 },
    { outcomeCount: 9 },
    { outcomeCount: 2.5 },
  ]) {
    assert.throws(() => requireMarketFundingActivationAmount({ ...valid, ...invalid }), /invalid/)
  }
  assert.throws(
    () => requireMarketFundingActivationAmount({ ...valid, receiveFeeMsat: 1001 }),
    /too small/,
  )
})

test('builds one canonical AMM durable-recipient binding', () => {
  const metadata = createMarketFundingDeliveryMetadata(input)
  assert.equal(metadata.destinationId, input.conditionId)
  assert.equal(metadata.creditPolicy, 'net-of-receive-fee')
  assert.equal(metadata.productBindingSha256, deriveMarketFundingProductBinding(input))
  assert.equal(metadata.productBindingSha256.length, 64)
  assert.deepEqual(
    marketFundingDeliveryIntent({
      accountSubject: input.accountSubject,
      productBindingSha256: metadata.productBindingSha256,
      tokenBytesLimit: 1024,
    }),
    {
      policy: 'durable-recipient-ack',
      expectedSubject: input.accountSubject,
      opaqueProductBinding: metadata.productBindingSha256,
      tokenBytesLimit: 1024,
      tokenProofLimit: 512,
    },
  )
})

test('rejects a noncanonical condition or nonexact token authority', () => {
  assert.throws(
    () =>
      createMarketFundingDeliveryMetadata({
        ...input,
        conditionId: input.conditionId.toUpperCase(),
      }),
    /condition id/,
  )
  const metadata = createMarketFundingDeliveryMetadata(input)
  const submission = createMarketFundingDeliverySubmission({ metadata, token: 'cashuBabc123' })
  assert.equal(submission.token, 'cashuBabc123')
  assert.throws(
    () => createMarketFundingDeliverySubmission({ metadata, token: 'not-a-token' }),
    /token/,
  )
  assert.throws(
    () => createMarketFundingDeliveryMetadata({ ...input, requestedAmount: '0' }),
    /requested amount/,
  )
  assert.throws(
    () => createMarketFundingDeliveryMetadata({ ...input, requestedAmount: '1001' }),
    /requested amount/,
  )
  assert.throws(
    () => createMarketFundingDeliveryMetadata({ ...input, requestedAmount: '9007199254740992' }),
    /requested amount/,
  )
  assert.throws(
    () => createMarketFundingDeliveryMetadata({ ...input, divisibility: 1 }),
    /divisibility/,
  )
  assert.throws(
    () =>
      createMarketFundingDeliveryMetadata({
        ...input,
        // Runtime decoders must reject untyped callers before wallet mutation.
        unit: 'sat',
      } as unknown as typeof input),
    /unit must be msat/,
  )
})

const token = 'cashuBabc123'
const tokenSha256 = bytesToHex(sha256(new TextEncoder().encode(token)))
const funding = {
  accountSubject: input.accountSubject,
  conditionId: input.conditionId,
  mintUrl: input.mintUrl,
  unit: input.unit,
  divisibility: input.divisibility,
}

function fundingTransfer(
  deliveryId = input.deliveryId,
  predecessorTransferId: string | null = null,
  requestedAmount = input.requestedAmount,
): DurableOutgoingCashuTransfer {
  const metadata = createMarketFundingDeliveryMetadata({
    ...funding,
    deliveryId,
    requestedAmount,
  })
  // Only delivery fields are read by this coordinator. Custody fields belong to the injected adapter.
  return {
    transferId: deliveryId,
    mintUrl: input.mintUrl,
    unit: input.unit,
    requestedAmount,
    recipientSequence: { predecessorTransferId },
    deliveryIntent: marketFundingDeliveryIntent({
      accountSubject: input.accountSubject,
      productBindingSha256: metadata.productBindingSha256,
      tokenBytesLimit: 61_440,
    }),
    token: { encodedToken: token, sha256: tokenSha256, encodedLength: token.length },
  } as DurableOutgoingCashuTransfer
}

function fundingStatus(deliveryId = input.deliveryId, state: 'received' | 'credited' = 'credited') {
  const metadata = createMarketFundingDeliveryMetadata({
    ...funding,
    deliveryId,
    requestedAmount: input.requestedAmount,
  })
  const delivery = { ...metadata, tokenSha256, tokenEncodedLength: token.length }
  return decodeDurableRecipientDeliveryStatus({
    delivery,
    tupleFingerprint: deriveDurableRecipientTupleFingerprint(delivery),
    state,
    result: {
      creditedAmount: input.requestedAmount,
      receiveFee: '0',
      creditVerification: 'net-of-receive-fee',
      receiveOperationId: 'receive-1',
      receivedAt: '2026-08-11T00:00:00.000Z',
      ...(state === 'credited'
        ? { businessEventId: 'event-1', businessEventAt: '2026-08-11T00:01:00.000Z' }
        : {}),
    },
  })
}

function fundingPorts(overrides: Partial<MarketFundingDeliveryPorts> = {}) {
  const calls = { prepared: 0, acknowledged: 0, submitted: 0, creditedChecks: 0 }
  const ports: MarketFundingDeliveryPorts = {
    readTransfer: async () => null,
    findSuccessor: async () => null,
    prepareTransfer: async ({ attempt, requireCredited }) => {
      calls.prepared++
      if (attempt.expectedPreviousTransferId !== null) {
        calls.creditedChecks++
        await requireCredited(fundingTransfer(attempt.expectedPreviousTransferId))
      }
      return fundingTransfer(attempt.newAttemptId, attempt.expectedPreviousTransferId)
    },
    recoverTransfer: async () => null,
    getDurableRecipientDeliveryStatus: async () => null,
    submitDurableRecipientDelivery: async (submission) => {
      calls.submitted++
      assert.equal(submission.token, token)
      return fundingStatus(submission.deliveryId)
    },
    acknowledgeRecipient: async ({ transfer }) => {
      calls.acknowledged++
      return transfer
    },
    ...overrides,
  }
  return { ports, calls }
}

test('a funding refresh only reads the stored delivery and verifies its credit', async () => {
  let reads = 0
  const { ports, calls } = fundingPorts({
    readTransfer: async () => fundingTransfer(),
    getDurableRecipientDeliveryStatus: async (id) => {
      assert.equal(id, input.deliveryId)
      reads++
      if (reads === 1) return null
      if (reads === 2) return fundingStatus('99999999-9999-4999-8999-999999999999')
      return fundingStatus()
    },
  })
  const refresh = () =>
    executeMarketFundingDelivery({
      funding,
      attempt: { kind: 'refresh', transferId: input.deliveryId },
      ports,
    })
  assert.equal((await refresh()).progress, 'pending')
  await assert.rejects(refresh(), /conflicts/)
  assert.equal(calls.acknowledged, 0)
  assert.equal((await refresh()).progress, 'credited')
  assert.equal(reads, 3)
  assert.deepEqual(calls, { prepared: 0, acknowledged: 1, submitted: 0, creditedChecks: 0 })
})

test('only a readable cap below the requested gross msat stops a new payment', async () => {
  const attempt = {
    kind: 'begin' as const,
    expectedPreviousTransferId: null,
    newAttemptId: input.deliveryId,
    requestedAmount: input.requestedAmount,
  }
  const market = { conditionId: input.conditionId, botFundingCapMsat: '99999999' }
  const refused = fundingPorts({ readMarket: async () => market })
  await assert.rejects(
    executeMarketFundingDelivery({ funding, attempt, ports: refused.ports }),
    /funding cap/,
  )
  assert.equal(refused.calls.prepared, 0)
  assert.equal(refused.calls.submitted, 0)

  for (const readMarket of [
    async () => ({
      conditionId: input.conditionId,
      ammBotBudgetSubunits: 5000,
      fundingRevision: null,
    }),
    async () => ({ ...market, conditionId: 'c'.repeat(64) }),
    async () => {
      throw new Error('catalogue unavailable')
    },
    ...['100000000', '2100000000000000000', '0', '-1', '1.5', '1e3', null, 123].map(
      (botFundingCapMsat) => async () => ({ ...market, botFundingCapMsat }),
    ),
  ]) {
    const { ports, calls } = fundingPorts({ readMarket })
    await executeMarketFundingDelivery({ funding, attempt, ports })
    assert.equal(calls.prepared, 1)
  }
})

test('funding runner prepares and acknowledges a fresh explicit payment', async () => {
  const { ports, calls } = fundingPorts()
  const result = await executeMarketFundingDelivery({
    funding,
    attempt: {
      kind: 'begin',
      expectedPreviousTransferId: null,
      newAttemptId: input.deliveryId,
      requestedAmount: input.requestedAmount,
    },
    ports,
  })
  assert.equal(result.progress, 'credited')
  assert.deepEqual(calls, { prepared: 1, acknowledged: 1, submitted: 1, creditedChecks: 0 })
})

test('funding runner reuses an exact indexed successor without a new payment', async () => {
  const { ports, calls } = fundingPorts({
    findSuccessor: async () => fundingTransfer(),
    getDurableRecipientDeliveryStatus: async () => fundingStatus(),
  })
  const result = await executeMarketFundingDelivery({
    funding,
    attempt: {
      kind: 'begin',
      expectedPreviousTransferId: null,
      newAttemptId: '99999999-9999-4999-8999-999999999999',
      requestedAmount: '200000000',
    },
    ports,
  })
  assert.equal(result.transfer.transferId, input.deliveryId)
  assert.deepEqual(calls, { prepared: 0, acknowledged: 1, submitted: 0, creditedChecks: 0 })
})

test('funding runner recovers a tokenless indexed successor without fresh preparation', async () => {
  const persisted = { ...fundingTransfer(), token: null }
  let recovered = 0
  let reads = 0
  const { ports, calls } = fundingPorts({
    readMarket: async () => {
      reads++
      return { conditionId: input.conditionId, botFundingCapMsat: '1' }
    },
    readTransfer: async () => persisted,
    findSuccessor: async () => persisted,
    recoverTransfer: async (transfer) => {
      assert.equal(transfer.transferId, input.deliveryId)
      recovered++
      return fundingTransfer()
    },
    getDurableRecipientDeliveryStatus: async () => fundingStatus(),
  })
  const result = await executeMarketFundingDelivery({
    funding,
    attempt: {
      kind: 'begin',
      expectedPreviousTransferId: null,
      newAttemptId: '99999999-9999-4999-8999-999999999999',
      requestedAmount: '200000000',
    },
    ports,
  })
  assert.equal(result.transfer.transferId, input.deliveryId)
  assert.equal(recovered, 1)
  await executeMarketFundingDelivery({
    funding,
    attempt: { kind: 'resume', transferId: input.deliveryId },
    ports,
  })
  assert.equal(reads, 0)
  assert.equal(recovered, 2)
  assert.deepEqual(calls, { prepared: 0, acknowledged: 2, submitted: 0, creditedChecks: 0 })
  await assert.rejects(
    executeMarketFundingDelivery({
      funding: { ...funding, conditionId: 'c'.repeat(64) },
      attempt: {
        kind: 'resume',
        transferId: input.deliveryId,
      },
      ports: { ...ports, readTransfer: async () => persisted },
    }),
    /product|binding|conflict/,
  )
  assert.equal(recovered, 2)
})

test('funding runner allows a second independent payment only after credited predecessor', async () => {
  const nextId = '99999999-9999-4999-8999-999999999999'
  const { ports, calls } = fundingPorts({
    getDurableRecipientDeliveryStatus: async (deliveryId) =>
      deliveryId === input.deliveryId ? fundingStatus() : null,
  })
  const result = await executeMarketFundingDelivery({
    funding,
    attempt: {
      kind: 'begin',
      expectedPreviousTransferId: input.deliveryId,
      newAttemptId: nextId,
      requestedAmount: input.requestedAmount,
    },
    ports,
  })
  assert.equal(result.transfer.transferId, nextId)
  assert.equal(calls.creditedChecks, 1)
  assert.equal(calls.prepared, 1)
  const received = fundingPorts({
    getDurableRecipientDeliveryStatus: async () => fundingStatus(input.deliveryId, 'received'),
  })
  await assert.rejects(
    executeMarketFundingDelivery({
      funding,
      attempt: {
        kind: 'begin',
        expectedPreviousTransferId: input.deliveryId,
        newAttemptId: nextId,
        requestedAmount: input.requestedAmount,
      },
      ports: received.ports,
    }),
    /not credited/,
  )
})

test('funding runner resolves an uncertain POST from status without a second token plan', async () => {
  let reads = 0
  const { ports, calls } = fundingPorts({
    readTransfer: async () => fundingTransfer(),
    getDurableRecipientDeliveryStatus: async () => (++reads === 1 ? null : fundingStatus()),
    submitDurableRecipientDelivery: async () => {
      throw new Error('network interrupted')
    },
  })
  const result = await executeMarketFundingDelivery({
    funding,
    attempt: { kind: 'resume', transferId: input.deliveryId },
    ports,
  })
  assert.equal(result.progress, 'credited')
  assert.equal(reads, 2)
  assert.equal(calls.prepared, 0)
  assert.equal(calls.acknowledged, 1)
  const pending = { ...fundingStatus(), state: 'pending' as const, result: null }
  ports.getDurableRecipientDeliveryStatus = async () => pending
  const resume = () =>
    executeMarketFundingDelivery({
      funding,
      attempt: { kind: 'resume', transferId: input.deliveryId },
      ports,
    })
  const lost = await resume()
  assert.equal(lost.progress, 'pending')
  assert.equal(lost.submissionFailed, true)
  ports.submitDurableRecipientDelivery = async () => pending
  assert.equal((await resume()).submissionFailed, false)
})

test('a saved rejection never reposts or accepts a later positive outcome', async () => {
  const transfer: DurableOutgoingCashuTransfer = {
    ...fundingTransfer(),
    deliveryState: 'recipient-rejected',
    recipientRejection: 'market-funding-rejected',
  }
  let status: ReturnType<typeof fundingStatus> | null = null
  const { ports, calls } = fundingPorts({
    readTransfer: async () => transfer,
    getDurableRecipientDeliveryStatus: async () => status,
  })
  const resume = () =>
    executeMarketFundingDelivery({
      funding,
      attempt: { kind: 'resume', transferId: transfer.transferId },
      ports,
    })
  assert.equal((await resume()).progress, 'rejected')
  ports.getDurableRecipientDeliveryStatus = async () => {
    throw new MarketFundingRejectedError(input.deliveryId)
  }
  assert.deepEqual(await resume(), { transfer, progress: 'rejected' })
  ports.getDurableRecipientDeliveryStatus = async () => status
  status = { ...fundingStatus(), state: 'pending', result: null }
  assert.equal((await resume()).progress, 'rejected')
  for (const state of ['received', 'credited'] as const) {
    status = fundingStatus(input.deliveryId, state)
    await assert.rejects(resume(), /integrity conflict/)
  }
  assert.equal(calls.submitted, 0)
  assert.equal(calls.acknowledged, 0)
})

test('the funding predecessor check accepts only resolved rejected payments without engine credit', async () => {
  for (const deliveryState of [
    'recipient-rejected',
    'reclaim-prepared',
    'reclaimed',
    'bearer-spent',
  ] as const) {
    const { ports } = fundingPorts({
      prepareTransfer: async ({ attempt, requireCredited }) => {
        await requireCredited({
          ...fundingTransfer(),
          deliveryState,
          recipientRejection: 'market-funding-rejected',
        })
        return fundingTransfer(attempt.newAttemptId, input.deliveryId)
      },
      getDurableRecipientDeliveryStatus: async (id) => {
        assert.notEqual(id, input.deliveryId)
        return null
      },
    })
    const next = executeMarketFundingDelivery({
      funding,
      ports,
      attempt: {
        kind: 'begin',
        expectedPreviousTransferId: input.deliveryId,
        newAttemptId: '99999999-9999-4999-8999-999999999999',
        requestedAmount: input.requestedAmount,
      },
    })
    if (deliveryState === 'recipient-rejected' || deliveryState === 'reclaim-prepared')
      await assert.rejects(next, /requires reclaim/)
    else assert.equal((await next).progress, 'credited')
  }
})

test('predecessor verification never posts a missing payment or accepts another condition', async () => {
  const attempt = {
    kind: 'begin' as const,
    expectedPreviousTransferId: input.deliveryId,
    newAttemptId: '99999999-9999-4999-8999-999999999999',
    requestedAmount: input.requestedAmount,
  }
  const { ports, calls } = fundingPorts()
  await assert.rejects(
    executeMarketFundingDelivery({ funding, attempt, ports }),
    /status is unavailable/,
  )
  assert.equal(calls.submitted, 0)
  for (const error of [
    new MarketFundingRejectedError(input.deliveryId),
    new TypeError('offline'),
  ]) {
    ports.getDurableRecipientDeliveryStatus = async () => {
      throw error
    }
    await assert.rejects(
      executeMarketFundingDelivery({ funding, attempt, ports }),
      error instanceof TypeError ? (cause: unknown) => cause === error : /requires reclaim/,
    )
  }
  ports.prepareTransfer = async ({ requireCredited }) => {
    await requireCredited({
      ...fundingTransfer(),
      deliveryState: 'reclaimed',
      recipientRejection: 'market-funding-rejected',
    })
    assert.fail('foreign predecessor authorized')
  }
  await assert.rejects(
    executeMarketFundingDelivery({
      funding: { ...funding, conditionId: 'f'.repeat(64) },
      attempt,
      ports,
    }),
    /product binding conflicts/,
  )
})

test('a funding resume with a receipt reposts the same delivery after an absent status', async () => {
  let transfer = fundingTransfer()
  const { ports, calls } = fundingPorts({
    readTransfer: async () => transfer,
    acknowledgeRecipient: async ({ transfer, receipt }) => ({
      ...transfer,
      deliveryState: 'recipient-acknowledged',
      recipientReceipt: receipt,
    }),
  })
  const resume = () =>
    executeMarketFundingDelivery({
      funding,
      attempt: { kind: 'resume', transferId: input.deliveryId },
      ports,
    })
  transfer = (await resume()).transfer
  assert.ok(transfer.recipientReceipt)
  assert.equal((await resume()).progress, 'credited')
  assert.equal(calls.submitted, 2)
})

test('a received funding receipt permits its own credit and rejects a changed payment', async () => {
  let transfer = fundingTransfer()
  let status = fundingStatus(input.deliveryId, 'received')
  const { ports } = fundingPorts({
    readTransfer: async () => transfer,
    getDurableRecipientDeliveryStatus: async () => status,
    acknowledgeRecipient: async ({ transfer, receipt }) => ({
      ...transfer,
      deliveryState: 'recipient-acknowledged',
      recipientReceipt: receipt,
    }),
  })
  const refresh = () =>
    executeMarketFundingDelivery({
      funding,
      attempt: { kind: 'refresh', transferId: input.deliveryId },
      ports,
    })
  transfer = (await refresh()).transfer
  status = fundingStatus()
  const valid = status
  assert.ok(valid.result)
  status = { ...valid, result: { ...valid.result, receivedAt: '2026-08-11T00:00:01.000Z' } }
  await assert.rejects(refresh(), /integrity conflict/)
  status = valid
  const credit = await refresh()
  assert.equal(credit.progress, 'credited')
  const received = transfer
  transfer = credit.transfer
  const receipt = transfer.recipientReceipt!
  const { receivedResultFingerprint, ...legacy } = receipt
  assert.equal(receivedResultFingerprint, received.recipientReceipt!.durableResultFingerprint)
  assert.equal(resolveMarketFundingReceipt(legacy, receipt), receipt)
  assertMarketFundingOutcomeTransition(received, transfer)
  assertMarketFundingOutcomeTransition(transfer, transfer)
  for (const change of [
    { receiveOperationId: 'another' },
    { receivedResultFingerprint: 'f'.repeat(64) },
    { durableResultFingerprint: receivedResultFingerprint! },
  ]) {
    assert.throws(() => resolveMarketFundingReceipt(receipt, { ...receipt, ...change }))
  }
  assert.throws(() =>
    resolveMarketFundingReceipt(receipt, { ...legacy, durableResultFingerprint: 'f'.repeat(64) }),
  )
  assert.notEqual(
    transfer.recipientReceipt!.durableResultFingerprint,
    received.recipientReceipt!.durableResultFingerprint,
  )
  assert.throws(
    () => assertMarketFundingOutcomeTransition(transfer, received),
    /integrity conflict/,
  )
  const original = status
  assert.ok(original.result)
  for (const change of [
    { businessEventId: 'other' },
    { businessEventAt: '2026-08-11T00:02:00.000Z' },
  ]) {
    status = { ...original, result: { ...original.result, ...change } }
    await assert.rejects(refresh(), /integrity conflict/)
  }
  status = fundingStatus(input.deliveryId, 'received')
  assert.deepEqual((await refresh()).transfer, transfer)
  assert.ok(status.result)
  status = { ...status, result: { ...status.result, receiveOperationId: 'receive-2' } }
  await assert.rejects(refresh(), /integrity conflict/)
  ports.getDurableRecipientDeliveryStatus = async () => {
    throw new MarketFundingRejectedError(input.deliveryId)
  }
  await assert.rejects(refresh(), /integrity conflict/)
})

test('the store accepts a first rejection only from pending and cannot erase it', () => {
  const pending = { ...fundingTransfer(), deliveryState: 'delivery-pending' as const }
  const rejected = {
    ...pending,
    deliveryState: 'recipient-rejected' as const,
    recipientRejection: 'market-funding-rejected' as const,
  }
  assertMarketFundingOutcomeTransition(pending, rejected)
  assertMarketFundingOutcomeTransition(rejected, rejected)
  for (const [from, to] of [
    [rejected, pending],
    [{ ...pending, deliveryState: 'prepared' }, rejected],
    [pending, { ...rejected, deliveryState: 'bearer-spent' }],
  ] as const)
    assert.throws(() => assertMarketFundingOutcomeTransition(from, to), /integrity conflict/)
})

test('numeric minimum and increments are checked before fresh preparation', async () => {
  const { ports } = fundingPorts({
    prepareTransfer: async () => {
      throw Error('prepared')
    },
  })
  const begin = (divisibility: number, amount: number) =>
    executeMarketFundingDelivery({
      funding: { ...funding, divisibility },
      ports,
      attempt: {
        kind: 'begin',
        newAttemptId: input.deliveryId,
        expectedPreviousTransferId: null,
        requestedAmount: String(amount),
      },
    })
  const prepared = /^Error: prepared$/
  await assert.rejects(begin(1_000, 8_000), prepared)
  for (let step = 1; step <= 14; step++) {
    for (const offset of [-1, 0, 1]) {
      await assert.rejects(
        begin(1_000_000, step * 1_000_000 + offset),
        step >= 10 && offset === 0 ? prepared : /invalid numeric funding amount/,
      )
    }
  }
})

test('a saved numeric payment below the new minimum still resumes', async () => {
  const numeric = { ...funding, divisibility: 1_000_000 }
  const requestedAmount = '9000000'
  const saved = fundingTransfer(input.deliveryId, null, requestedAmount)
  const transfer = {
    ...saved,
    deliveryIntent: marketFundingDeliveryIntent({
      accountSubject: input.accountSubject,
      productBindingSha256: deriveMarketFundingProductBinding(numeric),
      tokenBytesLimit: 61_440,
    }),
  }
  let submits = 0
  const { ports, calls } = fundingPorts({
    readTransfer: async () => transfer,
    findSuccessor: async () => transfer,
    submitDurableRecipientDelivery: async (submission) => {
      submits++
      const { token: _, ...delivery } = submission
      assert.equal(delivery.requestedAmount, requestedAmount)
      return decodeDurableRecipientDeliveryStatus({
        delivery,
        tupleFingerprint: deriveDurableRecipientTupleFingerprint(delivery),
        state: 'pending',
        result: null,
      })
    },
  })
  for (const attempt of [
    { kind: 'resume', transferId: input.deliveryId },
    {
      kind: 'begin',
      expectedPreviousTransferId: null,
      newAttemptId: input.deliveryId,
      requestedAmount,
    },
  ] as const) {
    assert.equal(
      (await executeMarketFundingDelivery({ funding: numeric, ports, attempt })).progress,
      'pending',
    )
  }
  assert.equal(calls.prepared, 0)
  assert.equal(submits, 2)
})
