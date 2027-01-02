import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  CheckStateEnum,
  MintOperationError,
  hashToCurve,
  type OutputDataLike,
  type Proof,
} from '@cashu/cashu-ts'
import { readMintNumericConditionResolution } from '@bitcaster-market/client-sdk/conditionResolution'
import { UneconomicCtfRedeemError } from '@bitcaster-market/client-sdk/ctfRedeem'
import { amountToNumber } from '@bitcaster-market/client-sdk/proofSelection'
import { openDaemonStateSqlite } from '../src/stateSqlite.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { claimCustodyScopeLease } from '../src/profileFencing.ts'
import { readState } from '../src/state.ts'
import { dispatch } from '../src/server.ts'
import {
  resumeDaemonConditionRetirements,
  retireDaemonConditionInventory,
  retireResolvedDaemonConditions,
} from '../src/managedConditionRetirement.ts'
import { claimDaemonPosition } from '../src/nativePositionClaim.ts'
import {
  enumConditionResolution,
  type DaemonConditionResolution,
} from '../src/nativeConditionResolution.ts'
import { readProfile } from '../src/profile.ts'
import {
  FakeRetirementWallet,
  conditionalKeyset,
  holdOutcomeProofs,
} from './support/retirementWallet.ts'
import { numericRegistration } from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import { readActivityRows } from './nativeActivityTestHelpers.ts'

interface Market {
  readonly lo_bound: number
  readonly hi_bound: number
  readonly announcement: string
  readonly results: readonly { readonly value: number; readonly digit_sigs: readonly string[] }[]
}

// The code of the oracle wrote this file. The mint accepts it in its own tests.
const vectors = JSON.parse(
  readFileSync(new URL('../../test-vectors/numeric-oracle-v1.json', import.meta.url), 'utf8'),
) as { readonly public_key: string; readonly markets: readonly Market[] }
/** The condition IDs of the markets: [2000000, 2444445] and [0, 4194304]. */
const CONDITION_IDS = [
  '75d909e58cdb782f34711588ae93ad54f23a76c875bb89bb1a890eb0cf4ccd57',
  'efb9844270442c3d64d9041fca6f7ac47302be67fe5a891d556d426ab7308cc4',
]
const MINT = 'https://mint.example'
type Side = 'HI' | 'LO'

const roots: string[] = []

/** A resolution that answers the mint record with `read`. Nothing is submitted for a numeric condition. */
function mintRead(read: () => Promise<unknown>): DaemonConditionResolution {
  return {
    read: read as DaemonConditionResolution['read'],
    submit: async () => {
      throw new Error('a numeric result is not submitted')
    },
  }
}
after(async () => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))))

/**
 * A mint with the redemption rule of NUT-CTF-numeric: it signs only outputs
 * of exactly the payout of the side minus the input fee. It spends each input
 * once, reports it as spent, and restores the signatures that it gave.
 */
class NumericMintWallet extends FakeRetirementWallet {
  value = 0
  unbalanced = 0
  /** The requests that the mint accepted. Each one spent its inputs. */
  commits = 0
  /** The requests with an input that the mint had spent before. */
  doubleSpends = 0
  restores = 0
  readonly spent = new Set<string>()
  /** The amount that the mint signed, by side. */
  private readonly paidBySide = { HI: 0, LO: 0 }
  private readonly signatures = new Map<string, Proof>()
  private readonly market: Market

  constructor(market: Market) {
    super()
    this.market = market
  }

  override async redeemOutcomeProofs(options: {
    inputs: Proof[]
    outputs: OutputDataLike[]
  }): Promise<Proof[]> {
    const keysetId = options.inputs[0]!.id
    const { outcome_collection: side } = this.conditionals.get(keysetId)!
      .conditional as unknown as { outcome_collection: Side }
    const { lo_bound: lo, hi_bound: hi } = this.market
    const value = Math.min(Math.max(this.value, lo), hi)
    const face = options.inputs.reduce((sum, input) => sum + amountToNumber(input.amount), 0)
    const payout = Number(
      (BigInt(face) * BigInt(side === 'HI' ? value - lo : hi - value)) / BigInt(hi - lo),
    )
    const fee = Math.floor(
      (options.inputs.length * (this.realFeePpk.get(keysetId) ?? 0) + 999) / 1000,
    )
    const amount = options.outputs.reduce(
      (sum, output) => sum + amountToNumber(output.blindedMessage.amount),
      0,
    )
    if (amount !== payout - fee) {
      this.unbalanced += 1
      throw new MintOperationError(11005, 'Transaction unbalanced')
    }
    if (options.inputs.some(({ secret }) => this.spent.has(secret))) {
      this.doubleSpends += 1
      throw new MintOperationError(11001, 'Token is already spent')
    }
    // The mint spends and signs first. Only then can its answer be lost.
    const lose = this.loseResponse
    this.loseResponse = false
    let proofs: Proof[]
    try {
      proofs = await super.redeemOutcomeProofs(options)
    } finally {
      this.loseResponse = lose
    }
    for (const { secret } of options.inputs) this.spent.add(secret)
    options.outputs.forEach(({ blindedMessage }, index) =>
      this.signatures.set(blindedMessage.B_, proofs[index]!),
    )
    this.commits += 1
    this.paidBySide[side] += amount
    if (lose) throw new Error('lost mint response')
    return proofs
  }

  override async checkProofsStates(proofs: Array<Pick<Proof, 'secret'>>) {
    return proofs.map(({ secret }) => ({
      Y: hashToCurve(new TextEncoder().encode(secret)).toHex(true),
      // The base class knows only the unspent state.
      state: (this.spent.has(secret) ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT) as never,
      witness: null,
    }))
  }

  /** The restore of the mint: its signatures for the saved outputs. */
  readonly restoreOutputGroups = async (
    _mintUrl: string,
    outputs: Record<string, ReadonlyArray<{ blindedMessage: { B_: string } }>>,
  ): Promise<Record<string, Proof[]>> => {
    this.restores += 1
    return Object.fromEntries(
      Object.entries(outputs).map(([group, saved]) => [
        group,
        saved.flatMap(({ blindedMessage }) => this.signatures.get(blindedMessage.B_) ?? []),
      ]),
    )
  }

  /** The fee that the keyset ID proves. The mint charges it, whatever its keys answer says. */
  readonly realFeePpk = new Map<string, number>()

  paid(side: Side): number {
    return this.paidBySide[side]
  }
}

async function createNumericFixture(marketIndex: number, resultIndex: number) {
  const previous = process.env.BITCASTER_DAEMON_HOME
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-numeric-'))
  roots.push(root)
  const directory = join(root, 'profile')
  process.env.BITCASTER_DAEMON_HOME = directory
  const seed = '11'.repeat(64)
  const bootstrap = await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: 'https://engine.example',
    mintUrl: MINT,
    walletSeedHex: seed,
    nostrSecretKeyHex: '22'.repeat(32),
    rpcToken: 'R'.repeat(43),
    initializedAtMs: 1_700_000_000_000,
  })
  const fence = await claimCustodyScopeLease(directory, {
    scopeId: bootstrap.walletScopeId,
    incarnationId: 'numeric-condition-retirement-test',
    observedAtMs: 1_700_000_000_100,
  })
  const market = vectors.markets[marketIndex]!
  const conditionId = CONDITION_IDS[marketIndex]!
  const wallet = new NumericMintWallet(market)
  wallet.value = market.results[resultIndex]!.value
  const profile = await readProfile()
  assert.ok(profile)
  /** The mint record with the result `index` of the oracle, reported as `reported`. */
  const mintRecord = (index: number | null, reported?: string) =>
    mintRead(async () =>
      readMintNumericConditionResolution({
        condition: {
          condition_id: conditionId,
          condition_type: 'numeric',
          collateral: 'msat',
          threshold: 1,
          announcements: [market.announcement],
          lo_bound: market.lo_bound,
          hi_bound: market.hi_bound,
          precision: 0,
          ...(index === null
            ? {}
            : {
                attestation: {
                  status: 'attested',
                  winning_outcome: reported ?? String(market.results[index]!.value),
                  oracle_sigs: [
                    {
                      oracle_pubkey: vectors.public_key,
                      digit_sigs: market.results[index]!.digit_sigs,
                    },
                  ],
                },
              }),
        },
        conditionId,
        mintUrl: MINT,
        allowInsecureLoopbackHttp: false,
      }),
    )
  const common = {
    conditionId,
    profile,
    secrets: { walletSeedHex: seed },
    fence,
    intentKind: 'explicit-user-command' as const,
    resolution: mintRecord(resultIndex),
    walletDependencies: {
      createCashuWallet: () => wallet as never,
      restoreOutputGroups: wallet.restoreOutputGroups as never,
      resolveInputFeePpkByKeyset: async (_mintUrl: string, keysetIds: string[]) =>
        Object.fromEntries(keysetIds.map((id) => [id, wallet.realFeePpk.get(id) ?? 0])),
    },
  }
  return {
    directory,
    conditionId,
    wallet,
    common,
    mintRecord,
    /** Custody receives `amounts` as available proofs of one side. A fee gives another keyset. */
    hold: async (side: Side, amounts: readonly number[], inputFeePpk = 0) => {
      wallet.realFeePpk.set(conditionalKeyset(conditionId, side, inputFeePpk).id, inputFeePpk)
      return holdOutcomeProofs({
        directory,
        fence,
        mintUrl: MINT,
        conditionId,
        outcomeCollection: side,
        proofs: amounts.map((amount, index) => ({
          secret: `${side}-${inputFeePpk}-input-${index.toString().padStart(3, '0')}`,
          amount,
        })),
        wallets: [wallet],
        inputFeePpk,
      })
    },
    dispose: async () => {
      if (previous === undefined) delete process.env.BITCASTER_DAEMON_HOME
      else process.env.BITCASTER_DAEMON_HOME = previous
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** The custody proofs and the rows of the wallet, as counts and sums. */
async function funds(directory: string) {
  const database = await openDaemonStateSqlite(directory)
  try {
    return {
      regular: Number(
        database
          .prepare(
            `SELECT COALESCE(SUM(amount), 0) AS total FROM custody_proofs
             WHERE condition_id IS NULL AND selectability = 'selectable' AND nut07_state = 'UNSPENT'`,
          )
          .get()!.total,
      ),
      outcome: database
        .prepare(
          `SELECT selectability, nut07_state AS state, COUNT(*) AS count, SUM(amount) AS total
           FROM custody_proofs WHERE condition_id IS NOT NULL
           GROUP BY selectability, nut07_state ORDER BY selectability, nut07_state`,
        )
        .all()
        .map((row) => `${row.selectability}/${row.state}:${row.count}/${row.total}`),
      redeems: database
        .prepare(
          `SELECT operation_state AS state, COUNT(*) AS count FROM custody_operations
           WHERE semantic_kind = 'ctf-redeem' GROUP BY operation_state ORDER BY operation_state`,
        )
        .all()
        .map((row) => `${row.state}:${row.count}`),
      walletRows: database
        .prepare(
          `SELECT outcome_set_id AS side, state, reserved_by AS reservedBy, COUNT(*) AS count
           FROM target_wallet_proofs WHERE asset_kind = 'outcome'
           GROUP BY outcome_set_id, state, reserved_by IS NULL ORDER BY outcome_set_id`,
        )
        .all()
        .map(
          (row) =>
            `${row.side}/${row.state}${String(row.reservedBy).startsWith('retained:') ? '/retained' : ''}:${row.count}`,
        ),
      failedOperations: Number(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM target_proof_operations WHERE state = 'failed' OR failure_code IS NOT NULL",
          )
          .get()!.count,
      ),
      inventory: database
        .prepare('SELECT COUNT(*) AS count FROM daemon_managed_condition_inventory')
        .get()!.count,
    }
  } finally {
    database.close()
  }
}

async function payouts(directory: string): Promise<number[]> {
  return (await readActivityRows(directory))
    .filter((row) => row.item.type === 'payout_claimed')
    .map((row) => row.item.amountSubunits)
    .sort((left, right) => left - right)
}

test('a numeric retirement redeems both sides by the ratio of a value inside the range', async () => {
  // The value 2222222 of [2000000, 2444445]: HI has 222222 parts of 444445, LO has 222223.
  const fixture = await createNumericFixture(0, 1)
  const { directory, conditionId, wallet, common } = fixture
  try {
    // 65 proofs are two pages, of 63 and of 2 proofs. The fee of a page is 7 and 1.
    // The last proof alone has no payout, so the preview needs the pages of the redemption.
    await fixture.hold('HI', [...Array(64).fill(4), 1], 100)
    // A second keyset of the same side is redeemed alone.
    await fixture.hold('HI', [4, 2], 0)
    await fixture.hold('LO', [4, 4, 2])
    assert.deepEqual(await retireDaemonConditionInventory({ ...common, acknowledge: false }), {
      conditionId,
      state: 'preview',
      action: 'redeem-winning-and-retain-losing',
      proofCount: 70,
      redeemableProofCount: 70,
      retainedProofCount: 0,
      // HI: floor(252 x 222222 / 444445) + floor(5 x 222222 / 444445) + floor(6 x 222222 / 444445)
      // LO: floor(10 x 222223 / 444445)
      grossAmountSubunits: 125 + 2 + 2 + 5,
      retainedAmountSubunits: 0,
      estimatedInputFeeSubunits: 8,
      netAmountSubunits: 126,
    })
    assert.equal(wallet.redeemCalls, 0)
    assert.equal((await funds(directory)).inventory, 0)

    const retired = await retireDaemonConditionInventory({ ...common, acknowledge: true })
    assert.equal(retired.state, 'retired')
    assert.equal(wallet.unbalanced, 0)
    assert.equal(wallet.redeemCalls, 4)
    assert.equal(wallet.paid('HI'), 118 + 1 + 2)
    assert.equal(wallet.paid('LO'), 5)
    assert.deepEqual(await payouts(directory), [1, 2, 5, 118])
    assert.deepEqual(await funds(directory), {
      regular: 126,
      outcome: ['spent/SPENT:70/273'],
      redeems: ['reconciled:4'],
      walletRows: [],
      failedOperations: 0,
      inventory: 1,
    })
    // Each saved page holds the verified number and the range, and no witness for the mint.
    const operations = Object.values((await readState())!.proofOperations)
    assert.equal(operations.length, 4)
    for (const operation of operations) {
      assert.deepEqual(operation.metadata.numericResult, {
        attestedValue: 2_222_222,
        loBound: 2_000_000,
        hiBound: 2_444_445,
      })
      assert.equal(operation.metadata.outcome, '2222222')
      assert.equal(operation.metadata.oracleWitness, '')
      assert.equal(operation.metadata.oracleResolutionContext, undefined)
    }
    assert.ok(wallet.witnesses.every((witness) => witness === undefined))
    // A later retirement and a resume find no work.
    assert.equal(
      (await retireDaemonConditionInventory({ ...common, acknowledge: true })).state,
      'retired',
    )
    assert.deepEqual(await resumeDaemonConditionRetirements(common), [])
    assert.equal(wallet.redeemCalls, 4)
  } finally {
    await fixture.dispose()
  }
})

for (const scenario of [
  {
    name: 'the low bound',
    market: 0,
    result: 0,
    paid: { HI: 0, LO: 10 },
    kept: ['HI/locked/retained:2'],
    custody: ['selectable/UNSPENT:2/8', 'spent/SPENT:3/10'],
  },
  {
    name: 'the high bound',
    market: 0,
    result: 2,
    paid: { HI: 8, LO: 0 },
    kept: ['LO/locked/retained:3'],
    custody: ['selectable/UNSPENT:3/10', 'spent/SPENT:2/8'],
  },
  {
    // The value 1 of [0, 4194304]: LO loses 1 to the rounding, and HI rounds down to 0.
    name: 'a value next to the low bound',
    market: 1,
    result: 1,
    paid: { HI: 0, LO: 9 },
    kept: ['HI/locked/retained:2'],
    custody: ['selectable/UNSPENT:2/8', 'spent/SPENT:3/10'],
  },
  {
    name: 'a value next to the high bound',
    market: 1,
    result: 2,
    paid: { HI: 7, LO: 0 },
    kept: ['LO/locked/retained:3'],
    custody: ['selectable/UNSPENT:3/10', 'spent/SPENT:2/8'],
  },
] as const) {
  test(`the automatic retirement of a numeric condition at ${scenario.name} keeps the side without a payout`, async () => {
    const fixture = await createNumericFixture(scenario.market, scenario.result)
    const { directory, conditionId, wallet, common } = fixture
    try {
      await fixture.hold('HI', [4, 4])
      await fixture.hold('LO', [4, 4, 2])
      const preview = await retireDaemonConditionInventory({ ...common, acknowledge: false })
      assert.equal(preview.grossAmountSubunits, scenario.paid.HI + scenario.paid.LO)
      assert.equal(preview.redeemableProofCount, scenario.paid.HI > 0 ? 2 : 3)
      assert.equal(preview.retainedProofCount, scenario.paid.HI > 0 ? 3 : 2)
      assert.equal(preview.retainedAmountSubunits, scenario.paid.HI > 0 ? 10 : 8)
      assert.deepEqual(
        await retireResolvedDaemonConditions({
          profile: common.profile,
          secrets: common.secrets,
          fence: common.fence,
          resolution: common.resolution,
          walletDependencies: common.walletDependencies,
        }),
        {
          results: [{ conditionId, error: null }],
          awaitingAttestation: [],
          discoveryFailures: [],
          nextMaturityMs: null,
        },
      )
      // The mint is asked only for the side with a payout. It never answers that a side lost.
      assert.equal(wallet.redeemCalls, 1)
      assert.equal(wallet.unbalanced, 0)
      assert.equal(wallet.paid('HI'), scenario.paid.HI)
      assert.equal(wallet.paid('LO'), scenario.paid.LO)
      // The proofs without a payout stay: locked in the wallet, unspent in custody.
      assert.deepEqual(await funds(directory), {
        regular: scenario.paid.HI + scenario.paid.LO,
        outcome: scenario.custody,
        redeems: ['reconciled:1'],
        walletRows: scenario.kept,
        failedOperations: 0,
        inventory: 1,
      })
      assert.deepEqual(await payouts(directory), [scenario.paid.HI + scenario.paid.LO])
      // The scan finds nothing more to do.
      assert.deepEqual(
        (
          await retireResolvedDaemonConditions({
            profile: common.profile,
            secrets: common.secrets,
            fence: common.fence,
            resolution: common.resolution,
            walletDependencies: common.walletDependencies,
          })
        ).results,
        [],
      )
      assert.equal(wallet.redeemCalls, 1)
    } finally {
      await fixture.dispose()
    }
  })
}

/** No mint record and no fee can be read. */
const unreadable = {
  resolution: mintRead(async () => {
    throw new Error('mint condition information is unavailable')
  }),
  resolveInputFeePpkByKeyset: async () => {
    throw new Error('the keyset listing is unavailable')
  },
}

test('a numeric page whose answer was lost is restored while the mint record cannot be read', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { directory, conditionId, wallet, common } = fixture
  try {
    await fixture.hold('HI', [4, 4])
    wallet.loseResponse = true
    await assert.rejects(
      retireDaemonConditionInventory({ ...common, acknowledge: true }),
      /lost mint response/,
    )
    // The mint spent the inputs and signed. The daemon knows only its saved request.
    assert.equal(wallet.commits, 1)
    assert.equal(wallet.spent.size, 2)
    assert.deepEqual((await funds(directory)).redeems, ['dispatch-intent:1'])
    assert.equal((await funds(directory)).regular, 0)

    wallet.loseResponse = false
    const resumed = await resumeDaemonConditionRetirements({
      ...common,
      resolution: unreadable.resolution,
      walletDependencies: {
        ...common.walletDependencies,
        resolveInputFeePpkByKeyset: unreadable.resolveInputFeePpkByKeyset,
      },
    })
    // The saved page needs only the proof states and the restore. No page is left,
    // so the retirement ends without the mint record and without a fee.
    assert.deepEqual(resumed, [{ conditionId, error: null }])
    assert.equal(wallet.restores, 1)
    assert.equal(wallet.redeemCalls, 1)
    assert.equal(wallet.commits, 1)
    assert.equal(wallet.doubleSpends, 0)
    // floor(8 x 222222 / 444445) = 3
    assert.deepEqual(await payouts(directory), [3])
    assert.deepEqual(await funds(directory), {
      regular: 3,
      outcome: ['spent/SPENT:2/8'],
      redeems: ['reconciled:1'],
      walletRows: [],
      failedOperations: 0,
      inventory: 1,
    })
    assert.equal(
      (await retireDaemonConditionInventory({ ...common, ...unreadable, acknowledge: true })).state,
      'retired',
    )
  } finally {
    await fixture.dispose()
  }
})

test('a started numeric retirement finishes its saved page first and prepares a new page only with the frozen result', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { directory, conditionId, wallet, common } = fixture
  const blind = {
    ...common,
    resolution: unreadable.resolution,
    walletDependencies: {
      ...common.walletDependencies,
      resolveInputFeePpkByKeyset: unreadable.resolveInputFeePpkByKeyset,
    },
  }
  const scan = (resolution: DaemonConditionResolution) =>
    retireResolvedDaemonConditions({
      profile: common.profile,
      secrets: common.secrets,
      fence: common.fence,
      resolution,
      walletDependencies: common.walletDependencies,
    })
  try {
    await fixture.hold('HI', [4, 4])
    await fixture.hold('LO', [4, 4])
    // The mint does not get the first request.
    wallet.error = new Error('mint unavailable')
    await assert.rejects(
      retireDaemonConditionInventory({ ...common, acknowledge: true }),
      /mint unavailable/,
    )
    assert.equal(wallet.redeemCalls, 1)
    assert.equal(wallet.commits, 0)
    // The saved page repeats its exact request, also without a readable mint record.
    assert.match((await resumeDaemonConditionRetirements(blind))[0]!.error!, /mint unavailable/)
    assert.equal(wallet.redeemCalls, 2)
    assert.deepEqual(wallet.requests[1], wallet.requests[0])
    // The mint accepts the third copy, and its answer is lost.
    wallet.error = undefined
    wallet.loseResponse = true
    assert.match((await resumeDaemonConditionRetirements(blind))[0]!.error!, /lost mint response/)
    assert.deepEqual(wallet.requests[2], wallet.requests[0])
    assert.equal(wallet.commits, 1)
    assert.deepEqual(await payouts(directory), [])
    // The order of the keyset IDs decides which side is the first page.
    // floor(8 x 222222 / 444445) = 3 and floor(8 x 222223 / 444445) = 4: one unit stays with the mint.
    const [firstPaid, otherSide] = wallet.paid('HI') > 0 ? [3, 'LO'] : [4, 'HI']

    // The inputs are spent, so the saved page is restored. The page of the other side is
    // new: it needs the mint record, and an unreadable record is an unfinished retirement.
    wallet.loseResponse = false
    assert.deepEqual(await resumeDaemonConditionRetirements(blind), [
      { conditionId, error: 'mint condition information is unavailable' },
    ])
    assert.equal(wallet.redeemCalls, 3)
    assert.equal(wallet.restores, 1)
    assert.deepEqual(await payouts(directory), [firstPaid])
    assert.equal((await funds(directory)).redeems.join(), 'reconciled:1')

    // A record of the mint that is not the frozen result allows no new page. No request is
    // in flight, so the retirement is a failed read and does not hold the funds commands.
    const enumRecord = {
      conditionId,
      maturityEpoch: 1,
      registeredAuthority: { eventId: 'other', outcomes: ['HI', 'LO'], threshold: 1, oracles: [] },
      state: {
        status: 'resolved',
        attestedOutcome: '2222222',
        oracleWitness: { oracle_sigs: [] },
      },
    }
    const current = await common.resolution.read(conditionId, {
      signal: new AbortController().signal,
      readRelays: () => false,
    })
    assert.ok('numeric' in current)
    const [first, second] = current.numeric.noncePoints
    for (const [resolution, refusal] of [
      // The mint shows a registration without the digit nonces of the frozen result.
      [mintRead(async () => enumRecord), 'differs from frozen inventory resolution'],
      [
        mintRead(async () => ({ ...enumRecord, state: { status: 'pending' } })),
        'differs from frozen inventory resolution',
      ],
      // The mint shows another announcement for the same condition.
      [
        mintRead(async () => ({
          ...current,
          numeric: { ...current.numeric, announcementIdentity: '11'.repeat(32) },
        })),
        'differs from frozen inventory resolution',
      ],
      // The mint shows other nonces, so the frozen signatures do not verify.
      [
        mintRead(async () => ({
          ...current,
          numeric: {
            ...current.numeric,
            noncePoints: [second, first, ...current.numeric.noncePoints.slice(2)],
          },
        })),
        'differs from frozen inventory resolution',
      ],
      // The mint now reports another result, or no result.
      [fixture.mintRecord(2), 'has no mint result to redeem'],
      [fixture.mintRecord(null), 'has no mint result to redeem'],
    ] as const) {
      assert.deepEqual(await resumeDaemonConditionRetirements({ ...common, resolution }), [])
      const scanned = await scan(resolution)
      assert.deepEqual(scanned.results, [])
      assert.equal(scanned.discoveryFailures.length, 1)
      assert.match(scanned.discoveryFailures[0]!.error!, new RegExp(refusal))
      await assert.rejects(
        retireDaemonConditionInventory({ ...common, resolution, acknowledge: true }),
        new RegExp(refusal),
      )
    }
    assert.equal(wallet.redeemCalls, 3)
    assert.deepEqual((await funds(directory)).walletRows, [`${otherSide}/available:2`])

    assert.deepEqual(await resumeDaemonConditionRetirements(common), [{ conditionId, error: null }])
    assert.equal(wallet.redeemCalls, 4)
    assert.equal(wallet.commits, 2)
    assert.equal(wallet.doubleSpends, 0)
    assert.equal(wallet.unbalanced, 0)
    assert.equal(wallet.paid('HI'), 3)
    assert.equal(wallet.paid('LO'), 4)
    assert.deepEqual(await payouts(directory), [3, 4])
    assert.deepEqual(await funds(directory), {
      regular: 7,
      outcome: ['spent/SPENT:4/16'],
      redeems: ['reconciled:2'],
      walletRows: [],
      failedOperations: 0,
      inventory: 1,
    })
  } finally {
    await fixture.dispose()
  }
})

test('a wrong input fee in the keys answer of the mint retains nothing and refuses a claim', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { directory, wallet, common } = fixture
  try {
    const { keyset } = await fixture.hold('HI', [4, 4])
    const before = await funds(directory)
    // The mint answers the right keyset ID with a fee that makes the page pay nothing.
    wallet.conditionals.set(keyset.id, { ...keyset, input_fee_ppk: 1_000_000 })
    await assert.rejects(
      claimDaemonPosition({ ...common, outcomeCollection: 'HI' }),
      /conditional keyset is foreign/,
    )
    assert.deepEqual(await funds(directory), before)
    await assert.rejects(
      retireDaemonConditionInventory({ ...common, acknowledge: true }),
      /conditional keyset is foreign/,
    )
    // The proofs stay available: no page is retained by a fee that the keyset ID does not prove.
    assert.deepEqual((await funds(directory)).walletRows, ['HI/available:2'])
    assert.equal(wallet.redeemCalls, 0)

    wallet.conditionals.set(keyset.id, keyset)
    assert.equal(
      (await retireDaemonConditionInventory({ ...common, acknowledge: true })).state,
      'retired',
    )
    assert.equal(wallet.paid('HI'), 3)
    assert.equal(wallet.commits, 1)
  } finally {
    await fixture.dispose()
  }
})

test('the preview keeps a page whose payout is not above its own fee, as the retirement does', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { directory, conditionId, wallet, common } = fixture
  try {
    // floor(3 x 222222 / 444445) = 1 with a fee of 2: this page pays nothing.
    await fixture.hold('HI', [2, 1], 1_000)
    // The same page with a fee of 1: a payout equal to the fee pays nothing too.
    await fixture.hold('HI', [2, 1], 500)
    // floor(201 x 222222 / 444445) = 100 with a fee of ceil(51 x 10 / 1000) = 1.
    await fixture.hold('HI', [...Array(50).fill(4), 1], 10)
    // The fees of the kept pages are not subtracted: 100 - 1, not 101 - 3 - 1.
    const expected = {
      conditionId,
      action: 'redeem-winning-and-retain-losing',
      proofCount: 55,
      redeemableProofCount: 51,
      retainedProofCount: 4,
      grossAmountSubunits: 100,
      retainedAmountSubunits: 6,
      estimatedInputFeeSubunits: 1,
      netAmountSubunits: 99,
    }
    assert.deepEqual(await retireDaemonConditionInventory({ ...common, acknowledge: false }), {
      ...expected,
      state: 'preview',
    })
    assert.deepEqual(await retireDaemonConditionInventory({ ...common, acknowledge: true }), {
      ...expected,
      state: 'retired',
    })
    assert.equal(wallet.paid('HI'), 99)
    assert.equal(wallet.redeemCalls, 1)
    assert.deepEqual((await funds(directory)).walletRows, ['HI/locked/retained:4'])
    assert.equal((await funds(directory)).regular, 99)
  } finally {
    await fixture.dispose()
  }
})

test('a wrong numeric result starts no retirement and no claim', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { directory, conditionId, wallet, common } = fixture
  try {
    await fixture.hold('HI', [4, 4])
    await fixture.hold('LO', [4])
    const before = await funds(directory)
    for (const [resolution, reason] of [
      // The reported number is not the number of the signatures.
      [fixture.mintRecord(1, '2444445'), /no verified result/],
      // The signatures of a second result do not prove the reported number.
      [fixture.mintRecord(2, '2222222'), /no verified result/],
      [fixture.mintRecord(null), /no verified result/],
    ] as const) {
      await assert.rejects(
        retireDaemonConditionInventory({ ...common, resolution, acknowledge: true }),
        { code: 'condition-retirement-result-unavailable' },
      )
      await assert.rejects(
        retireDaemonConditionInventory({ ...common, resolution, acknowledge: false }),
        { code: 'condition-retirement-result-unavailable' },
      )
      for (const outcomeCollection of ['HI', 'LO'])
        await assert.rejects(claimDaemonPosition({ ...common, resolution, outcomeCollection }), {
          code: 'position-claim-result-unavailable',
          message: reason,
        })
      assert.deepEqual(await funds(directory), before)
      assert.equal(wallet.redeemCalls, 0)
    }
    const scan = await retireResolvedDaemonConditions({
      profile: common.profile,
      secrets: common.secrets,
      fence: common.fence,
      resolution: fixture.mintRecord(1, '2444445'),
      walletDependencies: common.walletDependencies,
    })
    assert.deepEqual(scan.results, [])
    assert.deepEqual(scan.awaitingAttestation, [conditionId])
    assert.equal(before.inventory, 0)
    assert.deepEqual(before.walletRows, ['HI/available:2', 'LO/available:1'])
    // A caller that knows only named outcomes refuses the numeric record.
    const record = await common.resolution.read(conditionId, {
      signal: new AbortController().signal,
      readRelays: () => false,
    })
    assert.throws(() => enumConditionResolution(record), /the condition is numeric/)
  } finally {
    await fixture.dispose()
  }
})

test('a claim of a numeric side pays its ratio and keeps a side without a payout', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { directory, wallet, common } = fixture
  try {
    await fixture.hold('HI', [4, 4, 2])
    await fixture.hold('LO', [1])
    const claimed = await claimDaemonPosition({ ...common, outcomeCollection: 'HI' })
    assert.equal(claimed.legs.length, 1)
    assert.equal(claimed.legs[0]?.state, 'completed')
    assert.deepEqual(claimed.legs[0]?.oracleEvidence, { status: 'verified' })
    // floor(10 x 222222 / 444445) = 4
    assert.equal(claimed.legs[0]?.payoutAmountSubunits, 4)
    assert.equal(claimed.retainedAmountSubunits, undefined)
    assert.equal(wallet.paid('HI'), 4)
    assert.equal(wallet.unbalanced, 0)
    assert.deepEqual(await payouts(directory), [4])
    // floor(1 x 222223 / 444445) = 0: the mint cannot redeem this page, and the proof stays.
    await assert.rejects(
      claimDaemonPosition({ ...common, outcomeCollection: 'LO' }),
      (error) => error instanceof UneconomicCtfRedeemError && error.payoutSubunits === 0,
    )
    assert.equal(wallet.redeemCalls, 1)
    assert.deepEqual(await funds(directory), {
      regular: 4,
      outcome: ['selectable/UNSPENT:1/1', 'spent/SPENT:3/10'],
      redeems: ['reconciled:1'],
      walletRows: ['LO/available:1'],
      failedOperations: 0,
      inventory: 0,
    })
    // A second claim of the paid side finds nothing.
    assert.deepEqual((await claimDaemonPosition({ ...common, outcomeCollection: 'HI' })).legs, [])
    assert.equal(wallet.redeemCalls, 1)
    assert.equal(wallet.doubleSpends, 0)
  } finally {
    await fixture.dispose()
  }
})

for (const emptyPage of ['first', 'last'] as const) {
  test(`a claim pays the other keysets when its ${emptyPage} page pays nothing`, async () => {
    const fixture = await createNumericFixture(0, 1)
    const { directory, conditionId, wallet, common } = fixture
    try {
      // The claim reads the keysets in the order of their IDs. Two fees give two keysets.
      const fees = [0, 100].sort((left, right) =>
        conditionalKeyset(conditionId, 'HI', left).id.localeCompare(
          conditionalKeyset(conditionId, 'HI', right).id,
        ),
      )
      const [emptyFee, paidFee] = emptyPage === 'first' ? fees : fees.reverse()
      // floor(1 x 222222 / 444445) = 0
      await fixture.hold('HI', [1], emptyFee)
      // floor(10 x 222222 / 444445) = 4, minus the fee of three inputs.
      await fixture.hold('HI', [4, 4, 2], paidFee)
      const paid = 4 - (paidFee === 0 ? 0 : 1)
      const claimed = await claimDaemonPosition({ ...common, outcomeCollection: 'HI' })
      assert.deepEqual(
        claimed.legs.map(({ state, payoutAmountSubunits }) => [state, payoutAmountSubunits]),
        [['completed', paid]],
      )
      assert.equal(claimed.retainedAmountSubunits, 1)
      assert.equal(wallet.commits, 1)
      assert.equal(wallet.unbalanced, 0)
      assert.deepEqual(await funds(directory), {
        regular: paid,
        outcome: ['selectable/UNSPENT:1/1', 'spent/SPENT:3/10'],
        redeems: ['reconciled:1'],
        walletRows: ['HI/available:1'],
        failedOperations: 0,
        inventory: 0,
      })
      // Only the page without a payout is left: the claim gives its refusal again.
      await assert.rejects(
        claimDaemonPosition({ ...common, outcomeCollection: 'HI' }),
        (error) => error instanceof UneconomicCtfRedeemError && error.payoutSubunits === 0,
      )
      assert.equal(wallet.redeemCalls, 1)
    } finally {
      await fixture.dispose()
    }
  })
}

test('wallet.positions classifies both numeric sides at the bounds, between them and before a result', async () => {
  const fixture = await createNumericFixture(0, 1)
  const { conditionId } = fixture
  try {
    await fixture.hold('HI', [4])
    await fixture.hold('LO', [4])
    const { lower, upper, endsAt } = numericRegistration().numeric
    for (const [state, resultValue, hi, lo] of [
      ['closed', 0, 0, 4],
      ['closed', lower, 0, 4],
      ['closed', lower + 120000, 1, 2],
      ['closed', upper, 4, 0],
      ['closed', null, 0, 0],
      ['open', null, 0, 0],
    ] as const) {
      const answer = await dispatch(
        { method: 'wallet.positions' },
        {
          isAssetMonitoringEnabled: () => true,
          fetchPositionMarkets: async (url) => {
            const other = { conditionId: '33'.repeat(32), state: 'open' }
            if (new URL(String(url)).searchParams.get('numeric') !== 'include')
              return Response.json({ markets: [other] })
            return Response.json({
              markets: [
                other,
                {
                  ...numericRegistration(),
                  conditionId,
                  state,
                  closedAt: state === 'closed' ? endsAt : null,
                  finalOutcome: null,
                  latestConfirmedTrades: [],
                  numericStatus: {
                    end:
                      state === 'closed'
                        ? {
                            reason: 'end-date',
                            endedAt: endsAt,
                            print: { time: Date.parse(endsAt), number: 1, index: lower },
                          }
                        : null,
                    resultValue,
                    index: null,
                    currentConditionId: null,
                  },
                },
              ],
            })
          },
        },
      )
      assert.ok(answer.ok)
      const { positions } = answer.result as {
        positions: Array<{ outcomeSetId: string; market: unknown }>
      }
      assert.deepEqual(
        positions.map(({ outcomeSetId, market }) => [outcomeSetId, market]),
        ['HI', 'LO'].map((side) => {
          const claimableAmountMsat = side === 'HI' ? hi : lo
          const result =
            state === 'open'
              ? 'active'
              : resultValue === null
                ? 'pending'
                : claimableAmountMsat
                  ? 'winner'
                  : 'loser'
          return [side, { closed: state === 'closed', result, claimableAmountMsat }]
        }),
      )
    }
  } finally {
    await fixture.dispose()
  }
})
