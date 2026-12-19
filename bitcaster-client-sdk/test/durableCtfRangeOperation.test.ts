import { signedOwnerRangeFixture } from './support/signedOwnerRangeFixture.ts'
import { mintDenominationKeys, mintDenominationPrivateKey } from './support/mintDenominationKeys.ts'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { secp256k1, schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  Amount,
  computePayToUnlockRefundDigest,
  OutputData,
  createBlindSignature,
  createCtfAuthorizationOutputs,
  createDLEQProof,
  createCtfRangeManifest,
  createCtfSelectionBitmap,
  deriveConditionalKeysetId,
  deriveCtfRangeRefundKey,
  deriveKeysetId,
  hashToCurve,
  pointFromHex,
  type Proof,
} from '@cashu/cashu-ts'
import {
  assertDurableCtfRangeCustodyAuthority,
  buildDurableCtfRangeRecoveryQuery,
  classifyDurableCtfRangeVerifiedResultArtifact,
  classifyDurableCtfRangeRecovery,
  createDeterministicDurableCtfRangeRefundOutputs,
  createDeterministicDurableCtfRangeRefundOutputsWithLocators,
  createDurableCtfRangeOperation,
  createDurableCtfRangeCustodyBinding,
  createDurableCtfRangeRefundOperation,
  prepareDurableSeedDerivedCtfRangeRefund,
  assertDurableCtfRangeRefundRequestWitness,
  createDurableCtfRangeResultEnvelope,
  decodeDurableCtfRangeOperation,
  decodeDurableCtfRangeResultEnvelopeBytes,
  DURABLE_CTF_RANGE_RESULT_BYTES_MAX,
  deriveDurableCtfRangeFeeBounds,
  deriveDurableCtfRangeSettledFaceAmount,
  deriveDurableCtfRangeRefundOperationId,
  deriveDurableCtfRangeRefundRequestFingerprint,
  deriveRootCtfOutcomeCollectionId,
  prepareDurableCtfRangeRecoveredResult,
  prepareDurableCtfRangeVerifiedResult,
  recoverDurableCtfRangeResult,
  recoverDurableCtfRangeVerifiedResultArtifact,
  requireDurableCtfRangeOperationFromCustody,
  toDurableCtfRangeProofOperationInput,
  stageDurableCtfRangeVerifiedResult,
  type DurableCtfRangeExpiryObservation,
  type DurableCtfRangeOperation,
  type DurableCtfRangeAllManifestRecovery,
} from '../src/durableCtfRangeOperation.ts'
import {
  decodeDurableWalletProofDerivationLocator,
  deriveDurableWalletProofSecret,
} from '../src/durableWalletProofDerivationLocator.ts'
import {
  assertDurableCtfRangeExactBinding,
  assertDurableCtfRangeExactCommittedBinding,
  assertDurableCtfRangeInputsUnspent,
  createDurableCtfRangeStagedResultAuthority,
  mapDurableCtfRangeSuccessorProofs,
  matchDurableCtfRangeExactStagedResult,
} from '../src/durableCtfRangeCustody.ts'
import type { TokenImportKeysetLookup } from '../src/tokenImportValidation.ts'
import { bindDurableCustodyProofOperation } from '../src/durableCustodyProofOperationRecord.ts'
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
  resolveDurableCustodyProofOperationFacts,
  type DurableCustodyScope,
  type DurableCustodyScopeState,
  type DurableCustodyTransaction,
} from '../src/index.ts'
import {
  createPoolSettlementCapabilityArtifact,
  decodeSettlementCapabilityArtifact,
} from '../src/settlementCapabilityArtifact.ts'
import { FaultInjectingDurableCustodyAdapter } from './support/faultInjectingDurableCustodyAdapter.ts'

const CONDITION_ID = 'ab'.repeat(32)
const OUTCOME_COLLECTION = 'YES'
const SECOND_OUTCOME_COLLECTION = 'NO'
const ROOT_PARENT = '0'.repeat(64)
const MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 1])
const MINT_PUBLIC_KEY = bytesToHex(secp256k1.getPublicKey(MINT_PRIVATE_KEY, true))
const KEYS = mintDenominationKeys(MINT_PRIVATE_KEY, ['1', '2', '4'])
const ROTATED_MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 2])
const ROTATED_KEYS = mintDenominationKeys(ROTATED_MINT_PRIVATE_KEY, ['1', '2', '4'])
const INPUT_FEE_PPK = 100
const FINAL_EXPIRY = 200
const COORDINATOR_PUBLIC_KEY = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'
const OTHER_COORDINATOR_PUBLIC_KEY =
  'e493dbf1c10d80f3581e4904930b1404cc6c13900ee0758474fa94abe8c4cd13'
const OUTCOME_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: OUTCOME_COLLECTION,
})
const SECOND_OUTCOME_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: 'NO',
})
const OFFER_KEYSET = deriveKeysetId(KEYS, {
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  expiry: FINAL_EXPIRY,
  versionByte: 1,
})
const ROTATED_OFFER_KEYSET = deriveKeysetId(ROTATED_KEYS, {
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  expiry: FINAL_EXPIRY,
  versionByte: 1,
})
const RECEIVE_KEYSET = deriveConditionalKeysetId({
  keys: KEYS,
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  final_expiry: FINAL_EXPIRY,
  conditionId: CONDITION_ID,
  outcomeCollectionId: OUTCOME_COLLECTION_ID,
})
const SECOND_CONDITIONAL_KEYSET = deriveConditionalKeysetId({
  keys: KEYS,
  unit: 'msat',
  input_fee_ppk: INPUT_FEE_PPK,
  final_expiry: FINAL_EXPIRY,
  conditionId: CONDITION_ID,
  outcomeCollectionId: SECOND_OUTCOME_COLLECTION_ID,
})
const SEED = new Uint8Array(64).fill(7)

function fixture(
  options: {
    inputAmounts?: string[]
    keysetLookup?: TokenImportKeysetLookup
    expiry?: number
    expiryObservation?: DurableCtfRangeExpiryObservation
    proofSigningPrivateKey?: Uint8Array
    offerKeysetId?: string
    expiryContext?: Parameters<typeof createCtfAuthorizationOutputs>[0]['expiryContext']
  } = {},
): DurableCtfRangeOperation {
  const expiry = options.expiry ?? 100
  const offerKeysetId = options.offerKeysetId ?? OFFER_KEYSET
  const manifest = createCtfRangeManifest({
    seed: SEED,
    operationId: 'range-operation-1',
    receiveKeyset: { id: RECEIVE_KEYSET, active: true, keys: KEYS },
    offerKeyset: { id: offerKeysetId, active: true, keys: KEYS },
    maxReceive: '3',
    maxChange: '3',
    maxEntries: 4,
  })
  const refundKey = deriveCtfRangeRefundKey(SEED, 'range-operation-1')
  const authorization = createCtfAuthorizationOutputs({
    seed: SEED,
    operationId: 'range-operation-1',
    offerKeysetId,
    amounts: options.inputAmounts ?? ['4'],
    commitment: manifest.commitment,
    expiry,
    expiryContext: options.expiryContext ?? authorizationExpiryContext(),
    refund: refundKey.publicKey,
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    poolPolicy: { rateN: '1', rateD: '1', minReceive: '1', maxDebit: '4' },
  })
  return createDurableCtfRangeOperation({
    operationId: 'range-operation-1',
    sourceOperationId: 'prepare-operation-1',
    authorizationId: 'authorization-1',
    mintUrl: 'https://mint.example',
    unit: 'msat',
    conditionId: CONDITION_ID,
    parentCollectionId: ROOT_PARENT,
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    offerKeysetId,
    receiveKeysetId: RECEIVE_KEYSET,
    keysetLookup: options.keysetLookup ?? rangeKeysetLookup(),
    expiryObservation: options.expiryObservation ?? conditionExpiryObservation(),
    allowInsecureLoopbackHttp: false,
    expiry,
    policy: { rateN: '1', rateD: '1', minReceive: '1', maxDebit: '4' },
    refundKey,
    inputFeePpkByKeyset: { [offerKeysetId]: INPUT_FEE_PPK },
    inputs: authorization.map((output) =>
      signOutput(output, options.proofSigningPrivateKey ?? MINT_PRIVATE_KEY),
    ),
    manifest,
  })
}

function ambiguousConditionalFixture(): DurableCtfRangeOperation {
  const baseLookup = rangeKeysetLookup()
  const second = conditionExpiryObservationWithSecondKeyset(FINAL_EXPIRY)
  return fixture({
    offerKeysetId: SECOND_CONDITIONAL_KEYSET,
    keysetLookup: {
      ...baseLookup,
      regularKeysets: [],
      conditionalKeysets: [
        ...baseLookup.conditionalKeysets,
        {
          keysetId: SECOND_CONDITIONAL_KEYSET,
          unit: 'msat',
          active: true,
          conditionId: CONDITION_ID,
          outcomeCollection: SECOND_OUTCOME_COLLECTION,
          outcomeCollectionId: SECOND_OUTCOME_COLLECTION_ID,
          inputFeePpk: INPUT_FEE_PPK,
          finalExpiry: FINAL_EXPIRY,
        },
      ],
    },
    expiryObservation: second.observation,
    expiryContext: {
      now: 10,
      maxExpirySeconds: 100,
      condition: {
        condition_id: CONDITION_ID,
        keysets: {
          [OUTCOME_COLLECTION]: RECEIVE_KEYSET,
          [SECOND_OUTCOME_COLLECTION]: SECOND_CONDITIONAL_KEYSET,
        },
      },
      conditionalKeysets: [
        {
          id: RECEIVE_KEYSET,
          condition_id: CONDITION_ID,
          final_expiry: FINAL_EXPIRY,
        },
        {
          id: SECOND_CONDITIONAL_KEYSET,
          condition_id: CONDITION_ID,
          final_expiry: FINAL_EXPIRY,
        },
      ],
    },
  })
}

function authorizationExpiryContext(): Parameters<
  typeof createCtfAuthorizationOutputs
>[0]['expiryContext'] {
  return {
    now: 10,
    maxExpirySeconds: 100,
    condition: { condition_id: CONDITION_ID, keysets: { YES: RECEIVE_KEYSET } },
    conditionalKeysets: [
      { id: RECEIVE_KEYSET, condition_id: CONDITION_ID, final_expiry: FINAL_EXPIRY },
    ],
  }
}

function conditionExpiryObservation(): DurableCtfRangeExpiryObservation {
  return {
    canonicalMintUrl: 'https://mint.example',
    freshness: 'fresh',
    observedAt: 10,
    maxExpirySeconds: 100,
    conditionKeysetIds: [RECEIVE_KEYSET],
    conditionalKeysets: [
      {
        keysetId: RECEIVE_KEYSET,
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

function conditionExpiryObservationWithSecondKeyset(
  actualFinalExpiry: number | null,
  maxExpirySeconds = 100,
  reportedFinalExpiry = actualFinalExpiry,
): {
  keysetId: string
  observation: DurableCtfRangeExpiryObservation
} {
  const base = conditionExpiryObservation()
  const keysetId = deriveConditionalKeysetId({
    keys: KEYS,
    unit: 'msat',
    input_fee_ppk: INPUT_FEE_PPK,
    ...(actualFinalExpiry === null ? {} : { final_expiry: actualFinalExpiry }),
    conditionId: CONDITION_ID,
    outcomeCollectionId: SECOND_OUTCOME_COLLECTION_ID,
  })
  return {
    keysetId,
    observation: {
      ...base,
      maxExpirySeconds,
      conditionKeysetIds: [...base.conditionKeysetIds, keysetId],
      conditionalKeysets: [
        ...base.conditionalKeysets,
        {
          keysetId,
          conditionId: CONDITION_ID,
          unit: 'msat',
          inputFeePpk: INPUT_FEE_PPK,
          ...(reportedFinalExpiry === null ? {} : { finalExpiry: reportedFinalExpiry }),
          outcomeCollection: SECOND_OUTCOME_COLLECTION,
          outcomeCollectionId: SECOND_OUTCOME_COLLECTION_ID,
          registeredAt: 10,
          keys: KEYS,
        },
      ],
    },
  }
}

function rangeKeysetLookup(): TokenImportKeysetLookup {
  return {
    canonicalMintUrl: 'https://mint.example',
    freshness: 'fresh',
    regularKeysets: [
      {
        keysetId: OFFER_KEYSET,
        unit: 'msat',
        active: true,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: FINAL_EXPIRY,
      },
    ],
    conditionalKeysets: [
      {
        keysetId: RECEIVE_KEYSET,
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

function signOutput(output: OutputData, mintPrivateKey = MINT_PRIVATE_KEY): Proof {
  const signingKeys = mintDenominationKeys(mintPrivateKey, Object.keys(KEYS))
  mintPrivateKey = mintDenominationPrivateKey(
    mintPrivateKey,
    output.blindedMessage.amount.toString(),
  )
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    mintPrivateKey,
    output.blindedMessage.id,
  )
  return output.toProof(
    {
      id: signature.id,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: serializeDleq(output.blindedMessage.B_, mintPrivateKey),
    },
    { id: output.blindedMessage.id, keys: signingKeys },
  )
}

function signaturesFor(operation: DurableCtfRangeOperation, selection: string) {
  const selected = new Set(
    operation.manifest.entries
      .filter((_, index) => {
        const bytes = Buffer.from(selection, 'hex')
        return (bytes[index >> 3]! & (1 << (index & 7))) !== 0
      })
      .map(({ B_ }) => B_),
  )
  return operation.manifest.entries
    .filter(({ B_ }) => selected.has(B_))
    .map(({ outputData }) => {
      const output = OutputData.deserialize(outputData)
      const signature = createBlindSignature(
        pointFromHex(output.blindedMessage.B_),
        mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.blindedMessage.amount.toString()),
        output.blindedMessage.id,
      )
      return {
        id: signature.id,
        amount: output.blindedMessage.amount,
        C_: signature.C_.toHex(true),
        dleq: serializeDleq(
          output.blindedMessage.B_,
          mintDenominationPrivateKey(MINT_PRIVATE_KEY, output.blindedMessage.amount.toString()),
        ),
      }
    })
}

function serializeDleq(B_: string, mintPrivateKey = MINT_PRIVATE_KEY) {
  const dleq = createDLEQProof(pointFromHex(B_), mintPrivateKey)
  return { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) }
}

function recoveryFor(
  operation: DurableCtfRangeOperation,
  selection: string,
  reverse = false,
): DurableCtfRangeAllManifestRecovery {
  const restoredOutputs = buildDurableCtfRangeRecoveryQuery(operation, selection).outputs
  const signatures = signaturesFor(operation, selection)
  return {
    queriedOutputs: buildDurableCtfRangeRecoveryQuery(operation, null).outputs,
    restoredOutputs: reverse ? [...restoredOutputs].reverse() : restoredOutputs,
    signatures: reverse ? [...signatures].reverse() : signatures,
    queryCompleted: true,
  }
}

async function factsFor(operation: DurableCtfRangeOperation, requireDleq = true, keys = KEYS) {
  const keysets = mintKeysetsFor(operation, keys)
  return resolveDurableCustodyProofOperationFacts({
    operation: toDurableCtfRangeProofOperationInput(operation),
    resolveMintKeys: async () =>
      new Map(
        [...keysets].map(([id, keyset]) => [
          id,
          {
            id,
            unit: keyset.unit,
            keys: keyset.keys,
            final_expiry: keyset.finalExpiry ?? undefined,
          },
        ]),
      ),
    requireDleq,
  })
}

function mintKeysetsFor(operation: DurableCtfRangeOperation, keys = KEYS) {
  return new Map(
    [operation.keysetAuthority.offer, operation.keysetAuthority.receive].map((authority) => [
      authority.keysetId,
      {
        canonicalMintUrl: operation.mintUrl,
        id: authority.keysetId,
        unit: authority.unit,
        keys,
        inputFeePpk: authority.inputFeePpk,
        finalExpiry: authority.finalExpiry,
      },
    ]),
  )
}

async function recordFor(operation: DurableCtfRangeOperation) {
  return createDurableCtfRangeCustodyBinding({
    scope: walletScope(),
    operation,
    facts: await factsFor(operation),
    mintKeysets: mintKeysetsFor(operation),
    inventoryAccountId: null,
    boundary: {
      method: 'POST',
      path: '/v1/range-authorizations',
      idempotencyKey: operation.authorizationId,
      requestBody: { authorizationId: operation.authorizationId },
    },
  }).record
}

function resolveKeyset(_canonicalMintUrl: string, id: string) {
  return id === OFFER_KEYSET || id === RECEIVE_KEYSET ? { id, keys: KEYS } : undefined
}

function inputY(operation: DurableCtfRangeOperation): string {
  return hashToCurve(new TextEncoder().encode(operation.inputs[0]!.secret)).toHex(true)
}

test('range operation preserves direct proof-operation authority and fee bounds', () => {
  const operation = fixture()
  assert.deepEqual(operation.keysetAuthority, {
    offer: {
      keysetId: OFFER_KEYSET,
      unit: 'msat',
      source: 'regular',
      activity: 'active',
      inputFeePpk: INPUT_FEE_PPK,
      finalExpiry: FINAL_EXPIRY,
      conditionId: null,
      outcomeCollection: null,
      outcomeCollectionId: null,
      denominationPublicKeys: null,
      registeredAt: null,
    },
    receive: {
      keysetId: RECEIVE_KEYSET,
      unit: 'msat',
      source: 'conditional',
      activity: 'active',
      inputFeePpk: INPUT_FEE_PPK,
      finalExpiry: FINAL_EXPIRY,
      conditionId: CONDITION_ID,
      outcomeCollection: OUTCOME_COLLECTION,
      outcomeCollectionId: OUTCOME_COLLECTION_ID,
      denominationPublicKeys: KEYS,
      registeredAt: 10,
    },
  })
  assert.equal(operation.schemaVersion, 3)
  assert.equal(operation.coordinatorPublicKey, COORDINATOR_PUBLIC_KEY)
  assert.equal(decodeDurableCtfRangeOperation(operation).sourceOperationId, 'prepare-operation-1')
  assert.throws(
    () => decodeDurableCtfRangeOperation({ ...operation, schemaVersion: 1 }),
    /schema is unsupported/,
  )
  assert.deepEqual(deriveDurableCtfRangeFeeBounds(operation), {
    weightPpk: 100n,
    minimumFee: 0n,
    maximumFee: 1n,
  })
  assert.deepEqual(
    deriveDurableCtfRangeFeeBounds(
      fixture({
        inputAmounts: Array.from({ length: 11 }, () => '1'),
      }),
    ),
    {
      weightPpk: 1_100n,
      minimumFee: 1n,
      maximumFee: 2n,
    },
  )
  const custody = toDurableCtfRangeProofOperationInput(operation)
  assert.equal(custody.kind, 'ctf-range-authorization')
  assert.equal(
    requireDurableCtfRangeOperationFromCustody(custody).sourceOperationId,
    'prepare-operation-1',
  )
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        inputFeePpkByKeyset: { [OFFER_KEYSET]: 0 },
      }),
    /input fee authority/,
  )
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        inputs: [operation.inputs[0], operation.inputs[0]],
      }),
    /input proof.*uniqueness/,
  )
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        inputs: [{ ...operation.inputs[0]!, dleq: { e: 'e', s: 's', foreign: true } }],
      }),
    /proof DLEQ/,
  )
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        inputs: [{ ...operation.inputs[0]!, witness: { signatures: [] } }],
      }),
    /proof witness/,
  )
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        coordinatorPublicKey: OTHER_COORDINATOR_PUBLIC_KEY,
      }),
    /input authority/,
  )
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        coordinatorPublicKey: '00'.repeat(32),
      }),
    /coordinator public key is invalid/,
  )
})

test('range operation decoding rejects V3 keysets before custody authority exists', async () => {
  const operation = fixture()
  const v3KeysetId = `02${'aa'.repeat(32)}`
  const invalidOperations = [
    { ...operation, offerKeysetId: v3KeysetId },
    { ...operation, inputs: [{ ...operation.inputs[0]!, id: v3KeysetId }] },
    {
      ...operation,
      manifest: {
        ...operation.manifest,
        entries: operation.manifest.entries.map((entry, index) =>
          index === 0 ? { ...entry, id: v3KeysetId } : entry,
        ),
      },
    },
  ]
  for (const invalid of invalidOperations) {
    assert.throws(() => decodeDurableCtfRangeOperation(invalid), /canonical NUT-02 V2 keyset id/)
    assert.throws(
      () => toDurableCtfRangeProofOperationInput(invalid),
      /canonical NUT-02 V2 keyset id/,
    )
  }

  const record = await recordFor(operation)
  const invalidRecords = [
    (() => {
      const invalid = structuredClone(record)
      invalid.operation.verification.inputKeysets[0]!.keysetId = v3KeysetId
      return invalid
    })(),
    (() => {
      const invalid = structuredClone(record)
      invalid.operation.verification.outputKeysets[0]!.keysetId = v3KeysetId
      return invalid
    })(),
    (() => {
      const invalid = structuredClone(record)
      invalid.operation.verification.keysetBindings[0]!.keysetId = v3KeysetId
      return invalid
    })(),
  ]
  for (const invalid of invalidRecords) {
    assert.throws(
      () => assertDurableCtfRangeCustodyAuthority(invalid, operation),
      /canonical NUT-02 V2 keyset id/,
    )
  }
})

test('range custody authority admits repeated input keysets and rejects substitutions', async () => {
  const operation = fixture({ inputAmounts: ['2', '2'] })
  const record = await recordFor(operation)
  assert.equal(
    isDeepStrictEqual(assertDurableCtfRangeCustodyAuthority(record, operation), operation),
    true,
    'validated range authority must preserve the exact operation',
  )

  const substitutions: Array<[typeof record, RegExp]> = [
    [
      {
        ...record,
        operation: {
          ...record.operation,
          custodyContext: {
            ...record.operation.custodyContext,
            normalizedMint: 'https://foreign-mint.example',
          },
        },
      },
      /custody context/,
    ],
    [
      {
        ...record,
        operation: {
          ...record.operation,
          privateMaterial: {
            ...record.operation.privateMaterial,
            publicFingerprint: '0'.repeat(64),
          },
        },
      },
      /private authority/,
    ],
    [
      {
        ...record,
        operation: {
          ...record.operation,
          outputPlan: {
            ...record.operation.outputPlan,
            outputPlanFingerprint: '0'.repeat(64),
          },
        },
      },
      /output/,
    ],
    [
      {
        ...record,
        operation: {
          ...record.operation,
          reservation: {
            ...record.operation.reservation,
            inputs: [...record.operation.reservation.inputs].reverse(),
          },
        },
      },
      /proof-operation link/,
    ],
    [
      {
        ...record,
        operation: {
          ...record.operation,
          verification: {
            ...record.operation.verification,
            inputKeysets: [],
          },
        },
      },
      /input keyset authority/,
    ],
    [
      {
        ...record,
        operation: {
          ...record.operation,
          verification: {
            ...record.operation.verification,
            keysetBindings: record.operation.verification.keysetBindings.slice(1),
          },
        },
      },
      /keyset binding authority/,
    ],
  ]
  for (const [substituted, expected] of substitutions) {
    assert.throws(() => assertDurableCtfRangeCustodyAuthority(substituted, operation), expected)
  }
})

test('shared range custody binding and NUT-07 helpers preserve exact authority', async () => {
  const { operation, binding } = await sharedRangeBinding()
  const exactOperation = assertDurableCtfRangeExactBinding(binding)
  assertDurableCtfRangeExactCommittedBinding(binding.record, binding.record, exactOperation)
  const substitutedBinding = structuredClone(binding.record)
  substitutedBinding.operation.exactRequest.idempotencyKey = 'foreign-idempotency-key'
  assert.throws(
    () =>
      assertDurableCtfRangeExactCommittedBinding(
        substitutedBinding,
        binding.record,
        exactOperation,
      ),
    /immutable authority is not exact/,
  )
  assertDurableCtfRangeInputsUnspent([{ Y: inputY(operation), state: 'UNSPENT', witness: null }])
  assert.throws(
    () =>
      assertDurableCtfRangeInputsUnspent([
        { Y: inputY(operation), state: 'PENDING', witness: null },
      ]),
    /not UNSPENT/,
  )
})

test('shared range custody mapping is exact and rejects over-bound results before mapping', async () => {
  const { operation, prepared, staged, preparation, seed } = await stagedSharedRangeResult()
  assert.equal(
    deriveDurableCtfRangeSettledFaceAmount(operation, prepared.result),
    prepared.result.receive.reduce((total, proof) => total + Number(proof.amount), 0),
  )
  assert.equal(
    matchDurableCtfRangeExactStagedResult(staged, prepared.authority)?.fingerprint,
    prepared.resultFingerprint,
  )
  const successors = mapDurableCtfRangeSuccessorProofs(
    { record: staged, operation, result: prepared.result, preparation, seed },
    (proof) => proof,
  )
  assert.deepEqual(
    successors.map(({ material }) => material.proofId),
    prepared.selectedSuccessorProofIds,
  )
  assert.deepEqual(
    successors.map(({ classification }) => classification),
    [
      ...prepared.result.receive.map(() => ({
        conditionId: CONDITION_ID,
        outcomeSetId: OUTCOME_COLLECTION,
      })),
      ...prepared.result.change.map(() => ({ conditionId: null, outcomeSetId: null })),
    ],
  )
  let oversizedMapCalls = 0
  assert.throws(
    () =>
      mapDurableCtfRangeSuccessorProofs(
        {
          record: staged,
          operation,
          preparation,
          seed,
          result: {
            ...prepared.result,
            receive: Array.from({ length: 513 }, () => prepared.result.receive[0]!),
            change: [],
          },
        },
        () => {
          oversizedMapCalls += 1
        },
      ),
    /proof count is invalid/,
  )
  assert.equal(oversizedMapCalls, 0)

  for (const result of [
    {
      ...prepared.result,
      change: [prepared.result.receive[0]!],
    },
    {
      ...prepared.result,
      change: [
        {
          ...prepared.result.change[0]!,
          secret: `${prepared.result.change[0]!.secret}-foreign`,
        },
      ],
    },
  ]) {
    let invalidMapCalls = 0
    assert.throws(
      () =>
        mapDurableCtfRangeSuccessorProofs(
          { record: staged, operation, result, preparation, seed },
          () => {
            invalidMapCalls += 1
          },
        ),
      /duplicated|foreign|outside the manifest/,
    )
    assert.equal(invalidMapCalls, 0)
  }
})

test('shared range custody applied replay uses persisted authority without remapping', async () => {
  const { operation, prepared, adapter, staged, preparation, seed } =
    await stagedSharedRangeResult()
  adapter.run((transaction) =>
    transaction.applyVerifiedResult({
      operationId: staged.operation.operationId,
      expectedRevision: staged.revision,
      authorization: { incarnationId: 'process-1', fencingEpoch: 1, observedAtMs: 21 },
      outputPlanFingerprint: staged.operation.outputPlan.outputPlanFingerprint,
      resultHandle: staged.operation.result.resultHandle!,
      resultFingerprint: staged.operation.result.resultFingerprint!,
      successorAdmission: {
        scopeId: staged.scope.scopeId,
        operationId: staged.operation.operationId,
        admissionId: 'shared-helper-admission',
        proofRows: prepared.selectedSuccessorProofIds.map((proofId) => ({
          proofId,
          expectedRevision: null,
          admittedRevision: 0,
        })),
      },
    }),
  )
  assert.equal(
    matchDurableCtfRangeExactStagedResult(adapter.readOperation()!, prepared.authority)
      ?.fingerprint,
    prepared.resultFingerprint,
  )
  assert.throws(
    () =>
      mapDurableCtfRangeSuccessorProofs(
        { record: adapter.readOperation()!, operation, result: prepared.result, preparation, seed },
        (proof) => proof,
      ),
    /successor rows are already applied/,
  )

  const substituted = structuredClone(staged)
  substituted.operation.result.resultHandle = 'foreign-result'
  assert.throws(
    () => matchDurableCtfRangeExactStagedResult(substituted, prepared.authority),
    /staged result authority is foreign/,
  )
})

async function sharedRangeBinding() {
  const { operation, preparation, seed, keys } = signedOwnerRangeFixture({ plain: false })
  const binding = createDurableCtfRangeCustodyBinding({
    scope: walletScope(),
    operation,
    facts: await factsFor(operation, true, keys),
    mintKeysets: mintKeysetsFor(operation, keys),
    inventoryAccountId: null,
    boundary: {
      method: 'POST',
      path: '/v1/range-authorizations',
      idempotencyKey: operation.authorizationId,
      requestBody: { authorizationId: operation.authorizationId },
    },
  })
  return {
    operation,
    binding,
    preparation,
    seed,
    resolveKeyset: (_url: string, id: string) => ({ id, keys }),
  }
}

async function stagedSharedRangeResult() {
  const { operation, binding, preparation, seed, resolveKeyset } = await sharedRangeBinding()
  const selection = createCtfSelectionBitmap(
    operation.manifest.entries.length,
    operation.manifest.entries.flatMap((entry, index) =>
      (BigInt(entry.amount) &
        (entry.role === 'receive' ? BigInt(operation.policy.minReceive) : 1n)) !==
      0n
        ? [index]
        : [],
    ),
  )
  const decision = prepareDurableCtfRangeVerifiedResult({
    record: binding.record,
    operation,
    envelope: createDurableCtfRangeResultEnvelope({
      operation,
      requestDigest: 'ef'.repeat(32),
      selection,
      signatures: signaturesFor(operation, selection),
    }),
    resolveKeyset,
  })
  assert.equal(decision.kind, 'confirmed')
  if (decision.kind !== 'confirmed') throw new Error('range result fixture is not confirmed')
  assert.equal(classifyDurableCtfRangeVerifiedResultArtifact(decision.exactResult), 'engine')
  const authority = createDurableCtfRangeStagedResultAuthority({
    record: binding.record,
    exactResult: decision.exactResult,
    resultHandle: decision.resultHandle,
    resultFingerprint: decision.resultFingerprint,
    selectedSuccessorProofIds: decision.selectedSuccessorProofIds,
  })
  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState(binding.record.scope))
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, binding.record, binding.artifacts),
  )
  adapter.run((transaction) =>
    transaction.stageVerifiedResult({
      operationId: binding.record.operation.operationId,
      expectedRevision: binding.record.revision,
      authorization: { incarnationId: 'process-1', fencingEpoch: 1, observedAtMs: 20 },
      outputPlanFingerprint: binding.record.operation.outputPlan.outputPlanFingerprint,
      resultHandle: decision.resultHandle,
      resultFingerprint: decision.resultFingerprint,
      exactResult: decision.exactResult,
      selectedSuccessorProofIds: decision.selectedSuccessorProofIds,
    }),
  )
  return {
    operation,
    preparation,
    seed,
    adapter,
    staged: adapter.readOperation()!,
    prepared: { ...decision, authority },
  }
}

test('range operation produces one canonical pool settlement capability artifact', () => {
  const operation = fixture()
  const artifact = createPoolSettlementCapabilityArtifact(operation)

  assert.equal(artifact.operationId, operation.operationId)
  assert.equal(artifact.authorizationId, operation.authorizationId)
  assert.deepEqual(artifact.policy, operation.policy)
  assert.deepEqual(
    artifact.manifest.entries,
    operation.manifest.entries.map(({ outputData: _, ...entry }) => entry),
  )
  assert.deepEqual(artifact.inputProofYs, [inputY(operation)])
  assert.deepEqual(decodeSettlementCapabilityArtifact(artifact), artifact)

  assert.throws(
    () =>
      createPoolSettlementCapabilityArtifact({
        ...operation,
        inputs: operation.inputs.map((proof) => ({ ...proof, dleq: null })),
      }),
    /proof DLEQ is required/,
  )
})

test('range operation admits only fresh exact active keyset classifications', () => {
  const base = rangeKeysetLookup()
  const receive = base.conditionalKeysets[0]!
  const rejected: Array<[TokenImportKeysetLookup, RegExp]> = [
    [{ ...base, freshness: 'stale' }, /stale/],
    [{ ...base, conditionalKeysets: [] }, /did not return keyset/],
    [
      { ...base, conditionalKeysets: [{ ...receive, active: false }] },
      /receive keyset is inactive/,
    ],
    [
      {
        ...base,
        conditionalKeysets: [{ ...receive, conditionId: 'ef'.repeat(32) }],
      },
      /condition is foreign/,
    ],
    [
      {
        ...base,
        conditionalKeysets: [{ ...receive, outcomeCollectionId: 'INVALID' }],
      },
      /outcome collection id is invalid/,
    ],
    [
      {
        ...base,
        conditionalKeysets: [{ ...receive, outcomeCollectionId: 'ef'.repeat(32) }],
      },
      /outcome collection id is inconsistent/,
    ],
    [
      {
        ...base,
        regularKeysets: [{ ...base.regularKeysets[0]!, inputFeePpk: INPUT_FEE_PPK + 1 }],
      },
      /input fee authority/,
    ],
    [{ ...base, canonicalMintUrl: 'https://foreign-mint.example' }, /foreign mint/],
    [
      {
        ...base,
        regularKeysets: [
          ...base.regularKeysets,
          { keysetId: RECEIVE_KEYSET, unit: 'msat', active: true },
        ],
      },
      /ambiguous/,
    ],
    [
      {
        ...base,
        regularKeysets: [
          ...base.regularKeysets,
          { keysetId: '00feedface123456', unit: 'msat', active: true },
        ],
      },
      /unrequested keyset/,
    ],
  ]
  for (const [keysetLookup, expected] of rejected) {
    assert.throws(() => fixture({ keysetLookup }), expected)
  }

  assert.throws(
    () =>
      fixture({
        keysetLookup: {
          canonicalMintUrl: 'https://mint.example',
          freshness: 'fresh',
          regularKeysets: [
            {
              keysetId: OFFER_KEYSET,
              unit: 'msat',
              active: true,
              inputFeePpk: INPUT_FEE_PPK,
              finalExpiry: FINAL_EXPIRY,
            },
            {
              keysetId: RECEIVE_KEYSET,
              unit: 'msat',
              active: true,
              inputFeePpk: INPUT_FEE_PPK,
              finalExpiry: FINAL_EXPIRY,
            },
          ],
          conditionalKeysets: [],
        },
      }),
    /assets must differ/,
  )
})

test('range expiry authority covers every condition keyset and missing-expiry fallback', () => {
  const base = conditionExpiryObservation()
  const earlier = conditionExpiryObservationWithSecondKeyset(99)

  const zeroRegistration = fixture({
    expiryObservation: {
      ...base,
      conditionalKeysets: base.conditionalKeysets.map((keyset) => ({
        ...keyset,
        registeredAt: 0,
      })),
    },
  })
  assert.equal(zeroRegistration.keysetAuthority.receive.registeredAt, 0)

  assert.throws(
    () => fixture({ expiryObservation: earlier.observation }),
    /effective condition keyset ceiling/,
  )
  const missingAtCeiling = conditionExpiryObservationWithSecondKeyset(null, 90)
  assert.throws(
    () => fixture({ expiryObservation: missingAtCeiling.observation }),
    /effective condition keyset ceiling/,
  )
  const missingAfterExpiry = conditionExpiryObservationWithSecondKeyset(null, 91)
  const fallback = fixture({ expiryObservation: missingAfterExpiry.observation })
  assert.equal(fallback.expiryAuthority.effectiveExpiryCeiling, 101)
  assert.equal(
    fallback.expiryAuthority.conditionalKeysets.find(
      ({ keysetId }) => keysetId === missingAfterExpiry.keysetId,
    )?.finalExpiry,
    null,
  )
  assert.throws(
    () =>
      fixture({
        expiryObservation: {
          ...base,
          conditionKeysetIds: [...base.conditionKeysetIds, earlier.keysetId],
        },
      }),
    /complete.*expiry authority/,
  )
  assert.throws(
    () => fixture({ expiryObservation: { ...base, freshness: 'stale' } }),
    /observation is stale/,
  )
  assert.throws(
    () =>
      fixture({
        expiryObservation: conditionExpiryObservationWithSecondKeyset(99, 100, 200).observation,
      }),
    /keyset identity is inconsistent/,
  )
  assert.throws(
    () => decodeDurableCtfRangeOperation({ ...fixture(), expiry: 110 }),
    /effective condition keyset ceiling/,
  )
  const operation = fixture()
  assert.throws(
    () =>
      decodeDurableCtfRangeOperation({
        ...operation,
        expiryAuthority: {
          ...operation.expiryAuthority,
          conditionalKeysets: operation.expiryAuthority.conditionalKeysets.map((keyset) => ({
            ...keyset,
            finalExpiry: FINAL_EXPIRY + 1,
          })),
        },
      }),
    /selected keyset expiry differs/,
  )
})

test('range custody binding rejects mint keys inconsistent with persisted authority', async () => {
  const operation = fixture()
  const facts = await factsFor(operation)
  const otherPrivateKey = Uint8Array.from([...new Uint8Array(31), 2])
  const wrongKeys = {
    ...KEYS,
    '1': bytesToHex(secp256k1.getPublicKey(otherPrivateKey, true)),
  }
  const inconsistent = mintKeysetsFor(operation)
  inconsistent.set(RECEIVE_KEYSET, {
    ...inconsistent.get(RECEIVE_KEYSET)!,
    keys: wrongKeys,
  })
  const bind = (mintKeysets: ReturnType<typeof mintKeysetsFor>) =>
    createDurableCtfRangeCustodyBinding({
      scope: walletScope(),
      operation,
      facts,
      mintKeysets,
      inventoryAccountId: null,
      boundary: {
        method: 'POST',
        path: '/v1/range-authorizations',
        idempotencyKey: operation.authorizationId,
        requestBody: {},
      },
    })
  assert.throws(() => bind(inconsistent), /mint keyset metadata is foreign/)

  const foreign = mintKeysetsFor(operation)
  foreign.set(OFFER_KEYSET, {
    ...foreign.get(OFFER_KEYSET)!,
    canonicalMintUrl: 'https://foreign-mint.example',
  })
  assert.throws(() => bind(foreign), /metadata is foreign/)

  const wrongFee = mintKeysetsFor(operation)
  wrongFee.set(OFFER_KEYSET, {
    ...wrongFee.get(OFFER_KEYSET)!,
    inputFeePpk: INPUT_FEE_PPK + 1,
  })
  assert.throws(() => bind(wrongFee), /metadata is foreign/)
})

test('range custody binding verifies every input proof against the pinned mint keys', async () => {
  const inputAmounts = ['2', '2']
  const operation = fixture({ inputAmounts })
  const facts = await factsFor(operation)
  const bind = (candidate: DurableCtfRangeOperation) =>
    createDurableCtfRangeCustodyBinding({
      scope: walletScope(),
      operation: candidate,
      facts,
      mintKeysets: mintKeysetsFor(operation),
      inventoryAccountId: null,
      boundary: {
        method: 'POST',
        path: '/v1/range-authorizations',
        idempotencyKey: operation.authorizationId,
        requestBody: {},
      },
    })

  const tamperedSignature = structuredClone(operation)
  tamperedSignature.inputs[1]!.C = MINT_PUBLIC_KEY
  assert.throws(() => bind(tamperedSignature), /input proof cryptographic verification failed/)

  const invalidDleq = structuredClone(operation)
  invalidDleq.inputs[0]!.dleq = {
    ...(invalidDleq.inputs[0]!.dleq as { e: string; s: string; r: string }),
    e: '00'.repeat(32),
  }
  assert.throws(() => bind(invalidDleq), /input proof cryptographic verification failed/)

  const foreignMintPrivateKey = Uint8Array.from([...new Uint8Array(31), 2])
  assert.throws(
    () => bind(fixture({ inputAmounts, proofSigningPrivateKey: foreignMintPrivateKey })),
    /input proof cryptographic verification failed/,
  )
})

test('range condition-inventory custody scope binds the exact condition', async () => {
  const operation = fixture()
  const facts = await factsFor(operation)
  const bind = (scope: DurableCustodyScope) =>
    createDurableCtfRangeCustodyBinding({
      scope,
      operation,
      facts,
      mintKeysets: mintKeysetsFor(operation),
      inventoryAccountId: 'inventory-1',
      boundary: {
        method: 'POST',
        path: '/v1/range-authorizations',
        idempotencyKey: operation.authorizationId,
        requestBody: {},
      },
    })

  const scope = conditionInventoryScope(CONDITION_ID)
  const bound = bind(scope)
  assert.equal(bound.record.scope.scopeId, scope.scopeId)
  assert.equal(bound.record.scope.conditionId, CONDITION_ID)
  assert.throws(
    () => bind(conditionInventoryScope('cd'.repeat(32))),
    /condition-inventory scope does not match the conditional asset/,
  )
})

test('range condition-inventory custody binding rejects ambiguous conditional assets', async () => {
  const operation = ambiguousConditionalFixture()
  const facts = await factsFor(operation)
  assert.throws(
    () =>
      createDurableCtfRangeCustodyBinding({
        scope: conditionInventoryScope(CONDITION_ID),
        operation,
        facts,
        mintKeysets: mintKeysetsFor(operation),
        inventoryAccountId: 'inventory-1',
        boundary: {
          method: 'POST',
          path: '/v1/range-authorizations',
          idempotencyKey: operation.authorizationId,
          requestBody: {},
        },
      }),
    /condition-inventory scope conditional asset is ambiguous/,
  )
})

test('selected range result unblinds only the exact persisted subset', async () => {
  const operation = fixture()
  const record = await recordFor(operation)
  const unsafeFacts = await factsFor(operation, false)
  assert.throws(
    () =>
      createDurableCtfRangeCustodyBinding({
        scope: walletScope(),
        operation,
        facts: unsafeFacts,
        mintKeysets: mintKeysetsFor(operation),
        inventoryAccountId: null,
        boundary: {
          method: 'POST',
          path: '/v1/range-authorizations',
          idempotencyKey: operation.authorizationId,
          requestBody: {},
        },
      }),
    /verification authority is unsafe/,
  )
  const selection = createCtfSelectionBitmap(4, [1, 3])
  const envelope = createDurableCtfRangeResultEnvelope({
    operation,
    requestDigest: 'ef'.repeat(32),
    selection,
    signatures: signaturesFor(operation, selection),
  })
  const result = recoverDurableCtfRangeResult(operation, envelope, record, resolveKeyset)
  assert.equal(result.receive.length, 1)
  assert.equal(result.change.length, 1)
  assert.equal(result.receive[0]?.amount.toString(), '2')
  assert.equal(result.change[0]?.amount.toString(), '2')
  const reversed = recoverDurableCtfRangeResult(operation, envelope, record, resolveKeyset)
  assert.equal(reversed.receive[0]?.amount.toString(), '2')
  assert.equal(reversed.change[0]?.amount.toString(), '2')
  assert.throws(
    () =>
      recoverDurableCtfRangeResult(
        operation,
        { ...envelope, authorizationId: 'foreign' },
        record,
        resolveKeyset,
      ),
    /foreign/,
  )
  assert.throws(
    () =>
      recoverDurableCtfRangeResult(
        operation,
        {
          ...envelope,
          signatures: envelope.signatures.map((signature, index) =>
            index === 0 ? { ...signature, dleq: null } : signature,
          ),
        },
        record,
        resolveKeyset,
      ),
    /DLEQ/,
  )
  const otherMintKey = bytesToHex(
    secp256k1.getPublicKey(Uint8Array.from([...new Uint8Array(31), 2]), true),
  )
  assert.throws(
    () =>
      recoverDurableCtfRangeResult(operation, envelope, record, (_canonicalMintUrl, id) =>
        id === OFFER_KEYSET || id === RECEIVE_KEYSET
          ? { id, keys: { '1': otherMintKey, '2': otherMintKey, '4': otherMintKey } }
          : undefined,
      ),
    /mint keyset metadata is foreign/,
  )
})

test('recovery queries the exact manifest and never invents terminal state', async () => {
  const operation = fixture()
  const record = await recordFor(operation)
  const selection = createCtfSelectionBitmap(4, [1, 3])
  const query = buildDurableCtfRangeRecoveryQuery(operation, null)
  assert.equal(query.mode, 'unknown')
  assert.equal(query.outputs.length, 4)
  const selectedOutputs = buildDurableCtfRangeRecoveryQuery(operation, selection).outputs
  const confirmed = classifyDurableCtfRangeRecovery({
    operation,
    record,
    observation: {
      selection: null,
      inputStates: [{ Y: inputY(operation), state: 'SPENT', witness: null }],
      queriedOutputs: query.outputs,
      restoredOutputs: selectedOutputs,
      signatures: signaturesFor(operation, selection),
      queryCompleted: true,
      now: 50,
    },
    resolveKeyset,
  })
  assert.equal(confirmed.kind, 'confirmed')
  assert.equal(confirmed.kind === 'confirmed' ? confirmed.result.selection : '', selection)
  const malformedSignatures = signaturesFor(operation, selection).map((signature, index) =>
    index === 0 ? { ...signature, C_: `02${'00'.repeat(32)}` } : signature,
  )
  for (const [signatures, resolver] of [
    [malformedSignatures, resolveKeyset],
    [signaturesFor(operation, selection), () => undefined],
  ] as const) {
    assert.equal(
      classifyDurableCtfRangeRecovery({
        operation,
        record,
        observation: {
          selection: null,
          inputStates: [{ Y: inputY(operation), state: 'SPENT', witness: null }],
          queriedOutputs: query.outputs,
          restoredOutputs: selectedOutputs,
          signatures,
          queryCompleted: true,
          now: 50,
        },
        resolveKeyset: resolver,
      }).kind,
      'reconciling',
    )
  }
  for (const [now, expected] of [
    [50, 'waiting'],
    [100, 'refundable'],
  ] as const) {
    assert.equal(
      classifyDurableCtfRangeRecovery({
        operation,
        record,
        observation: {
          selection,
          inputStates: [{ Y: inputY(operation), state: 'UNSPENT', witness: null }],
          queriedOutputs: query.outputs,
          restoredOutputs: [],
          signatures: [],
          queryCompleted: true,
          now,
        },
        resolveKeyset,
      }).kind,
      expected,
    )
  }
  assert.equal(
    classifyDurableCtfRangeRecovery({
      operation,
      record,
      observation: {
        selection,
        inputStates: [{ Y: 'foreign-y', state: 'UNSPENT', witness: null }],
        queriedOutputs: query.outputs,
        restoredOutputs: [],
        signatures: [],
        queryCompleted: true,
        now: 100,
      },
      resolveKeyset,
    }).kind,
    'reconciling',
  )
})

test('all-UNSPENT inputs never confirm or stage restored outputs', async () => {
  const operation = fixture()
  const record = await recordFor(operation)
  const selection = createCtfSelectionBitmap(4, [1, 3])
  const query = buildDurableCtfRangeRecoveryQuery(operation, null)
  const selectedOutputs = buildDurableCtfRangeRecoveryQuery(operation, selection).outputs
  const selectedSignatures = signaturesFor(operation, selection)
  // The same restore confirms with SPENT inputs (previous test). With every
  // input UNSPENT the swap had not committed at the check, so its result waits.
  for (const [restoredOutputs, signatures, queryCompleted] of [
    [selectedOutputs, selectedSignatures, true],
    [selectedOutputs.slice(0, 1), selectedSignatures.slice(0, 1), true],
    [selectedOutputs.slice(0, 1), selectedSignatures.slice(0, 1), false],
  ] as const) {
    for (const [now, expected] of [
      [operation.expiry - 1, 'waiting'],
      [operation.expiry, 'refundable'],
    ] as const) {
      const observation = {
        selection: null,
        inputStates: [{ Y: inputY(operation), state: 'UNSPENT' as const, witness: null }],
        queriedOutputs: query.outputs,
        restoredOutputs: [...restoredOutputs],
        signatures: [...signatures],
        queryCompleted,
        now,
      }
      assert.equal(
        classifyDurableCtfRangeRecovery({ operation, record, observation, resolveKeyset }).kind,
        expected,
      )
      assert.equal(
        prepareDurableCtfRangeRecoveredResult({ operation, record, observation, resolveKeyset })
          .kind,
        'reconciling',
      )
    }
  }
})

// Another operation signed the blinded message of an entry outside the
// committed selection (output reuse). The mint signs a blinded message once.
function foreignSignature(B_: string, id: string, amount: string) {
  const key = mintDenominationPrivateKey(MINT_PRIVATE_KEY, amount)
  const signature = createBlindSignature(pointFromHex(B_), key, id)
  return {
    id: signature.id,
    amount: Amount.from(amount),
    C_: signature.C_.toHex(true),
    dleq: serializeDleq(B_, key),
  }
}

test('mint recovery sets aside a restored pair with another keyset or amount than its entry', async () => {
  const operation = fixture()
  const record = await recordFor(operation)
  const selection = createCtfSelectionBitmap(4, [1, 3])
  const query = buildDurableCtfRangeRecoveryQuery(operation, null)
  const outside = operation.manifest.entries[0]!
  assert.deepEqual([outside.id, outside.amount], [RECEIVE_KEYSET, '1'])
  for (const [name, id, amount] of [
    ['another amount', RECEIVE_KEYSET, '2'],
    ['another keyset', OFFER_KEYSET, '1'],
  ] as const) {
    for (const known of [null, selection]) {
      const observation = {
        selection: known,
        inputStates: [{ Y: inputY(operation), state: 'SPENT' as const, witness: null }],
        queriedOutputs: query.outputs,
        restoredOutputs: [
          { id, amount: Amount.from(amount), B_: outside.B_ },
          ...buildDurableCtfRangeRecoveryQuery(operation, selection).outputs,
        ],
        signatures: [
          foreignSignature(outside.B_, id, amount),
          ...signaturesFor(operation, selection),
        ],
        queryCompleted: true,
        now: 50,
      }
      const label = `${name}, selection ${known ?? 'unknown'}`
      const decision = classifyDurableCtfRangeRecovery({
        operation,
        record,
        observation,
        resolveKeyset,
      })
      assert.equal(decision.kind, 'confirmed', label)
      if (decision.kind !== 'confirmed') continue
      assert.equal(decision.result.selection, selection, label)
      assert.deepEqual(
        [decision.result.receive, decision.result.change].map((proofs) =>
          proofs.map((proof) => proof.amount.toString()),
        ),
        [['2'], ['2']],
        label,
      )
      const prepared = prepareDurableCtfRangeRecoveredResult({
        operation,
        record,
        observation,
        resolveKeyset,
      })
      assert.equal(prepared.kind, 'confirmed', label)
      if (prepared.kind !== 'confirmed') continue
      // The saved mint answer keeps only the pairs of this operation, so the
      // saved result replays without the rule (also in release 9).
      const artifact = prepared.exactResult.artifact as {
        allManifestRecovery: { restoredOutputs: { B_: string }[]; signatures: unknown[] }
      }
      assert.deepEqual(
        artifact.allManifestRecovery.restoredOutputs.map(({ B_ }) => B_),
        buildDurableCtfRangeRecoveryQuery(operation, selection).outputs.map(({ B_ }) => B_),
        label,
      )
      assert.equal(artifact.allManifestRecovery.signatures.length, 2, label)
    }
  }
})

test('mint recovery still credits a restored pair with the keyset and amount of its entry', async () => {
  // An extra pair with the manifest keyset and amount cannot be told apart from
  // a pair of this operation. The result keeps it (one active wallet scope).
  const operation = fixture()
  const record = await recordFor(operation)
  const committed = createCtfSelectionBitmap(4, [1, 3])
  const restored = createCtfSelectionBitmap(4, [0, 1, 3])
  const decision = classifyDurableCtfRangeRecovery({
    operation,
    record,
    observation: {
      selection: null,
      inputStates: [{ Y: inputY(operation), state: 'SPENT', witness: null }],
      queriedOutputs: buildDurableCtfRangeRecoveryQuery(operation, null).outputs,
      restoredOutputs: buildDurableCtfRangeRecoveryQuery(operation, restored).outputs,
      signatures: signaturesFor(operation, restored),
      queryCompleted: true,
      now: 50,
    },
    resolveKeyset,
  })
  assert.equal(decision.kind, 'confirmed')
  if (decision.kind !== 'confirmed') return
  assert.notEqual(decision.result.selection, committed)
  assert.equal(decision.result.selection, restored)
  assert.deepEqual(
    [decision.result.receive, decision.result.change].map((proofs) =>
      proofs.map((proof) => proof.amount.toString()),
    ),
    [['1', '2'], ['2']],
  )
})

test('mint-verified recovery stages the exact durable result without an engine envelope', async () => {
  const { operation, binding, resolveKeyset } = await sharedRangeBinding()
  const selection = createCtfSelectionBitmap(
    operation.manifest.entries.length,
    operation.manifest.entries.flatMap((entry, index) =>
      (BigInt(entry.amount) &
        (entry.role === 'receive' ? BigInt(operation.policy.minReceive) : 1n)) !==
      0n
        ? [index]
        : [],
    ),
  )
  const query = buildDurableCtfRangeRecoveryQuery(operation, null)
  const observation = {
    selection: null,
    inputStates: operation.inputs.map((proof) => ({
      Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
      state: 'SPENT' as const,
      witness: null,
    })),
    queriedOutputs: query.outputs,
    restoredOutputs: buildDurableCtfRangeRecoveryQuery(operation, selection).outputs,
    signatures: signaturesFor(operation, selection),
    queryCompleted: true,
    now: 50,
  }
  const prepared = prepareDurableCtfRangeRecoveredResult({
    record: binding.record,
    operation,
    observation,
    resolveKeyset,
  })
  assert.equal(prepared.kind, 'confirmed')
  if (prepared.kind !== 'confirmed') throw new Error('mint recovery fixture is not confirmed')
  assert.equal(classifyDurableCtfRangeVerifiedResultArtifact(prepared.exactResult), 'mint-recovery')
  assert.deepEqual(
    {
      schemaVersion: (prepared.exactResult.artifact as { schemaVersion: unknown }).schemaVersion,
      source: (prepared.exactResult.artifact as { source: unknown }).source,
    },
    { schemaVersion: 2, source: 'mint-recovery' },
  )

  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState(binding.record.scope))
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, binding.record, binding.artifacts),
  )
  adapter.run((transaction) =>
    transaction.stageVerifiedResult({
      operationId: binding.record.operation.operationId,
      expectedRevision: binding.record.revision,
      authorization: { incarnationId: 'process-1', fencingEpoch: 1, observedAtMs: 20 },
      outputPlanFingerprint: binding.record.operation.outputPlan.outputPlanFingerprint,
      resultHandle: prepared.resultHandle,
      resultFingerprint: prepared.resultFingerprint,
      exactResult: prepared.exactResult,
      selectedSuccessorProofIds: prepared.selectedSuccessorProofIds,
    }),
  )
  const reopened = adapter.reopen()
  const staged = reopened.readOperation()!
  const artifact = reopened
    .readArtifacts()
    .find(({ reference }) => reference.artifactId.endsWith(':result'))!
  assert.equal(
    isDeepStrictEqual(
      recoverDurableCtfRangeVerifiedResultArtifact({
        record: staged,
        operation,
        exactResult: artifact.artifact,
        resolveKeyset,
      }),
      prepared.result,
    ),
    true,
    'mint-verified recovery artifact must reproduce the exact proof result',
  )
})

test('refund preserves offered class and exact change authority', async () => {
  const operation = fixture()
  const refundOutput = OutputData.createSingleDeterministicData('3', SEED, 80, OFFER_KEYSET)
  const refund = createDurableCtfRangeRefundOperation({
    operationId: 'refund-operation-1',
    source: operation,
    refundKeysetId: OFFER_KEYSET,
    resolveKeysetAsset: (id) => (id === OFFER_KEYSET ? operation.offerAsset : undefined),
    outputs: [OutputData.serialize(refundOutput)],
  })
  assert.equal(refund.operation.kind, 'ctf-range-refund')
  assert.equal(refund.request.inputs[0]?.witness !== undefined, true)
  assert.throws(
    () =>
      createDurableCtfRangeRefundOperation({
        operationId: 'refund-operation-2',
        source: operation,
        refundKeysetId: RECEIVE_KEYSET,
        resolveKeysetAsset: (id) => (id === RECEIVE_KEYSET ? operation.receiveAsset : undefined),
        outputs: [OutputData.serialize(refundOutput)],
      }),
    /offered asset class/,
  )
})

test('refund operation identity is deterministic and range-bound', () => {
  const first = deriveDurableCtfRangeRefundOperationId('range-operation-1')
  assert.equal(first, deriveDurableCtfRangeRefundOperationId('range-operation-1'))
  assert.notEqual(first, deriveDurableCtfRangeRefundOperationId('range-operation-2'))
  assert.match(first, /^ctf-range-refund:[0-9a-f]{64}$/)
})

test('refund outputs reconstruct exactly from seed after local origin loss', () => {
  const operation = fixture()
  const refundOperationId = deriveDurableCtfRangeRefundOperationId(operation.operationId)
  const derive = (seed: Uint8Array) =>
    createDeterministicDurableCtfRangeRefundOutputs({
      seed,
      source: operation,
      refundOperationId,
      amount: '3',
      keyset: { id: OFFER_KEYSET, keys: KEYS },
    })
  const first = derive(SEED)
  const reconstructed = derive(new Uint8Array(SEED))
  assert.deepEqual(reconstructed, first)
  assert.notDeepEqual(derive(new Uint8Array(64).fill(8)), first)

  const prepared = createDurableCtfRangeRefundOperation({
    operationId: refundOperationId,
    source: operation,
    refundKeysetId: OFFER_KEYSET,
    resolveKeysetAsset: (id) => (id === OFFER_KEYSET ? operation.offerAsset : undefined),
    outputs: reconstructed,
  })
  const fingerprint = deriveDurableCtfRangeRefundRequestFingerprint(prepared.request)
  const mutated = {
    inputs: prepared.request.inputs.map((proof, index) =>
      index === 0 ? { ...proof, witness: { signatures: ['00'.repeat(64)] } } : proof,
    ),
    outputs: [...prepared.request.outputs],
  }
  assert.notEqual(deriveDurableCtfRangeRefundRequestFingerprint(mutated), fingerprint)
})

test('refund output locators reproduce each exact proof secret', () => {
  const operation = fixture()
  const refundOperationId = deriveDurableCtfRangeRefundOperationId(operation.operationId)
  const outputs = createDeterministicDurableCtfRangeRefundOutputsWithLocators({
    seed: SEED,
    source: operation,
    refundOperationId,
    amount: '3',
    keyset: { id: OFFER_KEYSET, keys: KEYS },
  })

  assert.equal(outputs.length, 2)
  outputs.forEach(({ output, locator }, outputIndex) => {
    const decoded = decodeDurableWalletProofDerivationLocator(locator)
    assert.equal(decoded.kind, 'ctf-range-refund')
    assert.equal(decoded.counter, outputIndex)
    assert.equal(decoded.refundOperationId, refundOperationId)
    assert.equal(
      deriveDurableWalletProofSecret({
        seed: SEED,
        locator,
        proofKeysetId: output.blindedMessage.id,
        proofAmount: output.blindedMessage.amount,
      }),
      new TextDecoder().decode(OutputData.deserialize(output).secret),
    )
  })
})

test('refund outputs bind to a rotated same-class keyset', () => {
  const operation = fixture()
  const refundOperationId = deriveDurableCtfRangeRefundOperationId(operation.operationId)
  const derive = () =>
    createDeterministicDurableCtfRangeRefundOutputs({
      seed: SEED,
      source: operation,
      refundOperationId,
      amount: '3',
      keyset: { id: ROTATED_OFFER_KEYSET, keys: ROTATED_KEYS },
    })
  const outputs = derive()
  assert.deepEqual(derive(), outputs)
  assert.notDeepEqual(
    outputs,
    createDeterministicDurableCtfRangeRefundOutputs({
      seed: SEED,
      source: operation,
      refundOperationId,
      amount: '3',
      keyset: { id: OFFER_KEYSET, keys: KEYS },
    }),
  )
  const refund = createDurableCtfRangeRefundOperation({
    operationId: refundOperationId,
    source: operation,
    refundKeysetId: ROTATED_OFFER_KEYSET,
    resolveKeysetAsset: (id) => (id === ROTATED_OFFER_KEYSET ? operation.offerAsset : undefined),
    outputs,
  })
  assert.equal(
    refund.request.outputs.every(({ id }) => id === ROTATED_OFFER_KEYSET),
    true,
  )
})

test('range response admission is bounded before JSON parsing or cryptography', () => {
  assert.throws(
    () =>
      decodeDurableCtfRangeResultEnvelopeBytes(
        new Uint8Array(DURABLE_CTF_RANGE_RESULT_BYTES_MAX + 1),
      ),
    /byte limit/,
  )
  assert.throws(
    () =>
      createDurableCtfRangeResultEnvelope({
        operation: fixture(),
        requestDigest: 'ef'.repeat(32),
        selection: 'aa'.repeat(33),
        signatures: [],
      }),
    /selection/,
  )
})

test('large bounded manifests remain logarithmic and exactly recoverable after restart', () => {
  const keys = Object.fromEntries(
    Array.from({ length: 64 }, (_, exponent) => [
      (1n << BigInt(exponent)).toString(),
      MINT_PUBLIC_KEY,
    ]),
  )
  const manifest = createCtfRangeManifest({
    seed: SEED,
    operationId: 'large-range',
    receiveKeyset: { id: RECEIVE_KEYSET, active: true, keys },
    offerKeyset: { id: OFFER_KEYSET, active: true, keys },
    maxReceive: '18446744073709551615',
    maxChange: '18446744073709551615',
    maxEntries: 128,
  })
  assert.equal(manifest.entries.length, 128)
  const persisted = structuredClone(
    manifest.entries.map(({ outputData }) => OutputData.serialize(outputData)),
  )
  assert.deepEqual(
    persisted.map((output) => OutputData.deserialize(output).blindedMessage.B_),
    manifest.entries.map(({ entry }) => entry.B_),
  )
  assert.equal(Amount.from(manifest.entries[63]!.entry.amount).toString(), '9223372036854775808')
})

test('direct preparation link and selected result commit atomically across restart faults', async () => {
  const operation = fixture()
  const custody = toDurableCtfRangeProofOperationInput(operation)
  const facts = await factsFor(operation)
  const scope = walletScope()
  const binding = createDurableCtfRangeCustodyBinding({
    scope,
    operation,
    facts,
    mintKeysets: mintKeysetsFor(operation),
    inventoryAccountId: null,
    boundary: {
      method: 'POST',
      path: '/v1/range-authorizations',
      idempotencyKey: operation.authorizationId,
      requestBody: { authorizationId: operation.authorizationId },
    },
  })
  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState(scope))
  assert.throws(
    () =>
      adapter.run(
        (transaction) =>
          bindDurableCustodyProofOperation(transaction, binding.record, binding.artifacts),
        'put-artifact',
      ),
    /injected fault/,
  )
  assert.equal(adapter.readOperation(), null)
  assert.equal(adapter.readArtifacts().length, 0)

  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, binding.record, binding.artifacts),
  )
  const restarted = adapter.reopen()
  const privateArtifact = restarted
    .readArtifacts()
    .find(({ reference }) => reference.artifactId.endsWith(':private'))
  const restartedOperation = decodeDurableCtfRangeOperation(privateArtifact?.artifact.artifact)
  assert.equal(restartedOperation.sourceOperationId, operation.sourceOperationId)
  assert.equal(restartedOperation.coordinatorPublicKey, COORDINATOR_PUBLIC_KEY)

  const selection = createCtfSelectionBitmap(4, [1, 3])
  const envelope = createDurableCtfRangeResultEnvelope({
    operation,
    requestDigest: 'ef'.repeat(32),
    selection,
    signatures: signaturesFor(operation, selection),
  })
  const authorization = { incarnationId: 'process-1', fencingEpoch: 1, observedAtMs: 20 }
  const foreignOperation = { ...operation, authorizationId: 'foreign-authorization' }
  assert.throws(
    () =>
      restarted.run((transaction) =>
        stageDurableCtfRangeVerifiedResult({
          transaction,
          record: restarted.readOperation()!,
          operation: foreignOperation,
          envelope: createDurableCtfRangeResultEnvelope({
            operation: foreignOperation,
            requestDigest: 'ef'.repeat(32),
            selection,
            signatures: signaturesFor(foreignOperation, selection),
          }),
          authorization,
          resolveKeyset,
        }),
      ),
    /custody record is foreign/,
  )
  const truncatedSelection = createCtfSelectionBitmap(4, [1])
  const truncatedDecision = restarted.run((transaction) =>
    stageDurableCtfRangeVerifiedResult({
      transaction,
      record: restarted.readOperation()!,
      operation,
      envelope: createDurableCtfRangeResultEnvelope({
        operation,
        requestDigest: 'ef'.repeat(32),
        selection: truncatedSelection,
        signatures: signaturesFor(operation, truncatedSelection),
      }),
      authorization,
      resolveKeyset,
    }),
  )
  assert.equal(truncatedDecision.kind, 'reconciling')
  assert.equal(restarted.readOperation()?.operation.result.state, 'none')
  assert.throws(
    () =>
      restarted.run(
        (transaction) =>
          stageDurableCtfRangeVerifiedResult({
            transaction,
            record: restarted.readOperation()!,
            operation,
            envelope,
            authorization,
            resolveKeyset,
          }),
        'stage-result',
      ),
    /injected fault/,
  )
  assert.equal(restarted.readOperation()?.operation.result.state, 'none')

  const prepared = prepareDurableCtfRangeVerifiedResult({
    record: restarted.readOperation()!,
    operation,
    envelope,
    resolveKeyset,
  })
  assert.equal(prepared.kind, 'confirmed')
  assert.equal(restarted.readOperation()?.operation.result.state, 'none')
  assert.equal(
    restarted.readArtifacts().some(({ reference }) => reference.artifactId.endsWith(':result')),
    false,
  )

  restarted.run((transaction) =>
    stageDurableCtfRangeVerifiedResult({
      transaction,
      record: restarted.readOperation()!,
      operation,
      envelope,
      authorization,
      resolveKeyset,
    }),
  )
  const recovered = restarted.reopen()
  assert.equal(recovered.readOperation()?.operation.result.state, 'verified-staged')
  assert.equal(
    recovered.readArtifacts().some(({ reference }) => reference.artifactId.endsWith(':result')),
    true,
  )
  const staged = recovered.readOperation()!
  const stagedArtifact = recovered
    .readArtifacts()
    .find(({ reference }) => reference.artifactId.endsWith(':result'))!
  assert.equal(
    isDeepStrictEqual(
      recoverDurableCtfRangeVerifiedResultArtifact({
        record: staged,
        operation,
        exactResult: stagedArtifact.artifact,
        resolveKeyset,
      }),
      recoverDurableCtfRangeResult(operation, envelope, staged, resolveKeyset),
    ),
    true,
    'staged range recovery must equal the expected proof result',
  )
  const selected = staged.operation.proofStorage.lineage.selectedSuccessorProofIds!
  assert.equal(selected.length, 2)
  assert.equal(staged.operation.proofStorage.lineage.successorProofIds.length, 4)
  const admission = {
    scopeId: scope.scopeId,
    operationId: staged.operation.operationId,
    admissionId: 'range-admission-1',
    proofRows: selected.map((proofId) => ({
      proofId,
      expectedRevision: null,
      admittedRevision: 0,
    })),
  }
  const apply = (transaction: DurableCustodyTransaction) =>
    transaction.applyVerifiedResult({
      operationId: staged.operation.operationId,
      expectedRevision: staged.revision,
      authorization: { ...authorization, observedAtMs: 21 },
      outputPlanFingerprint: staged.operation.outputPlan.outputPlanFingerprint,
      resultHandle: staged.operation.result.resultHandle!,
      resultFingerprint: staged.operation.result.resultFingerprint!,
      successorAdmission: admission,
    })
  assert.throws(() => recovered.run(apply, 'apply-result'), /injected fault/)
  assert.equal(recovered.readOperation()?.operation.result.state, 'verified-staged')
  recovered.run(apply)
  assert.equal(recovered.readOperation()?.operation.state, 'reconciled')
  assert.equal(
    isDeepStrictEqual(
      recoverDurableCtfRangeVerifiedResultArtifact({
        record: recovered.readOperation()!,
        operation,
        exactResult: stagedArtifact.artifact,
        resolveKeyset,
      }),
      recoverDurableCtfRangeResult(operation, envelope, recovered.readOperation()!, resolveKeyset),
    ),
    true,
    'applied range recovery must equal the expected proof result',
  )
  assert.deepEqual(
    recovered.readOperation()?.operation.proofStorage.lineage.successorAdmission?.proofRows,
    admission.proofRows,
  )
})

function walletScope(): DurableCustodyScope {
  const input = { scopeKind: 'wallet' as const, walletId: deriveDurableCustodyWalletId(SEED) }
  return { ...input, scopeId: deriveDurableCustodyScopeId(input) }
}

function conditionInventoryScope(conditionId: string): DurableCustodyScope {
  const input = {
    scopeKind: 'condition-inventory' as const,
    conditionId,
    inventoryAccountId: 'inventory-1',
    normalizedMint: 'https://mint.example',
    unit: 'msat',
  }
  return { ...input, scopeId: deriveDurableCustodyScopeId(input) }
}

function scopeState(scope: DurableCustodyScope): DurableCustodyScopeState {
  return {
    schemaVersion: 1,
    scope,
    fencingEpoch: 1,
    owner: { incarnationId: 'process-1', leaseExpiresAtMs: 1_000 },
    effectiveClock: { highWaterMarkMs: 10 },
  }
}

for (const conditional of [false, true])
  for (const start of [0, 19]) {
    test(`ordinary range refund is plain NUT13 (${conditional ? 'conditional' : 'regular'}, counter ${start})`, async () => {
      const source = conditional ? ambiguousConditionalFixture() : fixture()
      const id = source.offerKeysetId
      let calls = 0
      const prepared = await prepareDurableSeedDerivedCtfRangeRefund({
        seed: SEED,
        source,
        refundOperationId: deriveDurableCtfRangeRefundOperationId(source.operationId),
        amount: 3,
        keyset: { id, keys: KEYS },
        counterSource: {
          reserve: async (keysetId, count) => {
            calls++
            assert.equal(keysetId, id)
            assert.equal(count, 2)
            return { start, count }
          },
          advanceToAtLeast: async () => {
            throw new Error('unexpected advance')
          },
          snapshot: async () => ({}),
        },
      })
      assert.equal(calls, 1)
      assert.equal(prepared.plan.counterStart, start)
      for (const [index, serialized] of prepared.plan.outputs.entries()) {
        const output = OutputData.deserialize(serialized)
        const counter = Buffer.alloc(8)
        counter.writeBigUInt64BE(BigInt(start + index))
        const prefix = Buffer.concat([
          Buffer.from('Cashu_KDF_HMAC_SHA256'),
          Buffer.from(id, 'hex'),
          counter,
        ])
        const secret = createHmac('sha256', SEED)
          .update(Buffer.concat([prefix, Buffer.from([0])]))
          .digest('hex')
        const r = BigInt(
          '0x' +
            createHmac('sha256', SEED)
              .update(Buffer.concat([prefix, Buffer.from([1])]))
              .digest('hex'),
        )
        assert.equal(new TextDecoder().decode(output.secret), secret)
        assert.equal(output.blindingFactor, r)
        assert.equal(
          output.blindedMessage.B_,
          hashToCurve(Buffer.from(secret))
            .add(pointFromHex(MINT_PUBLIC_KEY).multiply(r))
            .toHex(true),
        )
      }
      assert.deepEqual(
        prepared.request.outputs,
        prepared.plan.outputs.map((value) => OutputData.deserialize(value).blindedMessage),
      )
      assert.ok(prepared.request.inputs.every((proof) => proof.witness !== undefined))
    })
  }

test('ordinary range refund rejects foreign identity and nonpositive amount before allocation', async () => {
  let calls = 0
  const source = fixture()
  const base = {
    seed: SEED,
    source,
    keyset: { id: OFFER_KEYSET, keys: KEYS },
    counterSource: {
      reserve: async () => {
        calls++
        return { start: 0, count: 1 }
      },
      advanceToAtLeast: async () => undefined,
      snapshot: async () => ({}),
    },
  }
  await assert.rejects(
    prepareDurableSeedDerivedCtfRangeRefund({ ...base, refundOperationId: 'foreign', amount: 3 }),
    /identity/,
  )
  await assert.rejects(
    prepareDurableSeedDerivedCtfRangeRefund({
      ...base,
      refundOperationId: deriveDurableCtfRangeRefundOperationId(source.operationId),
      amount: 0,
    }),
    /fee-dominated/,
  )
  assert.equal(calls, 0)
})

test('saved refund witness binds exact inputs, outputs and refund key without re-signing', () => {
  const source = fixture()
  const outputs = createDeterministicDurableCtfRangeRefundOutputs({
    seed: SEED,
    source,
    refundOperationId: deriveDurableCtfRangeRefundOperationId(source.operationId),
    amount: 3,
    keyset: { id: OFFER_KEYSET, keys: KEYS },
  })
  const { request } = createDurableCtfRangeRefundOperation({
    operationId: deriveDurableCtfRangeRefundOperationId(source.operationId),
    source,
    refundKeysetId: OFFER_KEYSET,
    resolveKeysetAsset: () => source.offerAsset,
    outputs,
  })
  assertDurableCtfRangeRefundRequestWitness({ source, request })
  const altered = structuredClone(request)
  altered.inputs[0]!.witness = { signatures: ['00'.repeat(64)] }
  assert.throws(
    () => assertDurableCtfRangeRefundRequestWitness({ source, request: altered }),
    /witness/,
  )
  const wrongSignature = bytesToHex(
    schnorr.sign(
      Buffer.from(computePayToUnlockRefundDigest(request), 'hex'),
      Uint8Array.from([...new Uint8Array(31), 2]),
    ),
  )
  const wrongRequest = {
    ...request,
    inputs: request.inputs.map((proof) => ({
      ...proof,
      witness: { signatures: [wrongSignature] },
    })),
  }
  assert.throws(
    () => assertDurableCtfRangeRefundRequestWitness({ source, request: wrongRequest }),
    /witness/,
  )

  assert.throws(
    () =>
      assertDurableCtfRangeRefundRequestWitness({
        source,
        request: {
          ...request,
          outputs: request.outputs.map((value, index) =>
            index === 0 ? { ...value, B_: MINT_PUBLIC_KEY } : value,
          ),
        },
      }),
    /witness/,
  )
  assert.throws(
    () =>
      assertDurableCtfRangeRefundRequestWitness({
        source,
        request: {
          ...request,
          inputs: request.inputs.map((value, index) =>
            index === 0 ? { ...value, C: MINT_PUBLIC_KEY } : value,
          ),
        },
      }),
    /witness/,
  )
})
