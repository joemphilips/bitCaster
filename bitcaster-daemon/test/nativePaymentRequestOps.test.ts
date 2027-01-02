import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import test from 'node:test'
import { bytesToHex } from '@noble/curves/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { nip19 } from 'nostr-tools'
import {
  Mint,
  Wallet,
  OutputData,
  CheckStateEnum,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  deriveConditionalKeysetId,
  getEncodedToken,
  hashToCurve,
  MintOperationError,
  pointFromHex,
  type Proof,
  type RequestOptions,
} from '@cashu/cashu-ts'
import { deriveRootCtfOutcomeCollectionId } from '@bitcaster-market/client-sdk/durableCtfRangeOperation'
import { derivePaymentRequestReceiveKeyPair } from '@bitcaster-market/client-sdk/paymentRequest'
import { NativePaymentRequestOps } from '../src/nativePaymentRequestOps.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { claimCustodyScopeLease } from '../src/profileFencing.ts'
import { readActivityRows } from './nativeActivityTestHelpers.ts'
import { emptyDaemonState, writeState, readState } from '../src/state.ts'
import { withDaemonStateSqliteTransaction, type StateSqliteFaultPhase } from '../src/stateSqlite.ts'
import {
  createDaemonCounterSource,
  deserializeOutputGroups,
  receiveWalletToken,
  recoverDurableWalletReceives,
  type CashuWalletLike,
  type WalletOpsDependencies,
} from '../src/walletOps.ts'
import { composeStartupCustodyRecovery } from '../src/startupRecovery.ts'
import { dispatch } from '../src/server.ts'

const MINT = 'https://mint.example'
const SEED = '11'.repeat(64)
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7])
const KEYS = { '1': bytesToHex(secp256k1.getPublicKey(PRIVATE_KEY, true)) }
const REGULAR_ID = deriveKeysetId(KEYS, { unit: 'msat', versionByte: 1 })
const REGULAR = [signed(REGULAR_ID, 'external-a'), signed(REGULAR_ID, 'external-b')]
const CONDITIONAL = ['YES', 'NO', 'HI', 'LO', 'OLD'].map((outcomeCollection, index) => {
  const prefix = index < 2 ? 'ab' : 'ac'
  const final_expiry = index === 4 ? 1 : undefined
  const input_fee_ppk = index < 2 ? 0 : 30
  const conditionId = prefix.repeat(32)
  const outcomeCollectionId = deriveRootCtfOutcomeCollectionId({
    conditionId,
    outcomeCollection,
  })
  return {
    input_fee_ppk,
    final_expiry,
    id: deriveConditionalKeysetId({
      final_expiry,
      input_fee_ppk,
      keys: KEYS,
      unit: 'msat',
      conditionId,
      outcomeCollectionId,
    }),
    conditionId,
    outcomeCollection,
    outcomeCollectionId,
  }
})
const POSITIONS = [
  ...Array.from({ length: 33 }, (_, i) => signed(CONDITIONAL[0]!.id, `position-a-${i}`)),
  signed(CONDITIONAL[1]!.id, 'position-b'),
]

for (const [name, tokenMint, profileMint, throughDispatch] of [
  ['token root slash', `${MINT}/`, MINT, false],
  ['profile root slash', MINT, `${MINT}/`, false],
  ['dispatch token root slash', `${MINT}/`, MINT, true],
] as const) {
  test(`ordinary receive uses canonical mint authority for ${name}`, async () => {
    const f = await fixture()
    try {
      const token = getEncodedToken({ mint: tokenMint, unit: 'msat', proofs: REGULAR })
      const received = throughDispatch
        ? await dispatch({ method: 'wallet.receive', params: { token } }, f.deps())
        : await receiveWalletToken(
            token,
            { ...f.profile, mintUrl: profileMint },
            { walletSeedHex: SEED },
            f.deps(),
          )
      const result = throughDispatch
        ? (received as { ok: true; result: { mintUrl: string; amountMsat: number } }).result
        : (received as { mintUrl: string; amountMsat: number })
      if (throughDispatch) assert.equal((received as { ok: boolean }).ok, true)
      assert.equal(result.mintUrl, MINT)
      assert.equal(result.amountMsat, 2)
      assert.equal(f.counts.prepared, 1)
      assert.equal(f.counts.swaps, 1)
      assert.equal(f.counts.registry, 1)
      assert.equal(f.counts.wallets, 1)
      const rows = await f.query((db) => ({
        local: db.prepare('SELECT normalized_mint, unit, amount FROM target_wallet_proofs').all(),
        canonical: db.prepare('SELECT normalized_mint FROM custody_proofs').all(),
        operations: db.prepare('SELECT normalized_mint FROM custody_operations').all(),
      }))
      assert.equal(rows.local.length, 2)
      assert.equal(
        rows.local.reduce((amount, row) => amount + Number(row.amount), 0),
        2,
      )
      assert.equal(rows.operations.length, 1)
      assert.ok(rows.canonical.length > 0)
      for (const row of [...rows.local, ...rows.canonical, ...rows.operations])
        assert.equal(row.normalized_mint, MINT)
      assert.ok(rows.local.every((row) => row.unit === 'msat'))
    } finally {
      await f.close()
    }
  })
}

for (const mintUrl of ['https://foreign.example', 'https://foreign.example/']) {
  test(`ordinary receive refuses foreign mint ${mintUrl} before resolution or effects`, async () => {
    const f = await fixture()
    try {
      const before = await f.snapshot()
      await assert.rejects(
        receiveWalletToken(
          getEncodedToken({ mint: mintUrl, unit: 'msat', proofs: REGULAR }),
          f.profile,
          { walletSeedHex: SEED },
          f.deps(),
        ),
        /allowed canonical mint set/,
      )
      assert.equal(f.counts.registry, 0)
      assert.equal(f.counts.wallets, 0)
      assert.equal(f.counts.prepared, 0)
      assert.equal(f.counts.swaps, 0)
      assert.equal(
        isDeepStrictEqual(before, await f.snapshot()),
        true,
        'foreign mint refusal must not change fixture files',
      )
    } finally {
      await f.close()
    }
  })
}

test('ordinary receive and request receive share real Cashu preparation and reserve one range each', async () => {
  const f = await fixture()
  try {
    const ordinary = [signed(REGULAR_ID, 'ordinary-a'), signed(REGULAR_ID, 'ordinary-b')]
    const received = await receiveWalletToken(
      getEncodedToken({ mint: MINT, unit: 'msat', proofs: ordinary }),
      f.profile,
      { walletSeedHex: SEED },
      f.deps(),
    )
    assert.equal(received.amountMsat, 2)
    const request = await f.create()
    assert.equal(await f.ops().hasUncreditedRequests(), true)
    const first = await f.ops().receive(message(REGULAR))
    assert.deepEqual(first, {
      state: 'credited',
      requestId: 'request',
      amountMsat: 2,
      proofCount: 2,
    })
    assert.deepEqual(await f.ops().receive(message([...REGULAR].reverse())), first)
    assert.equal(f.counts.prepared, 2)
    assert.equal(f.counts.swaps, 2)
    assert.equal(f.counts.registry, 2)
    assert.equal(await f.targetCount(), 4)
    assert.equal((await f.ops().status({ requestId: 'request' })).state, 'credited')
    assert.equal(await f.ops().hasUncreditedRequests(), false)
    assert.deepEqual(Object.keys(request).sort(), [
      'createdAtMs',
      'encoded',
      'mintUrl',
      'receivePublicKey',
      'requestId',
      'unit',
    ])
    assertRedacted([request, first, await f.ops().list({ cursor: null })])
  } finally {
    await f.close()
  }
})

for (const recovery of ['request', 'existing-funds-recovery'] as const) {
  test(`lost regular mint response recovers through ${recovery} without another receive plan`, async () => {
    const f = await fixture()
    try {
      await f.create()
      f.control.failAfterMintEffect = true
      await assert.rejects(f.ops().receive(message(REGULAR)), {
        message: 'native payment request receive failed',
      })
      assert.equal((await f.ops().status({ requestId: 'request' })).state, 'pending')
      assert.equal(await f.ops().hasUncreditedRequests(), true)
      const counters = await f.query((db) =>
        db.prepare('SELECT * FROM custody_keyset_counters').all(),
      )
      f.control.state = CheckStateEnum.SPENT
      f.control.restoreOutputs = true
      if (recovery === 'request')
        assert.equal((await f.ops().recover({ requestId: 'request' })).state, 'credited')
      else {
        const result = composeStartupCustodyRecovery([
          await recoverDurableWalletReceives({ walletSeedHex: SEED }, f.deps()),
        ])
        assert.equal(result.recoveredCount, 1)
        assert.equal(result.pending.length, 0)
      }
      assert.equal((await f.ops().status({ requestId: 'request' })).state, 'credited')
      assert.equal(await f.ops().hasUncreditedRequests(), false)
      assert.equal(f.counts.prepared, 1)
      assert.equal(f.counts.swaps, 1)
      assert.equal(f.counts.registry, 1)
      assert.equal(f.counts.restores, 1)
      assert.equal(await f.targetCount(), 2)
      assert.equal(
        isDeepStrictEqual(
          await f.query((db) => db.prepare('SELECT * FROM custody_keyset_counters').all()),
          counters,
        ),
        true,
        'saved receive counters changed',
      )
    } finally {
      await f.close()
    }
  })
}

test('spent refusal before acceptance preserves the public sentence', async (t) => {
  const f = await fixture()
  t.after(f.close)
  await f.create()
  f.control.state = CheckStateEnum.SPENT
  await assert.rejects(f.ops().receive(message(REGULAR)), {
    message: 'The token was already spent, so nothing was received.',
  })
  assert.equal((await f.ops().status({ requestId: 'request' })).state, 'awaiting')
})

test('empty authenticated restore ends the request without credit', async () => {
  const f = await fixture()
  try {
    await f.create()
    f.control.failAfterMintEffect = true
    await assert.rejects(f.ops().receive(message(REGULAR)), /receive failed/)
    f.control.state = CheckStateEnum.SPENT
    assert.equal((await f.ops().recover({ requestId: 'request' })).state, 'failed')
    assert.equal(await f.ops().hasUncreditedRequests(), false)
    assert.equal(await f.targetCount(), 0)
    assert.equal(f.counts.prepared, 1)
    assert.equal((await f.ops().list({ cursor: null })).rows[0]?.receiptAccepted, true)
  } finally {
    await f.close()
  }
})

test('startup finishes every outcome of a request after the first swap loses its reply', async (t) => {
  const f = await fixture()
  t.after(f.close)
  await f.create()
  f.control.failAfterMintEffect = true
  await assert.rejects(f.ops().receive(message(POSITIONS)), /receive failed/)
  assert.equal((await f.ops().status({ requestId: 'request' })).state, 'pending')
  assert.equal(await f.ops().hasUncreditedRequests(), true)
  assert.equal(await f.targetCount(), 0)
  assert.equal(
    await f.query(
      (db) =>
        db.prepare("SELECT COUNT(*) n FROM custody_operations WHERE result_state='none'").get()!.n,
    ),
    2,
  )
  f.control.failAfterMintEffect = false
  f.control.restoreOutputs = true
  const recovery = await recoverDurableWalletReceives({ walletSeedHex: SEED }, f.deps())
  assert.deepEqual(recovery.pending, [])
  assert.equal(recovery.recoveredCount, 2)
  assert.equal(f.counts.swaps, 2)
  assert.equal(f.counts.registry, 1)
  assert.equal(f.counts.restores, 1)
  assert.equal(await f.targetCount(), 34)
  assert.equal(await f.ops().hasUncreditedRequests(), false)
  const status = await f.ops().status({ requestId: 'request' })
  assert.deepEqual(status, {
    state: 'credited',
    requestId: 'request',
    amountMsat: 34,
    proofCount: 34,
  })
  assertRedacted(status)
})
test('conditional authority uses classified metadata and rejects a foreign public-key result before credit', async () => {
  const f = await fixture()
  try {
    await f.create()
    f.control.foreignKeys = true
    await assert.rejects(f.ops().receive(message(POSITIONS)), {
      message: 'native payment request receive failed',
    })
    assert.equal(f.counts.registry, 1)
    assert.equal((await f.ops().status({ requestId: 'request' })).state, 'awaiting')
    assert.equal(await f.targetCount(), 0)
    assert.equal(
      await f.query(
        (db) => db.prepare('SELECT count(*) n FROM native_payment_request_receipts').get()!.n,
      ),
      0,
    )
  } finally {
    await f.close()
  }
})

test('request enumeration is bounded, restart-safe, redacted, and scope/mint-bound', async () => {
  const f = await fixture()
  try {
    for (const requestId of ['a', 'b', 'c', 'd', 'e']) await f.create(requestId)
    const ids: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page = await f.ops().list({ cursor, limit: 2 })
      assert.ok(page.rows.length <= 2)
      assertRedacted(page)
      ids.push(...page.rows.map((row) => row.requestId))
      cursor = page.nextCursor
      pages++
    } while (cursor !== null)
    assert.deepEqual(ids, ['a', 'b', 'c', 'd', 'e'])
    assert.equal(pages, 3)
    const first = await f.ops().list({ cursor: null, limit: 2 })
    assert.ok(first.nextCursor)
    const foreignCursor = Buffer.from(
      JSON.stringify({ scopeId: 'foreign', mintUrl: MINT, requestId: 'b' }),
    ).toString('base64url')
    for (const bad of [foreignCursor, 'bad', 'x'.repeat(4097)])
      await assert.rejects(f.ops().list({ cursor: bad }), /listing failed/)
    await assert.rejects(f.ops().list({ cursor: null, limit: 257 }), /listing failed/)
    await assert.rejects(f.ops().status({ requestId: 'x'.repeat(257) }), /status failed/)
    await assert.rejects(f.ops().recover({ requestId: '' }), /recovery failed/)
    const generated = await f.ops().create({
      nprofile: nip19.nprofileEncode({
        pubkey: derivePaymentRequestReceiveKeyPair(Buffer.from(SEED, 'hex')).publicKey,
      }),
    })
    assert.match(generated.requestId, /^wallet-request-/)
    const foreignSeed = new NativePaymentRequestOps({
      profile: f.profile,
      secrets: { walletSeedHex: '33'.repeat(64) },
      getFence: () => f.fence,
      deps: f.deps(),
    })
    await assert.rejects(foreignSeed.status({ requestId: 'a' }), /status failed/)
    const foreignMint = new NativePaymentRequestOps({
      profile: { ...f.profile, mintUrl: 'https://other.example' },
      secrets: { walletSeedHex: SEED },
      getFence: () => f.fence,
      deps: f.deps(),
    })
    await assert.rejects(foreignMint.status({ requestId: 'a' }), /status failed/)
    assert.equal(f.counts.wallets, 0)
    assert.equal(f.counts.registry, 0)
  } finally {
    await f.close()
  }
})

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'native-request-ops-'))
  const previous = process.env.BITCASTER_DAEMON_HOME
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('unmocked HTTP refused')
  }
  process.env.BITCASTER_DAEMON_HOME = directory
  const profile = {
    engineBaseUrl: 'https://engine.example',
    mintUrl: MINT,
    initializedAt: new Date().toISOString(),
  }
  const bootstrap = await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: profile.engineBaseUrl,
    mintUrl: MINT,
    walletSeedHex: SEED,
    nostrSecretKeyHex: '22'.repeat(32),
  })
  await writeState(emptyDaemonState())
  const fence = await claimCustodyScopeLease(directory, {
    scopeId: bootstrap.walletScopeId,
    incarnationId: 'request-ops-test',
    observedAtMs: Date.now(),
  })
  const counts = {
    prepared: 0,
    swaps: 0,
    registry: 0,
    keys: 0,
    restores: 0,
    checked: 0,
    wallets: 0,
  }
  const control = {
    failAfterMintEffect: false,
    state: CheckStateEnum.UNSPENT as CheckStateEnum,
    restoreOutputs: false,
    stale: false,
    foreignKeys: false,
    inactive: false,
    refuse: 0,
    spent: new Set<string>(),
    signed: new Set<string>(),
  }
  const deps = (
    injectCustodyFault?: (phase: StateSqliteFaultPhase) => void,
  ): WalletOpsDependencies => ({
    getCustodyFence: () => fence,
    injectCustodyFault,
    resolveMintKeysetIds: async () => [REGULAR_ID],
    resolveConditionKeysetIds: async () => CONDITIONAL.map((k) => k.id),
    resolveDurableCustodyKeysets: async (mint, ids) =>
      ids.map((id) => {
        const k = CONDITIONAL.find((k) => k.id === id)!
        return {
          id,
          canonicalMintUrl: mint,
          unit: 'msat',
          keys: KEYS,
          inputFeePpk: k.input_fee_ppk,
          finalExpiry: k.final_expiry ?? null,
          identity: {
            kind: 'conditional',
            conditionId: k.conditionId,
            outcomeCollection: k.outcomeCollection,
            outcomeCollectionId: k.outcomeCollectionId,
          },
        }
      }),
    createCashuWallet: (mintUrl, unit, counterSource) => {
      assert.equal(mintUrl, MINT)
      assert.equal(unit, 'msat')
      counts.wallets++
      const customRequest = async <T>(args: RequestOptions): Promise<T> => {
        const endpoint = new URL(args.endpoint).pathname
        if (endpoint === '/v1/restore') {
          const outputs = control.stale
            ? (args.requestBody as { outputs: { id: string }[] }).outputs.slice(0, 1)
            : []
          control.stale = false
          return {
            outputs,
            signatures: outputs.map(({ id }) => ({ id, amount: 1, C_: KEYS['1'] })),
          } as T
        }
        if (endpoint === '/v1/info')
          return { name: 'mock mint', nuts: { '12': { supported: true } } } as T
        if (endpoint === '/v1/keysets')
          return {
            keysets: [{ id: REGULAR_ID, unit: 'msat', active: true, input_fee_ppk: 0 }],
          } as T
        if (endpoint === '/v1/keys')
          return { keysets: [{ id: REGULAR_ID, unit: 'msat', keys: KEYS, input_fee_ppk: 0 }] } as T
        if (endpoint === '/v1/conditional_keysets')
          return {
            next_cursor: null,
            keysets: CONDITIONAL.map((k) => ({
              id: k.id,
              unit: 'msat',
              active: !control.inactive,
              input_fee_ppk: k.input_fee_ppk,
              condition_id: k.conditionId,
              outcome_collection_id: k.outcomeCollectionId,
              outcome_collection: k.outcomeCollection,
              registered_at: 1,
            })),
          } as T
        if (endpoint.startsWith('/v1/keys/'))
          return {
            keysets: CONDITIONAL.map((k) => ({
              id: k.id,
              unit: 'msat',
              keys: KEYS,
              input_fee_ppk: k.input_fee_ppk,
            })),
          } as T
        if (endpoint === '/v1/swap') {
          if (control.refuse) throw new MintOperationError(control.refuse, 'refused')
          const outputs = (args.requestBody as { outputs: { B_: string }[] }).outputs
          for (const o of outputs) control.signed.add(o.B_)
          spend(control.spent, (args.requestBody as { inputs: Proof[] }).inputs)
          counts.swaps++
          const body = args.requestBody as {
            outputs: Array<{ id: string; amount: number | string; B_: string }>
          }
          const signatures = body.outputs.map((output) => {
            const signature = createBlindSignature(pointFromHex(output.B_), PRIVATE_KEY, output.id)
            const dleq = createDLEQProof(pointFromHex(output.B_), PRIVATE_KEY)
            return {
              id: output.id,
              amount: output.amount,
              C_: signature.C_.toHex(true),
              dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
            }
          })
          if (control.failAfterMintEffect)
            throw new Error(`untrusted mint failure with ${REGULAR[0]!.secret}`)
          return { signatures } as T
        }
        if (endpoint === '/v1/checkstate') {
          const body = args.requestBody as { Ys: string[] }
          counts.checked += body.Ys.length
          return {
            states: body.Ys.map((Y) => ({
              Y,
              state: control.spent.has(Y) ? CheckStateEnum.SPENT : control.state,
              witness: null,
            })),
          } as T
        }
        throw new Error('unexpected mocked mint endpoint')
      }
      const wallet = new Wallet(new Mint(MINT, { customRequest }), {
        unit: 'msat',
        bip39seed: Buffer.from(SEED, 'hex'),
        counterSource:
          counterSource ??
          createDaemonCounterSource(() => ({ fence, observedAtMs: Date.now() }), {
            normalizedMint: MINT,
            unit: 'msat',
          }),
      })
      const prepare = wallet.prepareSwapToReceive.bind(wallet)
      wallet.prepareSwapToReceive = async (...args) => {
        counts.prepared++
        return prepare(...args)
      }
      return wallet as unknown as CashuWalletLike
    },
    resolveTokenImportKeysets: async (request) => {
      counts.registry++
      return {
        canonicalMintUrl: MINT,
        freshness: 'fresh',
        regularKeysets: request.encodedKeysetIds.some((id) => REGULAR_ID.startsWith(id))
          ? [{ keysetId: REGULAR_ID, unit: 'msat', active: true }]
          : [],
        conditionalKeysets: CONDITIONAL.filter((keyset) =>
          request.encodedKeysetIds.some((id) => keyset.id.startsWith(id)),
        ).map((keyset) => ({
          keysetId: keyset.id,
          unit: 'msat',
          active: !control.inactive,
          ...keyset,
        })),
      }
    },
    resolveMintKeysByKeyset: async (_mint, ids) => {
      counts.keys++
      return Object.fromEntries(
        ids.map((id) => [
          id,
          {
            id: control.foreignKeys ? REGULAR_ID : id,
            unit: 'msat',
            keys: KEYS,
            final_expiry: CONDITIONAL.find((k) => k.id === id)!.final_expiry,
            input_fee_ppk: CONDITIONAL.find((k) => k.id === id)!.input_fee_ppk,
          },
        ]),
      )
    },
    restoreOutputGroups: async (_mint, groups) => {
      counts.restores++
      return Object.fromEntries(
        Object.entries(deserializeOutputGroups(groups)).map(([group, outputs]) => [
          group,
          control.restoreOutputs
            ? outputs.filter((o) => control.signed.has(o.blindedMessage.B_)).map(sign)
            : [],
        ]),
      )
    },
  })
  const ops = (fault?: (phase: StateSqliteFaultPhase) => void) =>
    new NativePaymentRequestOps({
      profile,
      secrets: { walletSeedHex: SEED },
      getFence: () => fence,
      deps: deps(fault),
    })
  const query = <T>(run: (db: import('node:sqlite').DatabaseSync) => T) =>
    withDaemonStateSqliteTransaction(directory, run)
  return {
    directory,
    profile,
    fence,
    deps,
    ops,
    query,
    counts,
    control,
    create: (requestId = 'request') =>
      ops().create({
        requestId,
        nprofile: nip19.nprofileEncode({
          pubkey: derivePaymentRequestReceiveKeyPair(Buffer.from(SEED, 'hex')).publicKey,
          relays: ['wss://relay.example'],
        }),
      }),
    targetCount: () =>
      query((db) => Number(db.prepare('SELECT count(*) n FROM target_wallet_proofs').get()!.n)),
    snapshot: () => fixtureFileDigests(directory),
    close: async () => {
      globalThis.fetch = previousFetch
      if (previous === undefined) delete process.env.BITCASTER_DAEMON_HOME
      else process.env.BITCASTER_DAEMON_HOME = previous
      await rm(directory, { recursive: true, force: true })
    },
  }
}

async function fixtureFileDigests(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true })
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(async (entry) => {
        const file = join(directory, entry.name)
        const body = await readFile(file)
        return {
          file: entry.name,
          mode: (await stat(file)).mode & 0o777,
          bytes: body.byteLength,
          sha256: createHash('sha256').update(body).digest('hex'),
        }
      }),
  )
}

function message(proofs: readonly Proof[]) {
  return JSON.stringify({
    id: 'request',
    mint: MINT,
    unit: 'msat',
    proofs,
    sender: 'not authority',
  })
}
function assertRedacted(value: unknown) {
  const output = JSON.stringify(value)
  for (const secret of [
    SEED,
    REGULAR[0]!.secret,
    REGULAR[0]!.C,
    'proof_body',
    'decrypted',
    'privateKey',
  ])
    assert.equal(output.includes(secret), false, 'public request output contains private material')
}
function signed(id: string, secret: string): Proof {
  return sign(OutputData.createSingleData(1, id, secret, 19n))
}
function sign(output: OutputData): Proof {
  const { id, B_, amount } = output.blindedMessage
  const signature = createBlindSignature(pointFromHex(B_), PRIVATE_KEY, id)
  const dleq = createDLEQProof(pointFromHex(B_), PRIVATE_KEY)
  return output.toProof(
    {
      id,
      amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id, keys: KEYS },
  )
}

function spend(spent: Set<string>, proofs: Proof[]) {
  const ys = proofs.map((p) => hashToCurve(new TextEncoder().encode(p.secret)).toHex(true))
  if (ys.some((y) => spent.has(y))) throw Error('already spent')
  for (const y of ys) spent.add(y)
}
function side(i: number, count: number) {
  return Array.from({ length: count }, (_, n) =>
    signed(CONDITIONAL[i]!.id, 'numeric-' + i + '-' + n),
  )
}
function manual(
  f: Awaited<ReturnType<typeof fixture>>,
  proofs: Proof[],
  fault?: (phase: StateSqliteFaultPhase) => void,
) {
  const k = CONDITIONAL.find((k) => k.id === proofs[0]!.id)!
  return receiveWalletToken(
    getEncodedToken({ mint: MINT, unit: 'msat', proofs }),
    f.profile,
    { walletSeedHex: SEED },
    f.deps(fault),
    { conditionId: k.conditionId, outcomeSetId: k.outcomeCollection },
  )
}
test('manual HI keeps fresh proofs after the sender tries to spend again', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const inputs = side(2, 33)
  const result = await manual(f, inputs)
  assert.equal(result.amountMsat, 32)
  assert.equal(result.proofCount, 32)
  assert.throws(() => spend(f.control.spent, inputs), /already spent/)
  assert.deepEqual(await manual(f, inputs.reverse()), result)
  assert.equal(f.counts.swaps, 1)
  assert.equal(await f.targetCount(), 32)
  const credited = (await readState())!.wallet.proofs
  assert.ok(
    credited.every((row) => row.asset?.kind === 'Outcome' && row.asset.outcomeSetId === 'HI'),
  )
  const derived = OutputData.createDeterministicData(
    32,
    Buffer.from(SEED, 'hex'),
    0,
    { id: inputs[0]!.id, keys: KEYS },
    Array(32).fill(1),
  )
  assert.ok(
    isDeepStrictEqual(
      derived.map((o) => Buffer.from(o.secret).toString()).sort(),
      credited.map((r) => r.proof.secret).sort(),
    ),
    'the wallet seed must reproduce every secret',
  )
  spend(
    f.control.spent,
    credited.map((row) => row.proof as Proof),
  )
  assert.deepEqual(
    (await readActivityRows(f.directory)).map((row) => row.item.amountSubunits),
    [32],
  )
})
for (const code of [11005, 12002, 12003, 20008])
  test('a final refusal ' + code + ' frees the wallet and the token stays usable', async (t) => {
    const f = await fixture()
    t.after(f.close)
    const inputs = side(2, 33)
    f.control.refuse = code
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(manual(f, inputs), {
        message:
          'The mint refused the token, so nothing was received. Keep the token and try once more.',
      })
      const recovery = await recoverDurableWalletReceives({ walletSeedHex: SEED }, f.deps())
      assert.deepEqual([recovery.pendingCount, recovery.recoveredCount], [0, 0])
    }
    assert.equal(await f.targetCount(), 0)
    f.control.refuse = 0
    const result = await manual(f, inputs)
    assert.equal(result.amountMsat, 32)
    assert.deepEqual(await manual(f, inputs), result)
    assert.equal(f.counts.swaps, 1)
  })
test('an uncertain refusal keeps the saved outcome receive', async (t) => {
  const f = await fixture()
  t.after(f.close)
  f.control.refuse = 50000
  await assert.rejects(manual(f, side(2, 33)))
  f.control.refuse = 0
  const recovery = await recoverDurableWalletReceives({ walletSeedHex: SEED }, f.deps())
  assert.deepEqual([recovery.pendingCount, recovery.recoveredCount], [0, 1])
  assert.equal(await f.targetCount(), 32)
})
test('two receives of one keyset at the same time both get credit', async (t) => {
  const f = await fixture()
  t.after(f.close)
  const inputs = side(2, 6)
  const results = await Promise.all([manual(f, inputs.slice(0, 3)), manual(f, inputs.slice(3))])
  assert.deepEqual(
    results.map((r) => r.amountMsat),
    [2, 2],
  )
  assert.equal(await f.targetCount(), 4)
})
test('HI and LO receipt deducts rounded fees per swap', async (t) => {
  const f = await fixture()
  t.after(f.close)
  await f.create()
  const inputs = [...side(2, 3), ...side(3, 4)]
  const first = await f.ops().receive(message(inputs))
  assert.deepEqual(first, { state: 'credited', amountMsat: 5, proofCount: 5, requestId: 'request' })
  assert.deepEqual(await f.ops().receive(message(inputs.reverse())), first)
  assert.equal(f.counts.swaps, 2)
  assert.deepEqual(
    (await readActivityRows(f.directory)).map((row) => row.item.amountSubunits).sort(),
    [2, 3],
  )
  const rows = await f.query((db) =>
    db
      .prepare(
        "SELECT outcome_set_id as side,sum(amount) as amount FROM custody_proofs WHERE selectability='selectable' GROUP BY outcome_set_id ORDER BY side",
      )
      .all(),
  )
  assert.deepEqual(
    rows.map((r) => [r.side, r.amount]),
    [
      ['HI', 2],
      ['LO', 3],
    ],
  )
})

for (const phase of ['transaction-opened', 'before-commit', 'after-commit'] as const)
  for (const [i, stage] of ['bind', 'stage', 'apply'].entries())
    test(`outcome restart at ${stage} ${phase} keeps one plan and one credit`, async (t) => {
      const f = await fixture()
      t.after(f.close)
      const inputs = side(3, 3)
      let count = 0
      await assert.rejects(
        manual(f, inputs, (p) => {
          if (p === phase && ++count === i + 1) throw Error('stopped')
        }),
        /stopped/,
      )
      assert.equal(await f.targetCount(), i === 2 && phase === 'after-commit' ? 2 : 0)
      f.control.restoreOutputs = true
      const result = await manual(f, inputs)
      assert.equal(result.amountMsat, 2)
      assert.deepEqual(await manual(f, inputs), result)
      assert.equal(f.counts.swaps, 1)
      assert.equal(await f.targetCount(), 2)
      assert.equal(
        await f.query(
          (db) =>
            db
              .prepare("SELECT COUNT(*) n FROM custody_operations WHERE result_state='applied'")
              .get()!.n,
        ),
        1,
      )
      assert.deepEqual(
        (await readActivityRows(f.directory)).map((r) => r.item.amountSubunits),
        [2],
      )
    })

for (const reason of ['inactive', 'mixed', 'fee', 'expired']) {
  test('manual and request preflight leaves no plan for ' + reason, async (t) => {
    const f = await fixture()
    t.after(f.close)
    await f.create()
    const inputs = side(
      reason === 'expired' ? 4 : 2,
      reason === 'fee' ? 1 : reason === 'mixed' ? 34 : 2,
    )
    if (reason === 'inactive') f.control.inactive = true
    if (reason === 'mixed') spend(f.control.spent, [inputs[1]!, inputs[33]!])
    const expected =
      reason === 'mixed'
        ? /2 spent proofs.*resend/
        : reason === 'expired'
          ? /expired.*Keep/
          : reason === 'fee'
            ? /fee.*Keep/
            : /inactive.*Keep/
    await assert.rejects(manual(f, inputs), expected)
    await assert.rejects(f.ops().receive(message([...side(3, 3), ...inputs])), expected)
    assert.equal(f.counts.swaps, 0)
    assert.equal((await f.ops().status({ requestId: 'request' })).state, 'awaiting')
    for (const table of [
      'custody_operations',
      'custody_keyset_counters',
      'wallet_proof_import_roots',
      'target_wallet_proofs',
    ])
      assert.equal(await f.query((db) => db.prepare('SELECT COUNT(*) n FROM ' + table).get()!.n), 0)
    if (reason === 'mixed')
      assert.equal(
        (
          await manual(
            f,
            inputs.filter((_, i) => i !== 1 && i !== 33),
          )
        ).amountMsat,
        31,
      )
  })
}
test('request waits for the second outcome after the first is applied', async (t) => {
  const f = await fixture()
  t.after(f.close)
  await f.create()
  let n = 0
  const inputs = [...side(2, 3), ...side(3, 4)]
  await assert.rejects(
    f
      .ops((p) => {
        if (p === 'after-commit' && ++n === 3) throw Error('stop')
      })
      .receive(message(inputs)),
    /receive failed/,
  )
  assert.equal(await f.ops().hasUncreditedRequests(), true)
  assert.equal((await f.ops().status({ requestId: 'request' })).state, 'pending')
  const old = (await readState())!.wallet.proofs.length
  assert.equal(old, 2)
  spend(f.control.spent, inputs.slice(3))
  const result = await f.ops().recover({ requestId: 'request' })
  assert.equal(result.state, 'failed')
  assert.equal(result.amountMsat, 2)
  assert.deepEqual(await f.ops().receive(message(inputs)), result)
  assert.equal(await f.ops().hasUncreditedRequests(), false)
  assert.equal(await f.targetCount(), old)
})

for (const proofs of [REGULAR, POSITIONS.slice(-1)])
  test('receipt skips signed counter for ' + proofs[0]!.id, async (t) => {
    const f = await fixture()
    t.after(f.close)
    await f.create()
    f.control.stale = true
    assert.equal((await f.ops().receive(message(proofs))).state, 'credited')
    assert.equal(f.counts.swaps, 1)
    const next = await f.query(
      (db) => db.prepare('SELECT next_counter FROM custody_keyset_counters').get()!.next_counter,
    )
    assert.equal(Number(next), 151 + proofs.length)
  })
