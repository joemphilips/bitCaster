import { dispatch } from '../src/server.ts'
import { readSelectedDaemonSigner } from '../src/secrets.ts'
import { releaseCustodyScopeLease } from '../src/profileFencing.ts'
import { deriveNativeConditionRegistrationFeeTransferId } from '../src/nativeConditionRegistrationFee.ts'
import {
  NUMERIC_CONDITION_ID as numericId,
  NUMERIC_MARKET as event,
  NUMERIC_ORACLE_KEY,
  numericConditionRecord,
  numericRegistration,
} from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'

import { BitcasterEngineClient } from '@bitcaster-market/client-sdk/engineClient'
import {
  OTHER_NUMERIC_CONDITION_ID as otherId,
  OTHER_NUMERIC_MARKET as other,
} from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import { outgoingCashuRecoveryStatus } from '../src/startupRecovery.ts'

import { amountToNumber } from '@bitcaster-market/client-sdk/proofSelection'
import { deriveDurableWalletOperationAuthority } from '@bitcaster-market/client-sdk/durableWalletOperation'
import { prepareNativeConditionRegistrationFee } from '../src/nativeConditionRegistrationFee.ts'
import { OutgoingPreparationRetryError } from '../src/speculativeWalletSendPreparation.ts'
const testSendCounterSources = new WeakMap<
  object,
  (source: import('@cashu/cashu-ts').CounterSource) => void
>()
import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from '../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts'
import type { CustodyScopeFence } from '../src/profileFencing.ts'
import { prepareSpeculativeWalletReceive } from '../src/speculativeWalletReceivePreparation.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import test from 'node:test'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  Amount,
  CheckStateEnum,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  hashToCurve,
  MintOperationError,
  pointFromHex,
  getDecodedToken,
  type OperationCounters,
  type Proof,
  type SwapPreview,
} from '@cashu/cashu-ts'
import {
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyProofId,
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
} from '@bitcaster-market/client-sdk'
import {
  decodeDurableRecipientDeliveryStatus,
  MarketFundingRejectedError,
  deriveDurableRecipientTupleFingerprint,
  type DurableRecipientDeliverySubmission,
} from '@bitcaster-market/client-sdk/durableRecipientDelivery'
import {
  createParticipationScoreDeliveryMetadata,
  createParticipationScoreDeliverySubmission,
  participationScoreDeliveryIntent,
} from '@bitcaster-market/client-sdk/participationScoreDelivery'
import { deriveDurableRecipientTokenAllowance } from '@bitcaster-market/client-sdk/durableRecipientDelivery'
import {
  createMarketFundingDeliveryMetadata,
  createMarketFundingDeliverySubmission,
  marketFundingDeliveryIntent,
} from '@bitcaster-market/client-sdk/marketFundingDelivery'
import { DaemonDurableOutgoingCashuCoordinator } from '../src/durableOutgoingCashuCoordinator.ts'
import {
  createDaemonCounterSource,
  deliverMarketFundingCashu,
  quoteMarketFundingCashu,
  readMarketFundingHeadCashu,
  recoverDurableOutgoingCashuTransfers,
} from '../src/walletOps.ts'
import { createCustodyProofSqliteRow } from '../src/custodyProofSqliteRow.ts'
import { DurableCustodySqliteStore } from '../src/durableCustodySqliteStore.ts'
import { NativeActivitySqlite } from '../src/nativeActivitySqlite.ts'
import { DurableOutgoingCashuSqliteStore } from '../src/durableOutgoingCashuSqlite.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { claimCustodyScopeLease } from '../src/profileFencing.ts'
import {
  addAvailableProofs,
  CustodyRepairRequiredError,
  advanceDaemonKeysetCounter,
  getProofOperation,
  readState,
} from '../src/state.ts'
import { withDurableCustodyUnitOfWork } from '../src/durableCustodyUnitOfWork.ts'
import { upgradeDaemonProfileSchema } from '../src/profileSchemaUpgrade.ts'
import { predecessorProfile } from './support/predecessorProfile.ts'

const MINT_URL = 'https://mint.example'
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7])
const KEYS = mintDenominationKeys(PRIVATE_KEY, ['1', '2', '4', '8', '128'])
const MSAT_KEYS = mintDenominationKeys(
  PRIVATE_KEY,
  [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1_024, 2_048, 4_096, 8_192].map(String),
)
const KEYSET_ID = deriveKeysetId(KEYS, { unit: 'msat', versionByte: 1 })
const MSAT_KEYSET_ID = deriveKeysetId(MSAT_KEYS, { unit: 'msat', versionByte: 1 })
const FEE_KEYSET_ID = deriveKeysetId(KEYS, {
  unit: 'msat',
  versionByte: 1,
  input_fee_ppk: 500,
})
const TEST_SEED_HEX = '11'.repeat(64)
const TEST_SEED = Buffer.from(TEST_SEED_HEX, 'hex')

function testMintAuthority(privateKeyLastByte: number) {
  const privateKey = Uint8Array.from([...new Uint8Array(31), privateKeyLastByte])
  const keys = mintDenominationKeys(privateKey, ['1', '2', '4', '8', '128'])
  return {
    keysetId: deriveKeysetId(keys, { unit: 'msat', versionByte: 1 }),
    keys,
    privateKey,
  }
}

type TestCoordinator = Omit<
  DaemonDurableOutgoingCashuCoordinator,
  'execute' | 'executeParticipationScore' | 'executeMarketFundingTransfer'
> & {
  execute(
    input: Omit<Parameters<DaemonDurableOutgoingCashuCoordinator['execute']>[0], 'seed'>,
  ): ReturnType<DaemonDurableOutgoingCashuCoordinator['execute']>
  executeParticipationScore(
    input: Omit<
      Parameters<DaemonDurableOutgoingCashuCoordinator['executeParticipationScore']>[0],
      'seed'
    >,
  ): ReturnType<DaemonDurableOutgoingCashuCoordinator['executeParticipationScore']>
  executeMarketFundingTransfer(
    input: Omit<
      Parameters<DaemonDurableOutgoingCashuCoordinator['executeMarketFundingTransfer']>[0],
      'seed'
    >,
  ): ReturnType<DaemonDurableOutgoingCashuCoordinator['executeMarketFundingTransfer']>
}

function withTestSeed(
  coordinator: DaemonDurableOutgoingCashuCoordinator,
  reclaimContext: { directory: string; getFence: () => CustodyScopeFence },
): TestCoordinator {
  return new Proxy(coordinator, {
    get(target, property) {
      if (property === 'reclaim') {
        return (input: Parameters<typeof target.reclaim>[0]) =>
          target.reclaim({
            ...input,
            prepareReceive:
              input.prepareReceive ??
              ((encodedToken, operationId) =>
                prepareSpeculativeWalletReceive({
                  seed: TEST_SEED,
                  encodedToken,
                  operationId,
                  mintUrl: MINT_URL,
                  unit: 'msat',
                  directory: reclaimContext.directory,
                  getFence: reclaimContext.getFence,
                  createWallet: (source) => ({
                    ...input.wallet,
                    mint: { restore: async () => ({ outputs: [] }) },
                    prepareSwapToReceive: async (token, config, output) => {
                      // Old fixtures inject output construction. Allocate their range through
                      // the new private source instead of pretending it was pre-reserved.
                      const preview = await input.wallet.prepareSwapToReceive!(
                        token,
                        { ...config, onCountersReserved: undefined },
                        output,
                      )
                      const range = await source.reserve(
                        preview.keysetId,
                        preview.keepOutputs!.length,
                      )
                      config?.onCountersReserved?.({ keysetId: preview.keysetId, ...range })
                      return preview
                    },
                  }),
                })),
          })
      }
      if (property === 'execute') {
        return (input: Omit<Parameters<typeof target.execute>[0], 'seed'>) =>
          target.execute({
            ...input,
            seed: TEST_SEED,
            createWallet:
              input.createWallet ??
              ((source) => {
                const attach = testSendCounterSources.get(input.wallet)
                if (!attach) throw new Error('test wallet counter-source adapter is missing')
                attach(source)
                return input.wallet
              }),
          })
      }
      if (property === 'executeParticipationScore') {
        return (input: Omit<Parameters<typeof target.executeParticipationScore>[0], 'seed'>) =>
          target.executeParticipationScore({
            ...input,
            seed: TEST_SEED,
            createWallet:
              input.createWallet ??
              ((source) => {
                const attach = testSendCounterSources.get(input.wallet)
                if (!attach) throw new Error('test wallet counter-source adapter is missing')
                attach(source)
                return input.wallet
              }),
          })
      }
      if (property === 'executeMarketFundingTransfer') {
        return (input: Omit<Parameters<typeof target.executeMarketFundingTransfer>[0], 'seed'>) =>
          target.executeMarketFundingTransfer({
            ...input,
            seed: TEST_SEED,
            createWallet:
              input.createWallet ??
              ((source) => {
                const attach = testSendCounterSources.get(input.wallet)
                if (!attach) throw new Error('test wallet counter-source adapter is missing')
                attach(source)
                return input.wallet
              }),
          })
      }
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as unknown as TestCoordinator
}

const FUNDING_PRODUCT = {
  accountSubject: 'subject-1',
  conditionId: 'b'.repeat(64),
  divisibility: 1_000,
  mintUrl: MINT_URL,
  unit: 'msat' as const,
}

function recipientStatus(
  submission: DurableRecipientDeliverySubmission,
  state: 'pending' | 'received' | 'credited',
) {
  const { token: _token, ...delivery } = submission
  return decodeDurableRecipientDeliveryStatus({
    delivery,
    tupleFingerprint: deriveDurableRecipientTupleFingerprint(submission),
    state,
    result:
      state === 'pending'
        ? null
        : state === 'received'
          ? {
              creditedAmount: submission.requestedAmount,
              receiveFee: '0',
              creditVerification: submission.creditPolicy,
              receiveOperationId: 'receive-1',
              receivedAt: '2026-08-11T00:00:00.000Z',
            }
          : {
              creditedAmount: submission.requestedAmount,
              receiveFee: '0',
              creditVerification: submission.creditPolicy,
              receiveOperationId: 'receive-1',
              receivedAt: '2026-08-11T00:00:00.000Z',
              businessEventId: 'event-1',
              businessEventAt: '2026-08-11T00:00:00.000Z',
            },
  })
}

test('outgoing transfer persists exact authority before mint I/O and returns an identical token on retry', async () => {
  const fixture = await createFixture()
  try {
    let mintCalls = 0
    let preparations = 0
    const preparationRanges: OperationCounters[] = []
    const wallet = fixture.wallet(async () => {
      mintCalls += 1
      assert.equal(await fixture.preMintPersisted(), true)
      await assertWithdrawalActivity(fixture, 'pending', 5)
      return { keep: fixture.keepProofs, send: fixture.sendProofs }
    })
    const prepare = wallet.prepareSwapToSend
    wallet.checkProofsStates = async () => assert.fail('a fresh send must not run recovery')
    wallet.prepareSwapToSend = async (amount, proofs, config, outputConfig) => {
      preparations += 1
      const deterministicConfig = config as {
        includeFees: false
        keysetId: string
        onCountersReserved: (counters: OperationCounters) => void
      }
      assert.equal(deterministicConfig.includeFees, false)
      assert.equal(deterministicConfig.keysetId, KEYSET_ID)
      assert.deepEqual(outputConfig, {
        send: { type: 'deterministic', counter: 0 },
        keep: { type: 'deterministic', counter: 0 },
      })
      return prepare(
        amount,
        proofs,
        {
          ...deterministicConfig,
          onCountersReserved: (counters: OperationCounters) => {
            preparationRanges.push(counters)
            deterministicConfig.onCountersReserved(counters)
          },
        },
        outputConfig,
      )
    }
    const first = await fixture.coordinator.execute({
      transferId: 'outgoing-retry',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet,
    })
    assert.ok(first.token)
    assert.deepEqual(first.keepProofDerivationLocators, [
      { schemaVersion: 1, kind: 'nut13', keysetId: KEYSET_ID, counter: 2 },
      { schemaVersion: 1, kind: 'nut13', keysetId: KEYSET_ID, counter: 3 },
    ])
    assert.equal(preparations, 1)
    assert.deepEqual(
      preparationRanges.map(({ keysetId, start, count, next }) => ({
        keysetId,
        start,
        count,
        next,
      })),
      [{ keysetId: KEYSET_ID, start: 0, count: 4, next: 4 }],
    )
    const counterBeforeRetry = await fixture.counterNext(KEYSET_ID)
    const retryWallet = fixture.wallet(async () => {
      throw new Error('saved outgoing retry must not mint')
    })
    retryWallet.prepareSwapToSend = async () => {
      throw new Error('saved outgoing retry must not prepare a new operation')
    }
    const second = await fixture.coordinator.execute({
      transferId: first.transferId,
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: retryWallet,
    })
    assert.equal(mintCalls, 1)
    assert.equal(preparations, 1)
    assert.deepEqual(await fixture.counterNext(KEYSET_ID), counterBeforeRetry)
    assert.equal(second.token?.encodedToken, first.token?.encodedToken)
    assert.equal(await fixture.count('target_wallet_proofs'), 2)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 1)
    assert.equal(await fixture.count('custody_active_work'), 0)
    await assert.rejects(
      () => fixture.putForeignTransferBinding(second),
      /custody operation is foreign/,
    )
  } finally {
    await fixture.close()
  }
})

test('outgoing recovery rejects a legacy sat transfer before wallet work', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-legacy-sat',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    let walletWork = 0
    await assert.rejects(
      () =>
        fixture.coordinator.recover({
          transfer: { ...transfer, unit: 'sat' },
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet: fixture.wallet(async () => {
            walletWork += 1
            throw new Error('legacy sat recovery must not reach the wallet')
          }),
        }),
      /transfer conflicts with the caller request/,
    )
    assert.equal(walletWork, 0)
  } finally {
    await fixture.close()
  }
})

test('recipient delivery reads credited status before POST and atomically persists its receipt', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '11111111-1111-4111-8111-111111111111',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const transfer = await fixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    assert.equal(transfer.unit, 'msat')
    assert.equal(transfer.requestedAmount, '8000')
    assert.ok(transfer.token)
    const unavailableEngineRecovery = await fixture.coordinator.recoverDue({
      walletFor: async () => {
        throw new Error('recipient delivery recovery must not use mint proof classification')
      },
    })
    assert.equal(unavailableEngineRecovery.hasBlockingPending, false)
    assert.equal(unavailableEngineRecovery.pending.length, 1)
    assert.equal(unavailableEngineRecovery.pending[0]?.transferId, transfer.transferId)
    assert.deepEqual(await fixture.transfer(transfer.transferId), transfer)
    let posts = 0
    const submission = createParticipationScoreDeliverySubmission({
      metadata,
      token: transfer.token!.encodedToken,
    })
    assert.equal((await fixture.activity()).length, 0)
    const restarted = fixture.coordinatorFor(fixture.fence, Date.now())
    const recovery = {
      walletFor: async () => assert.fail(),
      recipientSubmission: () => submission,
      acknowledgeRecipientStatus: () => true,
      recipientClient: {
        getDurableRecipientDeliveryStatus: async () => {
          throw new Error('market funding recipient integrity conflict')
        },
        submitDurableRecipientDelivery: async () => assert.fail(),
      },
    }
    for (const key of ['recipientSubmission', 'recipientClient', 'acknowledgeRecipientStatus']) {
      const result = await restarted.recoverDue({ ...recovery, [key]: undefined })
      assert.match(result.pending[0]!.error, /requires an engine client/)
    }
    assert.equal((await restarted.recoverDue(recovery)).pending.length, 1)
    assert.deepEqual(await fixture.transfer(transfer.transferId), transfer)
    const persisted = await restarted.loadTransfer(transfer.transferId)
    assert.ok(persisted?.token)
    assert.equal(persisted?.token?.encodedToken, transfer.token!.encodedToken)
    const reconcile = (current: typeof transfer) =>
      restarted.reconcileRecipientDelivery({
        transfer: current,
        submission,
        client: {
          getDurableRecipientDeliveryStatus: async () => recipientStatus(submission, 'credited'),
          submitDurableRecipientDelivery: async () => {
            posts += 1
            throw new Error('credited delivery must not post')
          },
        },
        acknowledge: (status) => status.state === 'credited',
      })

    const result = await reconcile(persisted)
    assert.equal(posts, 0)
    assert.equal(result.transfer.deliveryState, 'recipient-acknowledged')
    assert.equal(result.transfer.recipientReceipt?.receiveOperationId, 'receive-1')
    assert.equal(result.transfer.recipientReceipt?.receivedResultFingerprint, undefined)
    assert.deepEqual(
      await restarted.acknowledgeRecipientReceipt({
        transfer,
        receipt: { ...result.transfer.recipientReceipt!, receiveOperationId: 'later' },
      }),
      result.transfer,
    )
    const replay = await reconcile(result.transfer)
    assert.deepEqual(replay, { transfer: result.transfer, status: null })
    const activity = await fixture.activity()
    assert.equal(activity.length, 1)
    assert.equal(activity[0]?.id, `score:${metadata.deliveryId}`)
    assert.equal(activity[0]?.type, 'score_purchase')
    assert.equal(activity[0]?.amountSubunits, 8000)
    assert.deepEqual(await fixture.activity(), activity)
    assert.equal(await fixture.activitySequence(), undefined)
    const item = activity[0]!
    await withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, Date.now(), (db) => {
      new NativeActivitySqlite(db).upsert({
        walletId: item.walletId!,
        item,
        origin: 'relay',
        sourceId: 'nip78:test',
      })
    })
    assert.deepEqual(await fixture.activity(), activity)
    assert.equal(
      (await fixture.transfer(transfer.transferId))?.deliveryState,
      'recipient-acknowledged',
    )
  } finally {
    await fixture.close()
  }
})

test('Score delivery pointer blocks repeated preflight and retires only after the purchase epoch advances', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const firstId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const first = await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: firstId,
      amountMsat: 8_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    assert.deepEqual(first, { transferId: firstId, amountMsat: 8_000, purchasedTotalEpoch: 3 })
    const restarted = fixture.coordinatorFor(fixture.fence, Date.now())
    const reused = await Promise.all([
      fixture.coordinator.preflightParticipationScoreDelivery({
        transferId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        amountMsat: 7_000,
        purchasedTotal: 3,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
      }),
      restarted.preflightParticipationScoreDelivery({
        transferId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        amountMsat: 9_000,
        purchasedTotal: 3,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
      }),
    ])
    for (const pointer of reused) {
      assert.equal(pointer.transferId, first.transferId)
      assert.equal(pointer.amountMsat, first.amountMsat)
      assert.equal(pointer.purchasedTotalEpoch, first.purchasedTotalEpoch)
    }
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: first.transferId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const transfer = await restarted.execute({
      transferId: first.transferId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    assert.ok(transfer.token)
    const nonterminal = await restarted.preflightParticipationScoreDelivery({
      transferId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      amountMsat: 6_000,
      purchasedTotal: 4,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    assert.equal(nonterminal.transferId, first.transferId)
    assert.equal(nonterminal.amountMsat, first.amountMsat)
    assert.equal(nonterminal.purchasedTotalEpoch, first.purchasedTotalEpoch)
    const submission = createParticipationScoreDeliverySubmission({
      metadata,
      token: transfer.token.encodedToken,
    })
    await restarted.reconcileRecipientDelivery({
      transfer,
      submission,
      client: {
        getDurableRecipientDeliveryStatus: async () => recipientStatus(submission, 'credited'),
        submitDurableRecipientDelivery: async () => {
          throw new Error('credited Score delivery must not post')
        },
      },
      acknowledge: (status) => status.state === 'credited',
    })

    const secondId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const next = await restarted.preflightParticipationScoreDelivery({
      transferId: secondId,
      amountMsat: 6_000,
      purchasedTotal: 4,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })

    assert.deepEqual(next, { transferId: secondId, amountMsat: 6_000, purchasedTotalEpoch: 4 })
    assert.equal(await restarted.loadTransfer(firstId), null)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(
      await fixture.hasArtifact(deriveDurableCustodyArtifactFingerprint(transfer)),
      false,
    )
  } finally {
    await fixture.close()
  }
})

test('standalone Score preflight rejects a competing quote while automatic retry keeps pointer reuse', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const first = await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: '12121212-1212-4212-8212-121212121212',
      amountMsat: 8_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    const exactRetry = await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: first.transferId,
      amountMsat: first.amountMsat,
      purchasedTotal: first.purchasedTotalEpoch,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requireExactRequest: true,
    })
    assert.equal(exactRetry.transferId, first.transferId)
    assert.equal(exactRetry.amountMsat, first.amountMsat)
    assert.equal(exactRetry.purchasedTotalEpoch, first.purchasedTotalEpoch)

    await assert.rejects(
      fixture.coordinator.preflightParticipationScoreDelivery({
        transferId: '34343434-3434-4434-8434-343434343434',
        amountMsat: 7_000,
        purchasedTotal: 3,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
        requireExactRequest: true,
      }),
      /conflicts with the active delivery/,
    )

    const automaticRetry = await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: '56565656-5656-4565-8565-565656565656',
      amountMsat: 6_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    assert.equal(automaticRetry.transferId, first.transferId)
    assert.equal(automaticRetry.amountMsat, first.amountMsat)
    assert.equal(automaticRetry.purchasedTotalEpoch, first.purchasedTotalEpoch)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
  } finally {
    await fixture.close()
  }
})

test('standalone Score preparation keeps fee failures unbound and admits a fresh smaller purchase', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const blockedMetadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '61616161-6161-4161-8161-616161616161',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const overCapWallet = fixture.scoreWallet(async () => {
      throw new Error('fee rejection must happen before mint dispatch')
    })
    const overCapPrepare = overCapWallet.prepareSwapToSend!
    overCapWallet.prepareSwapToSend = async (...args) => ({
      ...(await overCapPrepare(...args)),
      fees: Amount.from(2),
    })
    await assert.rejects(
      fixture.coordinator.executeParticipationScore({
        transferId: '61616161-6161-4161-8161-616161616161',
        amountMsat: 8_000,
        purchasedTotalEpoch: 3,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
        wallet: overCapWallet,
        deliveryIntent: participationScoreDeliveryIntent({
          accountSubject: blockedMetadata.accountSubject,
          productBindingSha256: blockedMetadata.productBindingSha256,
          tokenBytesLimit: deriveDurableRecipientTokenAllowance(blockedMetadata),
        }),
        maxWalletDebitMsat: 8_001,
      }),
      /approved maximum/,
    )
    assert.equal(await fixture.count('daemon_participation_score_delivery_pointers'), 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('target_proof_operations'), 0)
    assert.equal(await fixture.count('custody_active_work'), 0)

    const sendOutputs = [2_048, 1_024, 512, 256, 128, 32].map((amount, index) =>
      OutputData.createSingleData(
        amount,
        MSAT_KEYSET_ID,
        `small-score-send-${index}`,
        BigInt(70 + index),
      ),
    )
    const keepOutputs = [2_048, 1_024, 512, 128, 64, 32].map((amount, index) =>
      OutputData.createSingleData(
        amount,
        MSAT_KEYSET_ID,
        `small-score-keep-${index}`,
        BigInt(80 + index),
      ),
    )
    const smallWallet = fixture.scoreWallet(
      async () => ({
        keep: keepOutputs.map((output) => signedProof(output, MSAT_KEYS)),
        send: sendOutputs.map((output) => signedProof(output, MSAT_KEYS)),
      }),
      CheckStateEnum.UNSPENT,
      { sendOutputs, keepOutputs },
      4_000,
    )
    const smallPrepare = smallWallet.prepareSwapToSend!
    smallWallet.prepareSwapToSend = async (...args) => ({
      ...(await smallPrepare(...args)),
      fees: Amount.from(2),
    })
    const deliveryId = '62626262-6262-4262-8262-626262626262'
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '4000',
    })
    const transfer = await fixture.coordinator.executeParticipationScore({
      transferId: deliveryId,
      amountMsat: 4_000,
      purchasedTotalEpoch: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      wallet: smallWallet,
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
      maxWalletDebitMsat: 4_002,
    })
    assert.equal(transfer.deliveryState, 'delivery-pending')
    assert.equal(await fixture.count('daemon_participation_score_delivery_pointers'), 1)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 1)
    assert.equal(await fixture.count('custody_active_work'), 0)
  } finally {
    await fixture.close()
  }
})

test('standalone Score pointer rolls back with failed preparation and preserves a conflicting automatic pointer', async () => {
  const failedFixture = await createFixture({ scoreFunds: true })
  try {
    const deliveryId = '63636363-6363-4363-8363-636363636363'
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const wallet = failedFixture.scoreWallet(async () => ({
      keep: failedFixture.scoreKeepProofs,
      send: failedFixture.scoreSendProofs,
    }))
    await failedFixture.installOutgoingTransferAbort('insert')
    await assert.rejects(
      failedFixture.coordinator.executeParticipationScore({
        transferId: deliveryId,
        amountMsat: 8_000,
        purchasedTotalEpoch: 3,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
        wallet,
        deliveryIntent: participationScoreDeliveryIntent({
          accountSubject: metadata.accountSubject,
          productBindingSha256: metadata.productBindingSha256,
          tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
        }),
        maxWalletDebitMsat: 8_000,
      }),
      /outgoing transfer insert fault/,
    )
    await failedFixture.removeOutgoingTransferAbort('insert')
    assert.equal(await failedFixture.count('daemon_participation_score_delivery_pointers'), 0)
    assert.equal(await failedFixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await failedFixture.count('target_proof_operations'), 0)
    assert.equal(await failedFixture.count('custody_active_work'), 0)
  } finally {
    await failedFixture.removeOutgoingTransferAbort('insert')
    await failedFixture.close()
  }

  const conflictFixture = await createFixture({ scoreFunds: true })
  try {
    const automaticId = '64646464-6464-4464-8464-646464646464'
    await conflictFixture.coordinator.preflightParticipationScoreDelivery({
      transferId: automaticId,
      amountMsat: 8_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    const competingId = '65656565-6565-4565-8565-656565656565'
    const competingMetadata = createParticipationScoreDeliveryMetadata({
      deliveryId: competingId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    await assert.rejects(
      conflictFixture.coordinator.executeParticipationScore({
        transferId: competingId,
        amountMsat: 8_000,
        purchasedTotalEpoch: 4,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
        wallet: conflictFixture.scoreWallet(async () => {
          throw new Error('conflicting automatic pointer must not dispatch')
        }),
        deliveryIntent: participationScoreDeliveryIntent({
          accountSubject: competingMetadata.accountSubject,
          productBindingSha256: competingMetadata.productBindingSha256,
          tokenBytesLimit: deriveDurableRecipientTokenAllowance(competingMetadata),
        }),
        maxWalletDebitMsat: 8_000,
      }),
      /conflicts with the active delivery/,
    )
    const preserved = await conflictFixture.coordinator.preflightParticipationScoreDelivery({
      transferId: competingId,
      amountMsat: 4_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    assert.equal(preserved.transferId, automaticId)
    assert.equal(await conflictFixture.count('daemon_participation_score_delivery_pointers'), 1)
    assert.equal(await conflictFixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await conflictFixture.count('target_proof_operations'), 0)
    assert.equal(await conflictFixture.count('custody_active_work'), 0)
  } finally {
    await conflictFixture.close()
  }
})

test('standalone Score exact retry recovers the same prepared transfer', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const deliveryId = '66666666-6666-4666-8666-666666666666'
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const intent = participationScoreDeliveryIntent({
      accountSubject: metadata.accountSubject,
      productBindingSha256: metadata.productBindingSha256,
      tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
    })
    let mintCalls = 0
    let preparationCalls = 0
    const wallet = fixture.scoreWallet(async () => {
      mintCalls += 1
      if (mintCalls === 1) throw new Error('mint response was interrupted')
      return { keep: fixture.scoreKeepProofs, send: fixture.scoreSendProofs }
    })
    const prepare = wallet.prepareSwapToSend
    wallet.prepareSwapToSend = async (...args) => {
      preparationCalls += 1
      return prepare(...args)
    }
    const input = {
      transferId: deliveryId,
      amountMsat: 8_000,
      purchasedTotalEpoch: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      wallet,
      deliveryIntent: intent,
      maxWalletDebitMsat: 8_000,
    }
    await assert.rejects(fixture.coordinator.executeParticipationScore(input), /interrupted/)
    assert.equal(preparationCalls, 1)
    const prepared = await fixture.transfer(deliveryId)
    assert.ok(prepared)
    assert.equal(prepared.deliveryState, 'prepared')
    const pointer = await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: deliveryId,
      amountMsat: 8_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requireExactRequest: true,
    })
    assert.equal(pointer.transferId, deliveryId)
    const retried = await fixture.coordinator.executeParticipationScore(input)
    assert.equal(retried.deliveryState, 'delivery-pending')
    assert.equal(preparationCalls, 1)
    assert.equal(mintCalls, 2)
    assert.equal(await fixture.count('daemon_participation_score_delivery_pointers'), 1)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 1)
  } finally {
    await fixture.close()
  }
})

test('standalone Score admits a distinct purchase after the prior purchase is credited', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const firstId = '67676767-6767-4767-8767-676767676767'
    const firstMetadata = createParticipationScoreDeliveryMetadata({
      deliveryId: firstId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const firstIntent = participationScoreDeliveryIntent({
      accountSubject: firstMetadata.accountSubject,
      productBindingSha256: firstMetadata.productBindingSha256,
      tokenBytesLimit: deriveDurableRecipientTokenAllowance(firstMetadata),
    })
    const firstWallet = fixture.scoreWallet(async () => ({
      keep: fixture.scoreKeepProofs,
      send: fixture.scoreSendProofs,
    }))
    const firstTransfer = await fixture.coordinator.executeParticipationScore({
      transferId: firstId,
      amountMsat: 8_000,
      purchasedTotalEpoch: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      wallet: firstWallet,
      deliveryIntent: firstIntent,
      maxWalletDebitMsat: 8_000,
    })
    assert.ok(firstTransfer.token)
    const firstSubmission = createParticipationScoreDeliverySubmission({
      metadata: firstMetadata,
      token: firstTransfer.token.encodedToken,
    })
    const firstCredit = await fixture.coordinator.reconcileRecipientDelivery({
      transfer: firstTransfer,
      submission: firstSubmission,
      client: {
        getDurableRecipientDeliveryStatus: async () => recipientStatus(firstSubmission, 'credited'),
        submitDurableRecipientDelivery: async () => {
          throw new Error('credited Score status must not repost')
        },
      },
      acknowledge: (status) => status.state === 'credited',
    })
    assert.equal(firstCredit.transfer.deliveryState, 'recipient-acknowledged')

    const sendOutputs = [2_048, 1_024, 512, 256, 128, 32].map((amount, index) =>
      OutputData.createSingleData(
        amount,
        MSAT_KEYSET_ID,
        `next-score-send-${index}`,
        BigInt(90 + index),
      ),
    )
    const keepOutputs = [2_048, 1_024, 512, 128, 64, 32].map((amount, index) =>
      OutputData.createSingleData(
        amount,
        MSAT_KEYSET_ID,
        `next-score-keep-${index}`,
        BigInt(100 + index),
      ),
    )
    const secondId = '68686868-6868-4868-8868-686868686868'
    const secondMetadata = createParticipationScoreDeliveryMetadata({
      deliveryId: secondId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '4000',
    })
    const secondWallet = fixture.scoreWallet(
      async () => ({
        keep: keepOutputs.map((output) => signedProof(output, MSAT_KEYS)),
        send: sendOutputs.map((output) => signedProof(output, MSAT_KEYS)),
      }),
      CheckStateEnum.UNSPENT,
      { sendOutputs, keepOutputs },
      4_000,
    )
    const secondTransfer = await fixture.coordinator.executeParticipationScore({
      transferId: secondId,
      amountMsat: 4_000,
      purchasedTotalEpoch: 4,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      wallet: secondWallet,
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: secondMetadata.accountSubject,
        productBindingSha256: secondMetadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(secondMetadata),
      }),
      maxWalletDebitMsat: 4_000,
    })
    assert.ok(secondTransfer.token)
    const secondSubmission = createParticipationScoreDeliverySubmission({
      metadata: secondMetadata,
      token: secondTransfer.token.encodedToken,
    })
    const secondCredit = await fixture.coordinator.reconcileRecipientDelivery({
      transfer: secondTransfer,
      submission: secondSubmission,
      client: {
        getDurableRecipientDeliveryStatus: async () =>
          recipientStatus(secondSubmission, 'credited'),
        submitDurableRecipientDelivery: async () => {
          throw new Error('credited Score status must not repost')
        },
      },
      acknowledge: (status) => status.state === 'credited',
    })
    assert.equal(secondCredit.transfer.deliveryState, 'recipient-acknowledged')
    assert.equal(await fixture.transfer(firstId), null)
    assert.equal((await fixture.transfer(secondId))?.deliveryState, 'recipient-acknowledged')
    const active = await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: secondId,
      amountMsat: 4_000,
      purchasedTotal: 4,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requireExactRequest: true,
    })
    assert.equal(active.transferId, secondId)
    assert.equal(await fixture.count('daemon_participation_score_delivery_pointers'), 1)
  } finally {
    await fixture.close()
  }
})

test('Score delivery pointer retires an advanced orphan before reserving the next delivery', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const orphanId = 'f1111111-1111-4111-8111-111111111111'
    await fixture.coordinator.preflightParticipationScoreDelivery({
      transferId: orphanId,
      amountMsat: 8_000,
      purchasedTotal: 3,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
    })
    const next = await fixture
      .coordinatorFor(fixture.fence, Date.now())
      .preflightParticipationScoreDelivery({
        transferId: 'f2222222-2222-4222-8222-222222222222',
        amountMsat: 7_000,
        purchasedTotal: 4,
        accountSubject: 'subject-1',
        mintUrl: MINT_URL,
      })

    assert.deepEqual(next, {
      transferId: 'f2222222-2222-4222-8222-222222222222',
      amountMsat: 7_000,
      purchasedTotalEpoch: 4,
    })
    assert.equal(await fixture.coordinator.loadTransfer(orphanId), null)
  } finally {
    await fixture.close()
  }
})

test('recipient recovery schedules the minted current revision after a status failure', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: 'f3333333-3333-4333-8333-333333333333',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: metadata.deliveryId,
          amountMsat: 8_000,
          mintUrl: MINT_URL,
          wallet: fixture.scoreWallet(async () => {
            throw new Error('mint response was interrupted')
          }),
          deliveryIntent: participationScoreDeliveryIntent({
            accountSubject: metadata.accountSubject,
            productBindingSha256: metadata.productBindingSha256,
            tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
          }),
        }),
      /mint response was interrupted/,
    )
    const prepared = await fixture.transfer(metadata.deliveryId)
    assert.equal(prepared?.deliveryState, 'prepared')

    const recovery = await fixture.coordinator.recoverDue({
      walletFor: async () =>
        fixture.scoreWallet(async () => ({
          keep: fixture.scoreKeepProofs,
          send: fixture.scoreSendProofs,
        })),
      recipientClient: {
        getDurableRecipientDeliveryStatus: async () => {
          throw new Error('engine status is unavailable')
        },
        submitDurableRecipientDelivery: async () => {
          throw new Error('status failure must contain this row before POST')
        },
      },
      recipientSubmission: (transfer) => {
        assert.equal(transfer.deliveryState, 'delivery-pending')
        assert.ok(transfer.token)
        return createParticipationScoreDeliverySubmission({
          metadata,
          token: transfer.token!.encodedToken,
        })
      },
      acknowledgeRecipientStatus: (status) => status.state === 'credited',
    })

    assert.equal(recovery.recovered.length, 0)
    assert.equal(recovery.pending.length, 1)
    assert.equal(recovery.pending[0]?.transferId, metadata.deliveryId)
    assert.match(recovery.pending[0]?.error ?? '', /engine status is unavailable/)
    const persisted = await fixture.transfer(metadata.deliveryId)
    assert.equal(persisted?.deliveryState, 'delivery-pending')
    assert.equal(persisted?.revision, (prepared?.revision ?? 0) + 2)
    assert.equal(persisted?.recovery.attemptCount, (prepared?.recovery.attemptCount ?? 0) + 1)
  } finally {
    await fixture.close()
  }
})

test('recipient delivery posts an absent exact token once and recovers an ambiguous POST from status', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '22222222-2222-4222-8222-222222222222',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const transfer = await fixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    assert.ok(transfer.token)
    const submission = createParticipationScoreDeliverySubmission({
      metadata,
      token: transfer.token!.encodedToken,
    })
    let reads = 0
    let posted: string | null = null
    const result = await fixture.coordinator.reconcileRecipientDelivery({
      transfer,
      submission,
      client: {
        getDurableRecipientDeliveryStatus: async () => {
          reads += 1
          return reads === 1 ? null : recipientStatus(submission, 'credited')
        },
        submitDurableRecipientDelivery: async (exact) => {
          posted = exact.token
          throw new Error('response lost')
        },
      },
      acknowledge: (status) => status.state === 'credited',
    })

    assert.equal(posted, transfer.token!.encodedToken)
    assert.equal(reads, 2)
    assert.equal(result.transfer.deliveryState, 'recipient-acknowledged')
  } finally {
    await fixture.close()
  }
})

test('recipient delivery retries an authenticated pending state with the exact stored token', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '23232323-2323-4232-8232-232323232323',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const transfer = await fixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    assert.ok(transfer.token)
    const submission = createParticipationScoreDeliverySubmission({
      metadata,
      token: transfer.token.encodedToken,
    })
    const retrySubmissions: DurableRecipientDeliverySubmission[] = []
    let statusReads = 0
    const result = await fixture.coordinator.reconcileRecipientDelivery({
      transfer,
      submission,
      client: {
        getDurableRecipientDeliveryStatus: async () => {
          statusReads += 1
          return recipientStatus(submission, 'pending')
        },
        submitDurableRecipientDelivery: async (exact) => {
          retrySubmissions.push(exact)
          return recipientStatus(exact, 'pending')
        },
      },
      acknowledge: (status) => status.state === 'credited',
    })
    assert.equal(retrySubmissions.length, 1)
    assert.deepEqual(retrySubmissions[0], submission)
    assert.equal(statusReads, 2)
    assert.equal(result.status?.state, 'pending')
    assert.equal(result.transfer.deliveryState, 'delivery-pending')
    const retry = (missing: boolean) =>
      fixture.coordinator.reconcileRecipientDelivery({
        transfer: result.transfer,
        submission,
        client: {
          getDurableRecipientDeliveryStatus: async () =>
            missing ? null : recipientStatus(submission, 'pending'),
          submitDurableRecipientDelivery: async () => recipientStatus(submission, 'pending'),
        },
        acknowledge: () => true,
      })
    await assert.rejects(retry(false), /acknowledgement is pending/)
    const absent = await retry(true)
    assert.equal(absent.status, null)
    assert.equal(absent.transfer.deliveryState, 'delivery-pending')
    assert.equal(absent.transfer.recovery.attemptCount, 2)
  } finally {
    await fixture.close()
  }
})

test('received recipient delivery remains nonterminal and retries from its admitted revision', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: 'abababab-abab-4bab-8bab-abababababab',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const admitted = await fixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    assert.ok(admitted.token)
    const submission = createParticipationScoreDeliverySubmission({
      metadata,
      token: admitted.token.encodedToken,
    })
    const result = await fixture.coordinator.reconcileRecipientDelivery({
      transfer: admitted,
      submission,
      client: {
        getDurableRecipientDeliveryStatus: async () => recipientStatus(submission, 'received'),
        submitDurableRecipientDelivery: async () => {
          throw new Error('received delivery must not post')
        },
      },
      acknowledge: (status) => status.state === 'credited',
    })

    assert.equal(result.status?.state, 'received')
    assert.equal(result.transfer.deliveryState, 'delivery-pending')
    assert.equal(result.transfer.revision, admitted.revision + 1)
    assert.equal((await fixture.transfer(admitted.transferId))?.revision, result.transfer.revision)
    const retry = (late: boolean): Promise<unknown> =>
      fixture.coordinator.reconcileRecipientDelivery({
        transfer: result.transfer,
        submission,
        client: {
          getDurableRecipientDeliveryStatus: async () => {
            if (late) await retry(false)
            return recipientStatus(submission, late ? 'credited' : 'received')
          },
          submitDurableRecipientDelivery: async () => assert.fail(),
        },
        acknowledge: (status) => status.state === 'credited',
      })
    await assert.rejects(retry(true), /authority conflicts/)
    assert.equal((await fixture.transfer(admitted.transferId))?.recipientReceipt, null)
  } finally {
    await fixture.close()
  }
})

test('recipient delivery rejects a persisted transfer with a conflicting exact tuple', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '33333333-3333-4333-8333-333333333333',
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const intent = participationScoreDeliveryIntent({
      accountSubject: metadata.accountSubject,
      productBindingSha256: metadata.productBindingSha256,
      tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
    })
    const transfer = await fixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: intent,
    })
    assert.ok(transfer.token)
    const submission = createParticipationScoreDeliverySubmission({
      metadata: { ...metadata, accountSubject: 'other-subject' },
      token: transfer.token!.encodedToken,
    })
    await assert.rejects(
      () =>
        fixture.coordinator.reconcileRecipientDelivery({
          transfer,
          submission,
          client: {
            getDurableRecipientDeliveryStatus: async () => null,
            submitDurableRecipientDelivery: async () => recipientStatus(submission, 'pending'),
          },
          acknowledge: (status) => status.state === 'credited',
        }),
      /conflicts/,
    )

    let statusReads = 0
    let posts = 0
    const foreignToken = createParticipationScoreDeliverySubmission({
      metadata,
      token: 'cashuBother-token',
    })
    const exact = createParticipationScoreDeliverySubmission({
      metadata,
      token: transfer.token.encodedToken,
    })
    for (const change of [
      { deliveryId: '44444444-4444-4444-8444-444444444444' },
      { accountSubject: 'other-subject' },
      { productBindingSha256: 'f'.repeat(64) },
      { mintUrl: 'https://other.example' },
      { unit: 'sat' },
      { requestedAmount: '9000' },
      { tokenSha256: foreignToken.tokenSha256 },
      { tokenEncodedLength: foreignToken.tokenEncodedLength },
      { token: foreignToken.token },
    ]) {
      await assert.rejects(
        fixture.coordinator.reconcileRecipientDelivery({
          transfer,
          submission: { ...exact, ...change } as typeof exact,
          client: {
            getDurableRecipientDeliveryStatus: async () => {
              statusReads += 1
              return recipientStatus(foreignToken, 'pending')
            },
            submitDurableRecipientDelivery: async () => {
              posts += 1
              return recipientStatus(foreignToken, 'pending')
            },
          },
          acknowledge: () => false,
        }),
        /recipient delivery conflicts/,
      )
    }
    assert.equal(statusReads, 0)
    assert.equal(posts, 0)
  } finally {
    await fixture.close()
  }
})

test('post-mint failure remains recoverable from its exact persisted operation without selecting new proofs', async () => {
  await recoverAfterLoss(5)
  await recoverAfterLoss(8)
})

async function recoverAfterLoss(amountMsat: number) {
  const fixture = await createFixture()
  try {
    let selected = 0
    const sendOutputs = [OutputData.createSingleData(8, KEYSET_ID, 'exact', 5n)]
    const plan = amountMsat === 8 ? { sendOutputs, keepOutputs: [] } : undefined
    const lose = async () => {
      selected++
      throw new Error('response lost after mint')
    }
    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'outgoing-recover',
          amountMsat,
          mintUrl: MINT_URL,
          wallet: fixture.wallet(lose, CheckStateEnum.UNSPENT, plan, 'msat', amountMsat),
        }),
      /response lost after mint/,
    )
    const prepared = await fixture.transfer('outgoing-recover')
    assert.ok(prepared)
    const recovered = await fixture.coordinator.recover({
      transfer: prepared!,
      amountMsat,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => {
        throw new Error('recovery must not select or mint a new plan')
      }, CheckStateEnum.SPENT),
    })
    assert.equal(selected, 1)
    assert.ok(recovered.token)
    assert.equal(await fixture.count('target_wallet_proofs'), amountMsat === 8 ? 0 : 2)
  } finally {
    await fixture.close()
  }
}

test('ADR-036: a refused send with a signed planned output and UNSPENT inputs releases them', async () => {
  const restored: string[][] = []
  const fixture = await createFixture({
    restore: async (payload) => {
      restored.push(payload.outputs.map(({ B_ }) => B_))
      return signedRestore(payload)
    },
  })
  try {
    const refused = await fixture.coordinator.execute({
      transferId: 'outgoing-refused',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => {
        throw new MintOperationError(11003, 'outputs already signed')
      }),
    })
    assert.equal(refused.deliveryState, 'refused')
    assert.equal(restored.length, 1)
    await withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, Date.now(), (db) => {
      const store = new DurableOutgoingCashuSqliteStore(db)
      const scopeId = fixture.fence.scopeId
      const { custodyOperationId } = store.get(scopeId, refused.transferId)!
      const put = (transfer: typeof refused) =>
        store.put({ scopeId, custodyOperationId, transfer, nowMs: Date.now() })
      put(refused)
      assert.throws(
        () => put({ ...refused, deliveryState: 'prepared', revision: refused.revision + 1 }),
        /integrity conflict/,
      )
    })
    assert.equal((await fixture.transfer('outgoing-refused'))?.deliveryState, 'refused')
    assert.equal(await fixture.custodySelectability(fixture.inputProof), 'selectable')
    const target = walletProofSnapshot(await readState(), fixture.inputProof)
    assert.deepEqual([target?.state, target?.reservedBy], ['available', null])
    await assertWithdrawalActivity(fixture, 'Failed', 0)
    // A refused send is terminal. Recovery sends nothing to the mint again.
    const recovered = await fixture.coordinator.recover({
      transfer: refused,
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => {
        throw new Error('a refused send must not reach the mint again')
      }),
    })
    assert.equal(recovered.deliveryState, 'refused')
    assert.equal(restored.length, 1)
  } finally {
    await fixture.close()
  }
})

test('ADR-036: a refused send keeps its inputs locked for PENDING, unknown and transport errors', async () => {
  for (const [state, error] of [
    [CheckStateEnum.PENDING, new MintOperationError(11003, 'outputs already signed')],
    ['UNKNOWN' as CheckStateEnum, new MintOperationError(11008, 'outputs already signed')],
    [CheckStateEnum.UNSPENT, new TypeError('fetch failed')],
  ] as const) {
    const fixture = await createFixture({ restore: signedRestore })
    try {
      await assert.rejects(
        () =>
          fixture.coordinator.execute({
            transferId: 'outgoing-kept',
            amountMsat: 5,
            mintUrl: MINT_URL,
            wallet: fixture.wallet(async () => {
              throw error
            }, state),
          }),
        (thrown) => thrown === error,
      )
      assert.equal((await fixture.transfer('outgoing-kept'))?.deliveryState, 'prepared')
      assert.equal(await fixture.custodySelectability(fixture.inputProof), 'locked')
    } finally {
      await fixture.close()
    }
  }
})

test('ADR-036: two recoveries of one refused send settle it once and never resend the swap', async () => {
  const fixture = await createFixture({ restore: signedRestore })
  try {
    const transport = new TypeError('fetch failed')
    const send = { transferId: 'outgoing-concurrent', amountMsat: 5, mintUrl: MINT_URL }
    const failing = fixture.wallet(async () => {
      throw transport
    })
    await assert.rejects(() => fixture.coordinator.execute({ ...send, wallet: failing }))
    const prepared = (await fixture.transfer(send.transferId))!
    let swaps = 0
    const refusing = () =>
      fixture.wallet(async () => {
        swaps += 1
        throw new MintOperationError(11003, 'outputs already signed')
      })
    // A failed run must leave the next run in the queue when another wake arrives.
    const recover = (wallet = refusing()) =>
      fixture.coordinator.recover({ ...send, transfer: prepared, wallet })
    const interrupted = recover(failing)
    const next = recover()
    await assert.rejects(interrupted, transport)
    const runs = await Promise.all([next, recover()])
    assert.deepEqual(
      runs.map(({ deliveryState }) => deliveryState),
      ['refused', 'refused'],
    )
    assert.equal(swaps, 1)
  } finally {
    await fixture.close()
  }
})

test('ADR-049: a prepared send of a version 19 profile decodes after the upgrade, and a refusal releases it', async () => {
  const fixture = await createFixture({ restore: signedRestore })
  try {
    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'release9-send',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet: fixture.wallet(async () => {
            throw new TypeError('fetch failed')
          }),
        }),
      /fetch failed/,
    )
    predecessorProfile(fixture.directory, 19)
    assert.equal(await upgradeDaemonProfileSchema(fixture.directory), 'upgraded')
    const prepared = await fixture.transfer('release9-send')
    assert.equal(prepared?.deliveryState, 'prepared')
    const recovery = await fixture.coordinator.recoverDue({
      walletFor: async () =>
        fixture.wallet(async () => {
          throw new MintOperationError(11008, 'outputs already signed')
        }),
    })
    assert.deepEqual(recovery.recovered, ['release9-send'])
    assert.equal((await fixture.transfer('release9-send'))?.deliveryState, 'refused')
    assert.equal(await fixture.custodySelectability(fixture.inputProof), 'selectable')
  } finally {
    await fixture.close()
  }
})

test('automatic recovery classifies a persisted bearer token without minting or emitting it', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-auto',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    let wallets = 0
    let checks = 0
    let spent = 0
    let wrongType = false
    const recover = (at: number) =>
      fixture.coordinatorFor(fixture.fence, at).recoverDue({
        walletFor: async (url, unit) => {
          assert.deepEqual([url, unit], [MINT_URL, 'msat'])
          wallets += 1
          const wallet = fixture.wallet(async () => {
            throw new Error('automatic recovery must not mint or present a token')
          })
          return {
            ...wallet,
            checkProofsStates: async (proofs) => {
              checks += 1
              return proofs.map((proof, index) => ({
                Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
                state: (wrongType
                  ? [CheckStateEnum.SPENT]
                  : index < spent
                    ? CheckStateEnum.SPENT
                    : CheckStateEnum.UNSPENT) as CheckStateEnum,
                witness: null,
              }))
            },
          }
        },
      })
    const result = await recover(Date.now())
    const persisted = await fixture.transfer(transfer.transferId)
    assert.equal(wallets, 1)
    assert.equal(checks, 1)
    assert.deepEqual(result.recovered, [])
    assert.equal(persisted?.token?.unspentProofs?.length, 2)
    assert.deepEqual(result.pending, [])
    assert.equal(result.hasMore, false)
    assert.equal(result.hasPending, true)
    assert.equal(result.hasBlockingPending, false)
    assert.equal(persisted?.deliveryState, 'delivery-pending')
    assert.equal(persisted?.recovery.attemptCount, 1)
    assert.ok((persisted?.recovery.dueAtMs ?? 0) > 0)
    const futureDue = await fixture.coordinator.recoverDue({
      walletFor: async () => {
        throw new Error('future-due transfer must not open a wallet')
      },
    })
    assert.deepEqual(futureDue.pending, [])
    assert.equal(futureDue.hasMore, false)
    assert.equal(futureDue.hasPending, true)
    assert.equal(futureDue.hasBlockingPending, false)
    spent = 1
    assert.deepEqual((await recover(persisted.recovery.dueAtMs)).recovered, [])
    const partial = await fixture.transfer(transfer.transferId)
    assert.equal(partial?.deliveryState, 'bearer-partial')
    assert.equal(partial.token?.unspentProofs?.length, 1)
    spent = 2
    wrongType = true
    assert.deepEqual((await recover(partial.recovery.dueAtMs)).recovered, [])
    const waiting = await fixture.transfer(transfer.transferId)
    assert.equal(waiting?.deliveryState, 'bearer-partial')
    wrongType = false
    assert.deepEqual((await recover(waiting.recovery.dueAtMs)).recovered, [transfer.transferId])
    assert.equal((await fixture.transfer(transfer.transferId))?.deliveryState, 'bearer-spent')
  } finally {
    await fixture.close()
  }
})

test('automatic recovery retries every transfer in a malformed proof-state response chunk', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-malformed-state-response',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const before = await fixture.transfer(transfer.transferId)
    let mintCalls = 0
    const result = await fixture.coordinator.recoverDue({
      walletFor: async () => {
        const wallet = fixture.wallet(async () => {
          mintCalls += 1
          throw new Error('automatic recovery must not mint')
        })
        return {
          ...wallet,
          checkProofsStates: async (proofs) =>
            proofs.slice(0, -1).map((proof) => ({
              Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
              state: CheckStateEnum.UNSPENT,
              witness: null,
            })),
        }
      },
    })

    const persisted = await fixture.transfer(transfer.transferId)
    assert.equal(mintCalls, 0)
    assert.deepEqual(result.recovered, [])
    assert.deepEqual(
      result.pending.map(({ transferId }) => transferId),
      [transfer.transferId],
    )
    assert.match(result.pending[0]?.error ?? '', /response length/i)
    assert.equal(persisted?.recovery.attemptCount, (before?.recovery.attemptCount ?? 0) + 1)
    assert.ok((persisted?.recovery.dueAtMs ?? 0) > (before?.recovery.dueAtMs ?? 0))
  } finally {
    await fixture.close()
  }
})

test('fresh explicit reclaim reactivates only its classified bearer proofs and admits exact successors', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-reclaim',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const successorOutputs = [
      OutputData.createSingleData(4, KEYSET_ID, 'reclaim-successor-four', 20n),
      OutputData.createSingleData(1, KEYSET_ID, 'reclaim-successor-one', 21n),
    ]
    const successors = successorOutputs.map((output) => signedProof(output))
    await fixture.advanceCounter(22)
    let checks = 0
    const reclaimed = await fixture.coordinator.reclaim({
      transferId: transfer.transferId,
      wallet: fixture.reclaimWallet({
        successorOutputs,
        successors,
        proofState: () => {
          checks += 1
          return CheckStateEnum.UNSPENT
        },
      }),
    })

    assert.equal(reclaimed.deliveryState, 'reclaimed')
    assert.equal(await fixture.count('custody_active_work'), 0)
    await withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, Date.now(), (db) => {
      const unverified = db.prepare('SELECT 1 FROM custody_proofs WHERE signature_verified = 0')
      assert.equal(unverified.get(), undefined)
    })
    const item = await assertWithdrawalActivity(fixture, 'Failed', 0)
    assert.equal(item.failureReason, 'Cancelled; funds reclaimed')
    assert.equal(checks, 2)
    await assert.rejects(
      () =>
        fixture.coordinator.classifyBearerTransfer({
          transferId: transfer.transferId,
          wallet: fixture.reclaimWallet({
            successorOutputs: [],
            successors: [],
            proofState: () => {
              throw new Error('reclaimed transfer must not query mint state')
            },
          }),
        }),
      /classification is not authorized/,
    )
    assert.equal(checks, 2)
    assert.equal(await fixture.custodySelectability(successors[0]!), 'retained')
    assert.equal(await fixture.targetWalletHasProof(successors[0]!), true)
    const predecessor = reclaimed.reclaim?.proofs[0]
    const evidence = reclaimed.reclaim?.completionEvidence
    assert.ok(predecessor)
    assert.ok(evidence)
    const identity = deriveDurableCustodyArtifactFingerprint({
      id: predecessor.id,
      secret: predecessor.secret,
      C: predecessor.C,
    })
    assert.equal(
      evidence.custodyRevisions.find((entry) => entry.proofIdentity === identity)?.revision,
      await fixture.custodyRevision(predecessor),
    )
  } finally {
    await fixture.close()
  }
})

test('fresh all-spent reclaim returns terminal success and repeats without mint work', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-already-spent',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    let checks = 0
    const firstWallet = fixture.reclaimWallet({
      successorOutputs: [],
      successors: [],
      proofState: () => {
        checks += 1
        return CheckStateEnum.SPENT
      },
    })
    firstWallet.prepareSwapToReceive = async () => {
      throw new Error('all-spent reclaim must not prepare a mint request')
    }

    const terminal = await fixture.coordinator.reclaim({
      transferId: transfer.transferId,
      wallet: firstWallet,
    })
    const retryWallet = fixture.reclaimWallet({
      successorOutputs: [],
      successors: [],
      proofState: () => {
        throw new Error('terminal reclaim retry must not classify again')
      },
    })
    const retry = await fixture.coordinator.reclaim({
      transferId: transfer.transferId,
      wallet: retryWallet,
    })

    assert.equal(checks, 1)
    assert.equal(terminal.deliveryState, 'bearer-spent')
    assert.equal(retry.deliveryState, 'bearer-spent')
    assert.equal(retry.revision, terminal.revision)
  } finally {
    await fixture.close()
  }
})

test('bearer classification persists exact all-spent state and terminal retries do no mint work', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-classify-spent',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const persistedBefore = await fixture.transfer(transfer.transferId)
    assert.ok(persistedBefore?.token)
    let checks = 0
    const wallet = fixture.reclaimWallet({
      successorOutputs: [],
      successors: [],
      proofState: () => {
        checks += 1
        return CheckStateEnum.SPENT
      },
    })
    wallet.prepareSwapToReceive = async () => {
      throw new Error('bearer classification must not prepare a reclaim')
    }
    wallet.completeSwap = async () => {
      throw new Error('bearer classification must not complete a swap')
    }
    wallet.send = async () => {
      throw new Error('bearer classification must not send')
    }
    wallet.receive = async () => {
      throw new Error('bearer classification must not receive')
    }

    const classified = await fixture.coordinator.classifyBearerTransfer({
      transferId: transfer.transferId,
      wallet,
    })
    const terminal = await fixture.transfer(transfer.transferId)
    const retry = await fixture.coordinator.classifyBearerTransfer({
      transferId: transfer.transferId,
      wallet: {
        ...wallet,
        checkProofsStates: async () => {
          throw new Error('terminal bearer retry must not query mint state')
        },
      },
    })

    assert.equal(checks, 1)
    assert.equal(classified.deliveryState, 'bearer-spent')
    await assertWithdrawalActivity(fixture, 'completed', 5)
    assert.equal(retry.deliveryState, 'bearer-spent')
    assert.equal(retry.tokenDigest, persistedBefore.token.sha256)
    assert.equal(Object.hasOwn(classified, 'token'), false)
    assert.equal(terminal?.deliveryState, 'bearer-spent')
    assert.equal((await fixture.transfer(transfer.transferId))?.revision, terminal?.revision)
  } finally {
    await fixture.close()
  }
})

test('bearer classification keeps an all-unspent token pending and does not prepare reclaim', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-classify-unspent',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const wallet = fixture.reclaimWallet({
      successorOutputs: [],
      successors: [],
      proofState: () => CheckStateEnum.UNSPENT,
    })
    wallet.prepareSwapToReceive = async () => {
      throw new Error('read-only bearer classification must not prepare a reclaim')
    }

    const classified = await fixture.coordinator.classifyBearerTransfer({
      transferId: transfer.transferId,
      wallet,
    })
    const persisted = await fixture.transfer(transfer.transferId)

    assert.equal(classified.deliveryState, 'delivery-pending')
    assert.equal(persisted?.deliveryState, 'delivery-pending')
    assert.equal(persisted?.reclaim, null)
    await assertWithdrawalActivity(fixture, 'pending', 5)
    assert.equal(persisted?.token?.unspentProofs?.length, transfer.token?.proofs.length)
  } finally {
    await fixture.close()
  }
})

test('malformed bearer proof-state response cannot terminalize the persisted token', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-classify-malformed',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const wallet = fixture.reclaimWallet({
      successorOutputs: [],
      successors: [],
      proofState: () => CheckStateEnum.SPENT,
    })
    wallet.checkProofsStates = async (proofs) =>
      proofs.map((proof, index) => ({
        Y:
          index === 0
            ? 'malformed-y'
            : hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
        state: CheckStateEnum.SPENT,
        witness: null,
      }))

    const classified = await fixture.coordinator.classifyBearerTransfer({
      transferId: transfer.transferId,
      wallet,
    })
    const persisted = await fixture.transfer(transfer.transferId)

    assert.equal(classified.deliveryState, 'delivery-pending')
    assert.equal(persisted?.deliveryState, 'delivery-pending')
    assert.ok(persisted?.token)
    assert.equal(persisted?.reclaim, null)
    await assertWithdrawalActivity(fixture, 'pending', 5)
  } finally {
    await fixture.close()
  }
})

test('bearer classification rejects recipient-ack transfers before querying the mint', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '44444444-4444-4444-8444-444444444444',
      accountSubject: 'subject-classify',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const transfer = await fixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fixture.scoreWallet(async () => ({
        keep: fixture.scoreKeepProofs,
        send: fixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    let checks = 0
    const wallet = fixture.scoreWallet(async () => ({
      keep: fixture.scoreKeepProofs,
      send: fixture.scoreSendProofs,
    }))
    wallet.checkProofsStates = async () => {
      checks += 1
      return []
    }

    await assert.rejects(
      () =>
        fixture.coordinator.classifyBearerTransfer({
          transferId: transfer.transferId,
          wallet,
        }),
      /classification is not authorized/,
    )
    assert.equal(checks, 0)
    assert.equal((await fixture.activity()).length, 0)
    assert.equal((await fixture.transfer(transfer.transferId))?.revision, transfer.revision)
  } finally {
    await fixture.close()
  }
})

test('recipient-spent reclaim terminalizes its linked receive operation in the same recovery action', async () => {
  const groups: Record<string, Proof[]> = { send: [] }
  const fixture = await createFixture({
    restoreOutputGroups: async () => groups,
  })
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-recipient-spent',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    let checks = 0
    const successorOutputs = [
      OutputData.createSingleData(4, KEYSET_ID, 'recipient-spent-four', 22n),
      OutputData.createSingleData(1, KEYSET_ID, 'recipient-spent-one', 23n),
    ]
    await fixture.advanceCounter(24)
    const reclaim = () =>
      fixture.coordinator.reclaim({
        transferId: transfer.transferId,
        wallet: fixture.reclaimWallet({
          successors: successorOutputs.map((output) => signedProof(output)),
          successorOutputs,
          proofState: () => {
            checks += 1
            return checks === 1 ? CheckStateEnum.UNSPENT : CheckStateEnum.SPENT
          },
        }),
      })

    assert.equal((await reclaim()).deliveryState, 'reclaim-prepared')
    groups.keep = []
    const recovery = await fixture.coordinator.recoverDue({
      walletFor: async () => fixture.wallet(async () => assert.fail(), CheckStateEnum.SPENT),
    })
    assert.deepEqual(recovery.recovered, [transfer.transferId])
    const terminal = await reclaim()
    assert.equal(terminal.deliveryState, 'bearer-spent')
    await assertWithdrawalActivity(fixture, 'completed', 5)
    assert.equal(terminal.reclaim, null)
    assert.equal(await fixture.activeReclaimWorkCount(), 0)
    await withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, Date.now(), (db) => {
      const row = db
        .prepare("SELECT operation_state FROM custody_operations WHERE wallet_stage = 'receive'")
        .get()
      assert.equal(row?.operation_state, 'aborted')
    })
  } finally {
    await fixture.close()
  }
})

test('preparation failure leaves the exact custody proof selectable and creates no transfer', async () => {
  const fixture = await createFixture()
  try {
    const wallet = fixture.wallet(async () => {
      throw new Error('completeSwap must not run after a preparation failure')
    })
    wallet.prepareSwapToSend = async () => {
      throw new Error('preparation failed before mint I/O')
    }

    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'outgoing-preparation-failure',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet,
        }),
      /preparation failed before mint I\/O/,
    )

    assert.equal(await fixture.transfer('outgoing-preparation-failure'), null)
    assert.equal(await fixture.custodySelectability(fixture.inputProof), 'selectable')
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
  } finally {
    await fixture.close()
  }
})

test('durable send rejects a mint result that differs from its persisted deterministic output plan', async () => {
  const fixture = await createFixture()
  try {
    const wallet = fixture.wallet(async () => ({
      keep: fixture.keepProofs,
      send: fixture.sendProofs,
    }))
    wallet.completeSwap = async () => ({ keep: [], send: [fixture.sendProofs[0]!] })
    const initialTargetProofCount = await fixture.count('target_wallet_proofs')

    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'outgoing-wrong-mint-result',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet,
        }),
      /exact output plan/,
    )

    const transfer = await fixture.transfer('outgoing-wrong-mint-result')
    assert.equal(transfer?.deliveryState, 'prepared')
    assert.equal(transfer?.token, null)
    assert.equal(await fixture.count('target_wallet_proofs'), initialTargetProofCount)
  } finally {
    await fixture.close()
  }
})

test('failed deterministic preparation leaves its private counter range uncommitted', async () => {
  const fixture = await createFixture()
  try {
    let completed = 0
    const wallet = fixture.wallet(async () => {
      completed++
      return { keep: fixture.keepProofs, send: fixture.sendProofs }
    })
    const authorities = () =>
      withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, Date.now(), (db) =>
        ['target_keyset_counters', 'custody_keyset_counters'].map((table) =>
          db.prepare(`SELECT * FROM ${table}`).all(),
        ),
      )
    const beforeAuthorities = await authorities()
    const prepare = wallet.prepareSwapToSend
    let failFirstPreparation = true
    const ranges: OperationCounters[] = []
    wallet.prepareSwapToSend = async (amount, proofs, config, outputConfig) => {
      const deterministicConfig = config as {
        onCountersReserved?: (counters: OperationCounters) => void
      }
      const onCountersReserved = deterministicConfig.onCountersReserved
      const preview = await prepare(
        amount,
        proofs,
        {
          ...deterministicConfig,
          onCountersReserved: (counters: OperationCounters) => {
            ranges.push(counters)
            onCountersReserved?.(counters)
          },
        },
        outputConfig,
      )
      if (failFirstPreparation) {
        failFirstPreparation = false
        return { ...preview, keepOutputs: [] }
      }
      return preview
    }

    await assert.rejects(
      fixture.coordinator.execute({
        transferId: 'outgoing-failed-deterministic-prepare',
        amountMsat: 5,
        mintUrl: MINT_URL,
        wallet,
      }),
      /counter reservation conflicts with the output plan/,
    )
    assert.equal(await fixture.transfer('outgoing-failed-deterministic-prepare'), null)
    assert.equal(completed, 0)
    assert.deepEqual(await authorities(), beforeAuthorities)

    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-after-failed-deterministic-prepare',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet,
    })
    assert.equal(transfer.deliveryState, 'delivery-pending')
    assert.equal(completed, 1)
    assert.deepEqual(
      ranges.map(({ start, count }) => ({ start, count })),
      [
        { start: 0, count: 4 },
        { start: 0, count: 4 },
      ],
    )
    assert.deepEqual(transfer.keepProofDerivationLocators, [
      { schemaVersion: 1, kind: 'nut13', keysetId: KEYSET_ID, counter: 2 },
      { schemaVersion: 1, kind: 'nut13', keysetId: KEYSET_ID, counter: 3 },
    ])
    assert.equal((await fixture.counterNext(KEYSET_ID))?.nextCounter, 4)
  } finally {
    await fixture.close()
  }
})

test('outgoing insert failure rolls back the custody bind and target reservation', async () => {
  const fixture = await createFixture()
  try {
    await fixture.installOutgoingTransferAbort('insert')
    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'outgoing-insert-rollback',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet: fixture.wallet(async () => ({
            keep: fixture.keepProofs,
            send: fixture.sendProofs,
          })),
        }),
      /outgoing transfer insert fault/,
    )
    await fixture.removeOutgoingTransferAbort('insert')

    assert.equal(await fixture.custodySelectability(fixture.inputProof), 'selectable')
    assert.equal(await fixture.count('target_proof_operations'), 0)
    assert.equal(await fixture.count('custody_operations'), 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('custody_artifacts'), 0)
    assert.equal((await fixture.activity()).length, 0)
  } finally {
    await fixture.close()
  }
})

test('outgoing post-mint update failure admits no successors and exact recovery reuses its plan', async () => {
  const fixture = await createFixture()
  try {
    let prepares = 0
    const wallet = fixture.wallet(async () => ({
      keep: fixture.keepProofs,
      send: fixture.sendProofs,
    }))
    const prepare = wallet.prepareSwapToSend
    wallet.prepareSwapToSend = async (...input) => {
      prepares += 1
      return prepare(...input)
    }
    await fixture.installOutgoingTransferAbort('update')
    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'outgoing-update-rollback',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet,
        }),
      /outgoing transfer update fault/,
    )
    await fixture.removeOutgoingTransferAbort('update')

    assert.equal(prepares, 1)
    const originalActivity = await assertWithdrawalActivity(fixture, 'pending', 5)
    assert.equal(await fixture.count('custody_proofs'), 1)
    assert.equal(await fixture.count('target_wallet_proofs'), 1)
    await fixture.removeOutgoingTransferAbort('update')

    const prepared = await fixture.transfer('outgoing-update-rollback')
    assert.ok(prepared)
    const recovered = await fixture.coordinator.recover({
      transfer: prepared!,
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet,
    })
    assert.ok(recovered.token)
    const recoveredActivity = await assertWithdrawalActivity(fixture, 'pending', 5)
    assert.deepEqual(recoveredActivity, originalActivity)
    assert.equal(prepares, 1)
  } finally {
    await fixture.close()
  }
})

test('reclaim-prepared work resumes after restart without preparing a second receive operation', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-reclaim-restart',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const successorOutputs = [
      OutputData.createSingleData(4, KEYSET_ID, 'reclaim-restart-four', 30n),
      OutputData.createSingleData(1, KEYSET_ID, 'reclaim-restart-one', 31n),
    ]
    const successors = successorOutputs.map((output) => signedProof(output))
    await fixture.advanceCounter(32)
    const interrupted = fixture.reclaimWallet({
      successors,
      successorOutputs,
      proofState: () => CheckStateEnum.UNSPENT,
    })
    interrupted.completeSwap = async () => {
      throw new Error('mint response was interrupted')
    }
    await assert.rejects(
      () => fixture.coordinator.reclaim({ transferId: transfer.transferId, wallet: interrupted }),
      /mint response was interrupted/,
    )
    assert.equal((await fixture.transfer(transfer.transferId))?.deliveryState, 'reclaim-prepared')
    await withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, Date.now(), (db) => {
      const store = new DurableOutgoingCashuSqliteStore(db)
      const scopeId = fixture.fence.scopeId
      const { transfer: saved, custodyOperationId } = store.get(scopeId, transfer.transferId)!
      const reclaimId = 'replacement'
      const walletReceiveOperation = {
        ...saved.reclaim!.walletReceiveOperation,
        operationId: reclaimId,
      }
      const reclaim = {
        ...saved.reclaim!,
        reclaimId,
        walletReceiveOperation,
        walletReceiveOperationAuthority:
          deriveDurableWalletOperationAuthority(walletReceiveOperation),
      }
      const next = { ...saved, revision: saved.revision + 1, reclaim }
      assert.throws(
        () => store.put({ scopeId, custodyOperationId, transfer: next, nowMs: Date.now() }),
        /outgoing transfer integrity conflict/,
      )
    })
    const originalActivity = await assertWithdrawalActivity(fixture, 'pending', 5)
    interrupted.checkProofsStates = async () => {
      throw new Error('reclaim-prepared classification must not query mint state')
    }
    await assert.rejects(
      () =>
        fixture.coordinator.classifyBearerTransfer({
          transferId: transfer.transferId,
          wallet: interrupted,
        }),
      /classification is not authorized/,
    )

    let preparations = 0
    const recovery = await fixture.coordinator.recoverDue({
      walletFor: async () => {
        const wallet = fixture.reclaimWallet({
          successors,
          successorOutputs,
          proofState: () => CheckStateEnum.UNSPENT,
        })
        const prepare = wallet.prepareSwapToReceive!
        wallet.prepareSwapToReceive = async (...args) => {
          preparations += 1
          return prepare(...args)
        }
        return wallet
      },
    })

    assert.deepEqual(recovery.pending, [])
    assert.deepEqual(recovery.recovered, [transfer.transferId])
    assert.equal(preparations, 0)
    assert.equal((await fixture.transfer(transfer.transferId))?.deliveryState, 'reclaimed')
    assert.equal(await fixture.targetWalletHasProof(successors[0]!), true)
    const recoveredActivity = await assertWithdrawalActivity(fixture, 'Failed', 0)
    assert.equal(recoveredActivity.id, originalActivity.id)
    assert.equal(recoveredActivity.date, originalActivity.date)
  } finally {
    await fixture.close()
  }
})

test('automatic reclaim recovery backs off a nonterminal exact reclaim without a new plan or token', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-reclaim-nonterminal',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const successorOutputs = [
      OutputData.createSingleData(4, KEYSET_ID, 'reclaim-pending-four', 34n),
      OutputData.createSingleData(1, KEYSET_ID, 'reclaim-pending-one', 35n),
    ]
    const successors = successorOutputs.map((output) => signedProof(output))
    await fixture.advanceCounter(36)
    const interrupted = fixture.reclaimWallet({
      successors,
      successorOutputs,
      proofState: () => CheckStateEnum.UNSPENT,
    })
    interrupted.completeSwap = async () => {
      throw new Error('reclaim response was interrupted')
    }
    await assert.rejects(
      () => fixture.coordinator.reclaim({ transferId: transfer.transferId, wallet: interrupted }),
      /reclaim response was interrupted/,
    )
    const before = await fixture.transfer(transfer.transferId)
    let preparations = 0
    let mintCalls = 0
    const recovery = await fixture.coordinator.recoverDue({
      walletFor: async () => {
        const wallet = fixture.reclaimWallet({
          successors,
          successorOutputs,
          proofState: () => CheckStateEnum.PENDING,
        })
        const prepare = wallet.prepareSwapToReceive!
        wallet.prepareSwapToReceive = async (...args) => {
          preparations += 1
          return prepare(...args)
        }
        wallet.completeSwap = async () => {
          mintCalls += 1
          throw new Error('nonterminal reclaim must not mint')
        }
        return wallet
      },
    })

    const persisted = await fixture.transfer(transfer.transferId)
    assert.deepEqual(recovery.recovered, [])
    assert.deepEqual(
      recovery.pending.map(({ transferId }) => transferId),
      [transfer.transferId],
    )
    assert.match(recovery.pending[0]?.error ?? '', /reclaim remains pending/i)
    assert.equal(preparations, 0)
    assert.equal(mintCalls, 0)
    assert.equal(persisted?.deliveryState, 'reclaim-prepared')
    assert.equal(recovery.hasPending, true)
    assert.equal(recovery.hasBlockingPending, true)
    assert.equal(persisted?.recovery.attemptCount, (before?.recovery.attemptCount ?? 0) + 1)
    assert.ok((persisted?.recovery.dueAtMs ?? 0) > (before?.recovery.dueAtMs ?? 0))
  } finally {
    await fixture.close()
  }
})

test('durable send gives cashu-ts all eligible proofs for nonzero input fees and reserves only its preview inputs', async () => {
  const fixture = await createFixture()
  try {
    await fixture.addAvailableInput(MINT_URL, 'fee-aware-input-one', FEE_KEYSET_ID, 999n)
    await fixture.addAvailableInput(MINT_URL, 'fee-aware-input-two', FEE_KEYSET_ID, 1000n)
    const sendOutputs = [
      OutputData.createSingleData(4, FEE_KEYSET_ID, 'fee-aware-send-four', 40n),
      OutputData.createSingleData(1, FEE_KEYSET_ID, 'fee-aware-send-one', 41n),
    ]
    const keepOutputs = [
      OutputData.createSingleData(8, FEE_KEYSET_ID, 'fee-aware-keep-eight', 42n),
      OutputData.createSingleData(2, FEE_KEYSET_ID, 'fee-aware-keep-two', 43n),
    ]
    const wallet = fixture.wallet(
      async () => ({
        keep: [...keepOutputs.map((output) => signedProof(output)), fixture.inputProof],
        send: sendOutputs.map((output) => signedProof(output)),
      }),
      CheckStateEnum.UNSPENT,
      { sendOutputs, keepOutputs },
    )
    let previewInputs: Proof[] = []
    const prepare = wallet.prepareSwapToSend
    wallet.prepareSwapToSend = async (_amount, proofs, config, outputConfig) => {
      const preview = await prepare(_amount, proofs, config, outputConfig)
      assert.equal(proofs.length, 3)
      previewInputs = proofs.filter((proof) => proof.id === FEE_KEYSET_ID)
      assert.equal(previewInputs.length, 2)
      return {
        ...preview,
        amount: Amount.from(5),
        fees: Amount.from(1),
        keysetId: FEE_KEYSET_ID,
        inputs: previewInputs,
        unselectedProofs: proofs.filter((proof) => proof.id !== FEE_KEYSET_ID),
      }
    }
    wallet.getKeyset = (id) => ({
      id: id ?? FEE_KEYSET_ID,
      unit: 'msat',
      keys: KEYS,
      fee: id === FEE_KEYSET_ID ? 500 : 0,
      verify: () => true,
    })

    await fixture.coordinator.execute({
      transferId: 'outgoing-fee-aware-selection',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet,
    })

    assert.equal(previewInputs.length, 2)
    assert.equal(await fixture.custodySelectability(previewInputs[0]!), 'spent')
    assert.equal(await fixture.custodySelectability(previewInputs[1]!), 'spent')
    assert.equal(await fixture.custodySelectability(fixture.inputProof), 'selectable')
    assert.equal(await fixture.custodyRevision(fixture.inputProof), 0)
  } finally {
    await fixture.close()
  }
})

test('durable send leaves the unselected proofs out of its saved plan and does not change them', async () => {
  const fixture = await createFixture()
  try {
    const selectedProofs = [fixture.inputProof]
    for (let index = 0; index < 16; index += 1) {
      selectedProofs.push(
        await fixture.addAvailableInput(MINT_URL, `passthrough-selected-${index}`),
      )
    }
    const passthroughProofs: Proof[] = []
    for (let index = 0; index < 47; index += 1) {
      const proof = signedProof(
        OutputData.createSingleData(
          8,
          KEYSET_ID,
          `passthrough-unselected-${index}`,
          BigInt(200 + index),
        ),
      )
      const { p2pkE: _p2pkE, ...canonicalProof } = proof
      passthroughProofs.push(await fixture.addAvailableProof(MINT_URL, canonicalProof))
    }
    const sendAmounts = [128, 2, 1, 1, 1, 1, 1, 1]
    const sendOutputs = sendAmounts.map((amount, index) =>
      OutputData.createSingleData(
        amount,
        KEYSET_ID,
        `passthrough-send-${index}`,
        BigInt(300 + index),
      ),
    )
    let preparedPassthrough: Proof[] = []
    const wallet = fixture.wallet(
      async () => ({
        keep: [],
        send: sendOutputs.map((output) => signedProof(output)),
      }),
      CheckStateEnum.UNSPENT,
      { sendOutputs, keepOutputs: [] },
    )
    const prepare = wallet.prepareSwapToSend
    wallet.prepareSwapToSend = async (_amount, proofs, config, outputConfig) => {
      const preview = await prepare(_amount, proofs, config, outputConfig)
      const selected = proofs.filter((proof) =>
        selectedProofs.some(({ secret }) => secret === proof.secret),
      )
      preparedPassthrough = proofs.filter(
        (proof) => !selected.some(({ secret }) => secret === proof.secret),
      )
      assert.equal(selected.length, 17)
      assert.equal(preparedPassthrough.length, 47)
      return {
        ...preview,
        amount: Amount.from(136),
        inputs: selected,
        unselectedProofs: preparedPassthrough,
      }
    }

    const beforeState = await readState()
    const passthroughTargetBefore = passthroughProofs.map((proof) =>
      walletProofSnapshot(beforeState, proof),
    )
    const passthroughCustodyBefore = await Promise.all(
      passthroughProofs.map((proof) => fixture.custodyProofSnapshot(proof)),
    )

    const transfer = await fixture.coordinator.execute({
      transferId: 'outgoing-passthrough-hydration',
      amountMsat: 136,
      mintUrl: MINT_URL,
      wallet,
    })

    assert.equal(transfer.deliveryState, 'delivery-pending')
    assert.deepEqual(transfer.walletSendOperation.preview.unselectedProofs, [])
    const token = transfer.token
    assert.ok(token)
    assert.equal(token.proofs.length, sendOutputs.length)
    assert.equal(token.custodyRevisions.length, 17 + sendOutputs.length)
    assert.equal(await fixture.count('target_wallet_proofs'), passthroughProofs.length)
    const operation = await getProofOperation('outgoing-passthrough-hydration')
    assert.equal(operation?.state, 'completed')
    assert.equal(operation?.resultProofs?.keep?.length ?? 0, 0)
    assert.equal(operation?.resultProofs?.send?.length, sendOutputs.length)
    assert.equal(
      isDeepStrictEqual(
        (operation?.resultProofs?.send ?? [])
          .map(canonicalProofMaterial)
          .sort((left, right) => left.secret.localeCompare(right.secret)),
        token.proofs
          .map(canonicalProofMaterial)
          .sort((left, right) => left.secret.localeCompare(right.secret)),
      ),
      true,
    )
    const afterState = await readState()
    assert.equal(
      isDeepStrictEqual(
        passthroughProofs.map((proof) => walletProofSnapshot(afterState, proof)),
        passthroughTargetBefore,
      ),
      true,
    )
    assert.equal(
      isDeepStrictEqual(
        await Promise.all(passthroughProofs.map((proof) => fixture.custodyProofSnapshot(proof))),
        passthroughCustodyBefore,
      ),
      true,
    )
    for (const proof of passthroughProofs) {
      assert.equal(await fixture.targetWalletHasProof(proof), true)
      assert.equal(await fixture.custodySelectability(proof), 'selectable')
      assert.equal(await fixture.custodyRevision(proof), 0)
    }
    for (const proof of selectedProofs) {
      assert.equal(await fixture.targetWalletHasProof(proof), false)
      assert.equal(await fixture.custodySelectability(proof), 'spent')
    }
    for (const proof of transfer.token.proofs) {
      assert.equal(await fixture.targetWalletHasProof(proof), false)
      assert.equal(await fixture.custodySelectability(proof), 'spent')
    }
    const replayed = await fixture.coordinator.recover({
      transfer,
      amountMsat: 136,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => {
        throw new Error('completed outgoing replay must not mint')
      }),
    })
    assert.equal(replayed.deliveryState, 'delivery-pending')
    assert.equal(replayed.token?.encodedToken, token.encodedToken)
  } finally {
    await fixture.close()
  }
})

test('durable proof admission rejects a non-V2 keyset before cashu-ts preparation', async () => {
  const fixture = await createFixture()
  try {
    await assert.rejects(
      () => fixture.addAvailableInput(MINT_URL, 'legacy-keyset-input', 'AbCdEfGhIjKl'),
      /keyset_id/,
    )
  } finally {
    await fixture.close()
  }
})

test('one bounded automatic page batches bearer classification, reuses its mint wallet, and records backoff', async () => {
  const fixture = await createFixture()
  try {
    const mintUrls = [
      MINT_URL,
      'https://mint-b.example',
      'https://mint-c.example',
      'https://mint-d.example',
      'https://mint-e.example',
    ]
    const authoritiesByMint = new Map(
      mintUrls.map(
        (mintUrl, index) =>
          [
            mintUrl,
            index === 0 ? { keysetId: KEYSET_ID, keys: KEYS } : testMintAuthority(20 + index),
          ] as const,
      ),
    )
    for (const mintUrl of mintUrls) {
      const authority = authoritiesByMint.get(mintUrl)!
      await fixture.addAvailableInput(
        mintUrl,
        `${mintUrl}-first`,
        authority.keysetId,
        999n,
        authority.keys,
        authority.privateKey,
      )
      await fixture.addAvailableInput(
        mintUrl,
        `${mintUrl}-second`,
        authority.keysetId,
        1_000n,
        authority.keys,
        authority.privateKey,
      )
    }
    const transfers = []
    for (const [mintIndex, mintUrl] of mintUrls.entries()) {
      for (const transferIndex of mintIndex === 4 ? [0] : [0, 1]) {
        const authority = authoritiesByMint.get(mintUrl)!
        const outputOffset = BigInt(100 + mintIndex * 10 + transferIndex * 2)
        const sendOutputs = [
          OutputData.createSingleData(
            4,
            authority.keysetId,
            `page-${mintIndex}-${transferIndex}-four`,
            outputOffset,
          ),
          OutputData.createSingleData(
            1,
            authority.keysetId,
            `page-${mintIndex}-${transferIndex}-one`,
            outputOffset + 1n,
          ),
        ]
        const keepOutputs = [
          OutputData.createSingleData(
            2,
            authority.keysetId,
            `page-${mintIndex}-${transferIndex}-keep-two`,
            outputOffset + 2n,
          ),
          OutputData.createSingleData(
            1,
            authority.keysetId,
            `page-${mintIndex}-${transferIndex}-keep-one`,
            outputOffset + 3n,
          ),
        ]
        const wallet = fixture.wallet(
          async () => ({
            keep: keepOutputs.map((output) =>
              signedProof(output, authority.keys, authority.privateKey),
            ),
            send: sendOutputs.map((output) =>
              signedProof(output, authority.keys, authority.privateKey),
            ),
          }),
          CheckStateEnum.UNSPENT,
          { sendOutputs, keepOutputs },
          'msat',
          undefined,
          mintUrl,
          undefined,
          authority.keys,
          authority.privateKey,
        )
        const prepare = wallet.prepareSwapToSend!
        wallet.prepareSwapToSend = async (amount, proofs, config, outputConfig) => {
          const preview = await prepare(amount, proofs, config, outputConfig)
          const selected = proofs.find(
            (proof) => proof.id === authority.keysetId && Number(proof.amount) === 8,
          )
          if (selected === undefined) throw new Error('page fixture input is missing')
          return {
            ...preview,
            inputs: [selected],
            unselectedProofs: proofs.filter((proof) => proof.secret !== selected.secret),
          }
        }
        transfers.push(
          await fixture.coordinator.execute({
            transferId: `outgoing-page-${mintIndex}-${transferIndex}`,
            amountMsat: 5,
            mintUrl,
            wallet,
          }),
        )
      }
    }

    let wallets = 0
    let checks = 0
    // Both pages run at the same instant, before the first eight transfers are due again.
    const coordinator = fixture.coordinatorFor(fixture.fence, Date.now())
    const result = await coordinator.recoverDue({
      walletFor: async (mintUrl) => {
        wallets += 1
        const authority = authoritiesByMint.get(mintUrl)!
        const wallet = fixture.wallet(
          async () => {
            throw new Error('automatic bearer recovery must not mint')
          },
          CheckStateEnum.UNSPENT,
          undefined,
          'msat',
          undefined,
          mintUrl,
          undefined,
          authority.keys,
          authority.privateKey,
        )
        return {
          ...wallet,
          checkProofsStates: async (proofs) => {
            checks += 1
            return proofs.map((proof) => ({
              Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
              state: CheckStateEnum.UNSPENT,
              witness: null,
            }))
          },
        }
      },
    })

    assert.equal(wallets, 4)
    assert.equal(checks, 4)
    assert.equal(result.hasMore, true)
    assert.deepEqual(result.recovered, [])
    assert.equal(result.pending.length, 0)
    for (const transfer of transfers.slice(0, 8)) {
      const persisted = await fixture.transfer(transfer.transferId)
      assert.equal(persisted?.token?.unspentProofs?.length, 2)
      assert.equal(persisted?.deliveryState, 'delivery-pending')
      assert.equal(persisted?.recovery.attemptCount, 1)
    }
    assert.equal((await fixture.transfer(transfers[8]!.transferId))?.recovery.attemptCount, 0)

    const second = await coordinator.recoverDue({
      walletFor: async (mintUrl) => {
        wallets += 1
        const authority = authoritiesByMint.get(mintUrl)!
        const wallet = fixture.wallet(
          async () => {
            throw new Error('automatic bearer recovery must not mint')
          },
          CheckStateEnum.UNSPENT,
          undefined,
          'msat',
          undefined,
          mintUrl,
          undefined,
          authority.keys,
          authority.privateKey,
        )
        return {
          ...wallet,
          checkProofsStates: async (proofs) => {
            checks += 1
            return proofs.map((proof) => ({
              Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
              state: CheckStateEnum.UNSPENT,
              witness: null,
            }))
          },
        }
      },
    })
    assert.equal(second.hasMore, false)
    assert.equal(wallets, 5)
    assert.equal(checks, 5)
    assert.equal((await fixture.transfer(transfers[8]!.transferId))?.recovery.attemptCount, 1)
  } finally {
    await fixture.close()
  }
})

test('a stale fence loses before mint I/O and the current fence completes the exact retry once', async () => {
  const fixture = await createFixture()
  try {
    const future = Date.now() + 120_000
    const currentFence = await fixture.takeoverFence(future)
    let mintCalls = 0
    const wallet = fixture.wallet(async () => {
      mintCalls += 1
      return { keep: fixture.keepProofs, send: fixture.sendProofs }
    })

    await assert.rejects(
      () =>
        fixture.coordinator.execute({
          transferId: 'outgoing-stale-fence',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet,
        }),
      /stale|owner changed/,
    )
    assert.equal(mintCalls, 0)
    const current = fixture.coordinatorFor(currentFence, future + 1)
    const transfer = await current.execute({
      transferId: 'outgoing-stale-fence',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(
        async () => {
          mintCalls += 1
          return { keep: fixture.keepProofs, send: fixture.sendProofs }
        },
        CheckStateEnum.UNSPENT,
        undefined,
        'msat',
        undefined,
        MINT_URL,
        currentFence,
      ),
    })
    assert.equal(transfer.deliveryState, 'delivery-pending')
    assert.equal(mintCalls, 1)
  } finally {
    await fixture.close()
  }
})

test('ordinary send quote has no bot activation threshold and does not reserve custody', async () => {
  const fixture = await createFixture()
  try {
    let mintCalls = 0
    const wallet = fixture.wallet(async () => {
      mintCalls += 1
      return { keep: fixture.keepProofs, send: fixture.sendProofs }
    })
    const prepare = wallet.prepareSwapToSend
    wallet.prepareSwapToSend = async (...args) => ({
      ...(await prepare(...args)),
      fees: Amount.from(2),
    })
    assert.deepEqual(
      await fixture.coordinator.quoteSend({ amountMsat: 5, mintUrl: MINT_URL, wallet }),
      {
        amountMsat: 5,
        sendPreparationFeeMsat: 2,
        totalWalletDebitMsat: 7,
      },
    )
    assert.equal(mintCalls, 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('custody_active_work'), 0)
    assert.equal(await fixture.count('target_keyset_counters'), 0)
  } finally {
    await fixture.close()
  }
})

test('ordinary send checks the actual prepared debit before custody reservation or mint dispatch', async () => {
  const fixture = await createFixture()
  try {
    let mintCalls = 0
    const wallet = fixture.wallet(async () => {
      mintCalls += 1
      return { keep: fixture.keepProofs, send: fixture.sendProofs }
    })
    const prepare = wallet.prepareSwapToSend
    wallet.prepareSwapToSend = async (...args) => ({
      ...(await prepare(...args)),
      fees: Amount.from(2),
    })
    for (const maximum of [0, 6, NaN, 7.5]) {
      await assert.rejects(
        fixture.coordinator.execute({
          transferId: 'registration-fee',
          amountMsat: 5,
          mintUrl: MINT_URL,
          wallet,
          maxWalletDebitMsat: maximum,
        }),
        /approved maximum/,
      )
    }
    assert.equal(mintCalls, 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('custody_active_work'), 0)
    wallet.prepareSwapToSend = prepare
    const transfer = await fixture.coordinator.execute({
      transferId: 'registration-fee',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet,
      maxWalletDebitMsat: 5,
    })
    assert.equal(transfer.deliveryState, 'delivery-pending')
    assert.equal(mintCalls, 1)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 1)
  } finally {
    await fixture.close()
  }
})

test('market funding quote validates the send and receive fees without reserving custody', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const proofRowsBefore = await fixture.count('target_wallet_proofs')
    let mintCalls = 0
    const wallet = fixture.scoreWallet(async () => {
      mintCalls += 1
      throw new Error('quote must not swap')
    })
    const quote = await fixture.coordinator.quoteMarketFunding({
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet,
      outcomeCount: 8,
    })
    assert.deepEqual(quote, {
      grossFundingMsat: 8_000,
      sendPreparationFeeMsat: 0,
      estimatedRecipientReceiveFeeMsat: 0,
      totalWalletDebitMsat: 8_000,
      netFundingMsat: 8_000,
    })
    const originalPreview = wallet.prepareSwapToSend
    const originalKeyset = wallet.getKeyset
    wallet.prepareSwapToSend = async (...args) => ({
      ...(await originalPreview(...args)),
      fees: Amount.from(17),
    })
    wallet.getKeyset = () => ({ ...originalKeyset(), fee: 500 })
    assert.deepEqual(
      await fixture.coordinator.quoteMarketFunding({
        amountMsat: 8_000,
        mintUrl: MINT_URL,
        wallet,
        outcomeCount: 8,
      }),
      {
        grossFundingMsat: 8_000,
        sendPreparationFeeMsat: 17,
        estimatedRecipientReceiveFeeMsat: 3,
        totalWalletDebitMsat: 8_017,
        netFundingMsat: 7_997,
      },
    )
    wallet.getKeyset = () => ({ ...originalKeyset(), fee: 1_333_001 })
    assert.equal(
      (
        await fixture.coordinator.quoteMarketFunding({
          amountMsat: 8_000,
          mintUrl: MINT_URL,
          wallet,
          outcomeCount: 2,
        })
      ).netFundingMsat,
      1,
    )
    await assert.rejects(
      () =>
        fixture.coordinator.quoteMarketFunding({
          amountMsat: 8_000,
          mintUrl: MINT_URL,
          wallet,
          outcomeCount: 8,
        }),
      /too small/,
    )
    assert.equal(mintCalls, 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('custody_active_work'), 0)
    assert.equal(await fixture.count('target_wallet_proofs'), proofRowsBefore)
  } finally {
    await fixture.close()
  }
})

test('market funding stores the head with its custody operation and rejects a stale competing head', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createMarketFundingDeliveryMetadata({
      ...FUNDING_PRODUCT,
      deliveryId: '11111111-1111-4111-8111-111111111111',
      requestedAmount: '8000',
    })
    const intent = marketFundingDeliveryIntent({
      accountSubject: metadata.accountSubject,
      productBindingSha256: metadata.productBindingSha256,
      tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
    })
    let mintCalls = 0
    const wallet = fixture.scoreWallet(async () => {
      mintCalls += 1
      return { keep: fixture.scoreKeepProofs, send: fixture.scoreSendProofs }
    })
    await assert.rejects(
      () =>
        fixture.coordinator.executeMarketFundingTransfer({
          transferId: metadata.deliveryId,
          amountMsat: 8_000,
          mintUrl: MINT_URL,
          wallet,
          deliveryIntent: intent,
          product: FUNDING_PRODUCT,
          expectedPreviousTransferId: null,
          outcomeCount: 8,
          maxWalletDebitMsat: 7_999,
          requireCredited: async () => {
            throw new Error('initial funding has no predecessor')
          },
        }),
      /approved maximum/,
    )
    assert.equal(mintCalls, 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    const first = await fixture.coordinator.executeMarketFundingTransfer({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet,
      deliveryIntent: intent,
      product: FUNDING_PRODUCT,
      expectedPreviousTransferId: null,
      outcomeCount: 8,
      maxWalletDebitMsat: 8_000,
      requireCredited: async () => {
        throw new Error('initial funding has no predecessor')
      },
    })
    assert.equal(first.deliveryState, 'delivery-pending')
    assert.equal((await fixture.activity()).length, 0)
    assert.equal(first.recipientSequence?.predecessorTransferId, null)
    assert.equal(mintCalls, 1)
    assert.equal(
      (await fixture.coordinator.readMarketFundingHead(FUNDING_PRODUCT))?.transferId,
      first.transferId,
    )
    assert.equal(
      (await fixture.coordinator.findMarketFundingSuccessor(FUNDING_PRODUCT, null))?.transferId,
      first.transferId,
    )
    assert.equal(
      (await fixture.coordinator.readMarketFundingProductForTransfer(first.transferId))
        ?.conditionId,
      FUNDING_PRODUCT.conditionId,
    )
    const nextOutputs = {
      sendOutputs: [4_096, 2_048, 1_024, 512, 256, 64].map((amount, index) =>
        OutputData.createSingleData(
          amount,
          MSAT_KEYSET_ID,
          `competing-send-${index}`,
          BigInt(40 + index),
        ),
      ),
      keepOutputs: [4_096, 2_048, 1_024, 512, 256, 64].map((amount, index) =>
        OutputData.createSingleData(
          amount,
          MSAT_KEYSET_ID,
          `competing-keep-${index}`,
          BigInt(50 + index),
        ),
      ),
    }
    const competingWallet = fixture.scoreWallet(
      async () => {
        mintCalls += 1
        throw new Error('stale head must not mint')
      },
      CheckStateEnum.UNSPENT,
      nextOutputs,
    )
    await assert.rejects(
      () =>
        fixture.coordinator.executeMarketFundingTransfer({
          transferId: '22222222-2222-4222-8222-222222222222',
          amountMsat: 8_000,
          mintUrl: MINT_URL,
          wallet: competingWallet,
          deliveryIntent: intent,
          product: FUNDING_PRODUCT,
          expectedPreviousTransferId: null,
          outcomeCount: 8,
          maxWalletDebitMsat: 8_000,
          requireCredited: async () => {
            throw new Error('stale initial attempt has no predecessor')
          },
        }),
      (error: unknown) =>
        error instanceof OutgoingPreparationRetryError && error.reason === 'funding-successor',
    )
    assert.equal(mintCalls, 1)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 1)
    assert.equal(await fixture.count('custody_active_work'), 0)
    await assert.rejects(fixture.coordinator.persistFundingRejection(first))
    const stale = { ...first, revision: first.revision - 1 }
    await assert.rejects(
      fixture.coordinator.acknowledgeRecipientReceipt({
        transfer: stale,
        receipt: {
          transferId: first.transferId,
          expectedSubject: metadata.accountSubject,
          opaqueProductBinding: metadata.productBindingSha256,
          mintUrl: MINT_URL,
          unit: 'msat',
          requestedAmount: '8000',
          tokenSha256: first.token!.sha256,
          tokenLength: first.token!.encodedLength,
          receiveOperationId: 'receive-1',
          durableResultFingerprint: 'a'.repeat(64),
        },
      }),
      /authority conflicts/,
    )
    const submission = createMarketFundingDeliverySubmission({
      metadata,
      token: first.token!.encodedToken,
    })
    let reads = 0
    const reconcile = (transfer: typeof first) =>
      fixture.coordinator.reconcileRecipientDelivery({
        transfer,
        submission,
        client: {
          getDurableRecipientDeliveryStatus: async () => {
            reads++
            throw new MarketFundingRejectedError(first.transferId)
          },
          submitDurableRecipientDelivery: async () => assert.fail('unexpected POST'),
        },
        acknowledge: () => false,
      })
    const refused = await reconcile(first)
    assert.equal(refused.transfer.deliveryState, 'recipient-rejected')
    assert.deepEqual(await fixture.transfer(first.transferId), refused.transfer)
    await assert.rejects(reconcile(refused.transfer))
    assert.equal(reads, 1)
    const transferId = first.transferId
    const pending = fixture.scoreWallet(async () => assert.fail(), CheckStateEnum.PENDING)
    await assert.rejects(fixture.coordinator.reclaim({ transferId, wallet: pending }), /uncertain/)
    assert.deepEqual(await fixture.transfer(transferId), refused.transfer)
  } finally {
    await fixture.close()
  }
})

test('market funding that only funds outside custody could pay refuses before any effect', async () => {
  const fixture = await createFixture({ scoreFundsOutsideCustody: true })
  try {
    const metadata = createMarketFundingDeliveryMetadata({
      ...FUNDING_PRODUCT,
      deliveryId: '11111111-1111-4111-8111-111111111111',
      requestedAmount: '8000',
    })
    let mintCalls = 0
    const wallet = fixture.scoreWallet(async () => {
      mintCalls += 1
      throw new Error('a refused funding must not swap')
    })
    const proofRowsBefore = await fixture.count('target_wallet_proofs')
    // Custody holds 8 msat. The 16000 msat outside custody could pay the 8000 msat funding.
    await assert.rejects(
      () =>
        fixture.coordinator.executeMarketFundingTransfer({
          transferId: metadata.deliveryId,
          amountMsat: 8_000,
          mintUrl: MINT_URL,
          wallet,
          deliveryIntent: marketFundingDeliveryIntent({
            accountSubject: metadata.accountSubject,
            productBindingSha256: metadata.productBindingSha256,
            tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
          }),
          product: FUNDING_PRODUCT,
          expectedPreviousTransferId: null,
          outcomeCount: 8,
          maxWalletDebitMsat: 8_000,
          requireCredited: async () => {
            throw new Error('initial funding has no predecessor')
          },
        }),
      (error: unknown) =>
        error instanceof CustodyRepairRequiredError && error.code === 'custody-repair-required',
    )
    assert.equal(mintCalls, 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('custody_active_work'), 0)
    assert.equal(await fixture.count('custody_operations'), 0)
    assert.equal(await fixture.count('target_proof_operations'), 0)
    assert.equal(await fixture.count('target_wallet_proofs'), proofRowsBefore)
  } finally {
    await fixture.close()
  }
})

test('Score delivery that only funds outside custody could pay refuses before any effect', async () => {
  const fixture = await createFixture({ scoreFundsOutsideCustody: true })
  try {
    const deliveryId = '66666666-6666-4666-8666-666666666666'
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId,
      accountSubject: 'subject-1',
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    let mintCalls = 0
    const wallet = fixture.scoreWallet(async () => {
      mintCalls += 1
      throw new Error('a refused Score delivery must not swap')
    })
    const proofRowsBefore = await fixture.count('target_wallet_proofs')
    await assert.rejects(
      () =>
        fixture.coordinator.executeParticipationScore({
          transferId: deliveryId,
          amountMsat: 8_000,
          purchasedTotalEpoch: 3,
          accountSubject: 'subject-1',
          mintUrl: MINT_URL,
          wallet,
          deliveryIntent: participationScoreDeliveryIntent({
            accountSubject: metadata.accountSubject,
            productBindingSha256: metadata.productBindingSha256,
            tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
          }),
          maxWalletDebitMsat: 8_000,
        }),
      (error: unknown) =>
        error instanceof CustodyRepairRequiredError && error.code === 'custody-repair-required',
    )
    assert.equal(mintCalls, 0)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 0)
    assert.equal(await fixture.count('daemon_participation_score_delivery_pointers'), 0)
    assert.equal(await fixture.count('custody_active_work'), 0)
    assert.equal(await fixture.count('custody_operations'), 0)
    assert.equal(await fixture.count('target_proof_operations'), 0)
    assert.equal(await fixture.count('target_wallet_proofs'), proofRowsBefore)
  } finally {
    await fixture.close()
  }
})

test('native funding exact begin retry needs no new debit consent or mint swap', async () => {
  const fixture = await createFixture({ scoreFunds: true })
  try {
    let mintCalls = 0
    let posts = 0
    let lastSubmission: DurableRecipientDeliverySubmission | null = null
    let firstStatus: 'received' | 'credited' = 'received'
    let activeWallet = fixture.scoreWallet(async () => {
      mintCalls += 1
      return { keep: fixture.scoreKeepProofs, send: fixture.scoreSendProofs }
    })
    const deps = {
      getCustodyFence: () => fixture.fence,
      createCashuWallet: (
        _mint: string,
        _unit: string,
        source?: import('@cashu/cashu-ts').CounterSource,
      ) => {
        if (source) testSendCounterSources.get(activeWallet)!(source)
        return activeWallet
      },
    }
    const client = {
      getDurableRecipientDeliveryStatus: async (deliveryId: string) =>
        lastSubmission?.deliveryId === deliveryId
          ? recipientStatus(
              lastSubmission,
              deliveryId === attempt.newAttemptId ? firstStatus : 'received',
            )
          : null,
      submitDurableRecipientDelivery: async (submission: DurableRecipientDeliverySubmission) => {
        posts += 1
        lastSubmission = submission
        if (posts === 1) throw new Error('uncertain recipient response')
        return recipientStatus(submission, 'received')
      },
    }
    const common = {
      ...FUNDING_PRODUCT,
      outcomeCount: 8,
      profile: {
        engineBaseUrl: 'https://engine.example',
        mintUrl: MINT_URL,
        initializedAt: '2026-01-01T00:00:00.000Z',
      },
      secrets: { walletSeedHex: '11'.repeat(64) },
      client,
      deps,
    }
    const attempt = {
      kind: 'begin' as const,
      expectedPreviousTransferId: null,
      newAttemptId: '33333333-3333-4333-8333-333333333333',
      requestedAmount: '8000',
    }
    assert.deepEqual(
      await quoteMarketFundingCashu({
        requestedAmountMsat: 8_000,
        outcomeCount: 8,
        profile: common.profile,
        secrets: common.secrets,
        deps,
      }),
      {
        grossFundingMsat: 8_000,
        sendPreparationFeeMsat: 0,
        estimatedRecipientReceiveFeeMsat: 0,
        totalWalletDebitMsat: 8_000,
        netFundingMsat: 8_000,
      },
    )
    assert.equal(mintCalls, 0)
    const first = await deliverMarketFundingCashu({
      ...common,
      attempt,
      maxWalletDebitMsat: 8_000,
    })
    assert.equal(first.state, 'received')
    assert.equal(mintCalls, 1)
    assert.equal(posts, 1)
    assert.partialDeepStrictEqual(await readMarketFundingHeadCashu(common), {
      transferId: attempt.newAttemptId,
      revision: 1,
      deliveryState: 'recipient-acknowledged',
      createdAtMs: await fixture.transferCreatedAt(attempt.newAttemptId),
    })
    const retry = await deliverMarketFundingCashu({ ...common, attempt })
    assert.deepEqual(retry, first)
    assert.equal(mintCalls, 1)
    assert.equal(posts, 1)
    const competing = await deliverMarketFundingCashu({
      ...common,
      attempt: {
        ...attempt,
        newAttemptId: '55555555-5555-4555-8555-555555555555',
        requestedAmount: '7000',
      },
    })
    assert.deepEqual(competing, first)
    assert.equal(await fixture.transfer('55555555-5555-4555-8555-555555555555'), null)
    assert.equal(mintCalls, 1)
    assert.equal(posts, 1)
    const secondAttempt = {
      kind: 'begin' as const,
      expectedPreviousTransferId: attempt.newAttemptId,
      newAttemptId: '44444444-4444-4444-8444-444444444444',
      requestedAmount: '8000',
    }
    await assert.rejects(
      deliverMarketFundingCashu({ ...common, attempt: secondAttempt, maxWalletDebitMsat: 8_000 }),
      /not credited/,
    )
    assert.equal(mintCalls, 1)
    assert.equal(await fixture.count('daemon_outgoing_cashu_transfers'), 1)
    firstStatus = 'credited'
    const sendOutputs = [4_096, 2_048, 1_024, 512, 256, 64].map((amount, index) =>
      OutputData.createSingleData(
        amount,
        MSAT_KEYSET_ID,
        `second-send-${index}`,
        BigInt(60 + index),
      ),
    )
    activeWallet = fixture.scoreWallet(
      async () => {
        mintCalls += 1
        return { keep: [], send: sendOutputs.map((output) => signedProof(output, MSAT_KEYS)) }
      },
      CheckStateEnum.UNSPENT,
      { sendOutputs, keepOutputs: [] },
    )
    const second = await deliverMarketFundingCashu({
      ...common,
      attempt: secondAttempt,
      maxWalletDebitMsat: 8_000,
    })
    assert.equal(second.state, 'received')
    assert.equal(mintCalls, 2)
    assert.equal(posts, 2)
    assert.partialDeepStrictEqual(await readMarketFundingHeadCashu(common), {
      transferId: secondAttempt.newAttemptId,
      revision: 2,
      deliveryState: 'recipient-acknowledged',
      createdAtMs: await fixture.transferCreatedAt(secondAttempt.newAttemptId),
    })
    assert.equal(
      (await fixture.transfer(attempt.newAttemptId))?.deliveryState,
      'recipient-acknowledged',
    )
  } finally {
    await fixture.close()
  }
})

test('native restart dispatch accepts funding received but keeps Score credited-only', async () => {
  const fundingFixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createMarketFundingDeliveryMetadata({
      ...FUNDING_PRODUCT,
      deliveryId: '55555555-5555-4555-8555-555555555555',
      requestedAmount: '8000',
    })
    const transfer = await fundingFixture.coordinator.executeMarketFundingTransfer({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: fundingFixture.scoreWallet(async () => ({
        keep: fundingFixture.scoreKeepProofs,
        send: fundingFixture.scoreSendProofs,
      })),
      deliveryIntent: marketFundingDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
      product: FUNDING_PRODUCT,
      expectedPreviousTransferId: null,
      outcomeCount: 8,
      maxWalletDebitMsat: 8_000,
      requireCredited: async () => {
        throw new Error('initial funding has no predecessor')
      },
    })
    assert.ok(transfer.token)
    const submission = createMarketFundingDeliverySubmission({
      metadata,
      token: transfer.token.encodedToken,
    })
    let posts = 0
    const result = await recoverDurableOutgoingCashuTransfers(
      { walletSeedHex: '11'.repeat(64) },
      { getCustodyFence: () => fundingFixture.fence },
      {
        accountSubject: FUNDING_PRODUCT.accountSubject,
        client: {
          getDurableRecipientDeliveryStatus: async () => recipientStatus(submission, 'received'),
          submitDurableRecipientDelivery: async () => {
            posts++
            throw new Error('stored funding status must avoid POST')
          },
        },
      },
    )
    assert.equal(posts, 0)
    assert.deepEqual(result.recovered, [metadata.deliveryId])
    const saved = await fundingFixture.transfer(metadata.deliveryId)
    await assert.rejects(
      fundingFixture.coordinator.acknowledgeRecipientReceipt({
        transfer: { ...transfer, walletScopeId: 'other' },
        receipt: saved!.recipientReceipt!,
      }),
      /source authority conflicts/,
    )
    assert.equal(
      (await fundingFixture.transfer(metadata.deliveryId))?.deliveryState,
      'recipient-acknowledged',
    )
  } finally {
    await fundingFixture.close()
  }

  const scoreFixture = await createFixture({ scoreFunds: true })
  try {
    const metadata = createParticipationScoreDeliveryMetadata({
      deliveryId: '66666666-6666-4666-8666-666666666666',
      accountSubject: FUNDING_PRODUCT.accountSubject,
      mintUrl: MINT_URL,
      requestedAmount: '8000',
    })
    const transfer = await scoreFixture.coordinator.execute({
      transferId: metadata.deliveryId,
      amountMsat: 8_000,
      mintUrl: MINT_URL,
      wallet: scoreFixture.scoreWallet(async () => ({
        keep: scoreFixture.scoreKeepProofs,
        send: scoreFixture.scoreSendProofs,
      })),
      deliveryIntent: participationScoreDeliveryIntent({
        accountSubject: metadata.accountSubject,
        productBindingSha256: metadata.productBindingSha256,
        tokenBytesLimit: deriveDurableRecipientTokenAllowance(metadata),
      }),
    })
    assert.ok(transfer.token)
    const submission = createParticipationScoreDeliverySubmission({
      metadata,
      token: transfer.token.encodedToken,
    })
    const result = await recoverDurableOutgoingCashuTransfers(
      { walletSeedHex: '11'.repeat(64) },
      { getCustodyFence: () => scoreFixture.fence },
      {
        accountSubject: FUNDING_PRODUCT.accountSubject,
        client: {
          getDurableRecipientDeliveryStatus: async () => recipientStatus(submission, 'received'),
          submitDurableRecipientDelivery: async () => {
            throw new Error('stored Score status must avoid POST')
          },
        },
      },
    )
    assert.deepEqual(result.recovered, [])
    assert.equal(result.pending[0]?.operationId, metadata.deliveryId)
    assert.equal(
      (await scoreFixture.transfer(metadata.deliveryId))?.deliveryState,
      'delivery-pending',
    )
  } finally {
    await scoreFixture.close()
  }
})

async function createFixture(
  options: {
    readonly restoreOutputGroups?: (
      mintUrl: string,
      outputs: Record<string, unknown[]>,
    ) => Promise<Record<string, Proof[]>>
    readonly scoreFunds?: boolean
    /** The Score funds are only in the wallet table, as a released daemon left some proofs. */
    readonly scoreFundsOutsideCustody?: boolean
    /** The NUT-09 restore of an ADR-036 refusal. */
    readonly restore?: (payload: {
      outputs: { B_: string; id: string }[]
    }) => Promise<{ outputs: unknown[]; signatures: unknown[] }>
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-daemon-outgoing-'))
  const previousHome = process.env.BITCASTER_DAEMON_HOME
  process.env.BITCASTER_DAEMON_HOME = directory
  const seed = TEST_SEED_HEX
  await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: 'https://engine.example',
    mintUrl: MINT_URL,
    walletSeedHex: seed,
    nostrSecretKeyHex: '22'.repeat(32),
  })
  const scopeId = deriveDurableCustodyScopeId({
    scopeKind: 'wallet',
    walletId: deriveDurableCustodyWalletId(Buffer.from(seed, 'hex')),
  })
  const fence = await claimCustodyScopeLease(directory, {
    scopeId,
    incarnationId: 'durable-outgoing-test',
    observedAtMs: Date.now(),
  })
  const inputOutput = OutputData.createSingleData(8, KEYSET_ID, 'input-secret', 1n)
  const sendOutputs = [
    OutputData.createSingleData(4, KEYSET_ID, 'send-four', 2n),
    OutputData.createSingleData(1, KEYSET_ID, 'send-one', 3n),
  ]
  const keepOutputs = [
    OutputData.createSingleData(2, KEYSET_ID, 'keep-two', 4n),
    OutputData.createSingleData(1, KEYSET_ID, 'keep-one', 5n),
  ]
  const scoreInputOutputs = [
    OutputData.createSingleData(8_192, MSAT_KEYSET_ID, 'score-input-8192', 6n),
    OutputData.createSingleData(4_096, MSAT_KEYSET_ID, 'score-input-4096', 19n),
    OutputData.createSingleData(2_048, MSAT_KEYSET_ID, 'score-input-2048', 20n),
    OutputData.createSingleData(1_024, MSAT_KEYSET_ID, 'score-input-1024', 21n),
    OutputData.createSingleData(512, MSAT_KEYSET_ID, 'score-input-512', 22n),
    OutputData.createSingleData(128, MSAT_KEYSET_ID, 'score-input-128', 23n),
  ]
  const scoreSendOutputs = [
    OutputData.createSingleData(4_096, MSAT_KEYSET_ID, 'score-send-4096', 7n),
    OutputData.createSingleData(2_048, MSAT_KEYSET_ID, 'score-send-2048', 8n),
    OutputData.createSingleData(1_024, MSAT_KEYSET_ID, 'score-send-1024', 11n),
    OutputData.createSingleData(512, MSAT_KEYSET_ID, 'score-send-512', 12n),
    OutputData.createSingleData(256, MSAT_KEYSET_ID, 'score-send-256', 13n),
    OutputData.createSingleData(64, MSAT_KEYSET_ID, 'score-send-64', 14n),
  ]
  const scoreKeepOutputs = [
    OutputData.createSingleData(4_096, MSAT_KEYSET_ID, 'score-keep-4096', 9n),
    OutputData.createSingleData(2_048, MSAT_KEYSET_ID, 'score-keep-2048', 10n),
    OutputData.createSingleData(1_024, MSAT_KEYSET_ID, 'score-keep-1024', 15n),
    OutputData.createSingleData(512, MSAT_KEYSET_ID, 'score-keep-512', 16n),
    OutputData.createSingleData(256, MSAT_KEYSET_ID, 'score-keep-256', 17n),
    OutputData.createSingleData(64, MSAT_KEYSET_ID, 'score-keep-64', 18n),
  ]
  const inputProof = signedProof(inputOutput)
  const sendProofs = sendOutputs.map((output) => signedProof(output))
  const keepProofs = keepOutputs.map((output) => signedProof(output))
  const scoreInputProofs = scoreInputOutputs.map((output) => signedProof(output, MSAT_KEYS))
  const scoreSendProofs = scoreSendOutputs.map((output) => signedProof(output, MSAT_KEYS))
  const scoreKeepProofs = scoreKeepOutputs.map((output) => signedProof(output, MSAT_KEYS))
  const outputProofs = new Map<string, Proof>([
    ...sendOutputs.map((output, index) => [output.blindedMessage.B_, sendProofs[index]!] as const),
    ...keepOutputs.map((output, index) => [output.blindedMessage.B_, keepProofs[index]!] as const),
    ...scoreSendOutputs.map(
      (output, index) => [output.blindedMessage.B_, scoreSendProofs[index]!] as const,
    ),
    ...scoreKeepOutputs.map(
      (output, index) => [output.blindedMessage.B_, scoreKeepProofs[index]!] as const,
    ),
  ])
  await addAvailableProofs(MINT_URL, [inputProof], { kind: 'sats', baseAsset: 'sat', unit: 'msat' })
  if (options.scoreFunds || options.scoreFundsOutsideCustody) {
    await addAvailableProofs(MINT_URL, scoreInputProofs, {
      kind: 'sats',
      baseAsset: 'sat',
      unit: 'msat',
    })
  }
  await withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
    const row = createCustodyProofSqliteRow({
      scopeId,
      normalizedMint: MINT_URL,
      unit: 'msat',
      proof: inputProof,
      baseAsset: 'sat',
      conditionId: null,
      outcomeSetId: null,
      productBinding: null,
      signatureVerified: true,
      dleqState: 'verified',
      nut07State: 'UNSPENT',
      selectability: 'selectable',
      storageClass: 'pinned-operation-bound-deterministic',
      reservationOperationId: null,
      revision: 0,
      nowMs: Date.now(),
    })
    new DurableCustodySqliteStore(database).putProofBatchCas([
      { proof: row, expectedRevision: null },
    ])
  })
  if (options.scoreFunds) {
    await withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
      new DurableCustodySqliteStore(database).putProofBatchCas(
        scoreInputProofs.map((proof) => ({
          proof: createCustodyProofSqliteRow({
            scopeId,
            normalizedMint: MINT_URL,
            unit: 'msat',
            proof,
            baseAsset: 'sat',
            conditionId: null,
            outcomeSetId: null,
            productBinding: null,
            signatureVerified: true,
            dleqState: 'verified',
            nut07State: 'UNSPENT',
            selectability: 'selectable',
            storageClass: 'pinned-operation-bound-deterministic',
            reservationOperationId: null,
            revision: 0,
            nowMs: Date.now(),
          }),
          expectedRevision: null,
        })),
      )
    })
  }
  const coordinatorCore = new DaemonDurableOutgoingCashuCoordinator(directory, () => fence, {
    ...(options.restore === undefined
      ? {}
      : { createCashuMint: () => ({ restore: options.restore }) as never }),
    restoreOutputGroups:
      options.restoreOutputGroups ??
      (async (_mintUrl, outputs): Promise<Record<string, Proof[]>> => {
        const restore = (group: string) =>
          (outputs[group] ?? []).map((output) => {
            const proof = outputProofs.get(
              (output as { blindedMessage: { B_: string } }).blindedMessage.B_,
            )
            if (proof === undefined) throw new Error('output fixture is missing')
            return proof
          })
        if (!outputs.keep?.length) return { send: restore('send') }
        return { send: restore('send'), keep: restore('keep') }
      }),
  })
  const coordinator = withTestSeed(coordinatorCore, { directory, getFence: () => fence })
  const outgoingTransferAbortRestore = new Map<'insert' | 'update', () => void>()
  const wallet = (
    complete: () => Promise<{ keep: Proof[]; send: Proof[] }>,
    state: CheckStateEnum = CheckStateEnum.UNSPENT,
    outputPlan: {
      readonly sendOutputs: readonly OutputData[]
      readonly keepOutputs: readonly OutputData[]
    } = {
      sendOutputs,
      keepOutputs,
    },
    unit: 'msat' = 'msat',
    amountMsat?: number,
    mintUrl = MINT_URL,
    counterFence: typeof fence = fence,
    keysetKeys?: Record<string, string>,
    proofPrivateKey: Uint8Array = PRIVATE_KEY,
  ) => {
    const score =
      unit === 'msat' &&
      outputPlan.sendOutputs.every((output) => output.blindedMessage.id === MSAT_KEYSET_ID)
    const selectedKeysetId = outputPlan.sendOutputs[0]?.blindedMessage.id ?? KEYSET_ID
    const selectedAmount = amountMsat ?? (score ? 8_000 : 5)
    const selectedKeys = keysetKeys ?? (score ? MSAT_KEYS : KEYS)
    for (const output of outputPlan.sendOutputs)
      outputProofs.set(output.blindedMessage.B_, signedProof(output, selectedKeys, proofPrivateKey))
    for (const output of outputPlan.keepOutputs)
      outputProofs.set(output.blindedMessage.B_, signedProof(output, selectedKeys, proofPrivateKey))
    let counterSource: import('@cashu/cashu-ts').CounterSource = createDaemonCounterSource(
      () => ({ fence: counterFence, observedAtMs: Date.now() }),
      {
        normalizedMint: mintUrl,
        unit,
      },
    )
    const result = {
      loadMint: async () => {},
      receive: async () => [],
      send: async () => ({ keep: [], send: [] }),
      prepareSwapToSend: async (
        _amount: number,
        proofs: Proof[],
        config?: unknown,
        outputConfig?: unknown,
      ) => {
        const deterministicConfig = config as
          | { onCountersReserved?: (counters: OperationCounters) => void }
          | undefined
        const deterministicOutputConfig = outputConfig as
          | { send?: { type?: string }; keep?: { type?: string } }
          | undefined
        if (
          deterministicOutputConfig?.send?.type !== 'deterministic' ||
          deterministicOutputConfig.keep?.type !== 'deterministic'
        ) {
          return {
            amount: Amount.from(selectedAmount),
            fees: Amount.zero(),
            keysetId: selectedKeysetId,
            inputs: score ? proofs.filter((proof) => proof.id === MSAT_KEYSET_ID) : proofs,
            sendOutputs: [...outputPlan.sendOutputs],
            keepOutputs: [...outputPlan.keepOutputs],
            unselectedProofs: [],
          }
        }
        if (deterministicConfig?.onCountersReserved === undefined) {
          throw new Error('deterministic fixture preparation requires a counter callback')
        }
        const outputCount = outputPlan.sendOutputs.length + outputPlan.keepOutputs.length
        const range = await counterSource.reserve(selectedKeysetId, outputCount)
        const counters: OperationCounters = {
          keysetId: selectedKeysetId,
          start: range.start,
          count: range.count,
          next: range.start + range.count,
        }
        deterministicConfig.onCountersReserved(counters)
        let nextCounter = range.start
        const keys = selectedKeys
        const createOutputs = (templates: readonly OutputData[]) =>
          templates.map((template) => {
            const output = OutputData.createSingleDeterministicData(
              template.blindedMessage.amount,
              TEST_SEED,
              nextCounter++,
              selectedKeysetId,
            )
            outputProofs.set(output.blindedMessage.B_, signedProof(output, keys, proofPrivateKey))
            return output
          })
        const deterministicSend = createOutputs(outputPlan.sendOutputs)
        const deterministicKeep = createOutputs(outputPlan.keepOutputs)
        return {
          amount: Amount.from(selectedAmount),
          fees: Amount.zero(),
          keysetId: selectedKeysetId,
          inputs: score ? proofs.filter((proof) => proof.id === MSAT_KEYSET_ID) : proofs,
          sendOutputs: deterministicSend,
          keepOutputs: deterministicKeep,
          unselectedProofs: [],
        }
      },
      completeSwap: async (preview: SwapPreview) => {
        // The callback models mint side effects; derive successful fake results from persisted authority.
        await complete()
        return {
          send: (preview.sendOutputs ?? []).map((output) =>
            signedProof(output, selectedKeys, proofPrivateKey),
          ),
          keep: [
            ...(preview.keepOutputs ?? []).map((output) =>
              signedProof(output, selectedKeys, proofPrivateKey),
            ),
            ...(preview.unselectedProofs ?? []),
          ],
        }
      },
      checkProofsStates: async (proofs: Array<Pick<Proof, 'secret'>>) =>
        proofs.map((proof) => ({
          Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
          state,
          witness: null,
        })),
      mint: { restore: async () => ({ outputs: [] }) },
      getKeyset: () => ({
        id: selectedKeysetId,
        unit,
        keys: selectedKeys,
        fee: 0,
        verify: () => true,
      }),
    }
    testSendCounterSources.set(result, (source) => {
      counterSource = source
    })
    return result
  }
  const addAvailableProof = async (mintUrl: string, proof: Proof) => {
    await addAvailableProofs(mintUrl, [proof], { kind: 'sats', baseAsset: 'sat', unit: 'msat' })
    await withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
      const row = createCustodyProofSqliteRow({
        scopeId,
        normalizedMint: mintUrl,
        unit: 'msat',
        proof: {
          ...proof,
          dleq: proof.dleq ?? null,
          p2pkE: proof.p2pk_e ?? null,
          witness: proof.witness ?? null,
        },
        baseAsset: 'sat',
        conditionId: null,
        outcomeSetId: null,
        productBinding: null,
        signatureVerified: true,
        dleqState: 'verified',
        nut07State: 'UNSPENT',
        selectability: 'selectable',
        storageClass: 'pinned-operation-bound-deterministic',
        reservationOperationId: null,
        revision: 0,
        nowMs: Date.now(),
      })
      new DurableCustodySqliteStore(database).putProofBatchCas([
        { proof: row, expectedRevision: null },
      ])
    })
    return proof
  }
  return {
    directory,
    scopeId,
    activity: (walletId = deriveDurableCustodyWalletId(TEST_SEED)) =>
      withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) => new NativeActivitySqlite(database).page({ walletId }).items,
      ),
    transferCreatedAt: (transferId: string) =>
      withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) =>
          (
            database
              .prepare(
                'SELECT created_at_ms AS createdAtMs FROM daemon_outgoing_cashu_transfers WHERE scope_id = ? AND transfer_id = ?',
              )
              .get(scopeId, transferId) as { createdAtMs: number }
          ).createdAtMs,
      ),
    activitySequence: () =>
      withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) =>
          database
            .prepare('SELECT sequence FROM daemon_activity_feed WHERE scope_id = ?')
            .get(scopeId) as { sequence: number } | undefined,
      ),
    coordinator,
    coordinatorCore,
    fence,
    inputProof,
    sendProofs,
    keepProofs,
    scoreInputProofs,
    scoreSendProofs,
    scoreKeepProofs,
    scoreWallet: (
      complete: () => Promise<{ keep: Proof[]; send: Proof[] }>,
      state: CheckStateEnum = CheckStateEnum.UNSPENT,
      outputPlan: {
        readonly sendOutputs: readonly OutputData[]
        readonly keepOutputs: readonly OutputData[]
      } = { sendOutputs: scoreSendOutputs, keepOutputs: scoreKeepOutputs },
      amountMsat = 8_000,
      mintUrl = MINT_URL,
    ) => wallet(complete, state, outputPlan, 'msat', amountMsat, mintUrl),
    wallet,
    reclaimWallet: ({
      successors,
      successorOutputs,
      proofState,
    }: {
      readonly successors: readonly Proof[]
      readonly successorOutputs: readonly OutputData[]
      readonly proofState: () => CheckStateEnum
    }) => ({
      loadMint: async () => {},
      receive: async () => [],
      send: async () => ({ keep: [], send: [] }),
      prepareSwapToReceive: async (
        token: string,
        config?: {
          onCountersReserved?: (range: { keysetId: string; start: number; count: number }) => void
        },
      ) => {
        config?.onCountersReserved?.({ keysetId: KEYSET_ID, start: 20, count: 2 })
        return {
          amount: Amount.from(5),
          fees: Amount.zero(),
          keysetId: KEYSET_ID,
          inputs: getDecodedToken(token, [KEYSET_ID, MSAT_KEYSET_ID, FEE_KEYSET_ID]).proofs,
          keepOutputs: [...successorOutputs],
          unselectedProofs: [],
        }
      },
      completeSwap: async () => ({ keep: [...successors], send: [] }),
      checkProofsStates: async (proofs: Array<Pick<Proof, 'secret'>>) => {
        const state = proofState()
        return proofs.map((proof) => ({
          Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
          state,
          witness: null,
        }))
      },
      mint: { restore: async () => ({ outputs: [] }) },
      getKeyset: () => ({ id: KEYSET_ID, unit: 'msat', keys: KEYS, fee: 0, verify: () => true }),
    }),
    preMintPersisted: async () => {
      const transfer = await coordinator.loadTransfer('outgoing-retry')
      return transfer?.deliveryState === 'prepared'
    },
    transfer: (transferId: string) => coordinator.loadTransfer(transferId),
    counterNext: async (keysetId: string, mintUrl = MINT_URL) =>
      withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) =>
          database
            .prepare(
              `SELECT next_counter AS nextCounter FROM target_keyset_counters
             WHERE scope_id = ? AND normalized_mint = ? AND unit = 'msat' AND keyset_id = ?`,
            )
            .get(scopeId, mintUrl, keysetId) as { nextCounter: number } | undefined,
      ),
    putForeignTransferBinding: async (
      transfer: Awaited<ReturnType<typeof coordinator.loadTransfer>>,
    ) => {
      if (transfer === null) throw new Error('fixture transfer is missing')
      await withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
        new DurableOutgoingCashuSqliteStore(database).put({
          scopeId,
          custodyOperationId: 'foreign-custody-operation',
          transfer,
          nowMs: Date.now(),
        })
      })
    },
    installActivityAbort: (status: 'completed' | 'Failed') => {
      const originalExec = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function (sql: string) {
        const result = originalExec.call(this, sql)
        if (sql === 'BEGIN IMMEDIATE')
          originalExec.call(
            this,
            `CREATE TEMP TRIGGER test_activity_abort BEFORE INSERT ON daemon_activity_feed
           WHEN json_extract(NEW.item_json, '$.status') = '${status}'
           BEGIN SELECT RAISE(ABORT, 'Activity write fault'); END`,
          )
        return result
      }
      return () => {
        DatabaseSync.prototype.exec = originalExec
      }
    },
    installOutgoingTransferAbort: async (
      phase: 'insert' | 'update',
      state:
        | 'delivery-pending'
        | 'recipient-acknowledged'
        | 'recipient-rejected' = 'delivery-pending',
    ) => {
      const name = `test_outgoing_transfer_${phase}_abort`
      const statement =
        phase === 'insert'
          ? `CREATE TEMP TRIGGER ${name}
               BEFORE INSERT ON daemon_outgoing_cashu_transfers
               BEGIN SELECT RAISE(ABORT, 'outgoing transfer insert fault'); END`
          : `CREATE TEMP TRIGGER ${name}
               BEFORE UPDATE ON daemon_outgoing_cashu_transfers
               WHEN NEW.delivery_state = '${state}'
               BEGIN SELECT RAISE(ABORT, 'outgoing transfer update fault'); END`
      const originalExec = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function (sql: string) {
        const result = originalExec.call(this, sql)
        if (sql === 'BEGIN IMMEDIATE') originalExec.call(this, statement)
        return result
      }
      outgoingTransferAbortRestore.set(phase, () => {
        DatabaseSync.prototype.exec = originalExec
      })
    },
    removeOutgoingTransferAbort: async (phase: 'insert' | 'update') => {
      outgoingTransferAbortRestore.get(phase)?.()
      outgoingTransferAbortRestore.delete(phase)
    },
    count: async (table: string) => {
      if (
        ![
          'target_wallet_proofs',
          'daemon_participation_score_delivery_pointers',
          'target_keyset_counters',
          'target_proof_operations',
          'custody_proofs',
          'custody_operations',
          'custody_artifacts',
          'custody_active_work',
          'daemon_outgoing_cashu_transfers',
        ].includes(table)
      )
        throw new Error('table is foreign')
      return withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) =>
          (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number })
            .count,
      )
    },
    hasArtifact: async (artifactId: string) =>
      withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) =>
          (
            database
              .prepare(
                `SELECT EXISTS (
                 SELECT 1 FROM custody_artifacts WHERE scope_id = ? AND artifact_id = ?
               ) AS found`,
              )
              .get(scopeId, artifactId) as { found: number }
          ).found === 1,
      ),
    custodySelectability: async (proof: Proof) =>
      withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
        const proofId = deriveDurableCustodyProofId({
          scopeId,
          normalizedMint: MINT_URL,
          unit: 'msat',
          keysetId: proof.id,
          secret: proof.secret,
        })
        return (
          (
            database
              .prepare(
                'SELECT selectability FROM custody_proofs WHERE scope_id = ? AND proof_id = ?',
              )
              .get(scopeId, proofId) as { selectability: string } | undefined
          )?.selectability ?? null
        )
      }),
    custodyRevision: async (proof: Pick<Proof, 'id' | 'secret'>) =>
      withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
        const proofId = deriveDurableCustodyProofId({
          scopeId,
          normalizedMint: MINT_URL,
          unit: 'msat',
          keysetId: proof.id,
          secret: proof.secret,
        })
        return (
          (
            database
              .prepare('SELECT revision FROM custody_proofs WHERE scope_id = ? AND proof_id = ?')
              .get(scopeId, proofId) as { revision: number } | undefined
          )?.revision ?? null
        )
      }),
    custodyProofSnapshot: async (proof: Pick<Proof, 'id' | 'secret'>) =>
      withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
        const proofId = deriveDurableCustodyProofId({
          scopeId,
          normalizedMint: MINT_URL,
          unit: 'msat',
          keysetId: proof.id,
          secret: proof.secret,
        })
        return (
          (database
            .prepare(
              `SELECT proof_fingerprint AS proofFingerprint, proof_body AS proofBody,
                      revision, selectability, nut07_state AS nut07State
               FROM custody_proofs WHERE scope_id = ? AND proof_id = ?`,
            )
            .get(scopeId, proofId) as
            | {
                proofFingerprint: string
                proofBody: Uint8Array
                revision: number
                selectability: string
                nut07State: string
              }
            | undefined) ?? null
        )
      }),
    targetWalletHasProof: async (proof: Proof) =>
      withDurableCustodyUnitOfWork(directory, fence, Date.now(), (database) => {
        const row = database
          .prepare('SELECT 1 AS found FROM target_wallet_proofs WHERE secret = ?')
          .get(proof.secret) as { found: number } | undefined
        return row?.found === 1
      }),
    activeReclaimWorkCount: async () =>
      withDurableCustodyUnitOfWork(
        directory,
        fence,
        Date.now(),
        (database) =>
          (
            database
              .prepare(
                `SELECT COUNT(*) AS count FROM custody_active_work AS active
               JOIN custody_operations AS operation
                 ON operation.scope_id = active.scope_id
                AND operation.operation_id = active.operation_id
               WHERE active.scope_id = ? AND operation.retained_operation_key LIKE 'bearer-reclaim:%'`,
              )
              .get(scopeId) as { count: number }
          ).count,
      ),
    addAvailableProof,
    addAvailableInput: async (
      mintUrl: string,
      secret: string,
      keysetId = KEYSET_ID,
      counter = 999n,
      keys: Record<string, string> = KEYS,
      privateKey: Uint8Array = PRIVATE_KEY,
    ) => {
      const proof = signedProof(
        OutputData.createSingleData(8, keysetId, secret, counter),
        keys,
        privateKey,
      )
      return addAvailableProof(mintUrl, proof)
    },
    takeoverFence: (observedAtMs: number) =>
      claimCustodyScopeLease(directory, {
        scopeId,
        incarnationId: 'durable-outgoing-test-takeover',
        observedAtMs,
      }),
    coordinatorFor: (currentFence: typeof fence, nowMs: number) =>
      withTestSeed(
        new DaemonDurableOutgoingCashuCoordinator(
          directory,
          () => currentFence,
          {
            restoreOutputGroups:
              options.restoreOutputGroups ??
              (async (_mintUrl, outputs) => {
                const restore = (group: string) =>
                  (outputs[group] ?? []).map((output) => {
                    const proof = outputProofs.get(
                      (output as { blindedMessage: { B_: string } }).blindedMessage.B_,
                    )
                    if (proof === undefined) throw new Error('output fixture is missing')
                    return proof
                  })
                return { send: restore('send'), keep: restore('keep') }
              }),
          },
          () => nowMs,
        ),
        { directory, getFence: () => currentFence },
      ),
    advanceCounter: async (minimum: number) =>
      advanceDaemonKeysetCounter(
        KEYSET_ID,
        minimum,
        { fence, observedAtMs: Date.now() },
        { normalizedMint: MINT_URL, unit: 'msat' },
      ),
    close: async () => {
      if (previousHome === undefined) delete process.env.BITCASTER_DAEMON_HOME
      else process.env.BITCASTER_DAEMON_HOME = previousHome
      await rm(directory, { recursive: true, force: true })
    },
  }
}

function canonicalProofMaterial(proof: {
  readonly id: string
  readonly amount: unknown
  readonly secret: string
  readonly C: string
  readonly dleq?: unknown
  readonly p2pkE?: string | null
  readonly p2pk_e?: string
  readonly witness?: unknown
}) {
  return {
    id: proof.id,
    amount: String(proof.amount),
    secret: proof.secret,
    C: proof.C,
    dleq: proof.dleq ?? null,
    p2pkE: proof.p2pkE ?? proof.p2pk_e ?? null,
    witness: proof.witness ?? null,
  }
}

/** A NUT-09 restore that shows a signature on the first planned output. */
async function signedRestore({
  outputs,
}: {
  outputs: { B_: string; id: string; amount: unknown }[]
}) {
  const [output] = outputs
  // The secp256k1 generator: a valid compressed point.
  const C_ = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
  return { outputs: [output!], signatures: [{ id: output!.id, amount: output!.amount, C_ }] }
}

function walletProofSnapshot(state: Awaited<ReturnType<typeof readState>>, proof: Proof) {
  const record = state?.wallet.proofs.find(({ proof: value }) => value.secret === proof.secret)
  return record === undefined
    ? null
    : {
        proof: canonicalProofMaterial(record.proof),
        state: record.state,
        asset: record.asset,
        reservedBy: record.reservedBy ?? null,
      }
}

function signedProof(
  output: OutputData,
  keys: Record<string, string> = KEYS,
  privateKey: Uint8Array = PRIVATE_KEY,
): Proof {
  const denominationKey = mintDenominationPrivateKey(
    privateKey,
    output.blindedMessage.amount.toString(),
  )
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    denominationKey,
    output.blindedMessage.id,
  )
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), denominationKey)
  const proof = output.toProof(
    {
      id: output.blindedMessage.id,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id: output.blindedMessage.id, keys },
  )
  return {
    id: proof.id,
    amount: proof.amount,
    secret: proof.secret,
    C: proof.C,
    dleq: proof.dleq === undefined ? null : { ...proof.dleq, r: proof.dleq.r ?? null },
    p2pkE: null,
    witness: null,
  } as Proof
}

async function assertWithdrawalActivity(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  status: 'pending' | 'completed' | 'Failed',
  amountSubunits: number,
) {
  const items = await fixture.activity()
  assert.equal(items.length, 1)
  const item = items[0]!
  assert.equal(item.type, 'withdrawal')
  assert.equal(item.status, status)
  assert.equal(item.amountSubunits, amountSubunits)
  assert.equal(item.walletId, deriveDurableCustodyWalletId(TEST_SEED))
  assert.equal(item.baseAsset, 'sat')
  assert.equal(item.lightningInvoice, null)
  assert.equal(item.date, new Date(await fixture.transferCreatedAt(item.txId!)).toISOString())
  assert.equal((await fixture.activity('b'.repeat(64))).length, 0)
  assert.equal(JSON.stringify(item).includes('send-four'), false)
  return item
}

test('Cashu Activity keeps one dated row through partial and full redemption after database reopen', async () => {
  const fixture = await createFixture()
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'activity-partial-spent',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const initial = await assertWithdrawalActivity(fixture, 'pending', 5)
    const sequence = await fixture.activitySequence()
    const wallet = fixture.reclaimWallet({
      successors: [],
      successorOutputs: [],
      proofState: () => CheckStateEnum.UNSPENT,
    })
    wallet.checkProofsStates = async (proofs) =>
      proofs.map((proof, index) => ({
        Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
        state: index === 0 ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT,
        witness: null,
      }))
    const partial = await fixture.coordinator.classifyBearerTransfer({
      transferId: transfer.transferId,
      wallet,
    })
    assert.equal(partial.deliveryState, 'bearer-partial')
    assert.deepEqual(await assertWithdrawalActivity(fixture, 'pending', 5), initial)
    wallet.checkProofsStates = async (proofs) =>
      proofs.map((proof) => ({
        Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
        state: CheckStateEnum.SPENT,
        witness: null,
      }))
    const restarted = fixture.coordinatorFor(fixture.fence, Date.now())
    await restarted.classifyBearerTransfer({ transferId: transfer.transferId, wallet })
    const spent = await assertWithdrawalActivity(fixture, 'completed', 5)
    assert.equal(spent.id, initial.id)
    assert.equal(spent.date, initial.date)
    assert.equal(spent.txId, transfer.transferId)
    assert.deepEqual(await fixture.activitySequence(), sequence)
    await restarted.classifyBearerTransfer({ transferId: transfer.transferId, wallet })
    assert.deepEqual(await assertWithdrawalActivity(fixture, 'completed', 5), spent)
    assert.deepEqual(await fixture.activitySequence(), sequence)
  } finally {
    await fixture.close()
  }
})

for (const partial of [false, true]) {
  test(`Cashu Activity excludes reclaimed principal and fees after ${partial ? 'partial' : 'full'} reclaim`, async () => {
    const fixture = await createFixture()
    try {
      await fixture.addAvailableInput(MINT_URL, 'activity-fee-input-one', FEE_KEYSET_ID, 999n)
      await fixture.addAvailableInput(MINT_URL, 'activity-fee-input-two', FEE_KEYSET_ID, 1000n)
      const sendOutputs = [
        OutputData.createSingleData(4, FEE_KEYSET_ID, 'activity-fee-send-four', 40n),
        OutputData.createSingleData(1, FEE_KEYSET_ID, 'activity-fee-send-one', 41n),
      ]
      const keepOutputs = [
        OutputData.createSingleData(8, FEE_KEYSET_ID, 'activity-fee-keep-eight', 42n),
        OutputData.createSingleData(2, FEE_KEYSET_ID, 'activity-fee-keep-two', 43n),
      ]
      const wallet = fixture.wallet(
        async () => ({
          keep: [...keepOutputs.map((output) => signedProof(output)), fixture.inputProof],
          send: sendOutputs.map((output) => signedProof(output)),
        }),
        CheckStateEnum.UNSPENT,
        { sendOutputs, keepOutputs },
      )
      const prepareSend = wallet.prepareSwapToSend
      wallet.prepareSwapToSend = async (amount, proofs, config, outputConfig) => ({
        ...(await prepareSend(amount, proofs, config, outputConfig)),
        fees: Amount.from(1),
        keysetId: FEE_KEYSET_ID,
        inputs: proofs.filter((proof) => proof.id === FEE_KEYSET_ID),
        unselectedProofs: proofs.filter((proof) => proof.id !== FEE_KEYSET_ID),
      })
      const keyset = (id?: string) => ({
        id: id ?? FEE_KEYSET_ID,
        unit: 'msat',
        keys: KEYS,
        fee: id === FEE_KEYSET_ID ? 500 : 0,
        verify: () => true,
      })
      wallet.getKeyset = keyset
      const transfer = await fixture.coordinator.execute({
        transferId: `activity-fee-reclaim-${partial}`,
        amountMsat: 5,
        mintUrl: MINT_URL,
        wallet,
      })
      const initial = await assertWithdrawalActivity(fixture, 'pending', 5)
      const sequence = await fixture.activitySequence()
      const successorOutputs = (partial ? [2, 1] : [4]).map((amount, index) =>
        OutputData.createSingleData(
          amount,
          KEYSET_ID,
          `activity-fee-reclaimed-${amount}`,
          BigInt(20 + index),
        ),
      )
      const successors = successorOutputs.map((output) => signedProof(output))
      await fixture.advanceCounter(20 + successors.length)
      const reclaimWallet = fixture.reclaimWallet({
        successors,
        successorOutputs,
        proofState: () => CheckStateEnum.UNSPENT,
      })
      reclaimWallet.getKeyset = (id?: string) => keyset(id ?? KEYSET_ID)
      reclaimWallet.prepareSwapToReceive = async (token, config) => {
        config?.onCountersReserved?.({ keysetId: KEYSET_ID, start: 20, count: successors.length })
        return {
          amount: Amount.from(partial ? 3 : 4),
          fees: Amount.from(1),
          keysetId: KEYSET_ID,
          inputs: getDecodedToken(token, [FEE_KEYSET_ID]).proofs,
          keepOutputs: successorOutputs,
          unselectedProofs: [],
        }
      }
      reclaimWallet.checkProofsStates = async (proofs) =>
        proofs.map((proof) => ({
          Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
          state:
            partial &&
            proof.secret ===
              transfer.token!.proofs.find((candidate) => candidate.amount === '1')!.secret
              ? CheckStateEnum.SPENT
              : CheckStateEnum.UNSPENT,
          witness: null,
        }))
      const keysets: string[][] = []
      const reclaimed = await fixture.coordinator.reclaim({
        transferId: transfer.transferId,
        wallet: {
          ...reclaimWallet,
          ensureOperableKeysets: async (ids) => {
            keysets.push(ids)
          },
        },
      })
      assert.deepEqual(keysets, [[FEE_KEYSET_ID, KEYSET_ID]])
      assert.equal(reclaimed.deliveryState, 'reclaimed')
      assert.equal(reclaimed.reclaim?.walletReceiveOperation.preview.fees, '1')
      const final = await assertWithdrawalActivity(
        fixture,
        partial ? 'completed' : 'Failed',
        partial ? 1 : 0,
      )
      assert.equal(final.id, initial.id)
      assert.equal(final.date, initial.date)
      assert.deepEqual(await fixture.activitySequence(), sequence)
      const restarted = fixture.coordinatorFor(fixture.fence, Date.now())
      await restarted.reclaim({ transferId: transfer.transferId, wallet: reclaimWallet })
      assert.deepEqual(
        await assertWithdrawalActivity(fixture, partial ? 'completed' : 'Failed', partial ? 1 : 0),
        final,
      )
      assert.equal(await fixture.targetWalletHasProof(successors[0]!), true)
    } finally {
      await fixture.close()
    }
  })
}

test('Cashu Activity write failure rolls back classification and reclaim admission with their source', async () => {
  const fixture = await createFixture()
  let removeFault = () => {}
  try {
    const transfer = await fixture.coordinator.execute({
      transferId: 'activity-rollback',
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: fixture.wallet(async () => ({ keep: fixture.keepProofs, send: fixture.sendProofs })),
    })
    const initial = await assertWithdrawalActivity(fixture, 'pending', 5)
    const sequence = await fixture.activitySequence()
    const spentWallet = fixture.reclaimWallet({
      successors: [],
      successorOutputs: [],
      proofState: () => CheckStateEnum.SPENT,
    })
    removeFault = fixture.installActivityAbort('completed')
    const recovery = await fixture.coordinator.recoverDue({ walletFor: async () => spentWallet })
    assert.equal(recovery.pending[0]?.transferId, transfer.transferId)
    assert.equal((await fixture.transfer(transfer.transferId))?.recovery.attemptCount, 1)
    await assert.rejects(
      () =>
        fixture.coordinator.classifyBearerTransfer({
          transferId: transfer.transferId,
          wallet: spentWallet,
        }),
      /Activity write fault/,
    )
    removeFault()
    assert.equal((await fixture.transfer(transfer.transferId))?.deliveryState, 'delivery-pending')
    assert.deepEqual(await assertWithdrawalActivity(fixture, 'pending', 5), initial)
    const successorOutputs = [
      OutputData.createSingleData(4, KEYSET_ID, 'activity-rollback-returned-four', 20n),
      OutputData.createSingleData(1, KEYSET_ID, 'activity-rollback-returned-one', 21n),
    ]
    const successors = successorOutputs.map((output) => signedProof(output))
    await fixture.advanceCounter(22)
    const reclaimWallet = fixture.reclaimWallet({
      successors,
      successorOutputs,
      proofState: () => CheckStateEnum.UNSPENT,
    })
    removeFault = fixture.installActivityAbort('Failed')
    await assert.rejects(
      () => fixture.coordinator.reclaim({ transferId: transfer.transferId, wallet: reclaimWallet }),
      /Activity write fault/,
    )
    removeFault()
    assert.equal((await fixture.transfer(transfer.transferId))?.deliveryState, 'reclaim-prepared')
    assert.equal(await fixture.targetWalletHasProof(successors[0]!), false)
    assert.deepEqual(await assertWithdrawalActivity(fixture, 'pending', 5), initial)
    const restarted = fixture.coordinatorFor(fixture.fence, Date.now())
    await restarted.reclaim({ transferId: transfer.transferId, wallet: reclaimWallet })
    const final = await assertWithdrawalActivity(fixture, 'Failed', 0)
    assert.equal(final.id, initial.id)
    assert.equal(final.date, initial.date)
    assert.deepEqual(await fixture.activitySequence(), sequence)
    assert.equal(await fixture.targetWalletHasProof(successors[0]!), true)
  } finally {
    removeFault()
    await fixture.close()
  }
})

test('native registration fee forwards speculative authority and reuses the saved fee on retry', async () => {
  const fixture = await createFixture()
  try {
    let mintCalls = 0
    let factoryCalls = 0
    const wallet = fixture.wallet(async () => {
      mintCalls += 1
      return { keep: fixture.keepProofs, send: fixture.sendProofs }
    })
    const createWallet = (source: import('@cashu/cashu-ts').CounterSource) => {
      factoryCalls += 1
      const attach = testSendCounterSources.get(wallet)
      assert.ok(attach)
      attach({
        reserve: async (id, count) => {
          assert.equal(await fixture.counterNext(id), undefined)
          const range = await source.reserve(id, count)
          assert.equal(
            await fixture.counterNext(id),
            undefined,
            'preparation persisted a counter early',
          )
          return range
        },
        advanceToAtLeast: (id, next) => source.advanceToAtLeast(id, next),
      })
      return wallet
    }
    assert.equal(await fixture.counterNext(KEYSET_ID), undefined)
    const input = {
      creationId: 'native-fee-real-coordinator',
      mintUrl: MINT_URL,
      requiredFeeMsat: 5,
      maxWalletDebitMsat: 5,
      seed: TEST_SEED,
      wallet,
      createWallet,
    }
    // Bypass withTestSeed: that convenience proxy supplies an omitted factory.
    const deps = { coordinator: fixture.coordinatorCore }
    const paid = await prepareNativeConditionRegistrationFee(deps, input)
    assert.equal(paid.kind, 'prepared')
    assert.equal(
      paid.feeProofs.reduce((sum, proof) => sum + amountToNumber(proof.amount), 0),
      5,
    )
    assert.equal(factoryCalls, 1)
    assert.equal(mintCalls, 1)
    assert.equal((await fixture.counterNext(KEYSET_ID))?.nextCounter, 4)
    const saved = await fixture.coordinatorCore.loadTransfer(paid.transferId!)
    assert.ok(saved)
    const retry = await prepareNativeConditionRegistrationFee(deps, {
      ...input,
      createWallet: () => {
        throw new Error('saved fee must not prepare new outputs')
      },
    })
    assert.deepEqual(retry, paid)
    assert.equal(mintCalls, 1, 'retry must not dispatch another fee swap')
    assert.equal((await fixture.counterNext(KEYSET_ID))?.nextCounter, 4)
    const replayed = await fixture.coordinatorCore.loadTransfer(paid.transferId!)
    assert.ok(replayed)
    // Proof classification may update recovery scheduling, but never the saved payment.
    assert.deepEqual({ ...replayed, revision: saved.revision, recovery: saved.recovery }, saved)
  } finally {
    await fixture.close()
  }
})

const numericInput = {
  announcementHex: event.announcement,
  oraclePubkey: NUMERIC_ORACLE_KEY,
  eventId: event.event_id,
  unit: event.unit,
  maturityEpoch: event.end,
  lower: event.lo_bound,
  upper: event.hi_bound,
  maxWalletDebitMsat: 5,
}

async function numericCreationScenario(t: import('node:test').TestContext, expire = false) {
  t.mock.timers.enable({ apis: ['Date'], now: (event.end - (expire ? 1 : 1000)) * 1000 })
  const f = await createFixture()
  t.after(f.close)
  const signer = await readSelectedDaemonSigner()
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  const id = deriveNativeConditionRegistrationFeeTransferId(numericId)
  let mint: (ReturnType<typeof numericConditionRecord> & { tags: string[][] }) | null = null
  let engine: unknown = null
  let fault = ''
  let checkingRefusal = false
  const calls: string[] = []
  const posts: Record<string, unknown>[] = []
  let enginePosts = 0,
    swaps = 0
  let authorization = ''
  let metadata: unknown
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    const action = path.endsWith(numericId + '/registration')
      ? 'engine-read'
      : path === '/api/v1/markets/' + numericId
        ? 'engine-write'
        : path === '/v1/conditions/' + numericId
          ? 'mint-read'
          : path === '/v1/conditions'
            ? 'mint-write'
            : path
    calls.push(action)
    if (fault === action) throw Error('before ' + action)
    switch (action) {
      case '/v1/info':
        return Response.json({
          name: 'Fixture',
          pubkey: 'ab'.repeat(32),
          version: 'test',
          nuts: {
            '4': { methods: [], disabled: false },
            '5': { methods: [], disabled: false },
            CTF: {
              default_keyset_creation: 'none',
              registration_fees: [
                { unit: 'msat', registration_fee_base: 1, registration_fee_per_keyset: 2 },
              ],
            },
          },
        })
      case '/v1/keysets':
      case '/v1/keys':
        return Response.json({ keysets: [] })
      case 'mint-read':
        if (fault === 'mint-down' || (mint && fault === 'lost-mint'))
          return Response.json({ code: 13021 }, { status: 503 })
        return mint ? Response.json(mint) : Response.json({ code: 13021 }, { status: 400 })
      case 'mint-write': {
        const body = JSON.parse(String(init?.body))
        if (fault === 'mint-http') return new Response('private detail', { status: 502 })
        if (fault === 'refused-fee') checkingRefusal = true
        if (fault === 'refused-fee')
          return Response.json({ code: 13044, detail: 'sensitive mint text' }, { status: 400 })
        posts.push(body)
        if (fault === 'before-mint-commit') throw Error()
        mint = { ...numericConditionRecord(), tags: body.tags }
        throw Error('lost mint reply')
      }
      case 'engine-read':
        if (engine && fault === 'lost-engine') throw Error()
        return engine ? Response.json(engine) : new Response(null, { status: 404 })
      case 'engine-write': {
        if (fault === 'forbidden')
          return Response.json(
            { code: 'unsafe problem text', detail: 'sensitive engine text' },
            { status: 403 },
          )
        if (fault === 'problem')
          return Response.json(
            { code: 'numeric-market-refused', detail: 'sensitive engine text' },
            { status: 403 },
          )
        enginePosts++
        authorization = new Headers(init?.headers).get('Authorization') ?? ''
        const form = await new Response(init?.body, { headers: init?.headers }).formData()
        metadata = JSON.parse(String(form.get('metadata')))
        engine = { ...numericRegistration(), creatorPubkey: signer.publicKeyHex }
        throw Error('lost engine reply')
      }
      default:
        throw Error('unexpected ' + path)
    }
  }
  const wallet = f.wallet(async () => {
    swaps++
    if (expire) t.mock.timers.tick(1000)
    return { send: f.sendProofs, keep: f.keepProofs }
  })
  const check = wallet.checkProofsStates
  wallet.checkProofsStates = async (proofs) =>
    (await check(proofs)).map((p) => ({
      ...p,
      state: checkingRefusal
        ? CheckStateEnum.PENDING
        : mint
          ? CheckStateEnum.SPENT
          : CheckStateEnum.UNSPENT,
    }))
  let sendFault = ''
  const command = async (step: 'mint' | 'engine', change: Partial<typeof numericInput> = {}) =>
    dispatch(
      { method: 'market.create-numeric', params: { ...numericInput, step, ...change } },
      {
        getCustodyFence: () => f.fence,
        injectSendFault(phase) {
          if (sendFault === phase) throw Error(phase)
        },
        createCashuWallet(_url, _unit, source) {
          if (source) testSendCounterSources.get(wallet)!(source)
          return wallet
        },
      },
    )
  const run = async (step: 'mint' | 'engine', expected: string, code?: string) => {
    assert.deepEqual(
      await command(step),
      { ok: true, result: { conditionId: numericId, state: expected, ...(code && { code }) } },
      fault + ' ' + calls.join(','),
    )
  }
  if (expire) {
    await run('mint', 'absent', 'ended')
    assert.equal(swaps, 1)
    assert.ok(!calls.includes('mint-write'))
    assert.equal((await f.transfer(id))?.deliveryState, 'delivery-pending')
    return
  }
  for (const change of [
    { step: 'other' },
    { maxWalletDebitMsat: -1 },
    { oraclePubkey: signer.publicKeyHex },
    { upper: 2 ** 32 },
    { announcementHex: 'ab' + event.announcement.slice(2) },
  ])
    assert.equal((await command('mint', change)).code, 'invalid-numeric-creation')
  assert.equal(calls.length, 0)
  await run('engine', 'absent', 'missing-condition')
  fault = 'mint-down'
  await run('mint', 'uncertain', '503')
  assert.deepEqual(calls, ['mint-read', 'mint-read'])
  for (fault of ['/v1/info', '/v1/keysets', '/v1/keys'])
    await run('mint', 'uncertain', 'fee-pending')
  fault = ''
  const exceeded = await command('mint', { maxWalletDebitMsat: 4 })
  assert.equal(exceeded.code, 'market-creation-debit-exceeded')
  assert.doesNotMatch(exceeded.error, /creation-status/)
  for (sendFault of ['counter-written', 'inputs-reserved', 'journal-bound', 'transfer-bound']) {
    await run('mint', 'uncertain', 'fee-pending')
    assert.equal(await f.transfer(id), null)
    assert.equal(await f.counterNext(KEYSET_ID), undefined)
    assert.equal(await f.custodySelectability(f.inputProof), 'selectable')
  }
  sendFault = ''
  assert.equal(swaps, 0)
  fault = 'before-mint-commit'
  await Promise.all([run('mint', 'absent', 'unconfirmed'), run('mint', 'absent', 'unconfirmed')])
  assert.equal(swaps, 1)
  assert.equal((await f.transfer(id))?.deliveryState, 'delivery-pending')
  fault = 'mint-http'
  await run('mint', 'absent', '502')
  fault = 'refused-fee'
  await run('mint', 'absent', '13044')
  assert.equal((await f.transfer(id))?.reclaim, null)
  checkingRefusal = false
  fault = 'lost-mint'
  await Promise.all([run('mint', 'uncertain', '503'), run('mint', 'uncertain', '503')])
  assert.equal(posts.length, 3)
  assert.deepEqual(posts[1], posts[0])
  assert.deepEqual(posts[2], posts[0])
  assert.equal(posts[0].condition_type, 'numeric')
  assert.deepEqual(posts[0].announcements, [event.announcement])
  assert.equal(posts[0].lo_bound, event.lo_bound)
  assert.equal(posts[0].hi_bound, event.hi_bound)
  assert.equal(posts[0].precision, 0)
  assert.equal(posts[0].collateral, 'msat')
  assert.equal(posts[0].outcome_collections, undefined)
  assert.equal(
    posts[0].fee.reduce((a, p) => a + p.amount, 0),
    5,
  )
  assert.ok(!calls.some((c) => c.startsWith('engine')))
  fault = ''
  await run('mint', 'mint')
  assert.equal((await f.transfer(id))?.deliveryState, 'bearer-spent')
  const good = mint!
  mint = { ...good, tags: [] }
  await run('engine', 'uncertain', 'different-condition')
  assert.ok(!calls.some((c) => c.startsWith('engine')))
  mint = good
  fault = 'engine-read'
  await run('engine', 'uncertain', 'engine-unavailable')
  fault = 'engine-write'
  await run('engine', 'mint', 'unconfirmed')
  fault = 'forbidden'
  await run('engine', 'mint', '403')
  fault = 'problem'
  await run('engine', 'mint', 'numeric-market-refused')
  fault = 'lost-engine'
  const lost = await Promise.all([command('engine'), command('engine')])
  assert.deepEqual(lost.map((r) => r.result.code).sort(), ['engine-unavailable', 'unconfirmed'])
  for (const r of lost) assert.equal(r.result.state, 'uncertain')
  fault = ''
  await run('engine', 'engine')
  assert.equal(enginePosts, 1)
  assert.match(authorization, /^Nostr /)
  assert.deepEqual(metadata, {
    title: event.event_id,
    description: good.tags[1][1],
    outcomes: [{ name: 'HI' }, { name: 'LO' }],
    categoryTags: [],
    baseAsset: 'sat',
    outcomeType: 'numeric',
    oracleAnnouncementHex: event.announcement,
  })
  engine = numericRegistration()
  await run('engine', 'engine')
  engine = { ...numericRegistration(), divisibility: 1000 }
  await run('engine', 'uncertain', 'different-registration')
  engine = null
  t.mock.timers.tick(1000000)
  // Use a fresh lease at maturity.
  await releaseCustodyScopeLease(f.directory, f.fence, Date.now())
  Object.assign(
    f.fence,
    await claimCustodyScopeLease(f.directory, {
      scopeId: f.scopeId,
      incarnationId: 'numeric-restart-test',
      observedAtMs: Date.now(),
    }),
  )
  await run('engine', 'mint', 'ended')
  assert.equal(enginePosts, 1)
  assert.equal(swaps, 1)
  assert.equal(posts.length, 3)
}
test('OneConditionOneFee: paid numeric RPC restarts at each registration boundary', (t) =>
  numericCreationScenario(t))
test('EndDuringFee: expiry during preparation prevents registration', (t) =>
  numericCreationScenario(t, true))

const firstPayment = '11111111-1111-4111-8111-111111111111'
const secondPayment = '22222222-2222-4222-8222-222222222222'
const allocation = 10_000_000

async function numericPayments(t: import('node:test').TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: (event.end - 1000) * 1000 })
  const f = await createFixture()
  t.after(f.close)
  const keys = mintDenominationKeys(
    PRIVATE_KEY,
    Array.from({ length: 25 }, (_, i) => String(2 ** i)),
  )
  const keysetId = deriveKeysetId(keys, { unit: 'msat', versionByte: 1 })
  const add = async (secret: string) =>
    f.addAvailableProof(
      MINT_URL,
      signedProof(OutputData.createSingleData(2 ** 24, keysetId, secret, 99n), keys),
    )
  await add('first-input')
  const paid = new Map<string, Proof>()
  const spent = new Set<string>()
  const swaps: string[][] = []
  const posts: DurableRecipientDeliverySubmission[] = []
  let fence = f.fence
  let incarnation = 0
  const restart = async () => {
    await releaseCustodyScopeLease(f.directory, fence, Date.now())
    fence = await claimCustodyScopeLease(f.directory, {
      scopeId: f.scopeId,
      incarnationId: 'payment-restart-' + ++incarnation,
      observedAtMs: Date.now(),
    })
    Object.assign(f.fence, fence)
  }
  const behavior = {
    sendFault: '',
    reclaimFault: '',
    rejectReclaim: '',
    mode: 'credit',
    ready: true,
    offline: false,
    loseSwap: false,
    invalid: false,
  }
  const credited = new Map<string, DurableRecipientDeliverySubmission>()
  const posted = Promise.withResolvers<void>()
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: async () => 'Nostr test',
    durableRecipientDeliveryRequestTimeoutMs: 100,
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/api/v1/markets/query') return Response.json({ markets: [] })
      if (path.endsWith('/registration')) {
        const registration = numericRegistration()
        if (behavior.invalid) registration.divisibility = 1000
        if (path.includes(otherId))
          return Response.json({
            ...registration,
            conditionId: otherId,
            numeric: {
              ...registration.numeric,
              oracleEventId: other.event_id,
              slot: 'w202703261500',
              generation: 1,
              lower: other.lo_bound,
              upper: other.hi_bound,
            },
          })
        return Response.json(registration)
      }
      const id = path.split('/').at(-1)!
      if (behavior.offline) throw Error('status unavailable')
      if (init?.method !== 'POST') {
        const old = credited.get(id)
        return old
          ? Response.json(recipientStatus(old, 'credited'))
          : new Response(null, { status: 404 })
      }
      const body = JSON.parse(String(init.body))
      posts.push(body)
      if (behavior.mode === 'hang') {
        behavior.offline = true
        posted.resolve()
        return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener('abort', () => reject(Error('timeout'))),
        )
      }
      if (behavior.mode === 'reject')
        return Response.json({ code: 'market-funding-rejected' }, { status: 409 })
      if (behavior.mode === 'conflict') return Response.json({ code: 'busy' }, { status: 409 })
      credited.set(id, body)
      if (behavior.mode === 'lost') throw Error('lost answer')
      return Response.json(recipientStatus(body, 'credited'))
    },
  })
  const deps = {
    getCustodyFence: () => fence,
    isCustodyReady: () => behavior.ready,
    createEngineClient: () => client,
    injectSendFault(phase: string) {
      if (phase === behavior.sendFault) throw Error(phase)
    },
    injectReclaimFault(phase: string) {
      if (phase === behavior.reclaimFault) throw Error(phase)
    },
    restoreOutputGroups: async (_url, groups) =>
      Object.fromEntries(
        Object.entries(groups).map(([name, outputs]) => [
          name,
          outputs.flatMap((o) => paid.get(o.blindedMessage.B_) ?? []),
        ]),
      ),
    createCashuWallet(_mint, _unit, source) {
      const amounts = (value: number) =>
        Array.from({ length: 25 }, (_, i) => 2 ** i).filter((n) => value & n)
      async function plan(inputs: Proof[], amount: number, fees: number, config, receive = false) {
        const send = receive ? [] : amounts(amount)
        const keep = amounts(receive ? amount : 2 ** 24 - amount)
        const range = config
          ? await source.reserve(keysetId, send.length + keep.length)
          : { start: 0 }
        config?.onCountersReserved({ keysetId, ...range })
        let counter = range.start
        const output = (n: number) =>
          OutputData.createSingleDeterministicData(Amount.from(n), TEST_SEED, counter++, keysetId)
        return {
          amount: Amount.from(amount),
          fees: Amount.from(fees),
          keysetId,
          inputs,
          sendOutputs: send.map(output),
          keepOutputs: keep.map(output),
          unselectedProofs: [],
        }
      }
      return {
        loadMint: async () => {},
        mint: { restore: async () => ({ outputs: [] }) },
        getKeyset: () => ({ id: keysetId, unit: 'msat', keys, fee: 0, verify: () => true }),
        prepareSwapToSend: (amount, proofs, config) =>
          plan(
            proofs.filter((p) => amountToNumber(p.amount) === 2 ** 24).slice(0, 1),
            amount,
            0,
            config,
          ),
        prepareSwapToReceive: (token, config) => {
          const inputs = getDecodedToken(token, [keysetId]).proofs
          return plan(
            inputs,
            inputs.reduce((sum, p) => sum + amountToNumber(p.amount), 0) - 1,
            1,
            config,
            true,
          )
        },
        checkProofsStates: async (proofs) =>
          proofs.map((p) => ({
            Y: hashToCurve(new TextEncoder().encode(p.secret)).toHex(true),
            state: spent.has(p.secret) ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT,
            witness: null,
          })),
        completeSwap: async (preview: SwapPreview) => {
          if (behavior.rejectReclaim) {
            if (behavior.rejectReclaim === 'partial') spent.add(preview.inputs[0]!.secret)
            throw new MintOperationError(
              behavior.rejectReclaim === 'partial' ? 11001 : 12002,
              'refused',
            )
          }
          swaps.push(preview.inputs.map((p) => p.secret))
          for (const p of preview.inputs) {
            assert.ok(!spent.has(p.secret))
            spent.add(p.secret)
          }
          const sign = (o: OutputData) => {
            const proof = signedProof(o, keys)
            paid.set(o.blindedMessage.B_, proof)
            return proof
          }
          const result = {
            keep: (preview.keepOutputs ?? []).map(sign),
            send: (preview.sendOutputs ?? []).map(sign),
          }
          if (behavior.loseSwap) throw Error('lost swap')
          return result
        },
      }
    },
  }
  const fund = (
    conditionId = numericId,
    newAttemptId = firstPayment,
    maxWalletDebitMsat = allocation,
    requestedAmount = String(allocation),
    expectedPreviousTransferId: string | null = null,
  ) =>
    dispatch(
      {
        method: 'market.fund',
        params: {
          conditionId,
          maxWalletDebitMsat,
          attempt: {
            kind: 'begin',
            expectedPreviousTransferId,
            newAttemptId,
            requestedAmount,
          },
        },
      },
      deps,
    )
  const resume = () =>
    dispatch(
      {
        method: 'market.fund',
        params: { conditionId: numericId, attempt: { kind: 'resume', transferId: firstPayment } },
      },
      deps,
    )
  const head = async () => {
    const response = await dispatch(
      { method: 'market.funding.head', params: { conditionId: numericId } },
      deps,
    )
    assert.ok(response.ok, JSON.stringify(response))
    return response.result
  }
  const reclaim = async (feeMsat?: number) =>
    (
      await dispatch(
        { method: 'wallet.reclaim', params: { transferId: firstPayment, feeMsat } },
        deps,
      )
    ).result
  const recover = async () =>
    recoverDurableOutgoingCashuTransfers({ walletSeedHex: TEST_SEED_HEX }, deps, {
      client,
      accountSubject: (await readSelectedDaemonSigner()).publicKeyHex,
    })
  return {
    f,
    deps,
    behavior,
    add,
    fund,
    resume,
    head,
    reclaim,
    recover,
    restart,
    swaps,
    spent,
    posts,
    posted,
  }
}

test('OtherSlotAfterRestart: lost delivery retains its ID and independent proofs remain usable', async (t) => {
  const { behavior, add, fund, resume, head, recover, restart, swaps, posts, posted } =
    await numericPayments(t)
  behavior.mode = 'hang'
  const pending = fund()
  await Promise.race([posted.promise, pending.then((value) => assert.fail(JSON.stringify(value)))])
  t.mock.timers.tick(101)
  assert.equal((await pending).code, 'market-funding-unconfirmed')
  const before = await head()
  assert.deepEqual(before, {
    transferId: firstPayment,
    revision: 1,
    deliveryState: 'delivery-pending',
    createdAtMs: Date.now() - 101,
  })
  await restart()
  const status = outgoingCashuRecoveryStatus(await recover())
  assert.deepEqual(status, { blockingPending: false, retryPending: true })
  behavior.ready = !status.blockingPending
  behavior.mode = 'lost'
  behavior.offline = false
  await add('second-input')
  const second = await fund(otherId, secondPayment)
  assert.equal(second.result?.state, 'credited', JSON.stringify(second))
  assert.deepEqual(await head(), before)
  assert.equal((await resume()).result?.state, 'credited')
  assert.deepEqual(swaps, [['first-input'], ['second-input']])
  assert.deepEqual(
    posts.map((p) => p.deliveryId),
    [firstPayment, secondPayment, firstPayment],
  )
  assert.deepEqual(posts[0], posts[2])
  assert.equal((await head()).deliveryState, 'recipient-acknowledged')
})

test('NumericSendStops: numeric limits, atomic stops, one lost swap and one credit', async (t) => {
  const { f, behavior, fund, head, restart, swaps, posts, resume } = await numericPayments(t)
  behavior.invalid = true
  assert.equal((await fund()).code, 'invalid-market')
  behavior.invalid = false
  assert.equal((await fund(numericId, firstPayment, allocation - 1)).ok, false)
  for (const amount of [9_000_000, allocation - 1, allocation + 1])
    assert.equal((await fund(numericId, firstPayment, 2 * allocation, String(amount))).ok, false)
  for (behavior.sendFault of [
    'counter-written',
    'inputs-reserved',
    'journal-bound',
    'transfer-bound',
  ]) {
    assert.equal((await fund()).ok, false)
    assert.equal(await head(), null)
    assert.equal(await f.count('target_keyset_counters'), 0)
    assert.equal(await f.count('custody_operations'), 0)
  }
  assert.equal(swaps.length, 0)
  behavior.sendFault = ''
  behavior.loseSwap = true
  await f.installOutgoingTransferAbort('update')
  try {
    assert.equal((await fund()).ok, false)
  } finally {
    await f.removeOutgoingTransferAbort('update')
  }
  assert.equal((await head()).deliveryState, 'prepared')
  assert.equal(
    (await fund(numericId, firstPayment, 2 * allocation, String(2 * allocation))).code,
    'market-funding-refused',
  )
  assert.equal(posts.length, 0)
  await restart()
  behavior.loseSwap = false
  behavior.offline = true
  assert.equal((await resume()).ok, false)
  assert.equal((await head()).deliveryState, 'delivery-pending')
  assert.equal(posts.length, 0)
  behavior.offline = false
  await f.installOutgoingTransferAbort('update', 'recipient-acknowledged')
  try {
    assert.equal((await resume()).ok, false)
  } finally {
    await f.removeOutgoingTransferAbort('update')
  }
  await restart()
  assert.equal((await head()).deliveryState, 'delivery-pending')
  assert.equal((await resume()).result?.state, 'credited')
  assert.equal(swaps.length, 1)
  assert.equal(posts.length, 1)
})

test('TwoStartsOnePayment', async (t) => {
  const { fund, head, swaps, posts } = await numericPayments(t)
  const results = await Promise.all([fund(), fund(numericId, secondPayment)])
  const saved = await head()
  for (const r of results)
    assert.deepEqual(r.result, {
      state: 'credited',
      transferId: saved.transferId,
      deliveryId: saved.transferId,
    })
  assert.equal(swaps.length, 1)
  assert.equal(posts.length, 1)
})

test('RestartAfterRefusal: only exact consent reclaims a refused numeric payment', async (t) => {
  const { f, behavior, swaps, fund, head, restart, reclaim, resume, add, posts } =
    await numericPayments(t)
  behavior.mode = 'conflict'
  assert.equal((await fund()).ok, false)
  assert.equal((await head()).deliveryState, 'delivery-pending')
  await assert.rejects(reclaim(1))
  behavior.mode = 'reject'
  await f.installOutgoingTransferAbort('update', 'recipient-rejected')
  try {
    assert.equal((await resume()).ok, false)
  } finally {
    await f.removeOutgoingTransferAbort('update')
  }
  await restart()
  assert.equal((await head()).deliveryState, 'delivery-pending')
  assert.equal((await resume()).result?.state, 'rejected')
  await restart()
  assert.equal((await head()).deliveryState, 'recipient-rejected')
  for (const fee of [undefined, 0, 2]) {
    const quote = await reclaim(fee)
    assert.equal(quote.deliveryState, 'reclaim-quote')
    assert.equal(quote.receiveFee, '1')
    assert.equal(quote.returnedAmount, '9999999')
  }
  for (behavior.reclaimFault of ['counter-written', 'journal-bound', 'transfer-bound']) {
    await assert.rejects(reclaim(1))
    assert.equal((await head()).deliveryState, 'recipient-rejected')
  }
  assert.equal(swaps.length, 1)
  behavior.loseSwap = true
  behavior.reclaimFault = 'result-staged'
  await assert.rejects(reclaim(1))
  assert.equal((await head()).deliveryState, 'reclaim-prepared')
  await restart()
  behavior.loseSwap = false
  behavior.reclaimFault = 'proofs-admitted'
  await assert.rejects(reclaim(1))
  behavior.reclaimFault = ''
  const done = await reclaim(1)
  assert.equal(done.deliveryState, 'reclaimed')
  assert.equal(done.returnedAmount, '9999999')
  assert.equal((await head()).deliveryState, 'reclaimed')
  assert.deepEqual(await reclaim(), done)
  assert.equal(swaps.length, 2)
  await add('successor-input')
  behavior.mode = 'credit'
  const next = await fund(numericId, secondPayment, allocation, String(allocation), firstPayment)
  assert.deepEqual(next.result, {
    state: 'credited',
    transferId: secondPayment,
    deliveryId: secondPayment,
  })
  assert.deepEqual(await head(), {
    transferId: secondPayment,
    revision: 2,
    deliveryState: 'recipient-acknowledged',
    createdAtMs: Date.now(),
  })
  assert.equal(posts[0].deliveryId, firstPayment)
  assert.equal(posts.at(-1)?.deliveryId, secondPayment)
  assert.ok(posts.at(-1)?.token)
  assert.notEqual(posts.at(-1)?.token, posts[0].token)
  assert.equal((await f.transfer(firstPayment))?.deliveryState, 'reclaimed')
})

for (const rotated of [false, true])
  test('saved reclaim ends on ' + (rotated ? 'inactive outputs' : 'mixed states'), async (t) => {
    const f = await createFixture({ restoreOutputGroups: async () => ({ send: [], keep: [] }) })
    t.after(f.close)
    const transferId = 'end-reclaim'
    await f.coordinator.execute({
      transferId,
      amountMsat: 5,
      mintUrl: MINT_URL,
      wallet: f.wallet(async () => ({ keep: f.keepProofs, send: f.sendProofs })),
    })
    const successorOutputs = [
      OutputData.createSingleData(4, KEYSET_ID, 'end-four', 22n),
      OutputData.createSingleData(1, KEYSET_ID, 'end-one', 23n),
    ]
    await f.advanceCounter(24)
    const wallet = f.reclaimWallet({
      successorOutputs,
      successors: successorOutputs.map((o) => signedProof(o)),
      proofState: () => CheckStateEnum.UNSPENT,
    })
    const states = wallet.checkProofsStates
    let checks = 0
    wallet.checkProofsStates = async (proofs) => {
      const rows = await states(proofs)
      if (++checks > 1 && !rotated) rows[0]!.state = CheckStateEnum.SPENT
      return rows
    }
    wallet.completeSwap = async () => {
      throw new MintOperationError(12002, 'inactive')
    }
    const result = await f.coordinator.reclaim({ transferId, wallet })
    assert.equal(result.deliveryState, rotated ? 'delivery-pending' : 'bearer-partial')
    assert.equal(result.token?.unspentProofs?.length, rotated ? 2 : 1)
    assert.equal(result.reclaim, null)
    assert.equal(await f.activeReclaimWorkCount(), 0)
  })

for (const reason of ['partial', 'keys'])
  test('funding return releases saved reclaim on ' + reason, async (t) => {
    const { f, behavior, fund, head, reclaim, restart, recover, swaps } = await numericPayments(t)
    behavior.mode = 'reject'
    await fund()
    assert.equal((await head()).deliveryState, 'recipient-rejected')
    behavior.rejectReclaim = reason
    await reclaim(1)
    assert.equal((await head()).deliveryState, 'recipient-rejected')
    assert.equal(await f.activeReclaimWorkCount(), 0)
    await restart()
    behavior.rejectReclaim = ''
    assert.equal((await recover()).hasBlockingPending, false)
    const quote = await reclaim()
    assert.equal(quote.deliveryState, 'reclaim-quote')
    assert.equal(Number(quote.returnedAmount) < 9999999, reason === 'partial')
    assert.equal((await reclaim(1)).deliveryState, 'reclaimed')
    assert.equal(swaps.length, 2)
  })

test('Treasury fee return survives a lost answer and counts the receive fee against consent', async (t) => {
  const { deps, behavior, swaps, restart, f, add } = await numericPayments(t)
  const original = globalThis.fetch
  t.after(() => {
    globalThis.fetch = original
  })
  const id = deriveNativeConditionRegistrationFeeTransferId(numericId)
  let amount = 5
  const paid: number[] = []
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/v1/info')
      return Response.json({
        name: 'Fixture',
        pubkey: 'ab'.repeat(32),
        version: 'test',
        nuts: {
          '4': { methods: [], disabled: false },
          '5': { methods: [], disabled: false },
          CTF: {
            default_keyset_creation: 'none',
            registration_fees: [
              { unit: 'msat', registration_fee_base: amount, registration_fee_per_keyset: 0 },
            ],
          },
        },
      })
    if (path.startsWith('/v1/key')) return Response.json({ keysets: [] })
    if (path === '/v1/conditions') {
      paid.push(JSON.parse(String(init?.body)).fee.reduce((sum, p) => sum + p.amount, 0))
      behavior.loseSwap = paid.length === 1
      return Response.json({ code: 13044 }, { status: 400 })
    }
    return Response.json({ code: 13021 }, { status: 400 })
  }
  const run = (maxWalletDebitMsat: number) =>
    dispatch(
      {
        method: 'market.create-numeric',
        params: { ...numericInput, step: 'mint', maxWalletDebitMsat },
      },
      deps,
    )
  const response = await run(5)
  assert.deepEqual(paid, [5], JSON.stringify(response))
  assert.equal(swaps.length, 2)
  assert.deepEqual(
    swaps[1],
    (await f.transfer(id))!.token!.proofs.map((p) => p.secret),
  )
  behavior.loseSwap = false
  await restart()
  amount = 9
  if ((await f.transfer(id))?.deliveryState === 'reclaim-prepared') await run(5)
  assert.equal((await f.transfer(id))?.deliveryState, 'reclaimed')
  await add('new-input')
  for (const limit of [5, 9])
    assert.equal((await run(limit)).code, 'market-creation-debit-exceeded')
  assert.deepEqual(paid, [5])
  assert.equal(swaps.length, 2)
  const retry = await run(10)
  assert.deepEqual(paid, [5, 9], JSON.stringify(retry))
  assert.equal(swaps.length, 4)
})
