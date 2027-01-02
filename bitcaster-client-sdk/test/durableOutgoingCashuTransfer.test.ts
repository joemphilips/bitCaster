import assert from 'node:assert/strict'
import test from 'node:test'
import { MarketFundingRejectedError } from '../src/durableRecipientDelivery.ts'
import { rejectMarketFundingDelivery } from '../src/marketFundingDelivery.ts'
import { mapOutgoingCashuWithdrawalActivity } from '../src/outgoingCashuActivity.ts'
import {
  Amount,
  CheckStateEnum,
  getEncodedTokenV4,
  hashToCurve,
  MintOperationError,
  OutputData,
} from '@cashu/cashu-ts'
import { deriveDurableCustodyArtifactFingerprint } from '../src/durableCustody.ts'
import {
  acknowledgeDurableOutgoingCashuRecipient,
  admitDurableOutgoingCashuToken,
  classifyDurableOutgoingBearerProofStates,
  createDurableOutgoingCashuTransfer,
  decodeDurableOutgoingCashuTransfer,
  durableOutgoingCashuStorageReservationBytes,
  markDurableOutgoingCashuReclaimRecipientSpent,
  completeDurableOutgoingCashuReclaim,
  planDurableOutgoingCashuProofStateChunks,
  planDurableOutgoingCashuRecoveryPage,
  prepareDurableOutgoingCashuReclaim,
  redactedTransferMetadata,
  runDurableOutgoingCashuTransfer,
  runDurableOutgoingCashuReclaim,
  scheduleDurableOutgoingCashuRecoveryRetry,
  type DurableOutgoingCashuProofState,
  type DurableOutgoingCashuRecipientSequence,
} from '../src/durableOutgoingCashuTransfer.ts'
import {
  deriveDurableWalletOperationAuthority,
  deriveDurableWalletProofY,
  decodeDurableWalletOperation,
  hydrateDurableWalletProof,
  serializeDurableWalletReceiveOperation,
  serializeDurableWalletSendOperation,
  type DurableWalletProof,
  type DurableWalletSendOperation,
} from '../src/durableWalletOperation.ts'

const KEYSET_ID = `01${'a'.repeat(64)}`
const TOKEN_C = `02${'1'.repeat(64)}`
const SECOND_TOKEN_C = `02${'2'.repeat(64)}`

test('strictly creates and decodes one exact outgoing bearer transfer', () => {
  const transfer = bearerTransfer()

  assert.equal(transfer.schemaVersion, 2)
  assert.equal(transfer.recipientSequence, null)
  assert.equal(transfer.deliveryState, 'prepared')
  assert.equal(transfer.walletSendOperationAuthority.requestFingerprint.length, 64)
  const authority = { ...transfer.walletSendOperationAuthority, requestFingerprint: '0'.repeat(64) }
  const walletSendOperation = structuredClone(transfer.walletSendOperation)
  walletSendOperation.preview.sendOutputs.length = 0
  const walletSendOperationAuthority = deriveDurableWalletOperationAuthority(walletSendOperation)
  for (const patch of [
    { walletSendOperation, walletSendOperationAuthority, requestedAmount: '0' },
    { mintUrl: 'https://other.example' },
    { unit: 'msat' },
    { walletSendOperationAuthority: authority },
    { recovery: null },
    { revision: -1 },
  ])
    assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...transfer, ...patch }))
  assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...transfer, foreign: true }), /foreign/)
  assert.throws(
    () => decodeDurableOutgoingCashuTransfer({ ...transfer, requestedAmount: '3' }),
    /foreign/,
  )
  const legacy = { ...transfer } as Record<string, unknown>
  delete legacy.recipientSequence
  assert.throws(() => decodeDurableOutgoingCashuTransfer(legacy), /foreign/)
  assert.throws(
    () => decodeDurableOutgoingCashuTransfer({ ...transfer, schemaVersion: 1 }),
    /unsupported/,
  )
})

test('validates recipient sequence inputs and keeps sequence metadata through acknowledgement', async () => {
  const sequenceCases = [
    { name: 'initial', value: { predecessorTransferId: null } },
    { name: 'successor', value: { predecessorTransferId: 'recipient-prior' } },
    { name: 'decode-only predecessor', value: { predecessorTransferId: 'decode-only' } },
  ] as const
  for (const sequenceCase of sequenceCases) {
    const transfer = recipientTransfer(`recipient-${sequenceCase.name}`, sequenceCase.value)
    assert.deepEqual(transfer.recipientSequence, sequenceCase.value)
    const admitted = admitDurableOutgoingCashuToken({
      transfer,
      keepProofs: [],
      sendProofs: [sendProof()],
      encodedToken: encodedToken([sendProof()]),
      custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], [sendProof()]),
      dueAtMs: 10,
    })
    assert.deepEqual(admitted.recipientSequence, sequenceCase.value)
  }

  const transfer = recipientTransfer('recipient-ack-sequence', {
    predecessorTransferId: 'recipient-prior',
  })
  const admitted = admitDurableOutgoingCashuToken({
    transfer,
    keepProofs: [],
    sendProofs: [sendProof()],
    encodedToken: encodedToken([sendProof()]),
    custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], [sendProof()]),
    dueAtMs: 10,
  })
  const acknowledged = await acknowledgeDurableOutgoingCashuRecipient({
    transfer: admitted,
    receiptAdapter: {
      readAndPersistReceipt: async ({ transfer: current }) =>
        decodeDurableOutgoingCashuTransfer({
          ...current,
          deliveryState: 'recipient-acknowledged',
          recipientReceipt: {
            transferId: current.transferId,
            expectedSubject: 'account-subject-1',
            opaqueProductBinding: 'binding-1',
            mintUrl: current.mintUrl,
            unit: current.unit,
            requestedAmount: current.requestedAmount,
            tokenSha256: current.token!.sha256,
            tokenLength: current.token!.encodedLength,
            receiveOperationId: 'wallet-service-receive-1',
            durableResultFingerprint: current.token!.sha256,
          },
          revision: current.revision + 1,
        }),
    },
  })
  assert.deepEqual(acknowledged.recipientSequence, transfer.recipientSequence)
  const receipt = acknowledged.recipientReceipt!
  const decode = (recipientReceipt: unknown) =>
    decodeDurableOutgoingCashuTransfer({ ...acknowledged, recipientReceipt })
  const extended = { ...receipt, receivedResultFingerprint: 'b'.repeat(64) }
  assert.deepEqual(decode(extended).recipientReceipt, extended)
  assert.deepEqual(decode(receipt).recipientReceipt, receipt)
  for (const patch of [
    { transferId: 'other' },
    { durableResultFingerprint: 'bad' },
    { receivedResultFingerprint: null },
    { receiveOperationId: '' },
    { foreign: true },
  ])
    assert.throws(() => decode({ ...receipt, ...patch }))
  assert.throws(() => decode(null))
  const reclaim = preparedReclaim('conflict').reclaim
  const token = { ...admitted.token!, unspentProofs: [sendProof()] }
  assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...acknowledged, token, reclaim }))
  const rejected = { ...acknowledged, recipientRejection: 'market-funding-rejected' }
  for (const patch of [
    { deliveryState: 'reclaim-prepared', token, reclaim },
    { deliveryState: 'bearer-spent' },
  ])
    assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...rejected, ...patch }))
  for (const deliveryState of ['delivery-pending', 'bearer-spent', 'bearer-partial'])
    assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...acknowledged, deliveryState }))
})

test('rejects malformed, empty, self, and bearer recipient sequences', () => {
  const recipient = recipientTransfer('recipient-sequence')
  const cases = [
    { value: {}, message: /sequence is invalid|foreign fields/ },
    { value: { predecessorTransferId: '' }, message: /predecessor transfer id is invalid/ },
    { value: { predecessorTransferId: '   ' }, message: /predecessor transfer id is invalid/ },
    {
      value: { predecessorTransferId: recipient.transferId },
      message: /predecessor is self/,
    },
    { value: 'malformed', message: /sequence is invalid/ },
  ] as const
  for (const sequenceCase of cases) {
    assert.throws(
      () =>
        decodeDurableOutgoingCashuTransfer({
          ...recipient,
          recipientSequence: sequenceCase.value,
        }),
      sequenceCase.message,
    )
  }
  assert.throws(
    () =>
      decodeDurableOutgoingCashuTransfer({
        ...bearerTransfer(),
        recipientSequence: { predecessorTransferId: null },
      }),
    /sequence policy is invalid/,
  )
})

test('coordinator treats omitted sequence as unsequenced and compares exact sequence', async () => {
  const transfer = recipientTransfer('recipient-sequence-coordinator', {
    predecessorTransferId: 'recipient-prior',
  })
  const admitted = admitDurableOutgoingCashuToken({
    transfer,
    keepProofs: [],
    sendProofs: [sendProof()],
    encodedToken: encodedToken([sendProof()]),
    custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], [sendProof()]),
    dueAtMs: 10,
  })
  const request = {
    transferId: transfer.transferId,
    walletScopeId: transfer.walletScopeId,
    mintUrl: transfer.mintUrl,
    unit: transfer.unit,
    requestedAmount: transfer.requestedAmount,
    deliveryIntent: transfer.deliveryIntent,
  }
  const recover = (
    requestTransfer: typeof request & { recipientSequence?: typeof transfer.recipientSequence },
  ) =>
    runDurableOutgoingCashuTransfer({
      mode: 'recover',
      preMint: { recover: async () => admitted },
      postMint: { persistMinted: async () => admitted },
      transfer: requestTransfer,
      wallet: {} as never,
      restoreExactOutputs: async () => ({}) as never,
      walletOperationStore: {} as never,
    })

  await assert.rejects(recover(request), /authority conflicts/)
  const recovered = await recover({
    ...request,
    recipientSequence: { predecessorTransferId: 'recipient-prior' },
  })
  assert.deepEqual(recovered.recipientSequence, transfer.recipientSequence)
})

test('coordinator rejects initial-sequence identity mismatches before mint effects', async () => {
  const cases = [
    {
      storedSequence: { predecessorTransferId: null },
      requestSequence: undefined,
    },
    {
      storedSequence: null,
      requestSequence: { predecessorTransferId: null },
    },
  ] as const
  for (const [index, sequenceCase] of cases.entries()) {
    const transfer = recipientTransfer(
      `recipient-sequence-mismatch-${index}`,
      sequenceCase.storedSequence,
    )
    const admitted = admitDurableOutgoingCashuToken({
      transfer,
      keepProofs: [],
      sendProofs: [sendProof()],
      encodedToken: encodedToken([sendProof()]),
      custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], [sendProof()]),
      dueAtMs: 10,
    })
    let walletEffects = 0
    let postMintEffects = 0
    const request = {
      transferId: transfer.transferId,
      walletScopeId: transfer.walletScopeId,
      mintUrl: transfer.mintUrl,
      unit: transfer.unit,
      requestedAmount: transfer.requestedAmount,
      deliveryIntent: transfer.deliveryIntent,
      ...(sequenceCase.requestSequence === undefined
        ? {}
        : { recipientSequence: sequenceCase.requestSequence }),
    }
    await assert.rejects(
      runDurableOutgoingCashuTransfer({
        mode: 'recover',
        preMint: { recover: async () => admitted },
        postMint: {
          persistMinted: async () => {
            postMintEffects += 1
            return admitted
          },
        },
        transfer: request,
        wallet: {
          checkProofsStates: async () => {
            walletEffects += 1
            return []
          },
          completeSwap: async () => {
            walletEffects += 1
            return { keep: [], send: [] }
          },
        } as never,
        restoreExactOutputs: async () => ({}) as never,
        walletOperationStore: {} as never,
      }),
      /authority conflicts/,
    )
    assert.equal(walletEffects, 0)
    assert.equal(postMintEffects, 0)
  }
})

test('persists one exact keep derivation locator and reserves a bounded envelope', () => {
  const operation = keepWalletSendOperation()
  const locator = {
    schemaVersion: 1 as const,
    kind: 'nut13' as const,
    keysetId: KEYSET_ID,
    counter: 2,
  }
  const transfer = createDurableOutgoingCashuTransfer({
    transferId: 'keep-locator-1',
    walletScopeId: 'wallet-1',
    requestedAmount: '1',
    walletSendOperation: operation,
    keepProofDerivationLocators: [locator],
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 1024,
      tokenProofLimit: 1,
    },
  })

  assert.deepEqual(transfer.keepProofDerivationLocators, [locator])
  assert.ok(durableOutgoingCashuStorageReservationBytes(transfer) > 1024)
  assert.throws(
    () =>
      createDurableOutgoingCashuTransfer({
        transferId: 'keep-locator-invalid',
        walletScopeId: 'wallet-1',
        requestedAmount: '1',
        walletSendOperation: operation,
        keepProofDerivationLocators: [],
        deliveryIntent: transfer.deliveryIntent,
      }),
    /derivation locators are invalid/,
  )
  assert.throws(
    () =>
      createDurableOutgoingCashuTransfer({
        transferId: 'keep-locator-wrong-keyset',
        walletScopeId: 'wallet-1',
        requestedAmount: '1',
        walletSendOperation: operation,
        keepProofDerivationLocators: [{ ...locator, keysetId: `01${'2'.repeat(64)}` }],
        deliveryIntent: transfer.deliveryIntent,
      }),
    /locator is foreign/,
  )
  assert.throws(
    () =>
      createDurableOutgoingCashuTransfer({
        transferId: 'keep-locator-wrong-kind',
        walletScopeId: 'wallet-1',
        requestedAmount: '1',
        walletSendOperation: operation,
        keepProofDerivationLocators: [
          {
            schemaVersion: 1,
            kind: 'ctf-range-manifest',
            rangeOperationId: 'range-1',
            manifestIndex: 0,
          },
        ],
        deliveryIntent: transfer.deliveryIntent,
      }),
    /locator is foreign/,
  )
})

test('classifies complete bearer proof vectors and journals only exact reclaim authority', () => {
  const admitted = admittedBearerTransfer()
  const Y = deriveDurableWalletProofY(admitted.token!.proofs[0]!)

  const unspent = classifyDurableOutgoingBearerProofStates({
    transfer: admitted,
    states: [{ Y, state: 'UNSPENT' }],
    dueAtMs: 10,
  }).transfer
  const reclaim = prepareDurableOutgoingCashuReclaim({
    transfer: unspent,
    reclaimId: 'reclaim-1',
    states: [{ Y, state: 'UNSPENT' }],
    dueAtMs: 11,
    walletReceiveOperation: reclaimOperation('reclaim-1', admitted.token!.proofs),
  })
  assert.equal(reclaim.deliveryState, 'reclaim-prepared')
  assert.deepEqual(reclaim.reclaim?.proofs, admitted.token!.proofs)

  const spent = classifyDurableOutgoingBearerProofStates({
    transfer: admitted,
    states: [{ Y, state: 'SPENT' }],
    dueAtMs: 10,
  }).transfer
  assert.equal(spent.deliveryState, 'bearer-spent')
  const check = (transfer: typeof spent, state: 'SPENT' | 'UNSPENT', dueAtMs = 10) =>
    classifyDurableOutgoingBearerProofStates({ transfer, states: [{ Y, state }], dueAtMs })
  assert.deepEqual(check(spent, 'SPENT', 20), {
    transfer: spent,
    classification: { kind: 'spent' },
  })
  assert.throws(() => check(spent, 'UNSPENT'))
  assert.throws(() => check(reclaim, 'SPENT'))
  assert.deepEqual(check(unspent, 'UNSPENT').transfer, unspent)
  assert.equal(unspent.token!.unspentProofs!.length, 1)
  assert.equal(unspent.revision, 2)
  assert.equal(reclaim.revision, 4)
  assert.deepEqual(reclaim.recovery, { dueAtMs: 11, attemptCount: 2 })
  assert.deepEqual(check(unspent, 'UNSPENT', 20).transfer.recovery, {
    dueAtMs: 20,
    attemptCount: 2,
  })
  for (const deliveryState of ['prepared', 'delivery-pending', 'bearer-spent', 'reclaimed'])
    assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...reclaim, deliveryState }))
  for (const deliveryState of ['delivery-pending', 'bearer-spent', 'bearer-partial'])
    assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...bearerTransfer(), deliveryState }))
  for (const deliveryState of ['prepared', 'bearer-partial', 'reclaim-prepared', 'reclaimed'])
    assert.throws(() => decodeDurableOutgoingCashuTransfer({ ...admitted, deliveryState }))
  assert.throws(() =>
    decodeDurableOutgoingCashuTransfer({ ...unspent, deliveryState: 'bearer-partial' }),
  )

  const uncertain = classifyDurableOutgoingBearerProofStates({
    transfer: admitted,
    states: [{ Y, state: 'PENDING' }],
    dueAtMs: 10,
  }).transfer
  assert.equal(uncertain.token?.unspentProofs, null)
  assert.throws(
    () =>
      prepareDurableOutgoingCashuReclaim({
        transfer: uncertain,
        reclaimId: 'nope',
        states: [{ Y, state: 'PENDING' }],
        dueAtMs: 11,
        walletReceiveOperation: reclaimOperation('nope', admitted.token!.proofs),
      }),
    /not authorized/,
  )
})

test('does not expose a token in redacted metadata and requires a persisted recipient receipt', async () => {
  const recipient = createDurableOutgoingCashuTransfer({
    transferId: 'recipient-1',
    walletScopeId: 'wallet-1',
    requestedAmount: '2',
    walletSendOperation: walletSendOperation(),
    deliveryIntent: {
      policy: 'durable-recipient-ack',
      expectedSubject: 'account-subject-1',
      opaqueProductBinding: 'product-binding-1',
      tokenBytesLimit: 1024,
      tokenProofLimit: 1,
    },
  })
  assert.equal(recipient.recipientSequence, null)
  const admitted = admitDurableOutgoingCashuToken({
    transfer: recipient,
    keepProofs: [],
    sendProofs: [sendProof()],
    encodedToken: encodedToken([sendProof()]),
    custodyRevisions: custodyRevisions(recipient.walletSendOperation, [], [sendProof()]),
    dueAtMs: 10,
  })
  const metadata = redactedTransferMetadata(admitted)

  assert.equal(JSON.stringify(metadata).includes(encodedToken([sendProof()])), false)
  assert.equal(metadata.returnedAmount, null)
  assert.equal(metadata.receiveFee, null)
  const acknowledged = await acknowledgeDurableOutgoingCashuRecipient({
    transfer: admitted,
    receiptAdapter: {
      readAndPersistReceipt: async ({ transfer }) =>
        decodeDurableOutgoingCashuTransfer({
          ...transfer,
          deliveryState: 'recipient-acknowledged',
          recipientReceipt: {
            transferId: admitted.transferId,
            expectedSubject: 'account-subject-1',
            opaqueProductBinding: 'product-binding-1',
            mintUrl: admitted.mintUrl,
            unit: admitted.unit,
            requestedAmount: admitted.requestedAmount,
            tokenSha256: admitted.token!.sha256,
            tokenLength: admitted.token!.encodedLength,
            receiveOperationId: 'wallet-service-receive-1',
            durableResultFingerprint: admitted.token!.sha256,
          },
          revision: transfer.revision + 1,
        }),
    },
  })
  assert.equal(acknowledged.deliveryState, 'recipient-acknowledged')
})

test('redacted reclaim metadata shows the returned amount and receive fee without proofs', () => {
  const reclaim = preparedReclaim('reclaim-fee-disclosure')
  const metadata = redactedTransferMetadata(reclaim)

  assert.equal(metadata.returnedAmount, reclaim.reclaim!.walletReceiveOperation.preview.amount)
  assert.equal(metadata.receiveFee, reclaim.reclaim!.walletReceiveOperation.preview.fees)
  assert.equal(JSON.stringify(metadata).includes(reclaim.token!.proofs[0]!.secret), false)
})

function twoProofBearer() {
  const transfer = createDurableOutgoingCashuTransfer({
    transferId: 'partial-1',
    walletScopeId: 'wallet-1',
    requestedAmount: '2',
    walletSendOperation: twoOutputWalletSendOperation(),
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 1024,
      tokenProofLimit: 2,
    },
  })
  const proofs = [partialFirstSendProof(), secondSendProof()]
  const admitted = admitDurableOutgoingCashuToken({
    transfer,
    keepProofs: [],
    sendProofs: proofs,
    encodedToken: encodedToken(proofs),
    custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], proofs),
    dueAtMs: 10,
  })
  return { admitted, proofs }
}

test('reclaim ignores a caller opting in to partly spent receive settlement', async () => {
  const { admitted, proofs } = twoProofBearer()
  const states = proofs.map((proof) => ({
    Y: deriveDurableWalletProofY(proof),
    state: 'UNSPENT' as const,
  }))
  const operation = reclaimOperation('reclaim-mixed', proofs)
  const transfer = prepareDurableOutgoingCashuReclaim({
    transfer: admitted,
    reclaimId: operation.operationId,
    states,
    dueAtMs: 11,
    walletReceiveOperation: operation,
  })
  let restores = 0
  const walletReceive = {
    operationId: operation.operationId,
    settle: 'reclaim' as const,
    store: {
      loadOperation: async () => ({ operation, state: 'prepared' as const, result: null }),
      persistCompletedResult: async () => assert.fail('unexpected persistence'),
    },
    wallet: {
      checkProofsStates: async () =>
        states.map(({ Y }, i) => ({
          Y,
          state: i === 0 ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT,
          witness: null,
        })),
      completeSwap: async () => assert.fail('unexpected swap'),
    },
    restoreExactOutputs: async () => {
      restores++
      return { receive: [] }
    },
  }
  const result = await runDurableOutgoingCashuReclaim({
    transfer,
    walletReceive,
    admitAndComplete: async () => assert.fail('unexpected admission'),
    abortAndMarkBearerSpent: async () => assert.fail('unexpected abort'),
  })
  assert.equal(restores, 0)
  assert.deepEqual(result, transfer)
})

test('mixed bearer classification retains only the exact unspent subset for reclaim', () => {
  const { admitted, proofs } = twoProofBearer()
  const states = [
    { Y: deriveDurableWalletProofY(proofs[0]!), state: 'SPENT' as const },
    { Y: deriveDurableWalletProofY(proofs[1]!), state: 'UNSPENT' as const },
  ]
  const partial = classifyDurableOutgoingBearerProofStates({
    transfer: admitted,
    states,
    dueAtMs: 11,
  }).transfer
  const reclaim = prepareDurableOutgoingCashuReclaim({
    transfer: partial,
    reclaimId: 'partial-reclaim',
    states,
    dueAtMs: 12,
    walletReceiveOperation: reclaimOperation('partial-reclaim', [secondSendProof()]),
  })

  assert.equal(partial.deliveryState, 'bearer-partial')
  assert.deepEqual(reclaim.reclaim?.proofs, [secondSendProof()])
  const all = states.map(({ Y }) => ({ Y, state: 'UNSPENT' as const }))
  const funding = decodeDurableOutgoingCashuTransfer({
    ...admitted,
    deliveryIntent: { ...recipientTransfer('funding').deliveryIntent, tokenProofLimit: 2 },
    recipientSequence: { predecessorTransferId: null },
    deliveryState: 'recipient-rejected',
    recipientRejection: 'market-funding-rejected',
  })
  const check = (transfer: typeof funding, states: DurableOutgoingCashuProofState[]) =>
    classifyDurableOutgoingBearerProofStates({ transfer, states, dueAtMs: 11 })
  const rejected = check(funding, states).transfer
  assert.equal(rejected.deliveryState, 'recipient-rejected')
  for (const current of [partial, rejected]) {
    for (const response of [all, states]) {
      assert.deepEqual(check(current, response), {
        transfer: current,
        classification: { kind: 'partial', unspentProofs: [secondSendProof()] },
      })
    }
  }
  assert.deepEqual(check(partial, []).transfer, partial)
  assert.deepEqual(check(rejected, []).classification, { kind: 'uncertain', reclaimable: false })
  assert.deepEqual(check(funding, all).transfer.token!.unspentProofs, proofs)
  const spent = states.map(({ Y }) => ({ Y, state: 'SPENT' as const }))
  assert.equal(check(rejected, spent).transfer.deliveryState, 'bearer-spent')

  const { transfer: contradictory, classification } = classifyDurableOutgoingBearerProofStates({
    transfer: partial,
    states: [
      { Y: deriveDurableWalletProofY(proofs[0]!), state: 'UNSPENT' },
      { Y: deriveDurableWalletProofY(proofs[1]!), state: 'SPENT' },
    ],
    dueAtMs: 13,
  })
  assert.deepEqual(classification, { kind: 'spent' })
  assert.equal(contradictory.deliveryState, 'bearer-spent')
  assert.equal(contradictory.token?.unspentProofs, null)
})

test('bearer classification reads each exact token proof Y once and never reclaims otherwise', () => {
  const transfer = createDurableOutgoingCashuTransfer({
    transferId: 'exact-y-1',
    walletScopeId: 'wallet-1',
    requestedAmount: '2',
    walletSendOperation: twoOutputWalletSendOperation(),
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 1024,
      tokenProofLimit: 2,
    },
  })
  const proofs = [partialFirstSendProof(), secondSendProof()]
  const admitted = admitDurableOutgoingCashuToken({
    transfer,
    keepProofs: [],
    sendProofs: proofs,
    encodedToken: encodedToken(proofs),
    custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], proofs),
    dueAtMs: 10,
  })
  const [first, second] = proofs.map(deriveDurableWalletProofY) as [string, string]
  const foreign = hashToCurve(new TextEncoder().encode('foreign')).toHex(true)
  const classify = (states: DurableOutgoingCashuProofState[]) =>
    classifyDurableOutgoingBearerProofStates({ transfer: admitted, states, dueAtMs: 11 })

  for (const [name, states] of [
    ['missing', [{ Y: first, state: 'UNSPENT' }]],
    [
      'extra',
      [
        { Y: first, state: 'UNSPENT' },
        { Y: second, state: 'UNSPENT' },
        { Y: foreign, state: 'UNSPENT' },
      ],
    ],
    [
      'duplicate',
      [
        { Y: first, state: 'UNSPENT' },
        { Y: first, state: 'UNSPENT' },
      ],
    ],
    [
      'foreign',
      [
        { Y: first, state: 'SPENT' },
        { Y: foreign, state: 'SPENT' },
      ],
    ],
  ] as const satisfies ReadonlyArray<
    readonly [string, readonly DurableOutgoingCashuProofState[]]
  >) {
    const result = classify([...states])
    assert.equal(result.classification.kind, 'uncertain', name)
    assert.equal(result.transfer.deliveryState, 'delivery-pending', name)
    assert.equal(result.transfer.token?.unspentProofs, null, name)
    assert.throws(
      () =>
        prepareDurableOutgoingCashuReclaim({
          transfer: admitted,
          reclaimId: `reclaim-${name}`,
          states: [...states],
          dueAtMs: 12,
          walletReceiveOperation: reclaimOperation(`reclaim-${name}`, proofs),
        }),
      /not authorized/,
      name,
    )
  }

  const reorderedSpent = classify([
    { Y: second, state: 'SPENT' },
    { Y: first, state: 'SPENT' },
  ])
  assert.equal(reorderedSpent.transfer.deliveryState, 'bearer-spent')

  // The unspent proof is the first token proof, although its state comes second.
  const reorderedMixed = classify([
    { Y: second, state: 'SPENT' },
    { Y: first, state: 'UNSPENT' },
  ])
  assert.equal(reorderedMixed.transfer.deliveryState, 'bearer-partial')
  assert.deepEqual(reorderedMixed.transfer.token?.unspentProofs, [partialFirstSendProof()])
})

test('recovery pages require a stable starvation-safe due order', () => {
  const first = bearerTransfer()
  const second = decodeDurableOutgoingCashuTransfer({
    ...first,
    transferId: 'transfer-2',
    recovery: { dueAtMs: 1, attemptCount: 0 },
  })
  const page = {
    storedBytes: 1024,
    transfers: [first, second],
    nextCursor: { dueAtMs: second.recovery.dueAtMs, transferId: second.transferId },
  }
  const planned = planDurableOutgoingCashuRecoveryPage({ page, limit: 2, maximumBytes: 4096 })

  assert.equal(planned.get('https://mint.example')?.length, 2)
  assert.throws(
    () =>
      planDurableOutgoingCashuRecoveryPage({
        page: { ...page, transfers: [second, first] },
        limit: 2,
        maximumBytes: 4096,
      }),
    /order/,
  )
})

test('reclaim executes the exact unspent plan and accepts one atomic completion evidence', async () => {
  const reclaim = preparedReclaim('reclaim-execute')
  const successor = successorProof(reclaim)
  const calls = { swaps: 0, persists: 0, admissions: 0 }
  let snapshot = {
    operation: reclaim.reclaim!.walletReceiveOperation,
    state: 'prepared' as const,
    result: null,
  }
  const result = await runDurableOutgoingCashuReclaim({
    transfer: reclaim,
    walletReceive: {
      // The reclaim coordinator ignores caller mode and forces a fresh NUT-07 recovery check.
      mode: 'execute',
      operationId: reclaim.reclaim!.reclaimId,
      store: {
        loadOperation: async () => snapshot,
        persistCompletedResult: async ({ result }) => {
          calls.persists += 1
          snapshot = {
            operation: reclaim.reclaim!.walletReceiveOperation,
            state: 'completed',
            result,
          }
          return 'completed'
        },
      },
      wallet: {
        checkProofsStates: async () =>
          reclaim.reclaim!.proofs.map((proof) => ({
            Y: deriveDurableWalletProofY(proof),
            state: 'UNSPENT',
            witness: null,
          })) as never,
        completeSwap: async () => {
          calls.swaps += 1
          return { keep: [successor], send: [] }
        },
      },
      restoreExactOutputs: async () => ({ receive: [successor] }),
    },
    admitAndComplete: async ({ successorProofs }) => {
      calls.admissions += 1
      return reclaimEvidence(reclaim, successorProofs)
    },
  })

  assert.equal(result.deliveryState, 'reclaimed')
  assert.throws(() =>
    decodeDurableOutgoingCashuTransfer({ ...result, deliveryState: 'reclaim-prepared' }),
  )
  assert.deepEqual(calls, { swaps: 1, persists: 1, admissions: 1 })
  assert.deepEqual(
    completeDurableOutgoingCashuReclaim({
      transfer: result,
      successorProofs: [successor],
      evidence: reclaimEvidence(reclaim, [successor]),
    }),
    result,
  )
  assert.throws(
    () =>
      completeDurableOutgoingCashuReclaim({
        transfer: result,
        successorProofs: [successor],
        evidence: { ...reclaimEvidence(reclaim, [successor]), reclaimId: 'foreign-reclaim' },
      }),
    /conflicts/,
  )
})

test('reclaim recovery restores exact successors after a crash and leaves pending input nonterminal', async () => {
  const reclaim = preparedReclaim('reclaim-crash')
  const successor = successorProof(reclaim)
  let restores = 0
  const recovered = await runDurableOutgoingCashuReclaim({
    transfer: reclaim,
    walletReceive: {
      mode: 'recover',
      operationId: reclaim.reclaim!.reclaimId,
      store: {
        loadOperation: async () => ({
          operation: reclaim.reclaim!.walletReceiveOperation,
          state: 'prepared',
          result: null,
        }),
        persistCompletedResult: async () => 'completed',
      },
      wallet: {
        checkProofsStates: async () =>
          reclaim.reclaim!.proofs.map((proof) => ({
            Y: deriveDurableWalletProofY(proof),
            state: 'SPENT',
            witness: null,
          })) as never,
        completeSwap: async () => {
          throw new Error('spent reclaim must restore, not repeat mint I/O')
        },
      },
      restoreExactOutputs: async () => {
        restores += 1
        return { receive: [successor] }
      },
    },
    admitAndComplete: async ({ successorProofs }) => reclaimEvidence(reclaim, successorProofs),
  })
  assert.equal(recovered.deliveryState, 'reclaimed')
  assert.equal(restores, 1)
})

test('reclaim recovery atomically terminalizes recipient-first spend from exact empty restore', async () => {
  const reclaim = preparedReclaim('reclaim-recipient-spent')
  let aborted = 0
  const result = await runDurableOutgoingCashuReclaim({
    transfer: reclaim,
    walletReceive: {
      operationId: reclaim.reclaim!.reclaimId,
      store: {
        loadOperation: async () => ({
          operation: reclaim.reclaim!.walletReceiveOperation,
          state: 'prepared' as const,
          result: null,
        }),
        persistCompletedResult: async () => 'completed',
      },
      wallet: {
        checkProofsStates: async () =>
          reclaim.reclaim!.proofs.map((proof) => ({
            Y: deriveDurableWalletProofY(proof),
            state: 'SPENT',
            witness: null,
          })) as never,
        completeSwap: async () => {
          throw new Error('recipient-first spend must not resubmit')
        },
      },
      restoreExactOutputs: async () => ({ receive: [] }),
    },
    admitAndComplete: async () => {
      throw new Error('recipient-first spend must not admit successors')
    },
    abortAndMarkBearerSpent: async ({ transfer }) => {
      aborted += 1
      return transfer
    },
  })

  assert.equal(result.deliveryState, 'bearer-spent')
  assert.equal(aborted, 1)
  assert.equal(markDurableOutgoingCashuReclaimRecipientSpent(reclaim).revision, result.revision)
})

test('recovery bounds stored bytes, cursor advancement, proof chunks, and capped retry backoff', () => {
  const transfer = admittedBearerTransfer()
  assert.throws(
    () =>
      planDurableOutgoingCashuRecoveryPage({
        page: {
          storedBytes: 0,
          transfers: [],
          nextCursor: { dueAtMs: transfer.recovery.dueAtMs, transferId: transfer.transferId },
        },
        limit: 1,
        maximumBytes: 4096,
      }),
    /cursor requires a returned row/,
  )
  assert.throws(
    () =>
      planDurableOutgoingCashuRecoveryPage({
        page: { storedBytes: 4097, transfers: [transfer], nextCursor: null },
        limit: 1,
        maximumBytes: 4096,
      }),
    /byte budget/,
  )
  assert.throws(
    () =>
      planDurableOutgoingCashuRecoveryPage({
        page: {
          storedBytes: 1,
          transfers: [transfer],
          nextCursor: { dueAtMs: transfer.recovery.dueAtMs + 1, transferId: transfer.transferId },
        },
        limit: 1,
        maximumBytes: 4096,
      }),
    /must equal the last returned row/,
  )
  assert.throws(
    () =>
      planDurableOutgoingCashuRecoveryPage({
        page: {
          storedBytes: 1,
          transfers: [transfer],
          nextCursor: { dueAtMs: 99, transferId: 'next' },
        },
        cursor: { dueAtMs: transfer.recovery.dueAtMs, transferId: transfer.transferId },
        limit: 1,
        maximumBytes: 4096,
      }),
    /repeats the requested cursor/,
  )
  const chunks = planDurableOutgoingCashuProofStateChunks({
    transfers: [
      transfer,
      decodeDurableOutgoingCashuTransfer({ ...transfer, transferId: 'chunk-2' }),
      decodeDurableOutgoingCashuTransfer({ ...transfer, transferId: 'chunk-3' }),
    ],
    maximumCalls: 4,
    maximumProofsPerCall: 128,
  })
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]?.proofs.length, 3)
  const capped = scheduleDurableOutgoingCashuRecoveryRetry({
    transfer: decodeDurableOutgoingCashuTransfer({
      ...transfer,
      recovery: { dueAtMs: 0, attemptCount: 99 },
    }),
    nowMs: 100_000,
  })
  assert.equal(capped.recovery.dueAtMs, 100_000 + 60 * 60 * 1_000)
})

test('a 512-proof transfer retains complete custody evidence and splits into exact NUT-07 ranges', () => {
  const transfer = largeAdmittedBearerTransfer()
  assert.throws(
    () =>
      planDurableOutgoingCashuProofStateChunks({
        transfers: [transfer],
        maximumCalls: 3,
        maximumProofsPerCall: 128,
      }),
    /cannot cover one token/,
  )
  const chunks = planDurableOutgoingCashuProofStateChunks({
    transfers: [transfer],
    maximumCalls: 4,
    maximumProofsPerCall: 128,
  })
  assert.equal(chunks.length, 4)
  assert.deepEqual(
    chunks.map((chunk) => chunk.proofAssociations[0]),
    [
      { transferId: transfer.transferId, proofOffset: 0, proofCount: 128 },
      { transferId: transfer.transferId, proofOffset: 128, proofCount: 128 },
      { transferId: transfer.transferId, proofOffset: 256, proofCount: 128 },
      { transferId: transfer.transferId, proofOffset: 384, proofCount: 128 },
    ],
  )
  assert.equal(
    chunks.reduce((total, chunk) => total + chunk.proofs.length, 0),
    512,
  )
  assert.equal(transfer.token?.custodyRevisions.length, 513)
  const proofs = transfer.token!.proofs
  const states = proofs.map((proof, i) => ({
    Y: deriveDurableWalletProofY(proof),
    state: i < 2 ? ('UNSPENT' as const) : ('SPENT' as const),
  }))
  const first = classifyDurableOutgoingBearerProofStates({ transfer, states, dueAtMs: 12 })
  const again = classifyDurableOutgoingBearerProofStates({
    transfer: first.transfer,
    states,
    dueAtMs: 12,
  })
  assert.deepEqual(again.classification, { kind: 'partial', unspentProofs: [proofs[0], proofs[1]] })

  const stopped = planDurableOutgoingCashuProofStateChunks({
    transfers: [admittedBearerTransfer(), transfer],
    maximumCalls: 4,
    maximumProofsPerCall: 128,
  })
  assert.equal(stopped.length, 1)
  assert.equal(stopped[0]?.proofs.length, 1)
  assert.deepEqual(stopped[0]?.proofAssociations, [
    { transferId: 'transfer-1', proofOffset: 0, proofCount: 1 },
  ])
})

test('coordinator executes once, recovers persisted random outputs, and accepts a lost post-mint response', async () => {
  const walletSendOperation = coordinatorWalletSendOperation()
  const keepOutput = walletSendOperation.preview.keepOutputs[0]
  assert.ok(keepOutput)
  const randomKeepOutput: DurableWalletProof = {
    id: keepOutput.blindedMessage.id,
    amount: keepOutput.blindedMessage.amount,
    secret: keepOutput.secret,
    C: TOKEN_C,
    dleq: null,
    p2pkE: null,
    witness: null,
  }
  const prepared = createDurableOutgoingCashuTransfer({
    transferId: 'coordinator-1',
    walletScopeId: 'wallet-1',
    requestedAmount: '2',
    walletSendOperation,
    keepProofDerivationLocators: [null],
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 1024,
      tokenProofLimit: 1,
    },
  })
  assert.deepEqual(prepared.keepProofDerivationLocators, [null])
  const mintedSend = hydrateDurableWalletProof(sendProof())
  let swaps = 0
  let preparations = 0
  let postMint = 0
  let restoredRandomOutputs = 0
  const persist = async () => {
    postMint += 1
    return admitDurableOutgoingCashuToken({
      transfer: prepared,
      keepProofs: [randomKeepOutput],
      sendProofs: [sendProof()],
      encodedToken: encodedToken([sendProof()]),
      custodyRevisions: custodyRevisions(
        prepared.walletSendOperation,
        [randomKeepOutput],
        [sendProof()],
      ),
      dueAtMs: prepared.recovery.dueAtMs,
    })
  }
  const common = {
    transfer: {
      transferId: prepared.transferId,
      walletScopeId: prepared.walletScopeId,
      mintUrl: prepared.mintUrl,
      unit: prepared.unit,
      requestedAmount: prepared.requestedAmount,
      deliveryIntent: prepared.deliveryIntent,
    },
    wallet: {
      checkProofsStates: async (proofs) =>
        proofs.map((proof) => ({
          Y: deriveDurableWalletProofY({ ...sendProof(), secret: proof.secret }),
          state: 'SPENT',
          witness: null,
        })) as never,
      completeSwap: async () => {
        swaps += 1
        return { keep: [hydrateDurableWalletProof(randomKeepOutput)], send: [mintedSend] }
      },
    },
    restoreExactOutputs: async ({ outputs }) => {
      restoredRandomOutputs += 1
      assert.deepEqual(
        outputs.keep.map(({ secret }) => secret),
        [randomKeepOutput.secret],
      )
      return { keep: [hydrateDurableWalletProof(randomKeepOutput)], send: [mintedSend] }
    },
    postMint: { persistMinted: persist },
  }
  const executed = await runDurableOutgoingCashuTransfer({
    ...common,
    preMint: {
      prepare: async () => {
        preparations += 1
        return prepared
      },
    },
  })
  assert.equal(executed.deliveryState, 'delivery-pending')
  assert.deepEqual({ preparations, swaps, postMint }, { preparations: 1, swaps: 1, postMint: 1 })

  const walletOperationStore = {
    loadOperation: async () => ({
      operation: prepared.walletSendOperation,
      state: 'prepared' as const,
      result: null,
    }),
    persistCompletedResult: async () => {
      throw new Error('terminal recovery must not write the send result')
    },
  }
  const recovered = await runDurableOutgoingCashuTransfer({
    ...common,
    mode: 'recover',
    preMint: {
      prepare: async () => {
        preparations += 1
        return prepared
      },
      recover: async () => prepared,
    },
    walletOperationStore,
  })
  assert.equal(recovered.deliveryState, 'delivery-pending')
  assert.deepEqual(
    { preparations, swaps, postMint, restoredRandomOutputs },
    { preparations: 1, swaps: 1, postMint: 2, restoredRandomOutputs: 1 },
  )

  const lostResponse = await runDurableOutgoingCashuTransfer({
    ...common,
    mode: 'recover',
    preMint: {
      prepare: async () => {
        preparations += 1
        return prepared
      },
      recover: async () => executed,
    },
    walletOperationStore,
  })
  assert.equal(lostResponse.deliveryState, 'delivery-pending')
  assert.deepEqual(
    { preparations, swaps, postMint, restoredRandomOutputs },
    { preparations: 1, swaps: 1, postMint: 2, restoredRandomOutputs: 1 },
  )

  const foreignOperation = decodeDurableWalletOperation({
    ...prepared.walletSendOperation,
    operationId: 'foreign-wallet-send',
  })
  await assert.rejects(
    runDurableOutgoingCashuTransfer({
      ...common,
      mode: 'recover',
      preMint: { prepare: async () => prepared, recover: async () => prepared },
      walletOperationStore: {
        ...walletOperationStore,
        loadOperation: async () => ({
          operation: foreignOperation,
          state: 'prepared' as const,
          result: null,
        }),
      },
    }),
    /identity is foreign/,
  )
  assert.deepEqual({ swaps, postMint }, { swaps: 1, postMint: 2 })
})

function preparedReclaim(reclaimId: string) {
  const admitted = admittedBearerTransfer()
  const Y = deriveDurableWalletProofY(admitted.token!.proofs[0]!)
  return prepareDurableOutgoingCashuReclaim({
    transfer: admitted,
    reclaimId,
    states: [{ Y, state: 'UNSPENT' }],
    dueAtMs: 11,
    walletReceiveOperation: reclaimOperation(reclaimId, admitted.token!.proofs),
  })
}

function successorProof(reclaim: ReturnType<typeof preparedReclaim>) {
  const output = reclaim.reclaim!.walletReceiveOperation.preview.keepOutputs[0]!
  return hydrateDurableWalletProof({
    id: output.blindedMessage.id,
    amount: output.blindedMessage.amount,
    secret: output.secret,
    C: TOKEN_C,
    dleq: null,
    p2pkE: null,
    witness: null,
  })
}

function reclaimEvidence(
  reclaim: ReturnType<typeof preparedReclaim>,
  successorProofs: readonly ReturnType<typeof successorProof>[],
) {
  return {
    transferId: reclaim.transferId,
    reclaimId: reclaim.reclaim!.reclaimId,
    walletReceiveOperationAuthority: deriveDurableWalletOperationAuthority(
      reclaim.reclaim!.walletReceiveOperation,
    ),
    successorProofFingerprint: deriveDurableCustodyArtifactFingerprint(
      successorProofs.map((proof) => ({
        id: proof.id,
        amount: proof.amount.toString(),
        secret: proof.secret,
        C: proof.C,
        dleq: proof.dleq === undefined ? null : proof.dleq,
        p2pkE: proof.p2pk_e ?? null,
        witness: proof.witness ?? null,
      })),
    ),
    custodyRevisions: [...reclaim.reclaim!.proofs, ...successorProofs].map((proof) => ({
      proofIdentity: deriveDurableCustodyArtifactFingerprint({
        id: proof.id,
        secret: proof.secret,
        C: proof.C,
      }),
      revision: 4,
    })),
  }
}

function recipientTransfer(
  transferId: string,
  recipientSequence?: DurableOutgoingCashuRecipientSequence | null,
) {
  return createDurableOutgoingCashuTransfer({
    transferId,
    walletScopeId: 'wallet-1',
    requestedAmount: '2',
    walletSendOperation: walletSendOperation(),
    ...(recipientSequence === undefined ? {} : { recipientSequence }),
    deliveryIntent: {
      policy: 'durable-recipient-ack',
      expectedSubject: 'account-subject-1',
      opaqueProductBinding: 'binding-1',
      tokenBytesLimit: 1024,
      tokenProofLimit: 1,
    },
  })
}

function bearerTransfer() {
  return createDurableOutgoingCashuTransfer({
    transferId: 'transfer-1',
    walletScopeId: 'wallet-1',
    requestedAmount: '2',
    walletSendOperation: walletSendOperation(),
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 1024,
      tokenProofLimit: 1,
    },
  })
}

function largeAdmittedBearerTransfer() {
  const operation = decodeDurableWalletOperation({
    schemaVersion: 1,
    operationId: 'wallet-send-512',
    kind: 'wallet-send',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: '512',
      fees: '0',
      keysetId: KEYSET_ID,
      inputs: [
        {
          id: KEYSET_ID,
          amount: '512',
          secret: 'input-512',
          C: TOKEN_C,
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      sendOutputs: Array.from({ length: 512 }, (_, index) => ({
        blindedMessage: { amount: '1', id: KEYSET_ID, B_: `send-blinded-512-${index}` },
        blindingFactor: String(index + 1),
        secret: `send-512-${index}`,
        ephemeralE: null,
      })),
      keepOutputs: [],
      unselectedProofs: [],
    },
  })
  if (operation.kind !== 'wallet-send') throw new Error('fixture operation is invalid')
  const transfer = createDurableOutgoingCashuTransfer({
    transferId: 'transfer-512',
    walletScopeId: 'wallet-1',
    requestedAmount: '512',
    walletSendOperation: operation,
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 100_000,
      tokenProofLimit: 512,
    },
  })
  const proofs = operation.preview.sendOutputs.map((output) => ({
    id: output.blindedMessage.id,
    amount: output.blindedMessage.amount,
    secret: output.secret,
    C: TOKEN_C,
    dleq: null,
    p2pkE: null,
    witness: null,
  }))
  return admitDurableOutgoingCashuToken({
    transfer,
    keepProofs: [],
    sendProofs: proofs,
    encodedToken: encodedToken(proofs),
    custodyRevisions: custodyRevisions(operation, [], proofs),
    dueAtMs: 10,
  })
}

function admittedBearerTransfer() {
  return admitDurableOutgoingCashuToken({
    transfer: bearerTransfer(),
    keepProofs: [],
    sendProofs: [sendProof()],
    encodedToken: encodedToken([sendProof()]),
    custodyRevisions: custodyRevisions(bearerTransfer().walletSendOperation, [], [sendProof()]),
    dueAtMs: 10,
  })
}

function walletSendOperation(): DurableWalletSendOperation {
  const operation = decodeDurableWalletOperation({
    schemaVersion: 1,
    operationId: 'wallet-send-1',
    kind: 'wallet-send',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: '2',
      fees: '0',
      keysetId: KEYSET_ID,
      inputs: [
        {
          id: KEYSET_ID,
          amount: '2',
          secret: 'input-secret',
          C: 'input-signature',
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      sendOutputs: [
        {
          blindedMessage: { amount: '2', id: KEYSET_ID, B_: 'send-blinded' },
          blindingFactor: '1',
          secret: 'send-secret',
          ephemeralE: null,
        },
      ],
      keepOutputs: [],
      unselectedProofs: [],
    },
  })
  if (operation.kind !== 'wallet-send') throw new Error('fixture operation is invalid')
  return operation
}

function coordinatorWalletSendOperation() {
  return serializeDurableWalletSendOperation({
    operationId: 'wallet-send-coordinator',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: Amount.from(2),
      fees: Amount.zero(),
      keysetId: KEYSET_ID,
      inputs: [
        hydrateDurableWalletProof({
          id: KEYSET_ID,
          amount: '4',
          secret: 'input-coordinator',
          C: TOKEN_C,
          dleq: null,
          p2pkE: null,
          witness: null,
        }),
      ],
      sendOutputs: [OutputData.createSingleData('2', KEYSET_ID, 'send-secret', 5n)],
      keepOutputs: [OutputData.createSingleData('2', KEYSET_ID, 'random-keep-secret', 7n)],
    },
  })
}

function keepWalletSendOperation(): DurableWalletSendOperation {
  return serializeDurableWalletSendOperation({
    operationId: 'wallet-send-keep',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: Amount.from(2),
      fees: Amount.zero(),
      keysetId: KEYSET_ID,
      inputs: [
        hydrateDurableWalletProof({
          id: KEYSET_ID,
          amount: '2',
          secret: 'input-keep',
          C: TOKEN_C,
          dleq: null,
          p2pkE: null,
          witness: null,
        }),
      ],
      sendOutputs: [OutputData.createSingleData('1', KEYSET_ID, 'send-keep', 6n)],
      keepOutputs: [OutputData.createSingleData('1', KEYSET_ID, 'keep-secret', 7n)],
    },
  })
}

function twoOutputWalletSendOperation(): DurableWalletSendOperation {
  const operation = decodeDurableWalletOperation({
    schemaVersion: 1,
    operationId: 'wallet-send-2',
    kind: 'wallet-send',
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: '2',
      fees: '0',
      keysetId: KEYSET_ID,
      inputs: [
        {
          id: KEYSET_ID,
          amount: '2',
          secret: 'input-secret-2',
          C: 'input-signature-2',
          dleq: null,
          p2pkE: null,
          witness: null,
        },
      ],
      sendOutputs: [
        {
          blindedMessage: { amount: '1', id: KEYSET_ID, B_: 'send-blinded-1' },
          blindingFactor: '1',
          secret: 'send-secret',
          ephemeralE: null,
        },
        {
          blindedMessage: { amount: '1', id: KEYSET_ID, B_: 'send-blinded-2' },
          blindingFactor: '2',
          secret: 'second-send-secret',
          ephemeralE: null,
        },
      ],
      keepOutputs: [],
      unselectedProofs: [],
    },
  })
  if (operation.kind !== 'wallet-send') throw new Error('fixture operation is invalid')
  return operation
}

function sendProof(): DurableWalletProof {
  return {
    id: KEYSET_ID,
    amount: '2',
    secret: 'send-secret',
    C: TOKEN_C,
    dleq: null,
    p2pkE: null,
    witness: null,
  }
}

function secondSendProof(): DurableWalletProof {
  return {
    id: KEYSET_ID,
    amount: '1',
    secret: 'second-send-secret',
    C: SECOND_TOKEN_C,
    dleq: null,
    p2pkE: null,
    witness: null,
  }
}

function partialFirstSendProof(): DurableWalletProof {
  return {
    id: KEYSET_ID,
    amount: '1',
    secret: 'send-secret',
    C: TOKEN_C,
    dleq: null,
    p2pkE: null,
    witness: null,
  }
}

function encodedToken(proofs: readonly DurableWalletProof[]): string {
  return getEncodedTokenV4({
    mint: 'https://mint.example',
    unit: 'sat',
    proofs: proofs.map(hydrateDurableWalletProof),
  })
}

function custodyRevisions(
  operation: DurableWalletSendOperation,
  keep: readonly DurableWalletProof[],
  send: readonly DurableWalletProof[],
) {
  return [...operation.preview.inputs, ...keep, ...send].map((proof) => ({
    proofIdentity: deriveDurableCustodyArtifactFingerprint({
      id: proof.id,
      secret: proof.secret,
      C: proof.C,
    }),
    revision: 2,
  }))
}

function reclaimOperation(operationId: string, inputs: readonly DurableWalletProof[]) {
  return serializeDurableWalletReceiveOperation({
    operationId,
    mintUrl: 'https://mint.example',
    unit: 'sat',
    preview: {
      amount: Amount.from(inputs.reduce((total, proof) => total + BigInt(proof.amount), 0n)),
      fees: Amount.zero(),
      keysetId: KEYSET_ID,
      inputs: inputs.map(hydrateDurableWalletProof),
      keepOutputs: [
        OutputData.createSingleData('2', KEYSET_ID, `reclaim-successor-${operationId}`, 3n),
      ],
    },
  })
}

test('Cashu Activity maps pending, partial, spent, and reclaimed principal without bearer material', () => {
  const walletId = 'a'.repeat(64)
  const createdAtMs = Date.parse('2026-10-06T01:00:00.000Z')
  const prepared = createDurableOutgoingCashuTransfer({
    transferId: 'activity-bearer',
    walletScopeId: `custody:wallet:${walletId}`,
    requestedAmount: '2',
    walletSendOperation: { ...twoOutputWalletSendOperation(), unit: 'msat' },
    deliveryIntent: {
      policy: 'bearer-spend-classification',
      tokenBytesLimit: 1024,
      tokenProofLimit: 2,
    },
  })
  const proofs = [partialFirstSendProof(), secondSendProof()]
  const admitted = admitDurableOutgoingCashuToken({
    transfer: prepared,
    keepProofs: [],
    sendProofs: proofs,
    encodedToken: getEncodedTokenV4({
      mint: prepared.mintUrl,
      unit: 'msat',
      proofs: proofs.map(hydrateDurableWalletProof),
    }),
    custodyRevisions: custodyRevisions(prepared.walletSendOperation, [], proofs),
    dueAtMs: 10,
  })
  const states = proofs.map((proof, index) => ({
    Y: deriveDurableWalletProofY(proof),
    state: index === 0 ? ('SPENT' as const) : ('UNSPENT' as const),
  }))
  const partial = classifyDurableOutgoingBearerProofStates({
    transfer: admitted,
    states,
    dueAtMs: 11,
  }).transfer
  const spent = classifyDurableOutgoingBearerProofStates({
    transfer: partial,
    states: states.map(({ Y }) => ({ Y, state: 'SPENT' as const })),
    dueAtMs: 12,
  }).transfer
  const map = (transfer: typeof prepared) =>
    mapOutgoingCashuWithdrawalActivity({ walletId, transfer, createdAtMs })!
  const first = map(prepared)
  for (const transfer of [prepared, admitted, partial]) {
    const item = map(transfer)
    assert.equal(item.status, 'pending')
    assert.equal(item.amountSubunits, 2)
    assert.equal(item.id, first.id)
    assert.equal(item.date, first.date)
  }
  assert.equal(map(spent).status, 'completed')
  assert.equal(map(spent).amountSubunits, 2)
  for (const [source, reclaimProofs, expectedAmount, expectedStatus] of [
    [admitted, proofs, 0, 'Failed'],
    [partial, [proofs[1]], 1, 'completed'],
  ] as const) {
    const reclaimId = `activity-reclaim-${expectedAmount}`
    const reclaim = prepareDurableOutgoingCashuReclaim({
      transfer: source,
      reclaimId,
      states:
        source === admitted ? states.map(({ Y }) => ({ Y, state: 'UNSPENT' as const })) : states,
      dueAtMs: 13,
      walletReceiveOperation: { ...reclaimOperation(reclaimId, reclaimProofs), unit: 'msat' },
    })
    assert.equal(map(reclaim).status, 'pending')
    const successors = [successorProof(reclaim)]
    const completed = completeDurableOutgoingCashuReclaim({
      transfer: reclaim,
      successorProofs: successors,
      evidence: reclaimEvidence(reclaim, successors),
    })
    const item = map(completed)
    assert.equal(item.status, expectedStatus)
    assert.equal(item.amountSubunits, expectedAmount)
    assert.equal(item.id, first.id)
    assert.equal(item.date, first.date)
    assert.equal(
      item.failureReason,
      expectedAmount === 0 ? 'Cancelled; funds reclaimed' : undefined,
    )
    assert.equal(JSON.stringify(item).includes(proofs[0].secret), false)
  }
  assert.equal(
    mapOutgoingCashuWithdrawalActivity({
      walletId,
      transfer: recipientTransfer('internal'),
      createdAtMs,
    }),
    null,
  )
  assert.throws(
    () =>
      mapOutgoingCashuWithdrawalActivity({
        walletId: 'b'.repeat(64),
        transfer: prepared,
        createdAtMs,
      }),
    /context is invalid/,
  )
  assert.throws(
    () =>
      mapOutgoingCashuWithdrawalActivity({
        walletId,
        transfer: { ...prepared, deliveryState: 'unknown' } as never,
        createdAtMs,
      }),
    /state is invalid/,
  )
  assert.throws(
    () =>
      mapOutgoingCashuWithdrawalActivity({
        walletId,
        transfer: prepared,
        createdAtMs: Number.MAX_SAFE_INTEGER,
      }),
    /context is invalid/,
  )
  const longReference = map({ ...prepared, transferId: 'x'.repeat(513) })
  assert.equal(longReference.txId, null)
  assert.equal(longReference.id.length, 81)
})

const REFUSAL_WALLET_ID = 'c'.repeat(64)

test('ADR-036: a definitive refusal releases UNSPENT inputs after a NUT-09 signature and marks the send failed', async () => {
  for (const mintUrl of ['https://mint.example', 'http://127.0.0.1:3338']) {
    const prepared = refusalTransfer({ mintUrl })
    const run = await runRefusedSend({ transfer: prepared })
    assert.ok(!(run.outcome instanceof Error), mintUrl)
    assert.equal(run.outcome.deliveryState, 'refused')
    assert.deepEqual(run.calls, ['swap', 'restore', 'states', 'release'])
    assert.deepEqual(run.restored, [
      [
        prepared.walletSendOperation.preview.keepOutputs[0]!.blindedMessage.B_,
        prepared.walletSendOperation.preview.sendOutputs[0]!.blindedMessage.B_,
      ],
    ])
    assert.equal(run.released.length, 1)
    assert.deepEqual(run.released[0]!.prepared, prepared)
    assert.equal(run.released[0]!.refused.revision, prepared.revision + 1)
    assert.equal(run.released[0]!.refused.token, null)
    // ADR-033: the client scans the counters of the refused output keyset.
    assert.deepEqual(run.reused, [{ code: 11003, keysetIds: [KEYSET_ID] }])
    const activity = mapOutgoingCashuWithdrawalActivity({
      walletId: REFUSAL_WALLET_ID,
      transfer: run.outcome,
      createdAtMs: 0,
    })!
    assert.equal(activity.status, 'Failed')
    assert.equal(activity.amountSubunits, 0)
  }
  // Recovery reads a fresh NUT-07 state again after the restore, then releases.
  const recovered = await runRefusedSend({ mode: 'recover' })
  assert.deepEqual(recovered.calls, ['states', 'swap', 'restore', 'states', 'release'])
  // A refused send is terminal. Recovery returns it and contacts no mint.
  const refused = (recovered.outcome as { deliveryState: string }).deliveryState
  assert.equal(refused, 'refused')
  const again = await runRefusedSend({
    mode: 'recover',
    transfer: recovered.outcome as ReturnType<typeof refusalTransfer>,
  })
  assert.deepEqual(again.calls, [])
  assert.deepEqual(again.outcome, recovered.outcome)
})

test('ADR-036: PENDING, unknown, mixed, transport and other refusals keep the prepared inputs locked', async () => {
  const transport = new TypeError('fetch failed')
  const otherCode = new MintOperationError(12002, 'keyset inactive')
  const cases: Array<[string, Parameters<typeof runRefusedSend>[0], readonly string[]]> = [
    ['PENDING input', { states: ['UNSPENT', 'PENDING'] }, ['swap', 'restore', 'states']],
    ['unknown input state', { states: ['UNSPENT', 'UNKNOWN'] }, ['swap', 'restore', 'states']],
    ['mixed inputs', { states: ['UNSPENT', 'SPENT'] }, ['swap', 'restore', 'states']],
    ['spent inputs', { states: ['SPENT', 'SPENT'] }, ['swap', 'restore', 'states']],
    ['NUT-07 transport error', { statesError: transport }, ['swap', 'restore', 'states']],
    ['swap transport error', { swapError: transport }, ['swap']],
    ['other refusal code', { swapError: otherCode }, ['swap']],
    ['refusal without a code', { swapError: new Error('Bad Request') }, ['swap']],
    ['no NUT-09 signature', { restored: { outputs: [], signatures: [] } }, ['swap', 'restore']],
    [
      'foreign NUT-09 output',
      { restored: { outputs: [{ id: KEYSET_ID, amount: 2, B_: 'foreign' }], signatures: [{}] } },
      ['swap', 'restore'],
    ],
    ['NUT-09 transport error', { restoreError: transport }, ['swap', 'restore']],
    ['empty NUT-09 signature', { signature: { C_: '' } }, ['swap', 'restore']],
    ['NUT-09 signature off the curve', { signature: { C_: TOKEN_C } }, ['swap', 'restore']],
    ['foreign NUT-09 keyset', { signature: { id: `01${'b'.repeat(64)}` } }, ['swap', 'restore']],
    ['other NUT-09 amount', { signature: { amount: 4 } }, ['swap', 'restore']],
    [
      'unauthenticated mint',
      { transfer: refusalTransfer({ mintUrl: 'http://mint.example' }) },
      ['swap'],
    ],
    ['engine-funding or Score send', { transfer: refusalTransfer({ recipient: true }) }, ['swap']],
    ['no release adapter', { withoutAdapter: true }, ['swap']],
  ]
  for (const [name, options, calls] of cases) {
    const run = await runRefusedSend(options)
    assert.equal(run.released.length, 0, name)
    assert.deepEqual(run.calls, calls, name)
    assert.equal(
      run.outcome,
      options.swapError ?? run.outcome,
      `${name}: the original error remains the result`,
    )
    assert.ok(run.outcome instanceof Error, name)
    // ADR-033: each refusal 11003 or 11008 scans the counters, also when the lock stays.
    const outputReuse = options.swapError === undefined && options.withoutAdapter !== true
    assert.equal(run.reused.length, outputReuse ? 1 : 0, name)
    if (options.swapError === undefined) {
      assert.equal((run.outcome as { code?: unknown }).code, 11003, name)
    }
  }
})

test('ADR-036: a refused send holds no token and only bearer intent', () => {
  const prepared = refusalTransfer({})
  const refused = { ...prepared, deliveryState: 'refused', revision: 1 }
  assert.equal(decodeDurableOutgoingCashuTransfer(refused).deliveryState, 'refused')
  assert.throws(
    () =>
      decodeDurableOutgoingCashuTransfer({
        ...refusalTransfer({ recipient: true }),
        deliveryState: 'refused',
      }),
    /state conflicts/,
  )
  assert.throws(
    () =>
      decodeDurableOutgoingCashuTransfer({ ...admittedBearerTransfer(), deliveryState: 'refused' }),
    /state conflicts/,
  )
})

function refusalTransfer(input: { readonly mintUrl?: string; readonly recipient?: boolean }) {
  const proof = (secret: string) =>
    hydrateDurableWalletProof({
      id: KEYSET_ID,
      amount: '2',
      secret,
      C: TOKEN_C,
      dleq: null,
      p2pkE: null,
      witness: null,
    })
  return createDurableOutgoingCashuTransfer({
    transferId: 'refused-1',
    walletScopeId: `custody:wallet:${REFUSAL_WALLET_ID}`,
    requestedAmount: '2',
    walletSendOperation: serializeDurableWalletSendOperation({
      operationId: 'wallet-send-refused',
      mintUrl: input.mintUrl ?? 'https://mint.example',
      unit: 'msat',
      preview: {
        amount: Amount.from(2),
        fees: Amount.zero(),
        keysetId: KEYSET_ID,
        inputs: [proof('input-refused-1'), proof('input-refused-2')],
        sendOutputs: [OutputData.createSingleData('2', KEYSET_ID, 'send-refused', 5n)],
        keepOutputs: [OutputData.createSingleData('2', KEYSET_ID, 'keep-refused', 7n)],
      },
    }),
    keepProofDerivationLocators: [null],
    deliveryIntent: input.recipient
      ? {
          policy: 'durable-recipient-ack',
          expectedSubject: 'account-subject-1',
          opaqueProductBinding: 'binding-1',
          tokenBytesLimit: 1024,
          tokenProofLimit: 1,
        }
      : { policy: 'bearer-spend-classification', tokenBytesLimit: 1024, tokenProofLimit: 1 },
  })
}

async function runRefusedSend(options: {
  readonly transfer?: ReturnType<typeof refusalTransfer>
  readonly mode?: 'execute' | 'recover'
  readonly swapError?: unknown
  readonly states?: readonly string[]
  readonly statesError?: unknown
  readonly restored?: { outputs: unknown[]; signatures: unknown[] }
  readonly restoreError?: unknown
  readonly signature?: Record<string, unknown>
  readonly withoutAdapter?: boolean
}) {
  const prepared = options.transfer ?? refusalTransfer({})
  const calls: string[] = []
  const restored: string[][] = []
  const reused: Array<{ readonly code: number; readonly keysetIds: readonly string[] }> = []
  const released: Array<{
    readonly prepared: typeof prepared
    readonly refused: typeof prepared
  }> = []
  const [keep] = prepared.walletSendOperation.preview.keepOutputs
  const outcome = await runDurableOutgoingCashuTransfer({
    mode: options.mode ?? 'execute',
    transfer: {
      transferId: prepared.transferId,
      walletScopeId: prepared.walletScopeId,
      mintUrl: prepared.mintUrl,
      unit: prepared.unit,
      requestedAmount: prepared.requestedAmount,
      deliveryIntent: prepared.deliveryIntent,
    },
    wallet: {
      completeSwap: async () => {
        calls.push('swap')
        throw options.swapError ?? new MintOperationError(11003, 'outputs already signed')
      },
      checkProofsStates: async (proofs) => {
        calls.push('states')
        if (options.statesError !== undefined) throw options.statesError
        return proofs.map((proof, index) => ({
          Y: deriveDurableWalletProofY({ ...sendProof(), secret: proof.secret }),
          state:
            calls.filter((call) => call === 'states').length === 1 && options.mode === 'recover'
              ? 'UNSPENT'
              : (options.states?.[index] ?? 'UNSPENT'),
          witness: null,
        })) as never
      },
    },
    restoreExactOutputs: async () => {
      throw new Error('a refused send has no result to restore')
    },
    preMint: { prepare: async () => prepared, recover: async () => prepared },
    postMint: {
      persistMinted: async () => {
        throw new Error('a refused send has no mint result')
      },
    },
    walletOperationStore: {
      loadOperation: async () => ({
        operation: prepared.walletSendOperation,
        state: 'prepared' as const,
        result: null,
      }),
      persistCompletedResult: async () => {
        throw new Error('a refused send has no mint result')
      },
    },
    ...(options.withoutAdapter
      ? {}
      : {
          refusal: {
            mint: {
              restore: async (payload: { outputs: { B_: string }[] }) => {
                calls.push('restore')
                restored.push(payload.outputs.map(({ B_ }) => B_))
                if (options.restoreError !== undefined) throw options.restoreError
                return (
                  options.restored ?? {
                    outputs: [keep!.blindedMessage],
                    // SECOND_TOKEN_C is a valid curve point, and TOKEN_C is not.
                    signatures: [
                      { id: KEYSET_ID, amount: 2, C_: SECOND_TOKEN_C, ...options.signature },
                    ],
                  }
                )
              },
            },
            releaseRefused: async (input: (typeof released)[number]) => {
              calls.push('release')
              released.push(input)
              return input.refused
            },
            afterOutputReuse: async (input: (typeof reused)[number]) => {
              reused.push(input)
            },
          },
        }),
  }).catch((error: unknown) => error as Error)
  return { outcome, calls, restored, released, reused }
}

test('only an exact funding rejection permits classification and a balanced reclaim plan', async () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const transfer = recipientTransfer(id, { predecessorTransferId: null })
  const pending = admitDurableOutgoingCashuToken({
    transfer,
    keepProofs: [],
    sendProofs: [sendProof()],
    encodedToken: encodedToken([sendProof()]),
    custodyRevisions: custodyRevisions(transfer.walletSendOperation, [], [sendProof()]),
    dueAtMs: 10,
  })
  const proof = pending.token!.proofs[0]!
  const Y = deriveDurableWalletProofY(proof)
  const states = [{ Y, state: 'UNSPENT' as const }]
  const classify = (value: typeof transfer) =>
    classifyDurableOutgoingBearerProofStates({ transfer: value, states, dueAtMs: 12 })
  assert.deepEqual(decodeDurableOutgoingCashuTransfer(JSON.parse(JSON.stringify(pending))), pending)
  assert.throws(() => classify(pending), /invalid/)
  const rejection = new MarketFundingRejectedError(id)
  let writes = 0
  const persist = async () => {
    writes++
  }
  await assert.rejects(
    rejectMarketFundingDelivery({ ...pending, recipientSequence: null }, rejection, persist),
    MarketFundingRejectedError,
  )
  await assert.rejects(
    rejectMarketFundingDelivery(
      pending,
      new MarketFundingRejectedError('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
      persist,
    ),
    MarketFundingRejectedError,
  )
  const lookalike = { code: 'market-funding-rejected', deliveryId: id }
  await assert.rejects(
    rejectMarketFundingDelivery(pending, lookalike, persist),
    (error) => error === lookalike,
  )
  await assert.rejects(
    rejectMarketFundingDelivery(pending, rejection, undefined),
    MarketFundingRejectedError,
  )
  const rejected = await rejectMarketFundingDelivery(pending, rejection, persist)
  assert.deepEqual(await rejectMarketFundingDelivery(rejected, rejection, persist), rejected)
  assert.equal(writes, 1)
  assert.equal(rejected.deliveryState, 'recipient-rejected')
  assert.equal(rejected.recipientRejection, rejection.code)
  assert.equal(rejected.revision, pending.revision + 1)
  const { recipientRejection: _, ...missing } = rejected
  for (const bad of [
    missing,
    { ...rejected, recipientSequence: null },
    { ...rejected, recipientRejection: 'unknown' },
    { ...rejected, deliveryState: 'delivery-pending' },
  ])
    assert.throws(() => decodeDurableOutgoingCashuTransfer(bad))
  const classified = classify(rejected).transfer
  assert.equal(classify(classified).classification.kind, 'unspent')
  assert.throws(() => markDurableOutgoingCashuReclaimRecipientSpent(classified))
  const operation = reclaimOperation('funding-reclaim', [proof])
  const plan = {
    transfer: classified,
    states,
    dueAtMs: 12,
    reclaimId: operation.operationId,
    walletReceiveOperation: operation,
  }
  for (const response of [[], [{ Y, state: 'PENDING' as const }], [...states, ...states]]) {
    const result = classifyDurableOutgoingBearerProofStates({
      transfer: classified,
      states: response,
      dueAtMs: 13,
    })
    assert.deepEqual(result.transfer, classified)
    assert.throws(() => prepareDurableOutgoingCashuReclaim({ ...plan, states: response }))
  }
  for (const changed of [{ fees: '1' }, { amount: '1' }]) {
    assert.throws(
      () =>
        prepareDurableOutgoingCashuReclaim({
          ...plan,
          walletReceiveOperation: {
            ...operation,
            preview: { ...operation.preview, ...changed },
          },
        }),
      /conserve/,
    )
  }
  const prepared = prepareDurableOutgoingCashuReclaim(plan)
  assert.throws(() =>
    classifyDurableOutgoingBearerProofStates({ transfer: prepared, states: [], dueAtMs: 13 }),
  )
  const output = operation.preview.keepOutputs[0]!
  const keepOutputs = [{ ...output, blindedMessage: { ...output.blindedMessage, amount: '1' } }]
  const afterFee = prepareDurableOutgoingCashuReclaim({
    ...plan,
    walletReceiveOperation: {
      ...operation,
      preview: { ...operation.preview, fees: '1', amount: '1', keepOutputs },
    },
  })
  assert.equal(afterFee.reclaim!.walletReceiveOperation.preview.amount, '1')
  const successorProofs = [successorProof(prepared)]
  assert.equal(
    completeDurableOutgoingCashuReclaim({
      transfer: prepared,
      successorProofs,
      evidence: reclaimEvidence(prepared, successorProofs),
    }).deliveryState,
    'reclaimed',
  )
  assert.equal(prepared.deliveryState, 'reclaim-prepared')
  assert.equal(prepared.recipientRejection, rejection.code)
  const spent = markDurableOutgoingCashuReclaimRecipientSpent(prepared)
  assert.equal(spent.deliveryState, 'bearer-spent')
  assert.equal(spent.recipientRejection, rejection.code)
  assert.equal(spent.recipientReceipt, null)
  for (const value of [prepared, spent]) {
    const { recipientRejection: _, ...unauthorized } = value
    assert.throws(() => decodeDurableOutgoingCashuTransfer(unauthorized))
  }
})
