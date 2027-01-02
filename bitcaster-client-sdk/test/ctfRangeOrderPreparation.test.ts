import { requireValidCashuProofs } from '../src/cashuProofAdmission.ts'
import { mintDenominationKeys, mintDenominationPrivateKey } from './support/mintDenominationKeys.ts'
import assert from 'node:assert/strict'
import {
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyWalletId,
  deriveDurableCustodyScopeId,
} from '../src/durableCustody.ts'
import test from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  Amount,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  parseCtfPayToUnlockCondition,
  pointFromHex,
  type CtfConvertRequest,
  type CounterSource,
  type Proof,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
} from '@cashu/cashu-ts'
import {
  completeCtfRangeOrderAuthorization,
  prepareCtfRangeOrderAuthorization,
} from '../src/ctfRangeOrderPreparation.ts'
import {
  buildPersistedCtfRangeOrderPreparation,
  createCtfRangeSettlementCapabilityRequest,
  ctfRangeOrderPreparationKeysetLookup,
  decodeCtfRangeOrderPreparationFromRecord,
  decodePersistedCtfRangeOrderPreparation,
  decodePersistedCtfRangeOrderPreparationBytes,
  encodePersistedCtfRangeOrderPreparation,
  planPersistedCtfRangeOrderAuthorization,
  previewCtfRangeSettlementCapabilityWorkFacts,
  settlementCapabilityWorkFacts,
  ctfRangeOrderAdmissionIdentity,
  type CtfRangeOrderRequest,
} from '../src/ctfRangeOrderProtocol.ts'
import {
  encodeCtfRangeOrderPreparationArtifact,
  encodeCtfRangeOrderFeeConsentArtifact,
  type CtfRangeOrderPreparationRecord,
} from '../src/ctfRangeOrderJournal.ts'
import { deriveRootCtfOutcomeCollectionId } from '../src/durableCtfRangeOperation.ts'
import {
  createPoolSettlementCapabilityArtifact,
  decodeSettlementCapabilityArtifactBytes,
  deriveSettlementCapabilityArtifactDigest,
  encodeSettlementCapabilityArtifact,
} from '../src/settlementCapabilityArtifact.ts'
import {
  ctfRangeSourceMode,
  ctfRangeSourceKeepDerivationLocators,
  planCtfRangeSourceConsolidation,
  prepareCtfRangeSourceOperation,
  validateCtfRangeSourceCompletionOperation,
} from '../src/ctfRangeSourceOperation.ts'
import { deserializeDurableCustodyOutput } from '../src/durableCustodyProofOperation.ts'
import { planCtfRangeCapabilitySource } from '../src/ctfRangeCapabilitySourcePlan.ts'
import { ctfRangeSourceSeedOutputs } from '../src/ctfRangeOrderOutputCheck.ts'
import {
  completeCtfRangeMixedSourceOperation,
  ctfRangeMixedSourceChangeDerivationLocators,
  completeCtfRangeCollateralSourceOperation,
  prepareCtfRangeCollateralSourceOperation,
  prepareCtfRangeMixedSourceOperation,
  validateCtfRangeMixedSourceOperation,
  validateCtfRangeCollateralSourceOperation,
} from '../src/ctfRangeCollateralSourceOperation.ts'

const CONDITION_ID = 'ab'.repeat(32)
const OUTCOME_COLLECTION = 'YES'
const COMPLEMENT_COLLECTION = 'NO'
const COORDINATOR_PUBLIC_KEY = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'
const MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 1])
const MINT_PUBLIC_KEY = bytesToHex(secp256k1.getPublicKey(MINT_PRIVATE_KEY, true))
const KEYS = mintDenominationKeys(
  MINT_PRIVATE_KEY,
  Array.from({ length: 20 }, (_, index) => (1 << index).toString()),
)
const INPUT_FEE_PPK = 100
const FINAL_EXPIRY = 200
const MINT_URL = 'https://mint.example'
const OUTCOME_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: OUTCOME_COLLECTION,
})
const COMPLEMENT_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: COMPLEMENT_COLLECTION,
})
const REGULAR_KEYSET_ID = deriveKeysetId(KEYS, {
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  expiry: FINAL_EXPIRY,
  versionByte: 1,
})
const OUTCOME_KEYSET_ID = deriveConditionalKeysetId({
  keys: KEYS,
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  final_expiry: FINAL_EXPIRY,
  conditionId: CONDITION_ID,
  outcomeCollectionId: OUTCOME_COLLECTION_ID,
})
const REVIEWED_FINAL_EXPIRY = 1_000
const REVIEWED_REGULAR_KEYSET_ID = deriveKeysetId(KEYS, {
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  expiry: REVIEWED_FINAL_EXPIRY,
  versionByte: 1,
})
const REVIEWED_OUTCOME_KEYSET_ID = deriveConditionalKeysetId({
  keys: KEYS,
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  final_expiry: REVIEWED_FINAL_EXPIRY,
  conditionId: CONDITION_ID,
  outcomeCollectionId: OUTCOME_COLLECTION_ID,
})
const REVIEWED_COMPLEMENT_KEYSET_ID = deriveConditionalKeysetId({
  keys: KEYS,
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  final_expiry: REVIEWED_FINAL_EXPIRY,
  conditionId: CONDITION_ID,
  outcomeCollectionId: COMPLEMENT_COLLECTION_ID,
})

test('prepares exact PAY_TO_UNLOCK material and completes one durable buy authorization', () => {
  const prepared = prepareCtfRangeOrderAuthorization(preparationInput())
  const replay = prepareCtfRangeOrderAuthorization(preparationInput())

  assert.deepEqual(
    prepared.authorizationOutputs.map(OutputData.serialize),
    replay.authorizationOutputs.map(OutputData.serialize),
  )
  assert.equal(prepared.manifest.commitment, replay.manifest.commitment)
  assert.equal(prepared.plan.inputAmount, '3')
  for (const output of prepared.authorizationOutputs) {
    const condition = parseCtfPayToUnlockCondition(new TextDecoder().decode(output.secret))
    assert.equal(condition.data, prepared.manifest.commitment)
    assert.equal(condition.offerKeyset, REGULAR_KEYSET_ID)
    assert.equal(condition.expiry, 100n)
    assert.equal(condition.refund, prepared.refundKey.publicKey)
    assert.equal(condition.coordinatorPublicKey, COORDINATOR_PUBLIC_KEY)
    assert.deepEqual(condition.mode, {
      kind: 'pool',
      policy: { rateN: 1_000n, rateD: 3n, minReceive: 1_000n, maxDebit: 3n },
    })
  }

  const operation = completeCtfRangeOrderAuthorization({
    preparation: prepared,
    inputs: prepared.authorizationOutputs.map(signOutput),
    keysetLookup: keysetLookup(),
    expiryObservation: expiryObservation(),
    allowInsecureLoopbackHttp: false,
  })
  const artifact = createPoolSettlementCapabilityArtifact(operation)

  assert.equal(operation.sourceOperationId, 'source-operation-1')
  assert.equal(operation.inputs.length, prepared.authorizationOutputs.length)
  assert.equal(artifact.authorizationMode, 'pool')
  assert.equal(artifact.manifest.commitment, prepared.manifest.commitment)
})

test('rejects a foreign keyset context before deriving private authorization material', () => {
  assert.throws(
    () =>
      prepareCtfRangeOrderAuthorization({
        ...preparationInput(),
        offerKeyset: { ...regularKeyset(), canonicalMintUrl: 'https://other.example' },
      }),
    /foreign asset context/,
  )
})

test('prepares a sell authorization from the conditional asset into regular collateral', () => {
  const base = preparationInput()
  const prepared = prepareCtfRangeOrderAuthorization({
    ...base,
    side: 'Sell',
    offerKeyset: outcomeKeyset(),
    receiveKeyset: regularKeyset(),
  })
  const operation = completeCtfRangeOrderAuthorization({
    preparation: prepared,
    inputs: prepared.authorizationOutputs.map(signOutput),
    keysetLookup: keysetLookup(),
    expiryObservation: expiryObservation(),
    allowInsecureLoopbackHttp: false,
  })

  assert.equal(operation.offerAsset.kind, 'conditional')
  assert.equal(operation.receiveAsset.kind, 'regular')
  assert.ok(
    prepared.authorizationOutputs.every(
      (output) =>
        parseCtfPayToUnlockCondition(new TextDecoder().decode(output.secret)).offerKeyset ===
        OUTCOME_KEYSET_ID,
    ),
  )
})

test('builds, canonically persists, and verifies one exact range preparation record', () => {
  const request = {
    ...rangeOrderRequest(),
    amountSubunits: 20_000,
  }
  const persisted = buildPersistedCtfRangeOrderPreparation({
    request,
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY.toUpperCase(),
    mintFacts: reviewedMintFacts(),
    market: {
      outcomes: [
        { id: 'yes-id', label: 'YES' },
        { id: 'no-id', label: 'NO' },
      ],
    },
    nowUnixSeconds: 20,
    randomId: sequentialId('range-operation-2', 'authorization-2'),
  })
  const preparationBytes = encodePersistedCtfRangeOrderPreparation(persisted)
  const record = preparationRecord(persisted, preparationBytes)

  assert.equal(persisted.coordinatorPublicKey, COORDINATOR_PUBLIC_KEY)
  assert.equal(persisted.offerKeyset.id, REVIEWED_REGULAR_KEYSET_ID)
  assert.equal(persisted.receiveKeyset.id, REVIEWED_OUTCOME_KEYSET_ID)
  assert.equal(persisted.complementKeyset.id, REVIEWED_COMPLEMENT_KEYSET_ID)
  assert.equal(persisted.version, 2)
  assert.equal(persisted.receiveKeyset.registeredAt, 10)
  assert.equal(persisted.expiryObservation.conditionalKeysets[0]?.registeredAt, 10)
  assert.equal(persisted.expiry, 700)
  assert.deepEqual(decodePersistedCtfRangeOrderPreparationBytes(preparationBytes), persisted)
  assert.deepEqual(decodeCtfRangeOrderPreparationFromRecord(record, request), persisted)
  assert.throws(
    () =>
      decodeCtfRangeOrderPreparationFromRecord(
        { ...record, orderRouteId: `${CONDITION_ID}-NO` },
        request,
      ),
    /preparation is foreign/,
  )
  assert.throws(
    () =>
      decodeCtfRangeOrderPreparationFromRecord(
        { ...record, minimumFillAmountSubunits: 20_000 },
        request,
      ),
    /preparation is foreign/,
  )
  assert.throws(
    () =>
      decodePersistedCtfRangeOrderPreparationBytes(
        encodeCtfRangeOrderPreparationArtifact({
          ...persisted,
          request: { ...request, walletSeedHex: 'secret' },
        }),
      ),
    /request fields are invalid/,
  )
  for (const candidate of [
    {
      ...persisted,
      offerKeyset: { ...persisted.offerKeyset, unknown: true },
    },
    {
      ...persisted,
      version: 1,
    },
    {
      ...persisted,
      receiveKeyset: (() => {
        const { registeredAt: _, ...keyset } = persisted.receiveKeyset
        return keyset
      })(),
    },
    {
      ...persisted,
      expiryObservation: { ...persisted.expiryObservation, unknown: true },
    },
    {
      ...persisted,
      expiryObservation: {
        ...persisted.expiryObservation,
        conditionalKeysets: persisted.expiryObservation.conditionalKeysets.map((keyset, index) =>
          index === 0
            ? (() => {
                const { outcomeCollection: _, ...observed } = keyset
                return observed
              })()
            : keyset,
        ),
      },
    },
  ]) {
    assert.throws(
      () =>
        decodePersistedCtfRangeOrderPreparationBytes(
          encodeCtfRangeOrderPreparationArtifact(candidate),
        ),
      /fields are invalid|version is invalid/,
    )
  }
  for (const nowUnixSeconds of [Number.NaN, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () =>
        buildPersistedCtfRangeOrderPreparation({
          request,
          coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
          mintFacts: reviewedMintFacts(),
          market: {
            outcomes: [
              { id: 'yes-id', label: 'YES' },
              { id: 'no-id', label: 'NO' },
            ],
          },
          nowUnixSeconds,
          randomId: sequentialId('invalid-clock-operation', 'invalid-clock-authorization'),
        }),
      /current time/,
    )
  }
  assert.throws(
    () =>
      buildPersistedCtfRangeOrderPreparation({
        request: { ...request, marketId: `${CONDITION_ID}-NO` },
        coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
        mintFacts: reviewedMintFacts(),
        market: {
          outcomes: [
            { id: 'yes-id', label: 'YES' },
            { id: 'no-id', label: 'NO' },
          ],
        },
        nowUnixSeconds: 20,
        randomId: sequentialId('cross-route-operation', 'cross-route-authorization'),
      }),
    /exact engine order route/,
  )
  assert.throws(
    () =>
      buildPersistedCtfRangeOrderPreparation({
        request,
        coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
        mintFacts: reviewedMintFacts(),
        market: {
          outcomes: [
            { id: 'yes-id', label: 'YES' },
            { id: 'other-id', label: 'yes-id' },
          ],
        },
        nowUnixSeconds: 20,
        randomId: sequentialId('ambiguous-operation', 'ambiguous-authorization'),
      }),
    /registered outcome authority/,
  )
})

test('aggregate consent survives exact preparation restore and detects changed identity', () => {
  for (const side of ['Buy', 'Sell'] as const) {
    const original = persistedPreparation(`consent-${side}`, side)
    const bytes = encodePersistedCtfRangeOrderPreparation(original)
    const record = preparationRecord(original, bytes)
    const restored = decodeCtfRangeOrderPreparationFromRecord(record, original.request)
    assert.equal(restored.request.maxQuotePaymentSubunits, side === 'Buy' ? 2 : null)
    assert.equal(restored.request.minQuotePaymentSubunits, side === 'Sell' ? 2 : null)
    const changedRequest = {
      ...original.request,
      maxQuotePaymentSubunits: side === 'Buy' ? 3 : null,
      minQuotePaymentSubunits: side === 'Sell' ? 3 : null,
    }
    assert.throws(() => decodeCtfRangeOrderPreparationFromRecord(record, changedRequest), /foreign/)
    const operation = completedOperation(restored)
    const capability = createCtfRangeSettlementCapabilityRequest(restored, operation)
    const changed = createCtfRangeSettlementCapabilityRequest(
      { ...original, request: changedRequest },
      operation,
    )
    assert.notEqual(
      deriveDurableCustodyArtifactFingerprint(capability),
      deriveDurableCustodyArtifactFingerprint(changed),
    )
    assert.equal(capability.artifact, changed.artifact)
    assert.equal(capability.orderIntent.maxQuotePaymentSubunits, side === 'Buy' ? 2 : null)
    assert.equal(capability.orderIntent.minQuotePaymentSubunits, side === 'Sell' ? 2 : null)
  }
})

test('preparation codec refuses missing malformed wrong-side and unknown consent fields', () => {
  const original = persistedPreparation('invalid-consent')
  const cases = [
    { maxQuotePaymentSubunits: null },
    { maxQuotePaymentSubunits: -1 },
    { maxQuotePaymentSubunits: 1.5 },
    { maxQuotePaymentSubunits: Number.MAX_SAFE_INTEGER + 1 },
    { maxQuotePaymentSubunits: '2' },
    { maxQuotePaymentSubunits: null, minQuotePaymentSubunits: 2 },
    { minQuotePaymentSubunits: 2 },
    { quotePaymentSubunits: 2 },
  ]
  for (const malformed of cases) {
    assert.throws(
      () =>
        decodePersistedCtfRangeOrderPreparation({
          ...original,
          request: { ...original.request, ...malformed },
        }),
      /bound is invalid|fields are invalid/,
    )
  }
  const { maxQuotePaymentSubunits: _, ...missing } = original.request
  assert.throws(
    () =>
      decodePersistedCtfRangeOrderPreparationBytes(
        encodeCtfRangeOrderPreparationArtifact({ ...original, request: missing }),
      ),
    /fields are invalid/,
  )
})

test('derives the exact authorization plan from persisted Buy and Sell preparations', () => {
  for (const side of ['Buy', 'Sell'] as const) {
    const persisted = persistedPreparation(`pure-plan-${side.toLowerCase()}`, side)
    const exact = prepareCtfRangeOrderAuthorization({
      seed: new Uint8Array(64).fill(7),
      ...withoutPersistedRequest(persisted),
    })

    assert.deepEqual(planPersistedCtfRangeOrderAuthorization(persisted), exact.plan)
  }
})

test('public capability preparation rejects non-FOK orders', () => {
  for (const timeInForce of ['FAK', 'GTC', 'GTD'] as const) {
    assert.throws(
      () =>
        buildPersistedCtfRangeOrderPreparation({
          request: {
            ...rangeOrderRequest(),
            timeInForce,
            expiresAt: timeInForce === 'GTD' ? '2030-01-01T00:05:00.000Z' : null,
          } as unknown as CtfRangeOrderRequest,
          coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
          mintFacts: reviewedMintFacts(),
          market: {
            outcomes: [
              { id: 'yes-id', label: 'YES' },
              { id: 'no-id', label: 'NO' },
            ],
          },
          nowUnixSeconds: 20,
          randomId: sequentialId(`range-operation-${timeInForce}`, `authorization-${timeInForce}`),
        }),
      /time in force/,
    )
  }
})

test('builds one capability request with its exact work facts', () => {
  const preparation = buildPersistedCtfRangeOrderPreparation({
    request: rangeOrderRequest(),
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    mintFacts: reviewedMintFacts(),
    market: {
      outcomes: [
        { id: 'yes-id', label: 'YES' },
        { id: 'no-id', label: 'NO' },
      ],
    },
    nowUnixSeconds: 20,
    randomId: sequentialId('range-operation-capability', 'authorization-capability'),
  })
  const operation = completedOperation(preparation)
  const capabilityRequest = createCtfRangeSettlementCapabilityRequest(preparation, operation)
  assert.equal(capabilityRequest.orderIntent.timeInForce, 'FOK')
  const artifact = createPoolSettlementCapabilityArtifact(operation)
  const workFacts = settlementCapabilityWorkFacts(operation)
  assert.equal(capabilityRequest.stageIdempotencyKey, operation.authorizationId)
  assert.equal(
    Buffer.from(capabilityRequest.artifact, 'base64').toString('base64'),
    capabilityRequest.artifact,
  )
  assert.deepEqual(workFacts, {
    inputCount: artifact.inputs.length,
    manifestCount: artifact.manifest.entries.length,
    artifactByteCount: Buffer.from(capabilityRequest.artifact, 'base64').byteLength,
  })
  assert.throws(
    () =>
      createCtfRangeSettlementCapabilityRequest(preparation, {
        ...operation,
        sourceOperationId: 'foreign-source-operation',
      }),
    /foreign to its persisted order preparation/,
  )
})

test('the admission identity holds the digest of the exact local capability artifact', () => {
  const preparation = persistedPreparation('range-operation-admission')
  const operation = completedOperation(preparation)
  const identity = ctfRangeOrderAdmissionIdentity(preparation, operation)
  assert.deepEqual(identity, {
    rangeOperationId: preparation.operationId,
    conditionId: preparation.conditionId,
    clientOrderId: preparation.request.clientOrderId,
    marketId: preparation.request.marketId,
    artifactDigest: deriveSettlementCapabilityArtifactDigest(
      decodeSettlementCapabilityArtifactBytes(
        Buffer.from(
          createCtfRangeSettlementCapabilityRequest(preparation, operation).artifact,
          'base64',
        ),
      ),
    ),
    authorizationExpiresAtUnixSeconds: preparation.expiry,
  })
  assert.throws(
    () =>
      ctfRangeOrderAdmissionIdentity(preparation, {
        ...operation,
        sourceOperationId: 'foreign-source-operation',
      }),
    /foreign to its persisted order preparation/,
  )
})

test('prepares one exact persisted range source through the shared wallet boundary', async () => {
  const preparation = persistedPreparation('range-operation-source')
  const reservations: Array<{ keysetId: string; count: number }> = []
  const candidate: Proof = {
    id: preparation.offerKeyset.id,
    amount: 16,
    secret: 'source-proof',
    C: MINT_PUBLIC_KEY,
  }
  const seed = new Uint8Array(64).fill(7)
  const operation = await prepareCtfRangeSourceOperation({
    preparation,
    seed,
    counterSource: counterSource(41, reservations),
    candidates: [candidate],
    wallet: {
      prepareSwapToSend: async (amount, proofs, config, outputs) => ({
        amount: Amount.from(amount),
        fees: Amount.from(1),
        keysetId: config.keysetId,
        inputs: proofs,
        sendOutputs: outputs.send.data,
        keepOutputs: outputs.keep.data,
        unselectedProofs: [],
      }),
      completeSwap: async () => ({ keep: [], send: [] }),
      prepareConditionalSwap: async () => {
        throw new Error('unexpected conditional source')
      },
      completeConditionalSwap: async () => ({}),
    },
  })

  assert.ok(operation)
  assert.equal(operation.kind, 'ctf-range-regular-source')
  assert.equal(operation.operationId, preparation.sourceOperationId)
  assert.equal(operation.inputs[0]?.secret, candidate.secret)
  assert.equal(operation.metadata?.purpose, 'ctf-range-authorization-source')
  assert.ok((operation.outputs.authorization?.length ?? 0) > 0)
  assert.ok((operation.outputs.keep?.length ?? 0) > 0)
  assert.deepEqual(reservations, [
    { keysetId: preparation.offerKeyset.id, count: operation.outputs.keep!.length },
  ])
  assert.deepEqual(
    validateCtfRangeSourceCompletionOperation(operation, {
      seed,
      keyset: preparation.offerKeyset,
    }).operation,
    operation,
  )
  const keepProofs = operation.outputs.keep!.map((value) => {
    const output = deserializeDurableCustodyOutput(value)
    return {
      id: output.blindedMessage.id,
      amount: output.blindedMessage.amount,
      secret: new TextDecoder().decode(output.secret),
      C: MINT_PUBLIC_KEY,
    }
  })
  const locators = ctfRangeSourceKeepDerivationLocators(operation, keepProofs)
  assert.deepEqual(
    locators,
    keepProofs.map((_, index) => ({
      schemaVersion: 1,
      kind: 'nut13',
      keysetId: preparation.offerKeyset.id,
      counter: 41 + index,
    })),
  )
  assert.deepEqual(
    ctfRangeSourceKeepDerivationLocators(operation, [...keepProofs].reverse()),
    [...locators].reverse(),
  )
  assert.equal(reservations.length, 1)
  const keepPlan = operation.metadata?.keepPlan as { counterStart: number }
  assert.throws(
    () =>
      validateCtfRangeSourceCompletionOperation(
        {
          ...operation,
          metadata: {
            ...operation.metadata,
            keepPlan: { ...keepPlan, counterStart: keepPlan.counterStart + 1 },
          },
        },
        { seed, keyset: preparation.offerKeyset },
      ),
    /does not match deterministic derivation/,
  )
  assert.throws(
    () =>
      validateCtfRangeSourceCompletionOperation({
        ...operation,
        metadata: { ...operation.metadata, keysetId: '' },
      }),
    /keysetId is invalid/,
  )
  const output = operation.outputs.authorization![0]!
  assert.throws(
    () =>
      validateCtfRangeSourceCompletionOperation({
        ...operation,
        outputs: {
          ...operation.outputs,
          authorization: [
            {
              ...output,
              blindedMessage: { ...output.blindedMessage, B_: MINT_PUBLIC_KEY },
            },
          ],
        },
      }),
    /does not match its exact private material/,
  )
})

test('reserves conditional range change once and persists an exact keep plan', async () => {
  const preparation = persistedPreparation('range-operation-conditional-source', 'Sell')
  const reservations: Array<{ keysetId: string; count: number }> = []
  const operation = await prepareCtfRangeSourceOperation({
    preparation,
    seed: new Uint8Array(64).fill(7),
    counterSource: counterSource(9, reservations),
    candidates: [
      {
        id: preparation.offerKeyset.id,
        amount: 20_000,
        secret: 'conditional-source-proof',
        C: MINT_PUBLIC_KEY,
      },
    ],
    wallet: {
      prepareSwapToSend: async () => {
        throw new Error('unexpected regular source')
      },
      completeSwap: async () => ({ keep: [], send: [] }),
      prepareConditionalSwap: async ({ keysetId, inputs, outputs }) => ({
        keysetId,
        inputs,
        outputDataByLabel: Object.fromEntries(
          outputs.map((output) => [output.label, output.kind === 'custom' ? output.data : []]),
        ),
      }),
      completeConditionalSwap: async () => ({}),
    },
  })

  assert.ok(operation)
  assert.equal(operation.kind, 'ctf-range-conditional-source')
  assert.ok((operation.outputs.keep?.length ?? 0) > 0)
  assert.deepEqual(reservations, [
    { keysetId: preparation.offerKeyset.id, count: operation.outputs.keep!.length },
  ])
  assert.equal((operation.metadata?.keepPlan as { counterStart: number }).counterStart, 9)
})

test('does not reserve a counter range for zero source change', async () => {
  const preparation = persistedPreparation('range-operation-zero-change')
  const reservations: Array<{ keysetId: string; count: number }> = []
  const operation = await prepareCtfRangeSourceOperation({
    preparation,
    seed: new Uint8Array(64).fill(7),
    counterSource: counterSource(0, reservations),
    candidates: [
      { id: preparation.offerKeyset.id, amount: 4, secret: 'source-proof', C: MINT_PUBLIC_KEY },
    ],
    wallet: {
      prepareSwapToSend: async (amount, proofs, config, outputs) => ({
        amount: Amount.from(amount),
        fees: Amount.from(1),
        keysetId: config.keysetId,
        inputs: proofs,
        sendOutputs: outputs.send.data,
        keepOutputs: outputs.keep.data,
        unselectedProofs: [],
      }),
      completeSwap: async () => ({ keep: [], send: [] }),
      prepareConditionalSwap: async () => {
        throw new Error('unexpected conditional source')
      },
      completeConditionalSwap: async () => ({}),
    },
  })

  assert.ok(operation)
  assert.deepEqual(reservations, [])
  assert.deepEqual(operation.outputs.keep, [])
  assert.equal(operation.metadata?.keepPlan, null)
})

test('prepares one exact collateral conversion with locked offer and ordinary complement', async (t) => {
  const preparation = persistedPreparation('range-operation-collateral', 'Sell')
  const authorization = prepareCtfRangeOrderAuthorization({
    seed: new Uint8Array(64).fill(7),
    ...withoutPersistedRequest(preparation),
  }).authorizationOutputs
  const collateral: Proof = {
    id: preparation.receiveKeyset.id,
    amount: 20_000,
    secret: 'collateral-source-proof',
    C: MINT_PUBLIC_KEY,
  }
  const plan = planCtfRangeCapabilitySource({
    side: 'Sell',
    authorizationAmounts: authorization.map(({ blindedMessage }) =>
      blindedMessage.amount.toString(),
    ),
    offeredKeyset: preparation.offerKeyset,
    collateralKeyset: preparation.receiveKeyset,
    complementKeyset: preparation.complementKeyset,
    offeredCandidates: [],
    collateralCandidates: [collateral],
    maxInputs: preparation.maxInputs,
    maxOutputs: 256,
  })
  assert.equal(plan.kind, 'collateral-ctf-convert')
  if (plan.kind !== 'collateral-ctf-convert') return

  const reservations: Array<{ keysetId: string; count: number }> = []
  const operation = await prepareCtfRangeCollateralSourceOperation({
    preparation,
    seed: new Uint8Array(64).fill(7),
    counterSource: counterSource(11, reservations),
    plan,
  })
  assert.equal(operation.kind, 'ctf-range-collateral-convert')
  assert.equal(operation.inputs[0]?.secret, collateral.secret)
  assert.ok((operation.outputs.authorization?.length ?? 0) > 0)
  assert.ok((operation.outputs.complement?.length ?? 0) > 0)
  assert.deepEqual(reservations, [
    { keysetId: preparation.complementKeyset.id, count: operation.outputs.complement!.length },
    {
      keysetId: preparation.receiveKeyset.id,
      count: operation.outputs['collateral-change']!.length,
    },
  ])
  assert.equal(operation.metadata?.complementPlan === null, false)
  assert.equal(operation.metadata?.collateralChangePlan === null, false)
  assert.deepEqual(validateCtfRangeCollateralSourceOperation(operation, preparation), operation)
  // The order output check covers the complement and the collateral change.
  const complementCount = operation.outputs.complement!.length
  assert.deepEqual(ctfRangeSourceSeedOutputs(operation), [
    ...plannedPlainOutputs(
      new Uint8Array(64).fill(7),
      preparation.complementKeyset.id,
      11,
      complementCount,
    ),
    ...plannedPlainOutputs(
      new Uint8Array(64).fill(7),
      preparation.receiveKeyset.id,
      11 + complementCount,
      operation.outputs['collateral-change']!.length,
    ),
  ])
  let request: CtfConvertRequest | null = null
  const completed = await completeCtfRangeCollateralSourceOperation({
    operation,
    preparation,
    seed: new Uint8Array(64).fill(7),
    transport: {
      postConvert: async (value) => {
        request = value
        return {
          signatures: Object.fromEntries(
            Object.entries(value.outputs).map(([collection, outputs]) => [
              collection,
              outputs.map(signBlindedMessage),
            ]),
          ),
        }
      },
    },
  })
  assert.deepEqual(Object.keys(request!.inputs), ['*'])
  assert.deepEqual(Object.keys(request!.outputs).sort(), [
    '*',
    COMPLEMENT_COLLECTION,
    OUTCOME_COLLECTION,
  ])
  assert.equal(completed.authorization.reduce(sumProofAmount, 0), 1_000)
  assert.equal(completed.complement.reduce(sumProofAmount, 0), 1_000)
  assert.equal(completed.collateralChange.reduce(sumProofAmount, 0), 18_999)
  const encode = t.mock.method(TextEncoder.prototype, 'encode')
  for (const [proofs, keyset] of [
    [completed.complement, preparation.complementKeyset],
    [completed.collateralChange, preparation.receiveKeyset],
  ] as const) {
    requireValidCashuProofs(proofs, () => keyset)
    for (const p of proofs) assert.ok(!encode.mock.calls.some((c) => c.arguments[0] === p.secret))
  }
  encode.mock.restore()
  assert.throws(
    () =>
      validateCtfRangeCollateralSourceOperation(
        {
          ...operation,
          metadata: { ...operation.metadata, complementKeysetId: 'foreign-keyset' },
        },
        preparation,
      ),
    /value authority|preparation is foreign|plan is invalid/,
  )
})

test('persists and replays one exact mixed held-share conversion with separate change groups', async () => {
  const preparation = persistedPreparation('range-operation-mixed-source', 'Sell')
  const seed = new Uint8Array(64).fill(7)
  const authorization = prepareCtfRangeOrderAuthorization({
    seed,
    ...withoutPersistedRequest(preparation),
  }).authorizationOutputs
  const offered: Proof = {
    id: preparation.offerKeyset.id,
    amount: 1_024,
    secret: 'held-share-input',
    C: MINT_PUBLIC_KEY,
  }
  const collateral: Proof = {
    id: preparation.receiveKeyset.id,
    amount: 16,
    secret: 'regular-fee-input',
    C: MINT_PUBLIC_KEY,
  }
  const plan = planCtfRangeCapabilitySource({
    side: 'Sell',
    authorizationAmounts: authorization.map(({ blindedMessage }) =>
      blindedMessage.amount.toString(),
    ),
    offeredKeyset: preparation.offerKeyset,
    collateralKeyset: preparation.receiveKeyset,
    complementKeyset: preparation.complementKeyset,
    offeredCandidates: [offered],
    collateralCandidates: [collateral],
    maxInputs: preparation.maxInputs,
    maxOutputs: 256,
  })
  assert.equal(plan.kind, 'mixed-source-ctf-convert')
  if (plan.kind !== 'mixed-source-ctf-convert') throw new Error('expected mixed source plan')

  const reservations: Array<{ keysetId: string; count: number }> = []
  const operation = await prepareCtfRangeMixedSourceOperation({
    preparation,
    seed,
    counterSource: counterSource(11, reservations),
    plan,
  })
  assert.ok(operation)
  assert.equal(operation.kind, 'ctf-range-conditional-source')
  assert.equal(ctfRangeSourceMode(operation), 'mixed-source-ctf-convert')
  assert.equal(operation.metadata?.endpoint, 'POST /v1/ctf/convert')
  assert.deepEqual(Object.keys(operation.outputs).sort(), [
    'authorization',
    'collateral-change',
    'offered-change',
  ])
  assert.equal(operation.inputs.length, 2)
  assert.equal(operation.inputs[0]?.id, preparation.offerKeyset.id)
  assert.equal(operation.inputs[1]?.id, preparation.receiveKeyset.id)
  assert.equal(operation.metadata?.fees, 1)
  assert.equal(
    operation.outputs.authorization!.reduce(
      (sum, output) => sum + Number(output.blindedMessage.amount),
      0,
    ),
    1_000,
  )
  assert.equal(
    operation.outputs['offered-change']!.reduce(
      (sum, output) => sum + Number(output.blindedMessage.amount),
      0,
    ),
    24,
  )
  assert.equal(
    operation.outputs['collateral-change']!.reduce(
      (sum, output) => sum + Number(output.blindedMessage.amount),
      0,
    ),
    15,
  )
  assert.deepEqual(
    reservations.map(({ keysetId }) => keysetId),
    [preparation.offerKeyset.id, preparation.receiveKeyset.id],
  )
  assert.equal(
    (operation.metadata?.offeredPlan as { keysetId: string }).keysetId,
    preparation.offerKeyset.id,
  )
  assert.equal(
    (operation.metadata?.collateralPlan as { keysetId: string }).keysetId,
    preparation.receiveKeyset.id,
  )
  assert.deepEqual(validateCtfRangeMixedSourceOperation(operation, preparation), operation)
  // The order output check covers both change groups at their own counters.
  const offeredCount = operation.outputs['offered-change']!.length
  const collateralCount = operation.outputs['collateral-change']!.length
  assert.deepEqual(ctfRangeSourceSeedOutputs(operation), [
    ...plannedPlainOutputs(seed, preparation.offerKeyset.id, 11, offeredCount),
    ...plannedPlainOutputs(seed, preparation.receiveKeyset.id, 11 + offeredCount, collateralCount),
  ])

  const requests: CtfConvertRequest[] = []
  const transport = {
    postConvert: async (value: CtfConvertRequest) => {
      requests.push(value)
      return {
        signatures: Object.fromEntries(
          Object.entries(value.outputs).map(([collection, messages]) => [
            collection,
            messages.map(signBlindedMessage),
          ]),
        ),
      }
    },
  }
  const completionInput = {
    operation,
    preparation,
    seed,
    transport,
  }
  const completed = await completeCtfRangeMixedSourceOperation(completionInput)
  const replayed = await completeCtfRangeMixedSourceOperation(completionInput)
  assert.equal(requests.length, 2)
  assert.equal(
    JSON.stringify(requests[0], (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
    JSON.stringify(requests[1], (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  )
  assert.deepEqual(Object.keys(requests[0]!.inputs).sort(), ['*', OUTCOME_COLLECTION])
  assert.deepEqual(Object.keys(requests[0]!.outputs).sort(), ['*', OUTCOME_COLLECTION])
  assert.equal(completed.authorization.reduce(sumProofAmount, 0), 1_000)
  assert.equal(completed.offeredChange.reduce(sumProofAmount, 0), 24)
  assert.equal(completed.collateralChange.reduce(sumProofAmount, 0), 15)
  for (const [first, second] of [
    [completed.authorization, replayed.authorization],
    [completed.offeredChange, replayed.offeredChange],
    [completed.collateralChange, replayed.collateralChange],
  ] as const) {
    assert.deepEqual(
      first.map(({ id, amount, secret, C }) => [id, Number(amount), secret, C]),
      second.map(({ id, amount, secret, C }) => [id, Number(amount), secret, C]),
    )
  }

  await assert.rejects(
    completeCtfRangeMixedSourceOperation({
      ...completionInput,
      transport: {
        postConvert: async (request) => {
          const signatures = Object.fromEntries(
            Object.entries(request.outputs).map(([collection, messages]) => [
              collection,
              messages.map(signBlindedMessage),
            ]),
          )
          const offeredSignatures = signatures[OUTCOME_COLLECTION]!
          return {
            signatures: {
              ...signatures,
              [OUTCOME_COLLECTION]: [
                { ...offeredSignatures[0]!, id: 'foreign-keyset' },
                ...offeredSignatures.slice(1),
              ],
            },
          }
        },
      },
    }),
    /foreign collateral range authorization signature/,
  )

  const locators = ctfRangeMixedSourceChangeDerivationLocators(operation, preparation, {
    offeredChange: completed.offeredChange,
    collateralChange: completed.collateralChange,
  })
  assert.ok(locators.offeredChange.every(({ keysetId }) => keysetId === preparation.offerKeyset.id))
  assert.ok(
    locators.collateralChange.every(({ keysetId }) => keysetId === preparation.receiveKeyset.id),
  )
  assert.equal(locators.offeredChange.length, completed.offeredChange.length)
  assert.equal(locators.collateralChange.length, completed.collateralChange.length)
})

test('rejects malformed mixed-source operation authority before conversion', async () => {
  const preparation = persistedPreparation('range-operation-mixed-source-invalid', 'Sell')
  const seed = new Uint8Array(64).fill(7)
  const authorization = prepareCtfRangeOrderAuthorization({
    seed,
    ...withoutPersistedRequest(preparation),
  }).authorizationOutputs
  const plan = planCtfRangeCapabilitySource({
    side: 'Sell',
    authorizationAmounts: authorization.map(({ blindedMessage }) =>
      blindedMessage.amount.toString(),
    ),
    offeredKeyset: preparation.offerKeyset,
    collateralKeyset: preparation.receiveKeyset,
    complementKeyset: preparation.complementKeyset,
    offeredCandidates: [
      {
        id: preparation.offerKeyset.id,
        amount: 1_024,
        secret: 'held-share-invalid-case',
        C: MINT_PUBLIC_KEY,
      },
    ],
    collateralCandidates: [
      {
        id: preparation.receiveKeyset.id,
        amount: 16,
        secret: 'regular-fee-invalid-case',
        C: MINT_PUBLIC_KEY,
      },
    ],
    maxInputs: preparation.maxInputs,
    maxOutputs: 256,
  })
  if (plan.kind !== 'mixed-source-ctf-convert') throw new Error('expected mixed source plan')
  const preflightReservations: Array<{ keysetId: string; count: number }> = []
  await assert.rejects(
    prepareCtfRangeMixedSourceOperation({
      preparation,
      seed,
      counterSource: counterSource(0, preflightReservations),
      plan: { ...plan, inputFee: plan.inputFee + 1 },
    }),
    /fee or output plan authority/,
  )
  assert.deepEqual(preflightReservations, [])
  const operation = await prepareCtfRangeMixedSourceOperation({
    preparation,
    seed,
    counterSource: counterSource(),
    plan,
  })
  assert.ok(operation)
  const invalidOperations: unknown[] = [
    { ...operation, metadata: { ...operation.metadata, endpoint: 'POST /v1/swap' } },
    { ...operation, metadata: { ...operation.metadata, conditionId: 'cd'.repeat(32) } },
    {
      ...operation,
      inputs: [
        operation.inputs[0]!,
        { ...operation.inputs[1]!, secret: operation.inputs[0]!.secret },
      ],
    },
    { ...operation, metadata: { ...operation.metadata, fees: 0 } },
  ]
  for (const invalid of invalidOperations) {
    assert.throws(
      () => validateCtfRangeMixedSourceOperation(invalid, preparation),
      /invalid|authority|foreign|duplicated|exact output plan/i,
    )
  }
})

test('rejects wallet substitution of exact range authorization outputs', async () => {
  const preparation = persistedPreparation('range-operation-substitution')
  await assert.rejects(
    prepareCtfRangeSourceOperation({
      preparation,
      seed: new Uint8Array(64).fill(7),
      counterSource: counterSource(),
      candidates: [
        { id: preparation.offerKeyset.id, amount: 4, secret: 'source-proof', C: MINT_PUBLIC_KEY },
      ],
      wallet: {
        prepareSwapToSend: async (amount, proofs, config) => ({
          amount: Amount.from(amount),
          fees: Amount.from(1),
          keysetId: config.keysetId,
          inputs: proofs,
          sendOutputs: [],
          keepOutputs: [],
          unselectedProofs: [],
        }),
        completeSwap: async () => ({ keep: [], send: [] }),
        prepareConditionalSwap: async () => {
          throw new Error('unexpected conditional source')
        },
        completeConditionalSwap: async () => ({}),
      },
    }),
    /changed exact authorization outputs/,
  )
})

/** The NUT-13 outputs of counters [start, start + count), as a seed scan derives them. */
function plannedPlainOutputs(seed: Uint8Array, keysetId: string, start: number, count: number) {
  return Array.from({ length: count }, (_, index) => ({
    keysetId,
    counter: start + index,
    B_: OutputData.createSingleDeterministicData(1, seed, start + index, keysetId).blindedMessage
      .B_,
  }))
}

function counterSource(
  start = 0,
  calls: Array<{ keysetId: string; count: number }> = [],
): CounterSource {
  let next = start
  return {
    reserve: async (keysetId, count) => {
      calls.push({ keysetId, count })
      const reservation = { start: next, count }
      next += count
      return reservation
    },
    advanceToAtLeast: async (_keysetId, minNext) => {
      next = Math.max(next, minNext)
    },
  }
}

function preparationInput() {
  return {
    seed: new Uint8Array(64).fill(7),
    operationId: 'range-operation-1',
    sourceOperationId: 'source-operation-1',
    authorizationId: 'authorization-1',
    mintUrl: MINT_URL,
    conditionId: CONDITION_ID,
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    side: 'Buy' as const,
    priceNumerator: 2,
    amountSubunits: 1_000,
    minimumFillAmountSubunits: 1_000,
    divisibility: 1_000,
    offerKeyset: regularKeyset(),
    receiveKeyset: outcomeKeyset(),
    expiryObservation: expiryObservation(),
    expiry: 100,
    maxPoolEntries: 128,
    maxInputs: 64,
  }
}

function regularKeyset() {
  return {
    canonicalMintUrl: MINT_URL,
    id: REGULAR_KEYSET_ID,
    unit: 'msat' as const,
    active: true as const,
    keys: KEYS,
    inputFeePpk: INPUT_FEE_PPK,
    finalExpiry: FINAL_EXPIRY,
  }
}

function outcomeKeyset() {
  return {
    canonicalMintUrl: MINT_URL,
    id: OUTCOME_KEYSET_ID,
    unit: 'msat' as const,
    active: true as const,
    keys: KEYS,
    inputFeePpk: INPUT_FEE_PPK,
    finalExpiry: FINAL_EXPIRY,
    registeredAt: 10,
  }
}

function expiryObservation() {
  return {
    canonicalMintUrl: MINT_URL,
    freshness: 'fresh' as const,
    observedAt: 10,
    maxExpirySeconds: 100,
    conditionKeysetIds: [OUTCOME_KEYSET_ID],
    conditionalKeysets: [
      {
        keysetId: OUTCOME_KEYSET_ID,
        conditionId: CONDITION_ID,
        unit: 'msat',
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: FINAL_EXPIRY,
        outcomeCollection: OUTCOME_COLLECTION,
        outcomeCollectionId: OUTCOME_COLLECTION_ID,
        registeredAt: 10,
        keys: KEYS,
      },
    ],
  }
}

function keysetLookup() {
  return {
    canonicalMintUrl: MINT_URL,
    freshness: 'fresh' as const,
    regularKeysets: [
      {
        keysetId: REGULAR_KEYSET_ID,
        unit: 'msat',
        active: true,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: FINAL_EXPIRY,
      },
    ],
    conditionalKeysets: [
      {
        keysetId: OUTCOME_KEYSET_ID,
        unit: 'msat',
        active: true,
        conditionId: CONDITION_ID,
        outcomeCollection: OUTCOME_COLLECTION,
        outcomeCollectionId: OUTCOME_COLLECTION_ID,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: FINAL_EXPIRY,
      },
    ],
  }
}

function rangeOrderRequest(): CtfRangeOrderRequest {
  return {
    clientOrderId: 'client-order-1',
    marketId: `${CONDITION_ID}-YES`,
    conditionId: CONDITION_ID,
    outcomeId: 'yes-id',
    tokenSide: 'Outcome',
    side: 'Buy',
    price: 2,
    maxQuotePaymentSubunits: 2,
    minQuotePaymentSubunits: null,
    amountSubunits: 1_000,
    minimumFillAmountSubunits: 1_000,
    baseAsset: 'sat',
    collateralUnit: 'msat',
    divisibility: 1_000,
    timeInForce: 'FOK',
    expiresAt: null,
    mintUrl: MINT_URL,
  }
}

function reviewedMintFacts() {
  const observation = {
    ...expiryObservation(),
    maxExpirySeconds: REVIEWED_FINAL_EXPIRY,
    conditionKeysetIds: [REVIEWED_OUTCOME_KEYSET_ID, REVIEWED_COMPLEMENT_KEYSET_ID],
    conditionalKeysets: [
      ...expiryObservation().conditionalKeysets.map((keyset) => ({
        ...keyset,
        keysetId: REVIEWED_OUTCOME_KEYSET_ID,
        finalExpiry: REVIEWED_FINAL_EXPIRY,
      })),
      {
        ...expiryObservation().conditionalKeysets[0]!,
        keysetId: REVIEWED_COMPLEMENT_KEYSET_ID,
        finalExpiry: REVIEWED_FINAL_EXPIRY,
        outcomeCollection: COMPLEMENT_COLLECTION,
        outcomeCollectionId: COMPLEMENT_COLLECTION_ID,
      },
    ],
  }
  return {
    registration: {
      normalizedMint: MINT_URL,
      conditionId: CONDITION_ID,
      canonicalParentCollectionId: null,
      unit: 'msat' as const,
      eventId: 'test-event',
      outcomes: ['YES', 'NO'],
      threshold: 1,
      oracles: [],
    },
    regular: [
      {
        ...regularKeyset(),
        id: REVIEWED_REGULAR_KEYSET_ID,
        finalExpiry: REVIEWED_FINAL_EXPIRY,
      },
    ],
    conditional: [
      {
        ...outcomeKeyset(),
        id: REVIEWED_OUTCOME_KEYSET_ID,
        finalExpiry: REVIEWED_FINAL_EXPIRY,
        conditionId: CONDITION_ID,
        outcomeCollection: OUTCOME_COLLECTION,
        outcomeCollectionId: OUTCOME_COLLECTION_ID,
        registeredAt: 10,
      },
      {
        ...outcomeKeyset(),
        id: REVIEWED_COMPLEMENT_KEYSET_ID,
        finalExpiry: REVIEWED_FINAL_EXPIRY,
        conditionId: CONDITION_ID,
        outcomeCollection: COMPLEMENT_COLLECTION,
        outcomeCollectionId: COMPLEMENT_COLLECTION_ID,
        registeredAt: 10,
      },
    ],
    maxInputs: 64,
    maxPoolEntries: 128,
    observation,
  }
}

function sequentialId(...ids: string[]): () => string {
  let index = 0
  return () => ids[index++] ?? 'unexpected-id'
}

function persistedPreparation(
  operationId: string,
  side: 'Buy' | 'Sell' = 'Buy',
  authorizationLifetimeSeconds?: number,
) {
  return buildPersistedCtfRangeOrderPreparation({
    request: {
      ...rangeOrderRequest(),
      side,
      maxQuotePaymentSubunits: side === 'Buy' ? 2 : null,
      minQuotePaymentSubunits: side === 'Sell' ? 2 : null,
    },
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    mintFacts: reviewedMintFacts(),
    market: {
      outcomes: [
        { id: 'yes-id', label: 'YES' },
        { id: 'no-id', label: 'NO' },
      ],
    },
    nowUnixSeconds: 20,
    randomId: sequentialId(operationId, `${operationId}:authorization`),
    authorizationLifetimeSeconds,
  })
}

test('authorization lifetime cap only shortens the mint-derived expiry', () => {
  const baseline = persistedPreparation('lifetime-cap')
  assert.equal(baseline.expiry, 700)
  assert.equal(persistedPreparation('lifetime-cap', 'Buy', 60).expiry, 80)
  assert.equal(persistedPreparation('lifetime-cap', 'Buy', 680).expiry, 700)
  assert.ok(
    Buffer.from(
      encodePersistedCtfRangeOrderPreparation(persistedPreparation('lifetime-cap', 'Buy', 1_000)),
    ).equals(Buffer.from(encodePersistedCtfRangeOrderPreparation(baseline))),
    'a larger lifetime cap changed the default preparation bytes',
  )
})

test('authorization lifetime cap rejects invalid values and addition overflow', () => {
  for (const lifetime of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(
      () => persistedPreparation('invalid-lifetime', 'Buy', lifetime),
      /authorization lifetime/,
    )
  }
})

function withoutPersistedRequest(preparation: ReturnType<typeof persistedPreparation>) {
  const { version: _, request: _request, complementKeyset: _complement, ...input } = preparation
  return input
}

function preparationRecord(
  persisted: ReturnType<typeof buildPersistedCtfRangeOrderPreparation>,
  preparationBytes: Uint8Array,
): CtfRangeOrderPreparationRecord {
  return {
    scopeId: `custody:wallet:${'11'.repeat(32)}`,
    rangeOperationId: persisted.operationId,
    sourceOperationId: persisted.sourceOperationId,
    authorizationId: persisted.authorizationId,
    clientOrderId: persisted.request.clientOrderId,
    orderRouteId: persisted.request.marketId,
    normalizedMint: persisted.mintUrl,
    conditionId: persisted.conditionId,
    unit: 'msat',
    tokenSide: persisted.request.tokenSide,
    side: persisted.side,
    priceSubunits: persisted.priceNumerator,
    amountSubunits: persisted.amountSubunits,
    minimumFillAmountSubunits: persisted.request.minimumFillAmountSubunits,
    divisibility: persisted.divisibility,
    authorizationExpiresAtUnixSeconds: persisted.expiry,
    preparationBytes,
    feeConsentBytes: null,
    createdAtMs: 1,
    lifecycleState: 'prepared',
    revision: 0,
    capability: null,
    updatedAtMs: 1,
  }
}

function completedOperation(persisted?: ReturnType<typeof buildPersistedCtfRangeOrderPreparation>) {
  const prepared = prepareCtfRangeOrderAuthorization(
    persisted === undefined
      ? preparationInput()
      : {
          seed: new Uint8Array(64).fill(7),
          operationId: persisted.operationId,
          sourceOperationId: persisted.sourceOperationId,
          authorizationId: persisted.authorizationId,
          mintUrl: persisted.mintUrl,
          conditionId: persisted.conditionId,
          coordinatorPublicKey: persisted.coordinatorPublicKey,
          side: persisted.side,
          priceNumerator: persisted.priceNumerator,
          amountSubunits: persisted.amountSubunits,
          divisibility: persisted.divisibility,
          offerKeyset: persisted.offerKeyset,
          receiveKeyset: persisted.receiveKeyset,
          expiryObservation: persisted.expiryObservation,
          expiry: persisted.expiry,
          maxPoolEntries: persisted.maxPoolEntries,
          maxInputs: persisted.maxInputs,
        },
  )
  return completeCtfRangeOrderAuthorization({
    preparation: prepared,
    inputs: prepared.authorizationOutputs.map(signOutput),
    keysetLookup:
      persisted === undefined ? keysetLookup() : ctfRangeOrderPreparationKeysetLookup(persisted),
    expiryObservation: persisted === undefined ? expiryObservation() : persisted.expiryObservation,
    allowInsecureLoopbackHttp: false,
  })
}

function signOutput(output: OutputData): Proof {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.blindedMessage.amount.toString()),
    output.blindedMessage.id,
  )
  const dleq = createDLEQProof(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.blindedMessage.amount.toString()),
  )
  return output.toProof(
    {
      id: signature.id,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id: output.blindedMessage.id, keys: KEYS },
  )
}

function signBlindedMessage(output: SerializedBlindedMessage): SerializedBlindedSignature {
  const signature = createBlindSignature(
    pointFromHex(output.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.amount.toString()),
    output.id,
  )
  const dleq = createDLEQProof(
    pointFromHex(output.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.amount.toString()),
  )
  return {
    id: signature.id,
    amount: Amount.from(output.amount),
    C_: signature.C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  }
}

function sumProofAmount(sum: number, proof: Proof): number {
  return sum + Number(proof.amount)
}

for (const tokenSide of ['Outcome', 'Complement'] as const) {
  for (const side of ['Buy', 'Sell'] as const) {
    test(`nonlexical six-outcome ${tokenSide} ${side} selects exact mint wire keysets`, () => {
      const outcomes = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta']
      const facts = reviewedMintFacts()
      facts.registration.outcomes = outcomes
      const collections = ['Alpha', 'Beta|Gamma|Delta|Epsilon|Zeta']
      facts.conditional = facts.conditional.map((keyset, index) => ({
        ...keyset,
        outcomeCollection: collections[index],
        outcomeCollectionId: deriveRootCtfOutcomeCollectionId({
          conditionId: CONDITION_ID,
          outcomeCollection: collections[index],
        }),
      }))
      facts.observation.conditionalKeysets = facts.observation.conditionalKeysets.map(
        (keyset, index) => ({
          ...keyset,
          outcomeCollection: collections[index],
          outcomeCollectionId: facts.conditional[index].outcomeCollectionId,
        }),
      )
      const prepared = buildPersistedCtfRangeOrderPreparation({
        request: {
          ...rangeOrderRequest(),
          marketId: `${CONDITION_ID}-Alpha`,
          outcomeId: 'Alpha',
          tokenSide,
          side,
          maxQuotePaymentSubunits: side === 'Buy' ? 2 : null,
          minQuotePaymentSubunits: side === 'Sell' ? 2 : null,
        },
        coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
        mintFacts: facts,
        // The display is deliberately sorted differently. It supplies labels, not wire order.
        market: { outcomes: [...outcomes].sort().map((label) => ({ id: label, label })) },
        nowUnixSeconds: 20,
        randomId: sequentialId('nonlexical-operation', 'nonlexical-authorization'),
      })
      const selected = tokenSide === 'Outcome' ? facts.conditional[0] : facts.conditional[1]
      const complement = tokenSide === 'Outcome' ? facts.conditional[1] : facts.conditional[0]
      assert.equal((side === 'Buy' ? prepared.receiveKeyset : prepared.offerKeyset).id, selected.id)
      assert.equal(prepared.complementKeyset.id, complement.id)
      assert.equal(prepared.complementKeyset.outcomeCollection, complement.outcomeCollection)
      const bytes = encodePersistedCtfRangeOrderPreparation(prepared)
      assert.deepEqual(
        encodePersistedCtfRangeOrderPreparation(
          decodePersistedCtfRangeOrderPreparationBytes(bytes),
        ),
        bytes,
      )
    })
  }
}

// The provider migration is separate. These tests exercise the complete SDK receipt boundary.
import {
  createCtfRangePreparationIntent,
  createCounterCtfRangePreparation,
  decodeCounterCtfRangePreparation,
  encodeCounterCtfRangePreparation,
  decodeCounterCtfRangePreparationBytes,
  reconstructCtfRangePreparation,
  planCounterCtfRangePreparation,
} from '../src/ctfRangeOrderProtocol.ts'

function counterReceipt(side: 'Buy' | 'Sell' = 'Buy') {
  const preparation = persistedPreparation('old-id', side)
  const { intent } = createCtfRangePreparationIntent({
    scopeId: testCounterScope(new Uint8Array(64).fill(7)),
    request: preparation.request,
    feeConsentBytes: null,
    consolidateProofs: false,
  })
  return createCounterCtfRangePreparation({
    preparation,
    intent,
    seed: new Uint8Array(64).fill(7),
    offerCounterStart: 100,
    receiveCounterStart: 200,
  })
}

test('v3 receipt roundtrip reconstructs exact outputs and per-keyset counter allocation for Buy and Sell', () => {
  for (const side of ['Buy', 'Sell'] as const) {
    const receipt = counterReceipt(side)
    const restored = decodeCounterCtfRangePreparationBytes(
      encodeCounterCtfRangePreparation(receipt),
    )
    const seed = new Uint8Array(64).fill(7)
    const first = reconstructCtfRangePreparation(receipt, seed)
    const retried = reconstructCtfRangePreparation(restored, seed)
    assert.deepEqual(first, retried)
    assert.deepEqual(restored, receipt)
    assert.notEqual(receipt.operationId, 'old-id')
    let receive = 0
    let change = 0
    for (const { entry, outputData } of first.manifest.entries) {
      const counter =
        entry.role === 'receive'
          ? receipt.receiveCounterStart + receive++
          : receipt.offerCounterStart + first.authorizationOutputs.length * 2 + change++
      const expected = OutputData.createSingleDeterministicData(
        entry.amount,
        seed,
        counter,
        entry.id,
      )
      assert.deepEqual(outputData, expected)
    }
    for (const [index, output] of first.authorizationOutputs.entries()) {
      const nonceOutput = OutputData.createSingleDeterministicData(
        output.blindedMessage.amount,
        seed,
        receipt.offerCounterStart + 2 * index,
        receipt.offerKeyset.id,
      )
      const scalarOutput = OutputData.createSingleDeterministicData(
        output.blindedMessage.amount,
        seed,
        receipt.offerCounterStart + 2 * index + 1,
        receipt.offerKeyset.id,
      )
      const secret = JSON.parse(new TextDecoder().decode(output.secret))
      assert.equal(secret[1].nonce, new TextDecoder().decode(nonceOutput.secret))
      assert.equal(output.blindingFactor, scalarOutput.blindingFactor)
    }
    assert.equal(receive, receipt.receiveCounterCount)
    assert.equal(change + first.authorizationOutputs.length * 2, receipt.offerCounterCount)
  }
})

function scorePreviewPreparation(side: 'Buy' | 'Sell', amountSubunits: number, price: number) {
  const quote = (amountSubunits * price) / 1_000
  return buildPersistedCtfRangeOrderPreparation({
    request: {
      ...rangeOrderRequest(),
      side,
      price,
      amountSubunits,
      minimumFillAmountSubunits: amountSubunits,
      maxQuotePaymentSubunits: side === 'Buy' ? quote : null,
      minQuotePaymentSubunits: side === 'Sell' ? quote : null,
    },
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    mintFacts: reviewedMintFacts(),
    market: {
      outcomes: [
        { id: 'yes-id', label: 'YES' },
        { id: 'no-id', label: 'NO' },
      ],
    },
    nowUnixSeconds: 20,
    // The browser preview builds its preparation with random UUIDs.
    randomId: () => crypto.randomUUID(),
  })
}

test('the capability work-facts preview equals the facts of the submitted capability', () => {
  const seed = new Uint8Array(64).fill(7)
  for (const side of ['Buy', 'Sell'] as const) {
    for (const [amountSubunits, price] of [
      [1_000, 2],
      [5_000, 400],
      [100_000, 600],
      [1_000_000, 999],
    ] as const) {
      const preparation = scorePreviewPreparation(side, amountSubunits, price)
      // The submission reserves counters and derives a new identity from the wallet seed.
      const { intent } = createCtfRangePreparationIntent({
        scopeId: testCounterScope(seed),
        request: preparation.request,
        feeConsentBytes: null,
        consolidateProofs: true,
      })
      const receipt = createCounterCtfRangePreparation({
        preparation,
        intent,
        seed,
        offerCounterStart: 1_234_567,
        receiveCounterStart: 89,
      })
      const prepared = reconstructCtfRangePreparation(receipt, seed)
      const submitted = completeCtfRangeOrderAuthorization({
        preparation: prepared,
        inputs: prepared.authorizationOutputs.map(signOutput),
        keysetLookup: ctfRangeOrderPreparationKeysetLookup(receipt),
        expiryObservation: receipt.expiryObservation,
        allowInsecureLoopbackHttp: false,
      })
      const artifact = createPoolSettlementCapabilityArtifact(submitted)
      const expected = {
        inputCount: artifact.inputs.length,
        manifestCount: artifact.manifest.entries.length,
        artifactByteCount: encodeSettlementCapabilityArtifact(artifact).byteLength,
      }

      assert.deepEqual(
        previewCtfRangeSettlementCapabilityWorkFacts(preparation),
        expected,
        `${side} ${amountSubunits} at ${price}`,
      )
    }
  }
})

test('the capability work-facts preview refuses a foreign or malformed preparation', () => {
  const preparation = scorePreviewPreparation('Buy', 1_000, 2)
  assert.throws(() =>
    previewCtfRangeSettlementCapabilityWorkFacts({ ...preparation, amountSubunits: 0 }),
  )
  assert.throws(() =>
    previewCtfRangeSettlementCapabilityWorkFacts({ ...preparation, version: 3 } as never),
  )
})

test('v3 rejects modified intent, ranges, IDs, unknown fields and wrong reconstruction seed', () => {
  const receipt = counterReceipt()
  for (const changed of [
    { preparationIntentDigest: '00'.repeat(32) },
    { offerCounterCount: receipt.offerCounterCount + 1 },
    { receiveCounterCount: receipt.receiveCounterCount + 1 },
    { offerCounterStart: 2147483647 },
    { receiveCounterStart: -1 },
    { extra: true },
    {
      preparationIntent: {
        ...receipt.preparationIntent,
        request: { ...receipt.request, clientOrderId: 'other' },
      },
    },
  ])
    assert.throws(() => decodeCounterCtfRangePreparation({ ...receipt, ...changed }))
  assert.throws(() =>
    reconstructCtfRangePreparation(
      { ...receipt, authorizationId: 'foreign-id' },
      new Uint8Array(64).fill(7),
    ),
  )
  assert.throws(() => reconstructCtfRangePreparation(receipt, new Uint8Array(64).fill(8)))
})

test('v3 product counter bound permits exactly the last range and rejects overflow', () => {
  const preparation = persistedPreparation('old-id')
  const counts = planCounterCtfRangePreparation(preparation)
  const { intent } = createCtfRangePreparationIntent({
    scopeId: testCounterScope(new Uint8Array(64)),
    request: preparation.request,
    feeConsentBytes: null,
    consolidateProofs: false,
  })
  const input = {
    preparation,
    intent,
    seed: new Uint8Array(64),
    offerCounterStart: 2147483648 - counts.offerCount,
    receiveCounterStart: 2147483648 - counts.receiveCount,
  }
  const receipt = createCounterCtfRangePreparation(input)
  assert.doesNotThrow(() => reconstructCtfRangePreparation(receipt, input.seed))
  assert.throws(() =>
    createCounterCtfRangePreparation({ ...input, offerCounterStart: input.offerCounterStart + 1 }),
  )
  assert.throws(() =>
    createCounterCtfRangePreparation({
      ...input,
      receiveCounterStart: input.receiveCounterStart + 1,
    }),
  )
})

test('v2 reconstruction preserves historical operation-scoped outputs', () => {
  const old = persistedPreparation('legacy-id')
  const seed = new Uint8Array(64).fill(7)
  assert.deepEqual(
    reconstructCtfRangePreparation(old, seed),
    prepareCtfRangeOrderAuthorization({ ...old, seed }),
  )
  assert.throws(() => reconstructCtfRangePreparation({ ...old, version: 4 }, seed))
})

test('intent digest is canonical, binds caller policy and excludes selected authority', () => {
  const request = rangeOrderRequest()
  const input = {
    scopeId: testCounterScope(new Uint8Array(64)),
    request,
    feeConsentBytes: null,
    consolidateProofs: false,
  }
  const baseline = createCtfRangePreparationIntent(input)
  const reordered = Object.fromEntries(
    Object.entries(request).reverse(),
  ) as unknown as CtfRangeOrderRequest
  assert.deepEqual(createCtfRangePreparationIntent({ ...input, request: reordered }), baseline)
  for (const change of [
    { scopeId: testCounterScope(new Uint8Array(64).fill(9)) },
    { consolidateProofs: true },
    { request: { ...request, clientOrderId: 'other-order' } },
  ]) {
    assert.notEqual(
      createCtfRangePreparationIntent({ ...input, ...change }).digest,
      baseline.digest,
    )
  }
  assert.throws(() =>
    createCtfRangePreparationIntent({ ...input, feeConsentBytes: new TextEncoder().encode('{}') }),
  )
  const asset = { kind: 'regular' as const, unit: 'msat' as const }
  const fees = {
    settlementInputFeeSubunits: '1',
    sourcePreparationFeeSubunits: '0',
    consolidationFeeSubunits: '0',
    settlementAsset: asset,
    sourcePreparationAsset: asset,
    consolidationAsset: asset,
    sourceMode: 'wallet-send' as const,
  }
  const consent = encodeCtfRangeOrderFeeConsentArtifact(fees)
  assert.notEqual(
    createCtfRangePreparationIntent({ ...input, feeConsentBytes: consent }).digest,
    baseline.digest,
  )
  assert.notEqual(
    createCtfRangePreparationIntent({
      ...input,
      feeConsentBytes: encodeCtfRangeOrderFeeConsentArtifact({
        ...fees,
        settlementInputFeeSubunits: '2',
      }),
    }).digest,
    createCtfRangePreparationIntent({ ...input, feeConsentBytes: consent }).digest,
  )
  assert.throws(() => createCtfRangePreparationIntent({ ...input, scopeId: '' }))
})

function testCounterScope(seed: Uint8Array): string {
  return deriveDurableCustodyScopeId({
    scopeKind: 'wallet',
    walletId: deriveDurableCustodyWalletId(seed),
  })
}

test('preparation intent matches independent Python canonical JSON and SHA256 vector', () => {
  assert.equal(
    createCtfRangePreparationIntent({
      scopeId: 'custody:wallet:' + 'ab'.repeat(32),
      request: rangeOrderRequest(),
      feeConsentBytes: null,
      consolidateProofs: false,
    }).digest,
    '5e33c8436d525018de354f9c9c01a02effa9f76b5eff30efa5a187f45df81d9d',
  )
})

// A one-share Sell authorizes 1,000 msat in 6 outputs: 512 + 256 + 128 + 64 + 32 + 8. Each input
// costs 100 ppk, and one request spends at most 64 inputs.
test('derives the consolidation fee and the final source fee from one plan', () => {
  const preparation = persistedPreparation('one-plan-sell', 'Sell')
  // 90 proofs of 12 msat need 85 inputs. One round spends 64 of them for a 7 msat fee and makes
  // 761 msat in 7 proofs. The source then spends 512 + 128 + 64 + 32 + 16 and 21 proofs of
  // 12 msat: 26 inputs for a 3 msat fee.
  const plan = planCtfRangeSourceConsolidation({
    preparation,
    inventory: [{ amount: '12', count: 90 }],
    maxRounds: 256,
    maxOutputs: 64,
  })

  assert.equal(plan.kind, 'ready')
  if (plan.kind !== 'ready') return
  assert.equal(plan.consolidationRounds.length, 1)
  assert.equal(plan.consolidationFee, '7')
  assert.equal(plan.sourceFee, '3')
  // The source bind plans from the proofs that the round leaves. Its fee is the planned fee.
  const left = executeConsolidationRounds(
    Array.from({ length: 90 }, (_, index) => offeredProof(preparation, 12, `held-${index}`)),
    plan.consolidationRounds,
    preparation,
  )
  const source = planCtfRangeCapabilitySource({
    side: 'Sell',
    authorizationAmounts: planPersistedCtfRangeOrderAuthorization(preparation).authorizationAmounts,
    offeredKeyset: preparation.offerKeyset,
    collateralKeyset: preparation.receiveKeyset,
    complementKeyset: preparation.complementKeyset,
    offeredCandidates: left,
    collateralCandidates: [],
    maxInputs: preparation.maxInputs,
    maxOutputs: 64,
  })
  assert.equal(source.kind, 'same-keyset-swap')
  if (source.kind !== 'same-keyset-swap') return
  assert.equal(String(source.inputFee), plan.sourceFee)
  assert.equal(source.inputs.length, 26)
})

test('refuses a plan that the mint output limit stops before its first round', () => {
  const preparation = persistedPreparation('one-plan-output-limit', 'Sell')
  // 113 proofs of 9 msat. One round spends 64 of them and makes 569 msat in 5 outputs. The
  // source then spends 53 inputs (1,009 msat, fee 6) and keeps 3 msat in 2 outputs, so it needs
  // 6 + 2 = 8 outputs.
  const plan = (maxOutputs: number) =>
    planCtfRangeSourceConsolidation({
      preparation,
      inventory: [{ amount: '9', count: 113 }],
      maxRounds: 256,
      maxOutputs,
    })

  const ready = plan(8)
  assert.equal(ready.kind, 'ready')
  assert.equal(ready.consolidationRounds[0]?.outputs.length, 5)
  // The round fits 7 outputs, but the final source does not.
  assert.deepEqual(plan(7), {
    kind: 'output-limit',
    consolidationRounds: ready.consolidationRounds,
  })
  // A round that needs more outputs than one request holds is refused as well.
  assert.equal(plan(4).kind, 'output-limit')
})

function offeredProof(
  preparation: ReturnType<typeof persistedPreparation>,
  amount: number,
  secret: string,
): Proof {
  return { id: preparation.offerKeyset.id, amount: Amount.from(amount), secret, C: `C-${secret}` }
}

/** Spend the round inputs by amount and add proofs for the round outputs. */
function executeConsolidationRounds(
  proofs: readonly Proof[],
  rounds: readonly { readonly inputs: readonly string[]; readonly outputs: readonly string[] }[],
  preparation: ReturnType<typeof persistedPreparation>,
): Proof[] {
  let held = [...proofs]
  rounds.forEach((round, roundIndex) => {
    for (const amount of round.inputs) {
      const index = held.findIndex((proof) => String(proof.amount) === amount)
      assert.notEqual(index, -1, `round ${roundIndex} input ${amount} is not held`)
      held = [...held.slice(0, index), ...held.slice(index + 1)]
    }
    held.push(
      ...round.outputs.map((amount, index) =>
        offeredProof(preparation, Number(amount), `round-${roundIndex}-${index}`),
      ),
    )
  })
  return held
}
