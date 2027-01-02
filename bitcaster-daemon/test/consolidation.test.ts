import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from '../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts'
import { signedCtfRegistrationFixture } from '../../bitcaster-client-sdk/test/support/ctfAnnouncementFixture.ts'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  Amount,
  CheckStateEnum,
  MintOperationError,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  pointFromHex,
  hashToCurve,
  type MintKeys,
  type Proof,
} from '@cashu/cashu-ts'
import { amountToNumber } from '@bitcaster-market/client-sdk/proofSelection'
import { COLLATERAL_COLLECTION } from '@bitcaster-market/client-sdk/ctfConsolidation'
import { deriveRootCtfOutcomeCollectionId } from '@bitcaster-market/client-sdk/durableCtfRangeOperation'
import { dispatch, type EngineClientLike } from '../src/server.ts'
import { createDaemonSecrets, readSecrets } from '../src/secrets.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import {
  claimCustodyScopeLease,
  releaseCustodyScopeLease,
  type CustodyScopeFence,
} from '../src/profileFencing.ts'
import { withDurableCustodyUnitOfWork } from '../src/durableCustodyUnitOfWork.ts'
import { DurableCustodySqliteStore } from '../src/durableCustodySqliteStore.ts'
import { createCustodyProofSqliteRow } from '../src/custodyProofSqliteRow.ts'
import { openDaemonStateSqlite } from '../src/stateSqlite.ts'
import {
  createDaemonCounterSource,
  deserializeOutputGroups,
  recoverPreparedWalletSends,
} from '../src/walletOps.ts'
import { emptyDaemonState, readState, writeState, type StoredProofAsset } from '../src/state.ts'

const registrations = Object.fromEntries(
  ['cond1', 'cond2', 'cond3', 'nogain', 'closed', 'exact'].map((name) => [
    name,
    signedCtfRegistrationFixture(['A', 'B', 'C'], name),
  ]),
)
const MINT_URL = 'https://mint-a.example'
const MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 1])
const MINT_PUBLIC_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
let activeFence: CustodyScopeFence | null = null

test('bulk consolidation previews once per condition and reports each market on execution', async () => {
  await withDaemonHome(async () => {
    await seedWallet([
      proofRecord(2, 'B|C', 'not-a'),
      proofRecord(2, 'A|C', 'not-b'),
      proofRecord(1, 'A', 'a'),
      proofRecord(1, 'B', 'b'),
    ])
    const deps = depsForMarket()
    const before = await consolidationMoneyRows()
    const params = { type: 't2' } as const
    const preview = await dispatch({ method: 'wallet.consolidateAllPreview', params }, deps)
    const markets = [registrations.cond1, registrations.cond2]
      .map((r) => r.condition_id + '-A')
      .sort()
    assert.deepEqual(
      preview.result.map((row) => row.marketId),
      markets,
    )
    assert.deepEqual(preview.result.map((row) => row.response.result.status).sort(), [
      'planned',
      'skipped',
    ])
    assert.ok(JSON.stringify(await consolidationMoneyRows()) === JSON.stringify(before))
    const all = { method: 'wallet.consolidateAll', params } as const
    assert.equal(
      (await dispatch(all, { ...deps, isCustodyReady: () => false })).code,
      'custody-recovery-pending',
    )
    const result = await dispatch(all, deps)
    assert.deepEqual(
      result.result.map((row) => row.marketId),
      [
        ...markets,
        registrations.cond1.condition_id + '-B',
        registrations.cond2.condition_id + '-B',
      ].sort(),
    )
    assert.deepEqual(result.result.map((row) => row.response.result.status).sort(), [
      'consolidated',
      'skipped',
      'skipped',
      'skipped',
    ])
    assertNoProofInternals(result)
  })
})

test('bulk consolidation continues after a custody failure in the first condition', async () => {
  await withDaemonHome(async () => {
    await seedWallet(
      [proofRecord(2, 'A|C', 'a'), proofRecord(2, 'A|C', 'not-b'), proofRecord(2, 'B|C', 'not-a')],
      [proofRecord(2, 'B|C', 'b')],
    )
    const command = { method: 'wallet.consolidateAll', params: { type: 't2' } } as const
    const { result } = await dispatch(command, depsForMarket())
    assert.deepEqual(
      result.map(({ response }) => (response.ok ? response.result.status : response.code)),
      ['custody-repair-required', 'custody-repair-required', 'consolidated', 'skipped'],
    )
  })
})

test('wallet.consolidatePreview shows sweep amounts without converting or reserving proofs', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const before = await consolidationMoneyRows()
    const marketId = `${registrations.cond2.condition_id}-A`
    const response = await dispatch(
      { method: 'wallet.consolidatePreview', params: { marketId, type: 't2' } },
      { ...depsForMarket(), ctfConvert: async () => assert.fail('unexpected convert') },
    )
    assert.deepEqual(response, {
      ok: true,
      result: {
        marketId,
        conditionId: registrations.cond2.condition_id,
        type: 't2',
        status: 'planned',
        convertFeeMsat: 1,
        collateralReturnedMsat: 1,
        firstPageOnly: false,
        inputAmountsMsat: { 'B|C': 2, 'A|C': 2 },
        outputAmountsMsat: { C: 2, '*': 1 },
      },
    })
    assert.equal(JSON.stringify(await consolidationMoneyRows()) === JSON.stringify(before), true)
  })
})

test('wallet.consolidateMarket executes T2 Not-A + Not-B into residual C and base collateral', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      depsForMarket(),
    )

    assert.equal(response.ok, true)
    const result = response.result as { collateralReturnedMsat: number; convertFeeMsat: number }
    assert.equal(result.convertFeeMsat, 1)
    assert.equal(result.collateralReturnedMsat, 1)
    assertWalletProofs(await readState(), {
      sats: 1,
      outcomes: { C: 2 },
      spent: ['secret-not-a', 'secret-not-b'],
    })
    await assertConsolidatedCustody({ spent: 2, retained: 2 })
    const retry = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      ctfConvert: async () => {
        throw new Error('finalized consolidation must not call ctfConvert')
      },
    })
    assert.deepEqual(retry, { recovered: [], pending: [] })
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket executes the existing T1 singleton-plus-top-up path', async () => {
  await withDaemonHome(async () => {
    await seedWallet([
      proofRecord(10, 'A', 'a'),
      proofRecord(10, 'B', 'b'),
      satRecord(1, 'fee-top-up'),
    ])

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond1.condition_id}-A`, type: 't1' },
      },
      depsForMarket(),
    )

    assert.equal(response.ok, true)
    const result = response.result as { collateralReturnedMsat: number; convertFeeMsat: number }
    assert.equal(result.convertFeeMsat, 1)
    assert.equal(result.collateralReturnedMsat, 0)
    assertWalletProofs(await readState(), {
      sats: 0,
      outcomes: { 'A|B': 10 },
      spent: ['secret-a', 'secret-b', 'secret-fee-top-up'],
    })
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket executes T3 partial chain into intermediate and base collateral', async () => {
  await withDaemonHome(async () => {
    await seedWallet([
      proofRecord(2, 'A', 't3-a'),
      proofRecord(2, 'B|C', 't3-not-a'),
      proofRecord(1, 'A|B', 'ab'),
    ])

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond3.condition_id}-A`, type: 't3' },
      },
      depsForMarket(),
    )

    assert.equal(response.ok, true)
    const result = response.result as { collateralReturnedMsat: number; convertFeeMsat: number }
    assert.equal(result.convertFeeMsat, 1)
    assert.equal(result.collateralReturnedMsat, 1)
    assertWalletProofs(await readState(), {
      sats: 1,
      outcomes: { 'A|B': 1 },
      spent: ['secret-t3-a', 'secret-t3-not-a', 'secret-ab'],
    })
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket T3 spends only the market positions, never regular collateral', async () => {
  await withDaemonHome(async () => {
    await seedWallet([
      proofRecord(10, 'A', 't3-set-a'),
      proofRecord(10, 'B', 't3-set-b'),
      proofRecord(10, 'C', 't3-set-c'),
      satRecord(5, 'regular'),
    ])

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond3.condition_id}-A`, type: 't3' },
      },
      depsForMarket(),
    )

    assert.equal(response.ok, true)
    const result = response.result as {
      status: string
      collateralReturnedMsat: number
      convertFeeMsat: number
      spentInputs: { label: string }[]
    }
    assert.equal(result.status, 'consolidated')
    // Three inputs at 1 ppk cost 1 msat. The set of 10 releases 9 msat.
    assert.equal(result.convertFeeMsat, 1)
    assert.equal(result.collateralReturnedMsat, 9)
    assert.deepEqual(result.spentInputs.map(({ label }) => label).sort(), ['A', 'B', 'C'])
    const state = await readState()
    assertWalletProofs(state, {
      sats: 14,
      outcomes: { A: 0, B: 0, C: 0 },
      spent: ['secret-t3-set-a', 'secret-t3-set-b', 'secret-t3-set-c'],
    })
    assert.equal(
      state?.wallet.proofs.some(
        (record) => record.proof.secret === 'secret-regular' && record.state === 'available',
      ),
      true,
    )
    assertNoProofInternals(response)
  })
})

/** 90 proofs of A and 90 of B|C: one convert of all 180 cannot hold its result. */
function largeHolding() {
  return Array.from({ length: 90 }, (_, index) => [
    proofRecord(1, 'A', `t3-page-a-${index}`),
    proofRecord(1, 'B|C', `t3-page-bc-${index}`),
  ]).flat()
}

/** A T3 consolidation whose mint counts the inputs of each convert. */
function countedConsolidation(
  failAtCall: number | null = null,
  deps: Partial<ReturnType<typeof depsForMarket>> & { triggerCustodyRecovery?: () => void } = {},
) {
  const inputCounts: number[] = []
  const convert = depsForMarket().ctfConvert
  const ctfConvert = async (...args: Parameters<typeof convert>) => {
    const request = args[1] as { inputs: Record<string, unknown[]> }
    inputCounts.push(Object.values(request.inputs).flat().length)
    if (inputCounts.length === failAtCall) throw new TypeError('fetch failed')
    return convert(...args)
  }
  const marketId = `${registrations.cond3.condition_id}-A`
  const command = { method: 'wallet.consolidateMarket', params: { marketId, type: 't3' } } as const
  return { inputCounts, run: () => dispatch(command, { ...depsForMarket(), ...deps, ctfConvert }) }
}

test('wallet.consolidateMarket consolidates a large holding in pages', async () => {
  await withDaemonHome(async () => {
    await seedWallet(largeHolding())
    const mint = countedConsolidation()

    const response = await mint.run()

    assert.equal(response.ok, true, JSON.stringify(response))
    const result = response.result as {
      status: string
      convertFeeMsat: number
      collateralReturnedMsat: number
      spentInputs: unknown[]
    }
    // Pages of 32 A and 32 B|C pay 1 msat each and return 31 msat. The last 26 of each return 25.
    assert.deepEqual(mint.inputCounts, [64, 64, 52])
    assert.equal(result.status, 'consolidated')
    assert.equal(result.convertFeeMsat, 3)
    assert.equal(result.collateralReturnedMsat, 87)
    assert.equal(result.spentInputs.length, 180)
    assertWalletProofs(await readState(), {
      sats: 87,
      outcomes: { A: 0, 'B|C': 0 },
      spent: ['secret-t3-page-a-0', 'secret-t3-page-bc-89'],
    })
    assertNoProofInternals(response)
  })
})

test('a rest that costs more than it returns ends a paged consolidation without an error', async () => {
  await withDaemonHome(async () => {
    await seedWallet(largeHolding().slice(0, 66))
    const mint = countedConsolidation()

    const response = await mint.run()

    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(response.code, 'ctf-consolidation-no-gain')
    assert.deepEqual(mint.inputCounts, [64])
    assert.equal((response.result as { collateralReturnedMsat: number }).collateralReturnedMsat, 31)
  })
})

test('an uncertain consolidation page stops the run and keeps its inputs locked', async () => {
  await withDaemonHome(async () => {
    await seedWallet(largeHolding().slice(0, 128))
    let wakes = 0
    const mint = countedConsolidation(2, {
      triggerCustodyRecovery: () => {
        wakes++
      },
    })

    const response = await mint.run()
    assert.equal(response.ok, false)
    assert.equal(wakes, 1)
    assert.equal(response.error, 'CTF consolidation mint result is uncertain')
    const result = response.result as { collateralReturnedMsat: number; convertFeeMsat: number }
    assert.equal(result.collateralReturnedMsat, 31)
    assert.equal(result.convertFeeMsat, 1)

    // The first page completed. The second page holds its 64 inputs for recovery.
    assert.deepEqual(mint.inputCounts, [64, 64])
    const facts = await consolidationReservationFacts()
    assert.equal(facts.reservedWalletRows, 64)
    assert.equal(facts.lockedCustodyRows, 64)
    const sats = (await readState())!.wallet.proofs
      .filter((record) => record.asset.kind === 'sats')
      .reduce((sum, record) => sum + amountToNumber(record.proof.amount), 0)
    assert.equal(sats, 31)
  })
})

test('a consolidation above the input limit without a page plan is refused before any effect', async () => {
  await withDaemonHome(async () => {
    // At 1 msat for each input, a page of 63 small A proofs and one B|C proof pays more than its
    // A payoff. The whole plan of 129 inputs has a gain, but one operation cannot spend them.
    await seedWallet([
      ...Array.from({ length: 127 }, (_, index) => proofRecord(1, 'A', `t3-small-a-${index}`)),
      proofRecord(1_000, 'A', 't3-large-a'),
      proofRecord(2_000, 'B|C', 't3-large-bc'),
    ])
    const mint = countedConsolidation(null, {
      resolveInputFeePpkByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
        Object.fromEntries(keysetIds.map((id) => [id, 1_000])),
    })

    const response = await mint.run()

    assert.equal(response.code, 'wallet-operation-too-large', JSON.stringify(response))
    assert.deepEqual(mint.inputCounts, [])
    assert.equal((await consolidationReservationFacts()).lockedCustodyRows, 0)
  })
})

test('wallet.consolidateMarket refuses when only positions outside custody complete a plan', async () => {
  await withDaemonHome(async () => {
    // A released split wrote B and C only to the wallet table.
    await seedWallet(
      [proofRecord(10, 'A', 't3-canonical-a')],
      [proofRecord(10, 'B', 't3-released-b'), proofRecord(10, 'C', 't3-released-c')],
    )
    const before = await consolidationMoneyRows()

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond3.condition_id}-A`, type: 't3' },
      },
      {
        ...depsForMarket(),
        ctfConvert: async () => {
          throw new Error('a refused consolidation must not reach the mint')
        },
      },
    )

    assert.equal(response.ok, false)
    assert.equal(response.code, 'custody-repair-required')
    assert.deepEqual(await consolidationMoneyRows(), before)
  })
})

test('wallet.consolidateMarket plans only from custody proofs', async () => {
  await withDaemonHome(async () => {
    await seedWallet(
      [
        proofRecord(10, 'A', 't3-custody-set-a'),
        proofRecord(10, 'B', 't3-custody-set-b'),
        proofRecord(10, 'C', 't3-custody-set-c'),
      ],
      [proofRecord(4, 'A', 't3-released-a')],
    )

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond3.condition_id}-A`, type: 't3' },
      },
      depsForMarket(),
    )

    assert.equal(response.ok, true)
    const result = response.result as { status: string; collateralReturnedMsat: number }
    assert.equal(result.status, 'consolidated')
    assert.equal(result.collateralReturnedMsat, 9)
    assertWalletProofs(await readState(), {
      sats: 9,
      outcomes: { A: 4, B: 0, C: 0 },
      spent: ['secret-t3-custody-set-a', 'secret-t3-custody-set-b', 'secret-t3-custody-set-c'],
    })
  })
})

test('wallet.consolidateMarket T3 skips a lone position and keeps regular collateral', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(10, 'A', 't3-lone-a'), satRecord(5, 'regular')])
    const before = await consolidationMoneyRows()

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond3.condition_id}-A`, type: 't3' },
      },
      {
        ...depsForMarket(),
        ctfConvert: async () => {
          throw new Error('a skipped consolidation must not reach the mint')
        },
      },
    )

    assert.equal(response.ok, true)
    const result = response.result as { status: string; reason: string }
    assert.equal(result.status, 'skipped')
    assert.equal(result.reason, 'insufficient-outcome-floor')
    assert.deepEqual(await consolidationMoneyRows(), before)
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket refuses a condition whose mint record holds a result', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a')])

    // The mint is the source of the close state. The engine is not read.
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.closed.condition_id}-A`, type: 't2' },
      },
      depsForMarket({ mintAttestation: { status: 'attested', winning_outcome: 'A' } }),
    )

    assert.deepEqual(response, {
      ok: false,
      code: 'market-not-pending',
      error: `market ${registrations.closed.condition_id} is not pending`,
    })
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket rejects invalid registration before custody mutation or mint conversion', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'invalid-registration')])
    const before = await readState()
    let conversionCalls = 0
    const deps = depsForMarket()
    deps.fetchConsolidationCondition = async () =>
      new Response(JSON.stringify({ ...registrations.cond2, announcements: ['00'] }))
    deps.ctfConvert = async () => {
      conversionCalls += 1
      throw new Error('invalid registration must not convert proofs')
    }
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        deps,
      ),
      /CTF TLV type is invalid/,
    )
    assert.equal(conversionCalls, 0)
    assert.deepEqual(await readState(), before)
  })
})

test('wallet.consolidateMarket returns typed no-gain error without mutating proofs', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(1, 'B|C', 'nogain-not-a'), proofRecord(1, 'A|C', 'nogain-not-b')])
    const before = await consolidationMoneyRows()

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.nogain.condition_id}-A`, type: 't2' },
      },
      depsForMarket(),
    )

    assert.deepEqual(response, {
      ok: false,
      code: 'ctf-consolidation-no-gain',
      error: `market ${registrations.nogain.condition_id} consolidation has no net collateral gain`,
    })
    const persisted = await readState()
    assert.equal(persisted?.wallet.proofs.length, 2)
    assert.deepEqual(await consolidationMoneyRows(), before)
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket never treats ordinary sat proofs as msat collateral', async () => {
  await withDaemonHome(async () => {
    await seedWallet([
      proofRecord(10, 'A', 'a'),
      proofRecord(10, 'B', 'b'),
      satRecord(1, 'ordinary-sat', 'sat'),
    ])

    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond1.condition_id}-A`, type: 't1' },
      },
      depsForMarket(),
    )

    assert.equal(response.ok, true)
    const persisted = await readState()
    assert.equal(
      persisted?.wallet.proofs.some((record) => record.proof.secret === 'secret-ordinary-sat'),
      true,
    )
    assertNoProofInternals(response)
  })
})

test('wallet.consolidateMarket retains both reservations when the mint result is invalid', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          ctfConvert: async (_mintUrl, _request, outputsByCollection) => {
            const valid = Object.fromEntries(
              Object.entries(outputsByCollection).map(([collection, outputs]) => [
                collection,
                outputs.map((output) => signedProofFromOutput(output)),
              ]),
            )
            const firstCollection = Object.keys(valid)[0]!
            valid[firstCollection]![0] = { ...valid[firstCollection]![0]!, secret: 'forged' }
            return valid
          },
        },
      ),
      /CTF consolidation result proof differs from the output plan/,
    )
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      const target = database
        .prepare(
          `SELECT state FROM target_proof_operations
           WHERE scope_id = ? AND kind = 'ctf-consolidation'`,
        )
        .get(activeFence!.scopeId) as { state: string } | undefined
      assert.equal(target?.state, 'prepared')
      const reserved = database
        .prepare(
          `SELECT COUNT(*) AS count FROM target_wallet_proofs
           WHERE scope_id = ? AND state = 'reserved'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(reserved.count, 2)
      const locked = database
        .prepare(
          `SELECT COUNT(*) AS count FROM custody_proofs
           WHERE scope_id = ? AND selectability = 'locked' AND nut07_state = 'UNSPENT'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(locked.count, 2)
    } finally {
      database.close()
    }
  })
})

test('wallet.consolidateMarket retains both reservations after a rejected request', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          createCashuMint: () =>
            stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.UNSPENT))),
          ctfConvert: async () => {
            throw new MintOperationError(11001, 'definite protocol rejection')
          },
        },
      ),
      /CTF consolidation mint rejection remains held for exact recovery/,
    )
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      const target = database
        .prepare(
          `SELECT state FROM target_proof_operations
           WHERE scope_id = ? AND kind = 'ctf-consolidation'`,
        )
        .get(activeFence!.scopeId) as { state: string } | undefined
      assert.equal(target?.state, 'prepared')
      const reserved = database
        .prepare(
          `SELECT COUNT(*) AS count FROM target_wallet_proofs
           WHERE scope_id = ? AND state = 'reserved'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(reserved.count, 2)
      const custody = database
        .prepare(
          `SELECT COUNT(*) AS count FROM custody_proofs
           WHERE scope_id = ? AND selectability = 'locked'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(custody.count, 2)
    } finally {
      database.close()
    }
  })
})

/** The money rows of a consolidation, as counts by state. Never proof bodies. */
async function consolidationReservationFacts() {
  const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
  try {
    const scopeId = activeFence!.scopeId
    const one = (sql: string) => database.prepare(sql).get(scopeId) as Record<string, unknown>
    return {
      target: one(
        `SELECT state FROM target_proof_operations WHERE scope_id = ? AND kind = 'ctf-consolidation'`,
      )?.state,
      reservedWalletRows: one(
        `SELECT COUNT(*) AS n FROM target_wallet_proofs WHERE scope_id = ? AND state = 'reserved'`,
      ).n,
      lockedCustodyRows: one(
        `SELECT COUNT(*) AS n FROM custody_proofs WHERE scope_id = ? AND selectability = 'locked'`,
      ).n,
      custodyOperation: one(
        `SELECT operation_state AS state FROM custody_operations
         WHERE scope_id = ? AND semantic_kind = 'ctf-merge'`,
      )?.state,
    }
  } finally {
    database.close()
  }
}

// A refusal that no copy of the same request can reverse releases the reservation, but only
// when a NUT-07 read after the refusal shows each input unspent. Every other case holds it.
for (const [name, code, reading, released] of [
  ['an attested condition with unspent inputs', 13042, 'unspent', true],
  ['an attested condition with pending inputs', 13042, 'pending', false],
  ['an attested condition with spent inputs', 13042, 'spent', false],
  ['an attested condition with mixed inputs', 13042, 'mixed', false],
  ['an attested condition with a failed reading', 13042, 'failed', false],
  ['a missing condition with unspent inputs', 13021, 'unspent', false],
  ['a payoff refusal with unspent inputs', 13041, 'unspent', false],
  ['a spent-input refusal with unspent inputs', 11001, 'unspent', false],
] as const)
  test(`a definite convert refusal for ${name} ${released ? 'releases' : 'holds'} the reservation`, async () => {
    await withDaemonHome(async () => {
      await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
      const states = (Ys: readonly string[]) =>
        Ys.map((Y, index) =>
          mintState(
            Y,
            reading === 'pending'
              ? CheckStateEnum.PENDING
              : reading === 'spent' || (reading === 'mixed' && index === 0)
                ? CheckStateEnum.SPENT
                : CheckStateEnum.UNSPENT,
          ),
        )
      const response = await dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          createCashuMint: () =>
            reading === 'failed'
              ? ({
                  restore: async () => ({ outputs: [] }),
                  check: async () => {
                    throw new Error('NUT-07 transport failure')
                  },
                } as never)
              : stateMint(states),
          ctfConvert: async () => {
            throw new MintOperationError(code, 'definite convert refusal')
          },
        },
      ).catch((error: unknown) => ({ ok: false, thrown: String(error) }))
      const facts = await consolidationReservationFacts()
      if (released) {
        assert.deepEqual(response, {
          ok: false,
          code: 'market-not-pending',
          error: `market ${registrations.cond2.condition_id} is not pending`,
        })
        assert.deepEqual(facts, {
          target: 'failed',
          reservedWalletRows: 0,
          lockedCustodyRows: 0,
          custodyOperation: 'aborted',
        })
        assert.deepEqual(
          await recoverPreparedWalletSends({ getCustodyFence: () => activeFence! }),
          {
            recovered: [],
            pending: [],
          },
        )
      } else {
        assert.match(
          String((response as { thrown?: string }).thrown),
          /CTF consolidation mint rejection remains held for exact recovery/,
        )
        assert.deepEqual(facts, {
          target: 'prepared',
          reservedWalletRows: 2,
          lockedCustodyRows: 2,
          custodyOperation: 'dispatch-intent',
        })
      }
    })
  })

test('a definite convert refusal after an earlier uncertain attempt releases on recovery', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          ctfConvert: async () => {
            throw new Error('lost mint answer')
          },
        },
      ),
      /CTF consolidation mint result is uncertain/,
    )
    // The condition is attested later. A delayed copy of the first attempt gets the same refusal.
    let replays = 0
    const recovery = await recoverPreparedWalletSends({
      ...depsForMarket(),
      getCustodyFence: () => activeFence!,
      createCashuMint: () => stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.UNSPENT))),
      ctfConvert: async () => {
        replays += 1
        throw new MintOperationError(13042, 'convert not permitted')
      },
    })
    assert.equal(replays, 1)
    assert.equal(recovery.pending.length, 0)
    assert.deepEqual(await consolidationReservationFacts(), {
      target: 'failed',
      reservedWalletRows: 0,
      lockedCustodyRows: 0,
      custodyOperation: 'aborted',
    })
  })
})

test('wallet.consolidateMarket keeps reservations when a definite rejection sees spent inputs', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          createCashuMint: () =>
            stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.SPENT))),
          ctfConvert: async () => {
            throw new MintOperationError(11001, 'definite protocol rejection')
          },
        },
      ),
      /CTF consolidation mint rejection remains held for exact recovery/,
    )
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      const target = database
        .prepare(
          `SELECT state FROM target_proof_operations
           WHERE scope_id = ? AND kind = 'ctf-consolidation'`,
        )
        .get(activeFence!.scopeId) as { state: string } | undefined
      assert.equal(target?.state, 'prepared')
      const reserved = database
        .prepare(
          `SELECT COUNT(*) AS count FROM target_wallet_proofs
           WHERE scope_id = ? AND state = 'reserved'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(reserved.count, 2)
      const locked = database
        .prepare(
          `SELECT COUNT(*) AS count FROM custody_proofs
           WHERE scope_id = ? AND selectability = 'locked'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(locked.count, 2)
    } finally {
      database.close()
    }
  })
})

test('wallet.consolidateMarket blocks a competing wallet send before mint I/O', async () => {
  await withDaemonHome(async () => {
    await seedWallet([
      proofRecord(10, 'A', 'a'),
      proofRecord(10, 'B', 'b'),
      satRecord(1, 'fee-top-up'),
    ])
    let enteredMint: (() => void) | undefined
    const mintEntered = new Promise<void>((resolve) => {
      enteredMint = resolve
    })
    let releaseMint: (() => void) | undefined
    const mintGate = new Promise<void>((resolve) => {
      releaseMint = resolve
    })
    let mintCalls = 0
    const first = dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond1.condition_id}-A`, type: 't1' },
      },
      {
        ...depsForMarket(),
        ctfConvert: async (_mintUrl, _request, outputsByCollection) => {
          mintCalls += 1
          enteredMint?.()
          await mintGate
          return Object.fromEntries(
            Object.entries(outputsByCollection).map(([collection, outputs]) => [
              collection,
              outputs.map((output) => signedProofFromOutput(output)),
            ]),
          )
        },
      },
    )
    await mintEntered
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.send',
          params: { amountMsat: 1, mintUrl: MINT_URL, operationId: 'competing-send' },
        },
        {
          ...depsForMarket(),
          createCashuWallet: () => ({
            mint: { restore: async () => ({ outputs: [] }) },
            loadMint: async () => undefined,
            receive: async () => [],
            send: async () => ({ keep: [], send: [] }),
            getKeyset: (id) => fakeMintKeys(id ?? outputKeysets()['*']!),
            prepareSwapToSend: async (_amount, proofs) => {
              assert.equal(proofs.length, 0)
              throw new Error('competing send saw no available proofs')
            },
            completeSwap: async () => ({ keep: [], send: [] }),
          }),
          triggerCustodyRecovery: () => undefined,
          ctfConvert: async () => {
            throw new Error('competing CTF send reached mint')
          },
        },
      ),
      /no available proofs/,
    )
    assert.equal(mintCalls, 1)
    releaseMint?.()
    const response = await first
    assert.equal(response.ok, true)
    assert.equal(mintCalls, 1)
  })
})

test('wallet.consolidateMarket rejects forged canonical proof material before mint I/O', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      database
        .prepare(`UPDATE custody_proofs SET amount = amount + 1 WHERE scope_id = ?`)
        .run(activeFence!.scopeId)
    } finally {
      database.close()
    }
    let mintCalls = 0
    // A proof whose custody row differs is not spendable, so the plan cannot use it.
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      {
        ...depsForMarket(),
        ctfConvert: async () => {
          mintCalls += 1
          throw new Error('forged material reached mint')
        },
      },
    )
    assert.equal(response.ok, false)
    assert.equal(response.code, 'custody-repair-required')
    assert.equal(mintCalls, 0)
  })
})

test('wallet.consolidateMarket rejects forged canonical asset metadata before mint I/O', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      database
        .prepare(`UPDATE custody_proofs SET outcome_set_id = 'forged' WHERE scope_id = ?`)
        .run(activeFence!.scopeId)
    } finally {
      database.close()
    }
    let mintCalls = 0
    // A proof whose custody row differs is not spendable, so the plan cannot use it.
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      {
        ...depsForMarket(),
        ctfConvert: async () => {
          mintCalls += 1
          throw new Error('forged asset reached mint')
        },
      },
    )
    assert.equal(response.ok, false)
    assert.equal(response.code, 'custody-repair-required')
    assert.equal(mintCalls, 0)
  })
})

test('wallet.consolidateMarket rolls back canonical preparation faults before mint I/O', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    let mintCalls = 0
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          injectCustodyFault: (phase) => {
            if (phase === 'before-commit') throw new Error('injected CTF preparation rollback')
          },
          ctfConvert: async () => {
            mintCalls += 1
            throw new Error('preparation fault reached mint')
          },
        },
      ),
      /injected CTF preparation rollback/,
    )
    assert.equal(mintCalls, 0)
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      const target = database
        .prepare(
          `SELECT COUNT(*) AS count FROM target_proof_operations
           WHERE scope_id = ? AND kind = 'ctf-consolidation'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(target.count, 0)
      const locked = database
        .prepare(
          `SELECT COUNT(*) AS count FROM custody_proofs
           WHERE scope_id = ? AND selectability = 'locked'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(locked.count, 0)
    } finally {
      database.close()
    }
  })
})

test('wallet.consolidateMarket keeps a finalized result recoverable after commit fault', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    let beforeCommitCalls = 0
    const deps = {
      ...depsForMarket(),
      injectCustodyFault: (phase: 'transaction-opened' | 'before-commit' | 'after-commit') => {
        if (phase === 'before-commit' && ++beforeCommitCalls === 2) {
          throw new Error('injected CTF finalization rollback')
        }
      },
    }
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        deps,
      ),
      /injected CTF finalization rollback/,
    )
    const prepared = await readState()
    assert.ok(prepared)
    const operationId = Object.keys(prepared.proofOperations)[0]
    assert.ok(operationId)
    assert.equal(prepared.proofOperations[operationId]?.state, 'prepared')
    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      const reserved = database
        .prepare(
          `SELECT COUNT(*) AS count FROM target_wallet_proofs
           WHERE scope_id = ? AND state = 'reserved'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(reserved.count, 2)
      const locked = database
        .prepare(
          `SELECT COUNT(*) AS count FROM custody_proofs
           WHERE scope_id = ? AND selectability = 'locked'`,
        )
        .get(activeFence!.scopeId) as { count: number }
      assert.equal(locked.count, 2)
    } finally {
      database.close()
    }
    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      ctfConvert: async (_mintUrl, _request, outputsByCollection) =>
        Object.fromEntries(
          Object.entries(outputsByCollection).map(([collection, outputs]) => [
            collection,
            outputs.map((output) => signedProofFromOutput(output)),
          ]),
        ),
    })
    assert.deepEqual(recovery, { recovered: [operationId], pending: [] })
  })
})

test('wallet recovery replays durable CTF result after an after-commit fault', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    let afterCommitCalls = 0
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          injectCustodyFault: (phase) => {
            if (phase === 'after-commit' && ++afterCommitCalls === 2) {
              throw new Error('injected CTF finalization after-commit fault')
            }
          },
        },
      ),
      /injected CTF finalization after-commit fault/,
    )
    assert.equal(afterCommitCalls, 2)
    const committed = await readState()
    assert.ok(committed)
    const operationId = Object.keys(committed.proofOperations)[0]
    assert.ok(operationId)
    assert.equal(committed.proofOperations[operationId]?.state, 'completed')

    let mintCalls = 0
    let resolverCalls = 0
    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      resolveMintKeysByKeyset: async () => {
        resolverCalls += 1
        throw new Error('after-commit replay must not resolve mint keys')
      },
      resolveDurableCustodyKeysets: async () => {
        resolverCalls += 1
        throw new Error('after-commit replay must not resolve custody keysets')
      },
      ctfConvert: async () => {
        mintCalls += 1
        throw new Error('after-commit replay must not call the mint')
      },
    })
    // The fault came after the commit, so custody shows the applied result as final.
    assert.deepEqual(recovery, { recovered: [], pending: [] })
    assert.equal(mintCalls, 0)
    assert.equal(resolverCalls, 0)
    assertWalletProofs(await readState(), {
      sats: 1,
      outcomes: { C: 2 },
      spent: ['secret-not-a', 'secret-not-b'],
    })
    await assertConsolidatedCustody({ spent: 2, retained: 2 })
    const retry = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      ctfConvert: async () => {
        throw new Error('after-commit retry must not call the mint')
      },
    })
    assert.deepEqual(retry, { recovered: [], pending: [] })
  })
})

test('wallet recovery sweep resumes prepared CTF consolidation operations', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          ctfConvert: async () => {
            throw new Error('uncertain mint transport')
          },
        },
      ),
      /CTF consolidation mint result is uncertain/,
    )
    const prepared = await readState()
    assert.ok(prepared)
    const operationId = Object.keys(prepared.proofOperations)[0]
    assert.ok(operationId)
    assert.equal(prepared.proofOperations[operationId]?.state, 'prepared')

    let ctfConvertCalls = 0
    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      resolveMintKeysByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
        Object.fromEntries(keysetIds.map((id) => [id, fakeMintKeys(id)])),
      resolveDurableCustodyKeysets: async (_mintUrl, keysetIds) =>
        keysetIds.map((id) => ({
          canonicalMintUrl: MINT_URL,
          id,
          unit: 'msat',
          keys: fakeMintKeys(id).keys,
          inputFeePpk: 1,
          finalExpiry: null,
          identity: { kind: 'regular' as const },
        })),
      ctfConvert: async (mintUrl, request, outputsByCollection) => {
        ctfConvertCalls += 1
        assert.equal(mintUrl, MINT_URL)
        assert.equal(request.condition_id, registrations.cond2.condition_id)
        assert.deepEqual(Object.keys(request.inputs).sort(), ['A|C', 'B|C'])
        assert.deepEqual(Object.keys(request.outputs).sort(), [COLLATERAL_COLLECTION, 'C'])
        assert.deepEqual(Object.keys(outputsByCollection).sort(), [COLLATERAL_COLLECTION, 'C'])
        return Object.fromEntries(
          Object.entries(outputsByCollection).map(([collection, outputs]) => [
            collection,
            outputs.map((output) => signedProofFromOutput(output)),
          ]),
        )
      },
    })

    assert.deepEqual(recovery, {
      recovered: [operationId],
      pending: [],
    })
    assert.equal(ctfConvertCalls, 1)
    const updated = await readState()
    assert.equal(updated?.proofOperations[operationId]?.state, 'completed')
    assertWalletProofs(updated, {
      sats: 1,
      outcomes: { C: 2 },
      spent: ['secret-not-a', 'secret-not-b'],
    })
  })
})

for (const commitTiming of ['during-retry', 'after-retry'] as const) {
  test(`wallet recovery restores exact outputs when the original mint commits ${commitTiming}`, async () => {
    await withDaemonHome(async () => {
      await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
      await assert.rejects(
        dispatch(
          {
            method: 'wallet.consolidateMarket',
            params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
          },
          {
            ...depsForMarket(),
            ctfConvert: async () => {
              throw new Error('local response lost after mint commit')
            },
          },
        ),
        /CTF consolidation mint result is uncertain/,
      )
      const prepared = await readState()
      assert.ok(prepared)
      const operationId = Object.keys(prepared.proofOperations)[0]
      assert.ok(operationId)
      const persistedOutputs = prepared.proofOperations[operationId]!.outputs
      let stateChecks = 0
      let recoveryMintCalls = 0
      let restoreCalls = 0
      const recoveryDeps = {
        getCustodyFence: () => {
          if (activeFence === null) throw new Error('consolidation test custody fence is missing')
          return activeFence
        },
        createCashuMint: () =>
          stateMint((Ys) => {
            stateChecks += 1
            const unspentChecks = commitTiming === 'after-retry' ? 2 : 1
            const state =
              stateChecks <= unspentChecks ? CheckStateEnum.UNSPENT : CheckStateEnum.SPENT
            return Ys.map((Y) => mintState(Y, state))
          }),
        ctfConvert: async () => {
          recoveryMintCalls += 1
          throw new MintOperationError(11001, 'already spent after committed mint')
        },
        restoreOutputGroups: async (_mintUrl, outputs) => {
          restoreCalls += 1
          assert.deepEqual(outputs, persistedOutputs)
          return Object.fromEntries(
            Object.entries(deserializeOutputGroups(outputs)).map(([collection, groupOutputs]) => [
              collection,
              groupOutputs.map((output) => signedProofFromOutput(output)),
            ]),
          )
        },
      } satisfies Parameters<typeof recoverPreparedWalletSends>[0]
      let recovery = await recoverPreparedWalletSends(recoveryDeps)
      if (commitTiming === 'after-retry') {
        assert.deepEqual(recovery.recovered, [])
        assert.equal(recovery.pending.length, 1)
        assert.equal((await readState())?.proofOperations[operationId]?.state, 'prepared')
        recovery = await recoverPreparedWalletSends(recoveryDeps)
      }
      assert.deepEqual(recovery, { recovered: [operationId], pending: [] })
      assert.equal(recoveryMintCalls, 1)
      assert.equal(restoreCalls, 1)
      assertWalletProofs(await readState(), {
        sats: 1,
        outcomes: { C: 2 },
        spent: ['secret-not-a', 'secret-not-b'],
      })
      const retry = await recoverPreparedWalletSends({
        getCustodyFence: () => {
          if (activeFence === null) throw new Error('consolidation test custody fence is missing')
          return activeFence
        },
        ctfConvert: async () => {
          throw new Error('exactly-once recovery called mint again')
        },
      })
      assert.deepEqual(retry, { recovered: [], pending: [] })
      assert.equal((await readState())?.proofOperations[operationId]?.state, 'completed')
      assert.deepEqual(persistedOutputs, prepared.proofOperations[operationId]!.outputs)
    })
  })
}

// Raw mint responses for the two prepared consolidation inputs that do not
// hold each exact input Y once. A positional reading of most cases would
// replay or restore.
const MISMATCHED_CONSOLIDATION_READINGS: ReadonlyArray<
  readonly [string, (Ys: readonly string[]) => unknown[]]
> = [
  ['missing', ([first]) => [mintState(first!, CheckStateEnum.SPENT)]],
  [
    'extra',
    (Ys) => [
      ...Ys.map((Y) => mintState(Y, CheckStateEnum.SPENT)),
      mintState(FOREIGN_Y, CheckStateEnum.SPENT),
    ],
  ],
  [
    'duplicate',
    ([first]) => [mintState(first!, CheckStateEnum.SPENT), mintState(first!, CheckStateEnum.SPENT)],
  ],
  [
    'conflicting duplicate',
    ([first]) => [
      mintState(first!, CheckStateEnum.UNSPENT),
      mintState(first!, CheckStateEnum.SPENT),
    ],
  ],
  [
    'foreign',
    ([first]) => [
      mintState(first!, CheckStateEnum.SPENT),
      mintState(FOREIGN_Y, CheckStateEnum.SPENT),
    ],
  ],
]

for (const [name, read] of MISMATCHED_CONSOLIDATION_READINGS) {
  test(`wallet recovery keeps a prepared CTF consolidation pending when its reading is ${name}`, async () => {
    await withDaemonHome(async () => {
      await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
      await assert.rejects(
        dispatch(
          {
            method: 'wallet.consolidateMarket',
            params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
          },
          {
            ...depsForMarket(),
            ctfConvert: async () => {
              throw new Error('local response lost')
            },
          },
        ),
        /CTF consolidation mint result is uncertain/,
      )
      const operationId = Object.keys((await readState())!.proofOperations)[0]!
      let mintCalls = 0
      let restoreCalls = 0

      const recovery = await recoverPreparedWalletSends({
        getCustodyFence: () => {
          if (activeFence === null) throw new Error('consolidation test custody fence is missing')
          return activeFence
        },
        createCashuMint: () => stateMint(read),
        ctfConvert: async () => {
          mintCalls += 1
          throw new Error('a mismatched reading must not replay the request')
        },
        restoreOutputGroups: async () => {
          restoreCalls += 1
          throw new Error('a mismatched reading must not restore outputs')
        },
      })

      assert.deepEqual(recovery.recovered, [])
      assert.equal(recovery.pending.length, 1)
      assert.equal(mintCalls, 0)
      assert.equal(restoreCalls, 0)
      assert.equal((await readState())?.proofOperations[operationId]?.state, 'prepared')
    })
  })
}

test('wallet recovery restores a prepared CTF consolidation from a reordered spent reading', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          ctfConvert: async () => {
            throw new Error('local response lost after mint commit')
          },
        },
      ),
      /CTF consolidation mint result is uncertain/,
    )
    const operationId = Object.keys((await readState())!.proofOperations)[0]!

    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      // The mint lists the states in reverse input order.
      createCashuMint: () =>
        stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.SPENT)).reverse()),
      ctfConvert: async () => {
        throw new Error('a spent reading must not replay the request')
      },
      restoreOutputGroups: async (_mintUrl, outputs) =>
        Object.fromEntries(
          Object.entries(deserializeOutputGroups(outputs)).map(([collection, groupOutputs]) => [
            collection,
            groupOutputs.map((output) => signedProofFromOutput(output)),
          ]),
        ),
    })

    assert.deepEqual(recovery, { recovered: [operationId], pending: [] })
    assertWalletProofs(await readState(), {
      sats: 1,
      outcomes: { C: 2 },
      spent: ['secret-not-a', 'secret-not-b'],
    })
  })
})

test('wallet recovery sweep leaves an applied CTF consolidation unchanged', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      depsForMarket(),
    )
    assert.equal(response.ok, true)
    const completed = await readState()
    assert.ok(completed)
    const operationId = Object.keys(completed.proofOperations)[0]
    assert.ok(operationId)
    assert.equal(completed.proofOperations[operationId]?.state, 'completed')

    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      resolveMintKeysByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
        Object.fromEntries(keysetIds.map((id) => [id, fakeMintKeys(id)])),
      resolveDurableCustodyKeysets: async (_mintUrl, keysetIds) =>
        keysetIds.map((id) => ({
          canonicalMintUrl: MINT_URL,
          id,
          unit: 'msat',
          keys: fakeMintKeys(id).keys,
          inputFeePpk: 1,
          finalExpiry: null,
          identity: { kind: 'regular' as const },
        })),
      ctfConvert: async () => {
        throw new Error('completed operation should not call ctfConvert')
      },
    })

    assert.deepEqual(recovery, { recovered: [], pending: [] })
    assertWalletProofs(await readState(), {
      sats: 1,
      outcomes: { C: 2 },
      spent: ['secret-not-a', 'secret-not-b'],
    })
  })
})

test('wallet recovery does not admit again a consolidation output that a later spend used', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      depsForMarket(),
    )
    assert.equal(response.ok, true)
    const completed = await readState()
    assert.ok(completed)
    const operation = Object.values(completed.proofOperations)[0]
    assert.ok(operation)
    const spentOutput = (operation.resultProofs?.[COLLATERAL_COLLECTION] ?? [])[0] as Proof
    assert.ok(spentOutput)

    // A later send spends the collateral output: custody marks it SPENT and the wallet drops it.
    const fence = activeFence!
    await withDurableCustodyUnitOfWork(
      process.env.BITCASTER_DAEMON_HOME!,
      fence,
      Date.now(),
      (database) => {
        const custody = new DurableCustodySqliteStore(database)
        const row = database
          .prepare(
            `SELECT proof_id AS proofId FROM custody_proofs
             WHERE scope_id = ? AND keyset_id = ? AND amount = ? AND condition_id IS NULL`,
          )
          .get(fence.scopeId, spentOutput.id, amountToNumber(spentOutput.amount)) as
          | { proofId: string }
          | undefined
        assert.ok(row)
        const existing = custody.getProof(fence.scopeId, row.proofId)!
        custody.putProofCas(
          {
            ...existing,
            nut07State: 'SPENT',
            selectability: 'spent',
            revision: existing.revision + 1,
            updatedAtMs: existing.updatedAtMs + 1,
          },
          existing.revision,
        )
      },
    )
    completed.wallet.proofs = completed.wallet.proofs.filter(
      ({ proof }) => proof.secret !== spentOutput.secret,
    )
    await writeState(completed)
    const before = (await readState())!.wallet.proofs.map(({ proof }) => proof.secret).sort()

    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => fence,
      ctfConvert: async () => {
        throw new Error('a finalized consolidation must not call ctfConvert')
      },
    })

    assert.deepEqual(recovery, { recovered: [], pending: [] })
    assert.deepEqual(
      (await readState())!.wallet.proofs.map(({ proof }) => proof.secret).sort(),
      before,
    )
  })
})

// Custody applies a consolidation result and completes its target in one transaction.
// A wallet row can then leave by a later spend, so recovery reads only the custody state.
test('wallet recovery treats an applied CTF consolidation as final when the wallet projection differs', async () => {
  await withDaemonHome(async () => {
    const inputs = [proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')]
    await seedWallet(inputs)
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      depsForMarket(),
    )
    assert.equal(response.ok, true)
    const completed = await readState()
    assert.ok(completed)
    const operationId = Object.keys(completed.proofOperations)[0]
    assert.ok(operationId)
    const resultProofs = Object.fromEntries(
      Object.entries(completed.proofOperations[operationId]?.resultProofs ?? {}).map(
        ([collection, proofs]) => [collection, proofs as Proof[]],
      ),
    ) as Record<string, Proof[]>
    assert.equal(Object.keys(resultProofs).length, 2)
    completed.wallet.proofs = []
    await writeState(completed)

    const initialRecovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      resolveMintKeysByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
        Object.fromEntries(keysetIds.map((id) => [id, fakeMintKeys(id)])),
      resolveDurableCustodyKeysets: async (_mintUrl, keysetIds) =>
        keysetIds.map((id) => ({
          canonicalMintUrl: MINT_URL,
          id,
          unit: 'msat',
          keys: fakeMintKeys(id).keys,
          inputFeePpk: 1,
          finalExpiry: null,
          identity: { kind: 'regular' as const },
        })),
      ctfConvert: async () => {
        throw new Error('committed consolidation must not call ctfConvert')
      },
    })
    assert.deepEqual(initialRecovery, { recovered: [], pending: [] })
    assert.equal((await readState())?.wallet.proofs.length, 0)

    const committedState = await readState()
    assert.ok(committedState)
    committedState.wallet.proofs = []
    await writeState(committedState)

    const fence = activeFence
    if (fence === null) throw new Error('consolidation test custody fence is missing')
    await withDurableCustodyUnitOfWork(
      process.env.BITCASTER_DAEMON_HOME!,
      fence,
      Date.now(),
      (database) => {
        const custody = new DurableCustodySqliteStore(database)
        const successors = resultProofs[COLLATERAL_COLLECTION]!.concat(resultProofs.C!)
        successors.forEach((proof, index) => {
          const proofRow = database
            .prepare(
              `SELECT proof_id AS proofId FROM custody_proofs
               WHERE scope_id = ? AND keyset_id = ? AND amount = ?`,
            )
            .get(fence.scopeId, proof.id, amountToNumber(proof.amount)) as
            | { proofId: string }
            | undefined
          assert.ok(proofRow)
          const existing = custody.getProof(fence.scopeId, proofRow.proofId)
          assert.ok(existing)
          custody.putProofCas(
            {
              ...existing,
              nut07State: index === 0 ? 'UNSPENT' : 'SPENT',
              selectability: index === 0 ? 'locked' : 'spent',
              reservationOperationId: index === 0 ? 'unrelated-reservation' : null,
              revision: existing.revision + 1,
              updatedAtMs: existing.updatedAtMs + 1,
            },
            existing.revision,
          )
        })
      },
    )

    const retry = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      resolveMintKeysByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
        Object.fromEntries(keysetIds.map((id) => [id, fakeMintKeys(id)])),
      resolveDurableCustodyKeysets: async (_mintUrl, keysetIds) =>
        keysetIds.map((id) => ({
          canonicalMintUrl: MINT_URL,
          id,
          unit: 'msat',
          keys: fakeMintKeys(id).keys,
          inputFeePpk: 1,
          finalExpiry: null,
          identity: { kind: 'regular' as const },
        })),
      ctfConvert: async () => {
        throw new Error('committed consolidation must not call ctfConvert')
      },
    })
    assert.deepEqual(retry, { recovered: [], pending: [] })

    const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      const custody = new DurableCustodySqliteStore(database)
      const findSuccessor = (proof: Proof): ReturnType<typeof custody.getProof> => {
        const proofRow = database
          .prepare(
            `SELECT proof_id AS proofId FROM custody_proofs
             WHERE scope_id = ? AND keyset_id = ? AND amount = ?`,
          )
          .get(fence.scopeId, proof.id, amountToNumber(proof.amount)) as
          | { proofId: string }
          | undefined
        assert.ok(proofRow)
        return custody.getProof(fence.scopeId, proofRow.proofId)
      }
      assert.equal(findSuccessor(resultProofs[COLLATERAL_COLLECTION]![0]!)?.selectability, 'locked')
      assert.equal(findSuccessor(resultProofs.C![0]!)?.selectability, 'spent')
    } finally {
      database.close()
    }
    assert.equal((await readState())?.wallet.proofs.length, 0)
  })
})

test('wallet recovery reads applied conditional custody offline after keyset rotation', async () => {
  await withDaemonHome(async () => {
    const conditionId = registrations.exact.condition_id
    const keysets = conditionalOutputKeysets(conditionId)
    const records = [
      proofRecord(2, 'B|C', 'conditional-not-a'),
      proofRecord(2, 'A|C', 'conditional-not-b'),
    ]
    for (const record of records) {
      if (record.asset.kind === 'Outcome') {
        record.asset = { ...record.asset, conditionId }
        record.proof.id = keysets[record.asset.outcomeSetId]!
      }
    }
    await seedWallet(records)
    const response = await dispatch(
      { method: 'wallet.consolidateMarket', params: { marketId: `${conditionId}-A`, type: 't2' } },
      depsForMarket({ conditionalConditionId: conditionId }),
    )
    assert.equal(response.ok, true)
    const completed = await readState()
    assert.ok(completed)
    const operationId = Object.keys(completed.proofOperations)[0]
    assert.ok(operationId)

    const recovery = await recoverPreparedWalletSends({
      getCustodyFence: () => {
        if (activeFence === null) throw new Error('consolidation test custody fence is missing')
        return activeFence
      },
      resolveMintKeysByKeyset: async () => {
        throw new Error('rotated keyset resolver must not be called for applied replay')
      },
      resolveDurableCustodyKeysets: async () => {
        throw new Error('rotated custody keyset resolver must not be called for applied replay')
      },
      ctfConvert: async () => {
        throw new Error('offline applied replay must not call the mint')
      },
    })
    assert.deepEqual(recovery, { recovered: [], pending: [] })
    assertWalletProofs(await readState(), {
      sats: 1,
      outcomes: { C: 2 },
      spent: ['secret-conditional-not-a', 'secret-conditional-not-b'],
    })
  })
})

async function withDaemonHome(run: () => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'bitcaster-consolidation-'))
  const previousHome = process.env.BITCASTER_DAEMON_HOME
  process.env.BITCASTER_DAEMON_HOME = home
  try {
    const secrets = createDaemonSecrets('2026-06-05T00:00:00.000Z')
    const profile = await bootstrapFreshDaemonProfile({
      directory: home,
      engineBaseUrl: 'https://engine.example',
      mintUrl: MINT_URL,
      walletSeedHex: secrets.walletSeedHex,
      nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      nostrPublicKeyHex: secrets.nostrPublicKeyHex,
    })
    activeFence = await claimCustodyScopeLease(home, {
      scopeId: profile.walletScopeId,
      incarnationId: 'consolidation-test',
      observedAtMs: Date.now(),
    })
    await run()
  } finally {
    if (activeFence !== null) {
      await releaseCustodyScopeLease(home, activeFence, Date.now()).catch(() => undefined)
      activeFence = null
    }
    if (previousHome === undefined) delete process.env.BITCASTER_DAEMON_HOME
    else process.env.BITCASTER_DAEMON_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

async function seedWallet(
  records: ReturnType<typeof proofRecord>[],
  outsideCustody: ReturnType<typeof proofRecord>[] = [],
): Promise<void> {
  const state = emptyDaemonState()
  state.wallet.proofs.push(...records, ...outsideCustody)
  await writeState(state)
  await seedCustodyRows(records)
}

async function seedCustodyRows(records: ReturnType<typeof proofRecord>[]): Promise<void> {
  const fence = activeFence
  if (fence === null) throw new Error('consolidation test custody fence is missing')
  await withDurableCustodyUnitOfWork(
    process.env.BITCASTER_DAEMON_HOME!,
    fence,
    Date.now(),
    (database) => {
      const custody = new DurableCustodySqliteStore(database)
      for (const record of records) {
        const asset = record.asset
        const row = createCustodyProofSqliteRow({
          scopeId: fence.scopeId,
          normalizedMint: record.mintUrl,
          unit: asset.unit,
          proof: {
            id: record.proof.id,
            amount: record.proof.amount,
            secret: record.proof.secret,
            C: record.proof.C,
            dleq: record.proof.dleq ?? null,
            p2pkE: record.proof.p2pk_e ?? null,
            witness: record.proof.witness ?? null,
          },
          baseAsset: 'sat',
          conditionId: asset.kind === 'Outcome' ? asset.conditionId : null,
          outcomeSetId: asset.kind === 'Outcome' ? asset.outcomeSetId : null,
          productBinding: null,
          signatureVerified: true,
          dleqState: record.proof.dleq === undefined ? 'not-present' : 'verified',
          nut07State: 'UNSPENT',
          selectability: 'retained',
          storageClass: 'terminal-replay-retained',
          reservationOperationId: null,
          revision: 0,
          nowMs: Date.now(),
        })
        custody.putProofCas(row, null)
      }
    },
  )
}

function depsForMarket(
  options: { conditionalConditionId?: string; mintAttestation?: Record<string, unknown> } = {},
) {
  const conditionalConditionId = options.conditionalConditionId
  const keysets =
    conditionalConditionId === undefined ? null : conditionalOutputKeysets(conditionalConditionId)
  return {
    createCashuMint: () => stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.UNSPENT))),
    fetchConsolidationCondition: async (input: Parameters<typeof fetch>[0]) => {
      const id = String(input).split('/').at(-1)
      const registration = Object.values(registrations).find((item) => item.condition_id === id)
      assert.ok(registration, 'fixture must request the intended registered condition')
      return new Response(
        JSON.stringify({
          ...registration,
          ...(options.mintAttestation === undefined
            ? {}
            : { attestation: options.mintAttestation }),
        }),
        { status: 200 },
      )
    },
    getCustodyFence: () => {
      if (activeFence === null) throw new Error('consolidation test custody fence is missing')
      return activeFence
    },
    // A consolidation reads the mint. Each engine call fails.
    createEngineClient: (): EngineClientLike => {
      throw new Error('a consolidation does not read the engine')
    },
    resolveInputFeePpkByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
      Object.fromEntries(keysetIds.map((id) => [id, 1])),
    resolveOutputKeysetByCollection: async () => keysets ?? outputKeysets(),
    resolveMintKeysByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
      Object.fromEntries(keysetIds.map((id) => [id, fakeMintKeys(id)])),
    resolveDurableCustodyKeysets: async (_mintUrl: string, keysetIds: string[]) =>
      keysetIds.map((id) => ({
        canonicalMintUrl: MINT_URL,
        id,
        unit: 'msat',
        keys: fakeMintKeys(id).keys,
        inputFeePpk: 1,
        finalExpiry: null,
        identity:
          keysets === null || id === keysets['*']
            ? { kind: 'regular' as const }
            : {
                kind: 'conditional' as const,
                conditionId: conditionalConditionId!,
                outcomeCollection:
                  Object.entries(keysets).find(([, keysetId]) => keysetId === id)?.[0] ??
                  (() => {
                    throw new Error('conditional test keyset identity is missing')
                  })(),
                outcomeCollectionId: deriveRootCtfOutcomeCollectionId({
                  conditionId: conditionalConditionId!,
                  outcomeCollection:
                    Object.entries(keysets).find(([, keysetId]) => keysetId === id)?.[0] ??
                    (() => {
                      throw new Error('conditional test keyset identity is missing')
                    })(),
                }),
              },
      })),
    ctfConvert: async (
      _mintUrl: string,
      _request: unknown,
      outputsByCollection: Record<string, OutputData[]>,
    ) =>
      Object.fromEntries(
        Object.entries(outputsByCollection).map(([collection, outputs]) => [
          collection,
          outputs.map((output) => signedProofFromOutput(output)),
        ]),
      ),
  }
}

const FOREIGN_Y = hashToCurve(new TextEncoder().encode('secret-foreign')).toHex(true)

/** A mint client whose NUT-07 check answers each request with a raw response. */
function stateMint(respond: (Ys: readonly string[]) => unknown[]) {
  return {
    restore: async () => ({ outputs: [] }),
    check: async ({ Ys }: { Ys: string[] }) => ({ states: respond(Ys) }),
  } as never
}

function mintState(Y: string, state: CheckStateEnum) {
  return { Y, state, witness: null }
}

function outputKeysets(): Record<string, string> {
  const keysetId = deriveKeysetId(
    mintDenominationKeys(MINT_PRIVATE_KEY, [
      '1',
      '2',
      '4',
      '8',
      '16',
      '32',
      '64',
      '128',
      '256',
      '512',
      '1024',
      '2048',
      '4096',
      '8192',
      '16384',
    ]),
    { unit: 'msat', input_fee_ppk: 1, versionByte: 1 },
  )
  return Object.fromEntries(
    ['*', 'A', 'B', 'C', 'A|B', 'A|C', 'B|C'].map((collection) => [collection, keysetId]),
  )
}

function conditionalOutputKeysets(conditionId: string): Record<string, string> {
  const regular = outputKeysets()['*']!
  const keys = fakeMintKeys(regular).keys
  return Object.fromEntries(
    ['*', 'A', 'B', 'C', 'A|B', 'A|C', 'B|C'].map((collection) => {
      if (collection === '*') return [collection, regular]
      const outcomeCollectionId = deriveRootCtfOutcomeCollectionId({
        conditionId,
        outcomeCollection: collection,
      })
      return [
        collection,
        deriveConditionalKeysetId({
          keys,
          unit: 'msat',
          input_fee_ppk: 1,
          conditionId,
          outcomeCollectionId,
        }),
      ]
    }),
  )
}

function fakeMintKeys(id: string): MintKeys {
  return {
    id,
    unit: 'msat',
    active: true,
    input_fee_ppk: 1,
    keys: mintDenominationKeys(MINT_PRIVATE_KEY, [
      '1',
      '2',
      '4',
      '8',
      '16',
      '32',
      '64',
      '128',
      '256',
      '512',
      '1024',
      '2048',
      '4096',
      '8192',
      '16384',
    ]),
  } as MintKeys
}

function signedProofFromOutput(output: OutputData): Proof {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, String(output.blindedMessage.amount)),
    output.blindedMessage.id,
  )
  const dleq = createDLEQProof(
    pointFromHex(output.blindedMessage.B_),
    mintDenominationPrivateKey(MINT_PRIVATE_KEY, String(output.blindedMessage.amount)),
  )
  return output.toProof(
    {
      id: signature.id,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: {
        e: Buffer.from(dleq.e).toString('hex'),
        s: Buffer.from(dleq.s).toString('hex'),
      },
    },
    fakeMintKeys(output.blindedMessage.id),
  )
}

function satRecord(
  amount: number,
  label: string,
  unit: 'sat' | 'msat' = 'msat',
): ReturnType<typeof proofRecord> {
  const record = proofRecord(amount, null, label)
  record.asset = { kind: 'sats', baseAsset: 'sat', unit }
  return record
}

function proofRecord(
  amount: number,
  outcomeSetId: string | null,
  label: string,
  keysetId?: string,
): {
  mintUrl: string
  proof: Proof
  state: 'available'
  asset: StoredProofAsset
  createdAt: string
  updatedAt: string
} {
  const asset: StoredProofAsset = outcomeSetId
    ? {
        kind: 'Outcome',
        conditionId: conditionIdForLabel(label),
        outcomeSetId,
        baseAsset: 'sat',
        unit: 'msat',
      }
    : { kind: 'sats', baseAsset: 'sat', unit: 'msat' }
  return {
    mintUrl: MINT_URL,
    proof: {
      id: keysetId ?? (outcomeSetId ? outputKeysets()[outcomeSetId]! : outputKeysets()['*']!),
      amount,
      secret: `secret-${label}`,
      C: `C-${label}`,
    } as Proof,
    state: 'available',
    asset,
    createdAt: '2026-06-05T00:00:00.000Z',
    updatedAt: '2026-06-05T00:00:00.000Z',
  }
}

function conditionIdForLabel(label: string): string {
  if (label.startsWith('nogain-')) return registrations.nogain.condition_id
  if (label.startsWith('t3-') || label === 'ab') return registrations.cond3.condition_id
  if (label.includes('fee')) return registrations.cond1.condition_id
  if (label === 'a' || label === 'b') return registrations.cond1.condition_id
  if (label === 'not-a' || label === 'not-b') return registrations.cond2.condition_id
  return registrations.nogain.condition_id
}

function assertWalletProofs(
  state: Awaited<ReturnType<typeof readState>>,
  expected: { sats: number; outcomes: Record<string, number>; spent: string[] },
): void {
  assert.ok(state)
  for (const spentSecret of expected.spent) {
    assert.equal(
      state.wallet.proofs.some((record) => record.proof.secret === spentSecret),
      false,
      `${spentSecret} should be removed`,
    )
  }
  const satTotal = state.wallet.proofs
    .filter((record) => record.asset.kind === 'sats')
    .reduce((sum, record) => sum + amountToNumber(record.proof.amount), 0)
  assert.equal(satTotal, expected.sats)
  for (const [outcomeSetId, amount] of Object.entries(expected.outcomes)) {
    const total = state.wallet.proofs
      .filter(
        (record) => record.asset.kind === 'Outcome' && record.asset.outcomeSetId === outcomeSetId,
      )
      .reduce((sum, record) => sum + amountToNumber(record.proof.amount), 0)
    assert.equal(total, amount, `${outcomeSetId} amount`)
  }
}

async function assertConsolidatedCustody(expected: {
  spent: number
  retained: number
}): Promise<void> {
  const fence = activeFence
  if (fence === null) throw new Error('consolidation test custody fence is missing')
  const database = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
  try {
    const spent = database
      .prepare(
        `SELECT COUNT(*) AS count FROM custody_proofs
         WHERE scope_id = ? AND nut07_state = 'SPENT' AND selectability = 'spent'`,
      )
      .get(fence.scopeId) as { count: number }
    const retained = database
      .prepare(
        `SELECT COUNT(*) AS count FROM custody_proofs
         WHERE scope_id = ? AND nut07_state = 'UNSPENT' AND selectability = 'retained'`,
      )
      .get(fence.scopeId) as { count: number }
    assert.equal(spent.count, expected.spent)
    assert.equal(retained.count, expected.retained)
  } finally {
    database.close()
  }
}

function assertNoProofInternals(value: unknown): void {
  const text = JSON.stringify(value)
  assert.doesNotMatch(text, /secret-|out-secret-|C-|out-C-|witness|mnemonic|nwc/i)
}

async function consolidationMoneyRows() {
  const db = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
  try {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND (name LIKE 'custody_%' OR name LIKE 'target_%') ORDER BY name",
      )
      .all() as { name: string }[]
    return Object.fromEntries(
      names.map(({ name }) => [
        name,
        db
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    )
  } finally {
    db.close()
  }
}

function consolidationCounter() {
  return createDaemonCounterSource(() => ({ fence: activeFence!, observedAtMs: Date.now() }), {
    normalizedMint: MINT_URL,
    unit: 'msat',
  })
}

for (const strategy of ['t1', 't2', 't3'] as const)
  for (const [conditional, stale] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    test(`market consolidation ${strategy} ordinary seed vectors (${conditional ? 'conditional' : 'regular'} keysets), nonzero counters and repeated groups, stale=${stale}`, async () => {
      await withDaemonHome(async () => {
        const condition =
          registrations[strategy === 't1' ? 'cond1' : strategy === 't3' ? 'cond3' : 'cond2']
            .condition_id
        await seedWallet(
          strategy === 't1'
            ? [proofRecord(10, 'A', 'a'), proofRecord(10, 'B', 'b'), satRecord(1, 'fee')]
            : strategy === 't3'
              ? [
                  proofRecord(2, 'A', 't3-a'),
                  proofRecord(2, 'B|C', 't3-not-a'),
                  proofRecord(1, 'A|B', 'ab'),
                ]
              : [proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')],
        )
        const ids = conditional ? conditionalOutputKeysets(condition) : outputKeysets()
        const starts = new Map<string, number>()
        for (const id of new Set(Object.values(ids))) {
          await consolidationCounter().reserve(id, 7)
          starts.set(id, 7)
        }
        const seed = Buffer.from((await readSecrets())!.walletSeedHex, 'hex')
        let checked = 0
        let expectedPoints: ReturnType<typeof outputPoints> = []
        let submitted = 0
        const deps = depsForMarket(conditional ? { conditionalConditionId: condition } : {})
        const response = await dispatch(
          {
            method: 'wallet.consolidateMarket',
            params: { marketId: `${condition}-A`, type: strategy },
          },
          {
            ...deps,
            createCashuMint: () =>
              ({
                restore: async ({ outputs }) => ({
                  outputs: outputs.filter(
                    ({ id, B_ }) =>
                      stale &&
                      B_ ===
                        OutputData.createSingleDeterministicData(1, seed, 7, id).blindedMessage.B_,
                  ),
                }),
              }) as never,
            observeMarketConsolidationPrepared: async ({ outputsByCollection }) => {
              expectedPoints = outputPoints(outputsByCollection)
              for (const outputs of Object.values(outputsByCollection))
                for (const output of outputs) {
                  const id = output.blindedMessage.id
                  const counter = stale ? Math.max(158, starts.get(id)!) : starts.get(id)!
                  assert.ok(Number.isSafeInteger(counter))
                  const encoded = Buffer.alloc(8)
                  encoded.writeBigUInt64BE(BigInt(counter))
                  const prefix = Buffer.concat([
                    Buffer.from('Cashu_KDF_HMAC_SHA256'),
                    Buffer.from(id, 'hex'),
                    encoded,
                  ])
                  const secret = createHmac('sha256', seed)
                    .update(Buffer.concat([prefix, Buffer.from([0])]))
                    .digest('hex')
                  const factor = createHmac('sha256', seed)
                    .update(Buffer.concat([prefix, Buffer.from([1])]))
                    .digest('hex')
                  assert.equal(output.secret, Buffer.from(secret).toString('hex'))
                  assert.equal(BigInt('0x' + output.blindingFactor), BigInt('0x' + factor))
                  const expected = hashToCurve(Buffer.from(secret))
                    .add(pointFromHex(MINT_PUBLIC_KEY).multiply(BigInt('0x' + factor)))
                    .toHex(true)
                  assert.equal(output.blindedMessage.B_, expected)
                  starts.set(id, counter + 1)
                  checked++
                }
            },
            ctfConvert: async (...args) => {
              submitted++
              assert.deepEqual(
                outputPoints(
                  Object.fromEntries(
                    Object.entries(args[2]).map(([group, outputs]) => [
                      group,
                      outputs.map((output) => ({ blindedMessage: output.blindedMessage })),
                    ]),
                  ),
                ),
                expectedPoints,
              )
              assert.deepEqual(
                outputPoints(
                  Object.fromEntries(
                    Object.entries(
                      (
                        args[1] as {
                          outputs: Record<
                            string,
                            { id: string; B_: string; amount: number | Amount }[]
                          >
                        }
                      ).outputs,
                    ).map(([group, outputs]) => [
                      group,
                      outputs.map((blindedMessage) => ({ blindedMessage })),
                    ]),
                  ),
                ),
                expectedPoints,
              )
              return deps.ctfConvert(...args)
            },
          },
        )
        assert.equal(response.ok, true)
        assert.ok(checked >= 1)
        assert.equal(submitted, 1)
        const counters = await consolidationCounter().snapshot()
        for (const [id, next] of starts) assert.equal(counters[id], next)
      })
    })
  }

test('market consolidation preparation rollback preserves every money row and paired counter', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const before = await consolidationMoneyRows()
    let calls = 0
    let hit = 0
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          injectCustodyFault: (phase) => {
            if (phase === 'before-commit') {
              hit++
              throw new Error('atomic market preparation fault')
            }
          },
          ctfConvert: async () => {
            calls++
            throw new Error('unexpected mint')
          },
        },
      ),
      /atomic market preparation fault/,
    )
    assert.equal(hit, 1)
    assert.equal(calls, 0)
    assert.deepEqual(await consolidationMoneyRows(), before)
  })
})

test('market consolidation counter conflicts share one three-attempt budget and never reach mint', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    let drafts = 0
    let calls = 0
    await assert.rejects(
      dispatch(
        {
          method: 'wallet.consolidateMarket',
          params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
        },
        {
          ...depsForMarket(),
          observeMarketConsolidationPrepared: async ({ outputsByCollection }) => {
            drafts++
            const id = Object.values(outputsByCollection)[0]![0]!.blindedMessage.id
            await consolidationCounter().reserve(id, 1)
          },
          ctfConvert: async () => {
            calls++
            throw new Error('unexpected mint')
          },
        },
      ),
      /counter/,
    )
    assert.equal(drafts, 3)
    assert.equal(calls, 0)
    const db = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM target_proof_operations').get() as { n: number }).n,
        0,
      )
    } finally {
      db.close()
    }
  })
})

test('market consolidation lost COMMIT reply recovers exact committed outputs without another allocation', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const base = depsForMarket()
    let fault = 0
    let drafts = 0
    let calls = 0
    const response = await dispatch(
      {
        method: 'wallet.consolidateMarket',
        params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
      },
      {
        ...base,
        createCashuMint: () =>
          stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.UNSPENT))),
        observeMarketConsolidationPrepared: async () => {
          drafts++
        },
        injectCustodyFault: (phase) => {
          if (phase === 'after-commit' && fault++ === 0) throw new Error('lost market COMMIT reply')
        },
        ctfConvert: async (...args) => {
          calls++
          return base.ctfConvert(...args)
        },
      },
    )
    assert.equal(response.ok, true)
    assert.equal(drafts, 1)
    assert.equal(calls, 1)
    assert.equal(
      Object.values(await consolidationCounter().snapshot()).reduce((a, b) => a + b, 0),
      2,
    )
  })
})

test('market consolidation competing committed winner supplies exact saved outputs, never discarded draft', async () => {
  await withDaemonHome(async () => {
    await seedWallet([proofRecord(2, 'B|C', 'not-a'), proofRecord(2, 'A|C', 'not-b')])
    const base = depsForMarket()
    const request = {
      method: 'wallet.consolidateMarket',
      params: { marketId: `${registrations.cond2.condition_id}-A`, type: 't2' },
    } as const
    let losing: unknown
    let winning: unknown
    let submitted: unknown
    let observed = 0
    const response = await dispatch(request, {
      ...base,
      createCashuMint: () => stateMint((Ys) => Ys.map((Y) => mintState(Y, CheckStateEnum.UNSPENT))),
      observeMarketConsolidationPrepared: async ({ outputsByCollection }) => {
        observed++
        losing = outputPoints(outputsByCollection)
        await consolidationCounter().reserve(
          Object.values(outputsByCollection)[0]![0]!.blindedMessage.id,
          4,
        )
        await assert.rejects(
          dispatch(request, {
            ...base,
            observeMarketConsolidationPrepared: async ({ outputsByCollection: winner }) => {
              winning = outputPoints(winner)
            },
            ctfConvert: async () => {
              throw new Error('winner mint transport unavailable')
            },
          }),
          /CTF consolidation mint result is uncertain/,
        )
      },
      ctfConvert: async (...args) => {
        submitted = outputPoints(
          Object.fromEntries(
            Object.entries(args[2]).map(([key, values]) => [
              key,
              values.map((value) => ({ blindedMessage: value.blindedMessage })),
            ]),
          ),
        )
        return base.ctfConvert(...args)
      },
    })
    assert.equal(response.ok, true)
    assert.equal(observed, 1)
    assert.notDeepEqual(losing, winning)
    assert.deepEqual(submitted, winning)
    assert.equal(
      Object.values(await consolidationCounter().snapshot()).reduce((a, b) => a + b, 0),
      6,
    )
    const db = await openDaemonStateSqlite(process.env.BITCASTER_DAEMON_HOME!)
    try {
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM target_proof_operations').get() as { n: number }).n,
        1,
      )
    } finally {
      db.close()
    }
  })
})

function outputPoints(
  groups: Record<
    string,
    readonly { blindedMessage: { id: string; B_: string; amount: number | Amount } }[]
  >,
) {
  return Object.entries(groups)
    .flatMap(([collection, outputs]) =>
      outputs.map(({ blindedMessage }) => [
        collection,
        blindedMessage.id,
        amountToNumber(blindedMessage.amount),
        blindedMessage.B_,
      ]),
    )
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}
