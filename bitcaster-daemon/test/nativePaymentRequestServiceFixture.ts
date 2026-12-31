import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from '../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bytesToHex } from '@noble/curves/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { nip19 } from 'nostr-tools'
import {
  getEncodedToken,
  Mint,
  Wallet,
  OutputData,
  CheckStateEnum,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  pointFromHex,
  type RequestOptions,
} from '@cashu/cashu-ts'
import { derivePaymentRequestReceiveKeyPair } from '@bitcaster-market/client-sdk/paymentRequest'
import { NativePaymentRequestOps } from '../src/nativePaymentRequestOps.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { claimCustodyScopeLease } from '../src/profileFencing.ts'
import { emptyDaemonState, writeState } from '../src/state.ts'
import { withDaemonStateSqliteTransaction } from '../src/stateSqlite.ts'
import {
  createDaemonCounterSource,
  deserializeOutputGroups,
  type CashuWalletLike,
  type WalletOpsDependencies,
} from '../src/walletOps.ts'

export const MINT = 'https://mint.example'
export const SEED = '11'.repeat(64)
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7])
const KEYS = { '1': bytesToHex(secp256k1.getPublicKey(PRIVATE_KEY, true)) }
const ID = deriveKeysetId(KEYS, { unit: 'msat', versionByte: 1 })
const LARGE_KEYS = mintDenominationKeys(
  PRIVATE_KEY,
  Array.from({ length: 15 }, (_, index) => String(2 ** index)),
)
const LARGE_ID = deriveKeysetId(LARGE_KEYS, { unit: 'msat', versionByte: 1 })
const ALTERNATE_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 9])
const ALTERNATE_KEYS = { '1': bytesToHex(secp256k1.getPublicKey(ALTERNATE_PRIVATE_KEY, true)) }
const ALTERNATE_ID = deriveKeysetId(ALTERNATE_KEYS, { unit: 'msat', versionByte: 1 })
function sign(output: OutputData, largeId = LARGE_ID, largeKeys = LARGE_KEYS) {
  const { id, B_, amount } = output.blindedMessage
  const signingKey =
    id === largeId ? mintDenominationPrivateKey(PRIVATE_KEY, amount.toString()) : PRIVATE_KEY
  const signature = createBlindSignature(pointFromHex(B_), signingKey, id)
  const dleq = createDLEQProof(pointFromHex(B_), signingKey)
  return output.toProof(
    {
      id,
      amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id, keys: id === largeId ? largeKeys : KEYS },
  )
}
export const PROOFS = ['service-input-a', 'service-input-b'].map((secret) =>
  sign(OutputData.createSingleData(1, ID, secret, 19n)),
)
export function message(reverse = false) {
  return JSON.stringify({
    id: 'request',
    mint: MINT,
    unit: 'msat',
    proofs: reverse ? [...PROOFS].reverse() : PROOFS,
  })
}
export function assertRedacted(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of [
    SEED,
    ...PROOFS.flatMap((proof) => [proof.secret, proof.C]),
    'privateKey',
    'proof_body',
  ])
    assert.equal(text.includes(secret), false, 'private material in public output')
}

export async function serviceFixture(
  options: {
    defaultWallet?: boolean
    largeDenominations?: boolean | 'numeric'
    inputFeePpk?: number
  } = {},
) {
  const inputFeePpk = options.inputFeePpk ?? 0
  if (!Number.isSafeInteger(inputFeePpk) || inputFeePpk < 0)
    throw new Error('invalid fixture input fee')
  const regularId = deriveKeysetId(KEYS, {
    unit: 'msat',
    versionByte: 1,
    input_fee_ppk: inputFeePpk,
  })
  const largeKeys =
    options.largeDenominations === 'numeric'
      ? mintDenominationKeys(
          PRIVATE_KEY,
          Array.from({ length: 32 }, (_, i) => String(2 ** i)),
        )
      : LARGE_KEYS
  const largeId = deriveKeysetId(largeKeys, {
    unit: 'msat',
    versionByte: 1,
    input_fee_ppk: inputFeePpk,
  })
  const alternateId = deriveKeysetId(ALTERNATE_KEYS, {
    unit: 'msat',
    versionByte: 1,
    input_fee_ppk: inputFeePpk,
  })
  const directory = await mkdtemp(join(tmpdir(), 'native-request-service-'))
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
    incarnationId: 'request-service-test',
    observedAtMs: Date.now(),
  })
  const counts = { prepared: 0, swaps: 0, restores: 0 }
  const swapRequests: string[] = []
  const proofStateRequests: string[] = []
  const control = {
    failAfterMintEffect: false,
    alternateKeyset: false,
    beforeSwap: undefined as (() => Promise<void>) | undefined,
    state: CheckStateEnum.UNSPENT as CheckStateEnum,
    proofState: undefined as ((Y: string) => CheckStateEnum) | undefined,
    restore: false,
    stale: false,
  }
  const customRequest = async <T>(args: RequestOptions): Promise<T> => {
    const endpoint = new URL(args.endpoint).pathname
    if (endpoint === '/v1/info')
      return { name: 'mock mint', nuts: { '12': { supported: true } } } as T
    if (endpoint === '/v1/keysets')
      return {
        keysets: [
          {
            id: regularId,
            unit: 'msat',
            active: !control.alternateKeyset && !options.largeDenominations,
            input_fee_ppk: inputFeePpk,
          },
          ...(options.largeDenominations
            ? [
                {
                  id: largeId,
                  unit: 'msat',
                  active: !control.alternateKeyset,
                  input_fee_ppk: inputFeePpk,
                },
              ]
            : []),
          ...(control.alternateKeyset
            ? [{ id: alternateId, unit: 'msat', active: true, input_fee_ppk: inputFeePpk }]
            : []),
        ],
      } as T
    if (endpoint.startsWith('/v1/keys'))
      return {
        keysets: [
          { id: regularId, unit: 'msat', keys: KEYS, input_fee_ppk: inputFeePpk },
          ...(options.largeDenominations
            ? [{ id: largeId, unit: 'msat', keys: largeKeys, input_fee_ppk: inputFeePpk }]
            : []),
          ...(control.alternateKeyset
            ? [{ id: alternateId, unit: 'msat', keys: ALTERNATE_KEYS, input_fee_ppk: inputFeePpk }]
            : []),
        ],
      } as T
    if (endpoint === '/v1/restore') {
      const outputs = control.stale
        ? (args.requestBody as { outputs: unknown[] }).outputs.slice(0, 1)
        : []
      control.stale = false
      return {
        outputs,
        signatures: outputs.map(() => ({ amount: 1, id: regularId, C_: KEYS['1'] })),
      } as T
    }
    if (endpoint === '/v1/checkstate') {
      proofStateRequests.push(JSON.stringify(args.requestBody))
      const { Ys } = args.requestBody as { Ys: string[] }
      return {
        states: Ys.map((Y) => ({
          Y,
          state: control.proofState?.(Y) ?? control.state,
          witness: null,
        })),
      } as T
    }
    if (endpoint === '/v1/swap') {
      await control.beforeSwap?.()
      counts.swaps++
      swapRequests.push(JSON.stringify(args.requestBody))
      const { outputs } = args.requestBody as {
        outputs: Array<{ id: string; amount: number; B_: string }>
      }
      const signatures = outputs.map((output) => {
        const signingKey =
          output.id === alternateId
            ? ALTERNATE_PRIVATE_KEY
            : output.id === largeId
              ? mintDenominationPrivateKey(PRIVATE_KEY, String(output.amount))
              : PRIVATE_KEY
        const signature = createBlindSignature(pointFromHex(output.B_), signingKey, output.id)
        const dleq = createDLEQProof(pointFromHex(output.B_), signingKey)
        return {
          id: output.id,
          amount: output.amount,
          C_: signature.C_.toHex(true),
          dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
        }
      })
      if (control.failAfterMintEffect) throw new Error(`mint failure ${PROOFS[0]!.secret}`)
      return { signatures } as T
    }
    throw new Error('unexpected mint endpoint')
  }
  const deps: WalletOpsDependencies = {
    createCashuMint: (url) => new Mint(url, { customRequest }),
    getCustodyFence: () => fence,
    resolveMintKeysetIds: async () => [regularId, ...(options.largeDenominations ? [largeId] : [])],
    resolveTokenImportKeysets: async () => ({
      canonicalMintUrl: MINT,
      freshness: 'fresh',
      regularKeysets: [
        { keysetId: regularId, unit: 'msat', active: !options.largeDenominations },
        ...(options.largeDenominations ? [{ keysetId: largeId, unit: 'msat', active: true }] : []),
      ],
      conditionalKeysets: [],
    }),
    createCashuWallet: (_mint, _unit, counterSource) => {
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
    restoreOutputGroups: async (_mint, groups) => {
      counts.restores++
      return Object.fromEntries(
        Object.entries(deserializeOutputGroups(groups))
          .filter(([, outputs]) => !control.restore || outputs.length > 0)
          .map(([group, outputs]) => [
            group,
            control.restore ? outputs.map((output) => sign(output, largeId, largeKeys)) : [],
          ]),
      )
    },
  }
  if (options.defaultWallet) delete deps.createCashuWallet
  const createOps = () =>
    new NativePaymentRequestOps({
      profile,
      secrets: { walletSeedHex: SEED },
      getFence: () => fence,
      deps,
    })
  const ops = createOps()
  const nprofile = nip19.nprofileEncode({
    pubkey: derivePaymentRequestReceiveKeyPair(Buffer.from(SEED, 'hex')).publicKey,
    relays: ['wss://relay.example'],
  })
  return {
    directory,
    mintProof: (amount: number, secret: string) =>
      sign(
        OutputData.createSingleData(
          amount,
          options.largeDenominations ? largeId : regularId,
          secret,
          19n,
        ),
        largeId,
        largeKeys,
      ),
    fence,
    deps,
    ops,
    createOps,
    nprofile,
    counts,
    swapRequests,
    proofStateRequests,
    control,
    requestCount: () =>
      withDaemonStateSqliteTransaction(directory, (db) =>
        Number(db.prepare('SELECT count(*) n FROM native_payment_requests').get()!.n),
      ),
    targetCount: () =>
      withDaemonStateSqliteTransaction(directory, (db) =>
        Number(db.prepare('SELECT count(*) n FROM target_wallet_proofs').get()!.n),
      ),
    close: async () => {
      globalThis.fetch = previousFetch
      if (previous === undefined) delete process.env.BITCASTER_DAEMON_HOME
      else process.env.BITCASTER_DAEMON_HOME = previous
      await rm(directory, { recursive: true, force: true })
    },
  }
}

export async function assertWalletUnlocked(
  f: Awaited<ReturnType<typeof serviceFixture>>,
  id = 'after-end',
) {
  const { dispatch } = await import('../src/server.ts')
  f.control.beforeSwap = undefined
  f.control.proofState = undefined
  f.control.state = CheckStateEnum.UNSPENT
  const { createCustodyReadinessTracker } = await import('../src/startupRecovery.ts')
  const readiness = createCustodyReadinessTracker({
    nonRetirementPending: true,
    retryPending: false,
    retirementPending: false,
  })
  const deps = {
    ...f.deps,
    createEngineClient: () => ({}) as import('../src/server.ts').EngineClientLike,
    isCustodyReady: readiness.isReady,
    onManualCustodyRecoveryStatus: readiness.updateManualRecovery,
  }
  const token = getEncodedToken({ mint: MINT, unit: 'msat', proofs: [f.mintProof(1, id)] })
  const receive = () => dispatch({ method: 'wallet.receive', params: { token } }, deps)
  const send = () =>
    dispatch({ method: 'wallet.send', params: { amountMsat: 1, operationId: id } }, deps)
  for (const command of [receive, send]) {
    const blocked = await command()
    assert.equal(!blocked.ok && blocked.code, 'custody-recovery-pending')
  }
  assert.equal((await dispatch({ method: 'wallet.recover', params: {} }, deps)).ok, true)
  assert.equal(readiness.isReady(), true)
  assert.equal((await receive()).ok, true)
  assert.equal((await send()).ok, true)
}
