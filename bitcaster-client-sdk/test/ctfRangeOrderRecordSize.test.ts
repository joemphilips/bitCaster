import { mintDenominationKeys, mintDenominationPrivateKey } from './support/mintDenominationKeys.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  OutputData,
  createBlindSignature,
  createCtfAuthorizationOutputs,
  createCtfRangeManifest,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveCtfRangeRefundKey,
  deriveKeysetId,
  pointFromHex,
  type Proof,
} from '@cashu/cashu-ts'
import {
  createDurableCtfRangeCustodyBinding,
  createDurableCtfRangeOperation,
  deriveRootCtfOutcomeCollectionId,
  toDurableCtfRangeProofOperationInput,
} from '../src/durableCtfRangeOperation.ts'
import { assertDurableCustodyRecordCanHoldResult } from '../src/durableCustodyProofOperationRecord.ts'
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
  resolveDurableCustodyProofOperationFacts,
} from '../src/index.ts'
import { assertCtfRangeOrderRecordFits } from '../src/ctfRangeOrderAuthorization.ts'
import { WalletOperationTooLargeError } from '../src/walletOperationSize.ts'

const CONDITION_ID = 'ab'.repeat(32)
const MINT_URL = 'https://mint.example'
const MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 1])
/** Custody accepts safe-integer denominations only, so each role has at most 53 entries. */
const KEYS = mintDenominationKeys(
  MINT_PRIVATE_KEY,
  Array.from({ length: 53 }, (_, exponent) => (1n << BigInt(exponent)).toString()),
)
const INPUT_FEE_PPK = 100
const FINAL_EXPIRY = 200
const OUTCOME_COLLECTION_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION_ID,
  outcomeCollection: 'YES',
})
const OFFER_KEYSET = deriveKeysetId(KEYS, {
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
const COORDINATOR_PUBLIC_KEY = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'
const SEED = new Uint8Array(64).fill(7)
const OPERATION_ID = '2f1c8a4e-6b3d-4c5a-9e7f-0a1b2c3d4e5f'
/** The largest entry count of a first-release order: two amounts of 53 bits. */
const LARGEST_ENTRY_COUNT = 106

test('a range record with 64 inputs and 106 entries can hold its result', async () => {
  assertDurableCustodyRecordCanHoldResult(await rangeRecord(64))
  assert.doesNotThrow(() => assertCtfRangeOrderRecordFits(shape(64)))
})

test('the range guard refuses a record that cannot hold its result', async () => {
  // The record of 128 inputs saves, but its result cannot follow. The guard refuses the shape first.
  const record = await rangeRecord(128)
  assert.throws(() => assertDurableCustodyRecordCanHoldResult(record), WalletOperationTooLargeError)
  assert.throws(() => assertCtfRangeOrderRecordFits(shape(128)), WalletOperationTooLargeError)
})

function shape(inputCount: number) {
  return {
    operationId: OPERATION_ID,
    offerKeysetId: OFFER_KEYSET,
    plan: {
      authorizationAmounts: Array.from({ length: inputCount }, () => '1'),
      manifest: { entryCount: LARGEST_ENTRY_COUNT },
    },
  }
}

/** The authorization record of a range order, after the source swap made its inputs. */
async function rangeRecord(inputCount: number) {
  const max = ((1n << 53n) - 1n).toString()
  const manifest = createCtfRangeManifest({
    seed: SEED,
    operationId: OPERATION_ID,
    receiveKeyset: { id: RECEIVE_KEYSET, active: true, keys: KEYS },
    offerKeyset: { id: OFFER_KEYSET, active: true, keys: KEYS },
    maxReceive: max,
    maxChange: max,
    maxEntries: LARGEST_ENTRY_COUNT,
  })
  assert.equal(manifest.entries.length, LARGEST_ENTRY_COUNT)
  const refundKey = deriveCtfRangeRefundKey(SEED, OPERATION_ID)
  const policy = { rateN: '1', rateD: '1', minReceive: '1', maxDebit: '1' }
  const authorization = createCtfAuthorizationOutputs({
    seed: SEED,
    operationId: OPERATION_ID,
    offerKeysetId: OFFER_KEYSET,
    amounts: Array.from({ length: inputCount }, (_, index) =>
      (1n << BigInt(index % 53)).toString(),
    ),
    commitment: manifest.commitment,
    expiry: 100,
    expiryContext: {
      now: 10,
      maxExpirySeconds: 100,
      condition: { condition_id: CONDITION_ID, keysets: { YES: RECEIVE_KEYSET } },
      conditionalKeysets: [
        { id: RECEIVE_KEYSET, condition_id: CONDITION_ID, final_expiry: FINAL_EXPIRY },
      ],
    },
    refund: refundKey.publicKey,
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    poolPolicy: policy,
  })
  const conditional = {
    conditionId: CONDITION_ID,
    unit: 'msat',
    inputFeePpk: INPUT_FEE_PPK,
    finalExpiry: FINAL_EXPIRY,
    outcomeCollection: 'YES',
    outcomeCollectionId: OUTCOME_COLLECTION_ID,
  }
  const operation = createDurableCtfRangeOperation({
    operationId: OPERATION_ID,
    sourceOperationId: `${OPERATION_ID}:source`,
    authorizationId: `${OPERATION_ID}:authorization`,
    mintUrl: MINT_URL,
    unit: 'msat',
    conditionId: CONDITION_ID,
    parentCollectionId: '0'.repeat(64),
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    offerKeysetId: OFFER_KEYSET,
    receiveKeysetId: RECEIVE_KEYSET,
    keysetLookup: {
      canonicalMintUrl: MINT_URL,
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
      conditionalKeysets: [{ ...conditional, keysetId: RECEIVE_KEYSET, active: true }],
    },
    expiryObservation: {
      canonicalMintUrl: MINT_URL,
      freshness: 'fresh',
      observedAt: 10,
      maxExpirySeconds: 100,
      conditionKeysetIds: [RECEIVE_KEYSET],
      conditionalKeysets: [
        { ...conditional, keysetId: RECEIVE_KEYSET, registeredAt: 10, keys: KEYS },
      ],
    },
    allowInsecureLoopbackHttp: false,
    expiry: 100,
    policy,
    refundKey,
    inputFeePpkByKeyset: { [OFFER_KEYSET]: INPUT_FEE_PPK },
    inputs: authorization.map(signOutput),
    manifest,
  })
  const mintKeysets = new Map(
    [OFFER_KEYSET, RECEIVE_KEYSET].map((id) => [
      id,
      {
        canonicalMintUrl: MINT_URL,
        id,
        unit: 'msat' as const,
        keys: KEYS,
        inputFeePpk: INPUT_FEE_PPK,
        finalExpiry: FINAL_EXPIRY,
      },
    ]),
  )
  const facts = await resolveDurableCustodyProofOperationFacts({
    operation: toDurableCtfRangeProofOperationInput(operation),
    resolveMintKeys: async () =>
      new Map(
        [...mintKeysets.values()].map((keyset) => [
          keyset.id,
          { id: keyset.id, unit: keyset.unit, keys: keyset.keys, final_expiry: FINAL_EXPIRY },
        ]),
      ),
    requireDleq: true,
  })
  const scope = { scopeKind: 'wallet' as const, walletId: deriveDurableCustodyWalletId(SEED) }
  return createDurableCtfRangeCustodyBinding({
    scope: { ...scope, scopeId: deriveDurableCustodyScopeId(scope) },
    operation,
    facts,
    mintKeysets,
    inventoryAccountId: null,
    boundary: {
      method: 'POST',
      path: '/api/v1/settlement-capabilities',
      idempotencyKey: `${OPERATION_ID}:stage`,
      requestBody: { authorizationId: `${OPERATION_ID}:authorization` },
    },
  }).record
}

function signOutput(output: OutputData): Proof {
  const privateKey = mintDenominationPrivateKey(
    MINT_PRIVATE_KEY,
    output.blindedMessage.amount.toString(),
  )
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    privateKey,
    output.blindedMessage.id,
  )
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), privateKey)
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
