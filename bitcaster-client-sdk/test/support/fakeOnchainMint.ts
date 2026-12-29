import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  Amount,
  createBlindSignature,
  createDLEQProof,
  createEphemeralCounterSource,
  deriveKeysetId,
  Mint,
  MintOperationError,
  pointFromHex,
  Wallet,
  type CounterSource,
  type MintQuoteOnchainResponse,
  type Proof,
  type RequestOptions,
} from '@cashu/cashu-ts'
import {
  hydrateDurableWalletMintPreview,
  type DurableWalletOutputData,
} from '../../src/durableWalletOperation.ts'
import type { OnchainDepositWallet } from '../../src/onchainDeposit.ts'
import { mintDenominationKeys, mintDenominationPrivateKey } from './mintDenominationKeys.ts'

export const FAKE_ONCHAIN_MINT_URL = 'https://mint.example'
const FIRST = fakeKeyset(7)
const SECOND = fakeKeyset(8)
/** The first active keyset. `deactivateKeyset` replaces it with a second keyset. */
export const FAKE_ONCHAIN_KEYSET_ID = FIRST.id
export const FAKE_ONCHAIN_SECOND_KEYSET_ID = SECOND.id

interface FakeQuote {
  readonly quote: string
  readonly request: string
  readonly pubkey: string
  readonly expiry: number
  paid: bigint
  issued: bigint
  /** The detected outputs. Undefined: the mint does not report them. */
  payments?: unknown
}

type BlindedOutput = { readonly amount: unknown; readonly id: string; readonly B_: string }

/**
 * A NUT-30 mint behind the cashu-ts request seam. It checks the NUT-20
 * signature with the message of the upstream NUT-20 text, not with cashu-ts.
 */
export function createFakeOnchainMint(input: {
  readonly minMsat: number
  readonly maxMsat: number
  readonly address?: string
  readonly nowUnixSeconds: number
}) {
  const quotes = new Map<string, FakeQuote>()
  const signatures = new Map<
    string,
    { id: string; amount: string; C_: string; dleq: { e: string; s: string } }
  >()
  const calls = {
    batchChecks: [] as string[][],
    singleReads: [] as string[],
    mintRequests: 0,
    refusals: [] as number[],
  }
  const control = { loseNextMintResponse: false, failNextBatch: false, failNextMint: false }
  const limits = { minMsat: input.minMsat, maxMsat: input.maxMsat }
  let keysets = [FIRST]

  const customRequest = async <T>(args: RequestOptions): Promise<T> => {
    const path = new URL(args.endpoint).pathname
    args.onResponseMeta?.({ endpoint: args.endpoint, status: 200, headers: new Headers() })
    const body = (args.requestBody ?? {}) as Record<string, unknown>
    if (path === '/v1/info') return info(limits) as T
    if (path === '/v1/keysets') {
      return {
        keysets: keysets.map(({ id, active }) => ({ id, unit: 'msat', active, input_fee_ppk: 0 })),
      } as T
    }
    if (path.startsWith('/v1/keys')) {
      const visible = keysets.filter((k) =>
        path === '/v1/keys' ? k.active : path === '/v1/keys/' + k.id,
      )
      return { keysets: visible.map(({ id, keys }) => ({ id, unit: 'msat', keys })) } as T
    }
    if (path === '/v1/mint/quote/onchain') {
      const quote: FakeQuote = {
        quote: `quote-${quotes.size + 1}`,
        request: input.address ?? `bcrt1qfakeaddress${quotes.size + 1}`,
        pubkey: String(body.pubkey),
        expiry: input.nowUnixSeconds + 24 * 60 * 60,
        paid: 0n,
        issued: 0n,
      }
      quotes.set(quote.quote, quote)
      return response(quote) as T
    }
    if (path === '/v1/mint/quote/onchain/check') {
      const ids = body.quotes as string[]
      calls.batchChecks.push([...ids])
      if (control.failNextBatch) {
        control.failNextBatch = false
        throw new Error('fake mint batch check got no answer')
      }
      return ids.map((id) => response(known(id))) as T
    }
    if (path.startsWith('/v1/mint/quote/onchain/')) {
      const id = decodeURIComponent(path.slice('/v1/mint/quote/onchain/'.length))
      calls.singleReads.push(id)
      return response(known(id)) as T
    }
    if (path === '/v1/mint/onchain') return mint(body) as T
    if (path === '/v1/restore') return restore(body.outputs as BlindedOutput[]) as T
    throw new Error(`unexpected fake mint endpoint ${path}`)
  }

  function known(id: string): FakeQuote {
    const quote = quotes.get(id)
    // cdk answers an unknown quote ID with this detail and code 50000.
    if (quote === undefined) throw new MintOperationError(50000, 'Unknown quote')
    return quote
  }

  /** The order of the cdk checks: keyset, quote state, NUT-20 signature, limits, amount, outputs. */
  function mint(body: Record<string, unknown>) {
    calls.mintRequests += 1
    const outputs = body.outputs as BlindedOutput[]
    if (control.failNextMint) {
      control.failNextMint = false
      // cdk answers a database or payment backend failure with code 50000.
      refuse(50000, 'Database error')
    }
    if (
      outputs.some((output) => !keysets.some((keyset) => keyset.active && keyset.id === output.id))
    ) {
      refuse(12002, 'Inactive Keyset')
    }
    const quote = known(String(body.quote))
    if (quote.paid === 0n) refuse(20001, 'Quote not paid')
    if (quote.issued >= quote.paid) refuse(20002, 'Quote already issued')
    if (!verifyNut20Signature(quote.pubkey, quote.quote, outputs, String(body.signature))) {
      refuse(20008, 'Signature for mint request invalid')
    }
    const amount = outputs.reduce(
      (total, output) => total + Amount.from(output.amount as never).toBigInt(),
      0n,
    )
    if (amount < BigInt(limits.minMsat) || amount > BigInt(limits.maxMsat)) {
      refuse(11006, 'Amount outside of limit range')
    }
    if (amount > quote.paid - quote.issued) refuse(11005, 'Transaction unbalanced')
    if (outputs.some((output) => signatures.has(output.B_))) {
      refuse(11003, 'Blinded message already signed or pending')
    }
    const signed = outputs.map((output) => {
      const amountText = Amount.from(output.amount as never).toString()
      const keyset = keysets.find(({ id }) => id === output.id)!
      const privateKey = mintDenominationPrivateKey(keyset.root, amountText)
      const signature = createBlindSignature(pointFromHex(output.B_), privateKey, output.id)
      // cdk adds a NUT-12 DLEQ proof, and wallets that store proofs require it.
      const dleq = createDLEQProof(pointFromHex(output.B_), privateKey)
      const entry = {
        id: output.id,
        amount: amountText,
        C_: signature.C_.toHex(true),
        dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
      }
      signatures.set(output.B_, entry)
      return entry
    })
    quote.issued += amount
    if (control.loseNextMintResponse) {
      control.loseNextMintResponse = false
      throw new Error('fake mint response was lost after the mint signed')
    }
    return { signatures: signed }
  }

  function refuse(code: number, detail: string): never {
    calls.refusals.push(code)
    throw new MintOperationError(code, detail)
  }

  function restore(outputs: readonly BlindedOutput[]) {
    const found = outputs.filter((output) => signatures.has(output.B_))
    return {
      outputs: found.map(({ amount, id, B_ }) => ({ amount, id, B_ })),
      signatures: found.map((output) => signatures.get(output.B_)!),
    }
  }

  return {
    customRequest,
    calls,
    control,
    pay(quoteId: string, amountMsat: bigint) {
      known(quoteId).paid += amountMsat
    },
    /** Set the detected outputs that each quote answer lists. They credit nothing. */
    detect(quoteId: string, payments: unknown) {
      known(quoteId).payments = payments
    },
    issued(quoteId: string): bigint {
      return known(quoteId).issued
    },
    /** Another holder of the seed minted this amount with its own outputs. */
    mintByOtherHolder(quoteId: string, amountMsat: bigint) {
      known(quoteId).issued += amountMsat
    },
    legacyKeyset() {
      keysets = [{ ...FIRST, id: deriveKeysetId(FIRST.keys, { unit: 'msat', versionByte: 0 }) }]
    },
    /** Rotate the keyset: the first keyset becomes inactive, and a second keyset is active. */
    deactivateKeyset() {
      keysets = [{ ...FIRST, active: false }, SECOND]
    },
    setLimits(minMsat: number, maxMsat: number) {
      limits.minMsat = minMsat
      limits.maxMsat = maxMsat
    },
    /** Forget a quote, as after a mint database restore. */
    forget(quoteId: string) {
      quotes.delete(quoteId)
    },
    /** A wallet whose deterministic output counters survive a restart of the deposit flow. */
    wallet(seed: Uint8Array, counterSource: CounterSource = createEphemeralCounterSource()) {
      return new Wallet(new Mint(FAKE_ONCHAIN_MINT_URL, { customRequest }), {
        unit: 'msat',
        bip39seed: seed,
        counterSource,
      })
    },
  }
}

export function onchainDepositWalletPort(wallet: Wallet): OnchainDepositWallet {
  return {
    mint: { mintUrl: FAKE_ONCHAIN_MINT_URL },
    createMintQuoteOnchain: (pubkey) => wallet.createMintQuoteOnchain(pubkey),
    checkMintQuoteOnchain: (quoteId) => wallet.checkMintQuoteOnchain(quoteId),
    checkMintQuoteBatchOnchain: (quoteIds) =>
      wallet.checkMintQuoteBatch<MintQuoteOnchainResponse>('onchain', quoteIds),
    completeMint: (preview) => wallet.completeMint(preview),
  }
}

/** Restore the exact outputs. Return the proofs of the outputs that the mint signed, maybe none. */
export async function restoreExactFakeOutputs(
  wallet: Wallet,
  input: {
    readonly mintUrl: string
    readonly unit: string
    readonly outputs: readonly DurableWalletOutputData[]
  },
): Promise<Proof[]> {
  const preview = hydrateDurableWalletMintPreview({
    schemaVersion: 1,
    operationId: 'restore-only',
    kind: 'wallet-mint',
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview: {
      method: 'onchain',
      quoteExpiryUnixSeconds: null,
      payload: {
        quote: 'restore-only',
        outputs: input.outputs.map((output) => output.blindedMessage),
        signature: null,
      },
      outputData: [...input.outputs],
      keysetId: input.outputs[0]!.blindedMessage.id,
    },
  })
  const restored = await wallet.mint.restore({
    outputs: preview.outputData.map((output) => output.blindedMessage),
  })
  const byBlinded = new Map(
    restored.outputs.map((output, index) => [output.B_, restored.signatures[index]!]),
  )
  return preview.outputData.flatMap((output) => {
    const signature = byBlinded.get(output.blindedMessage.B_)
    if (signature === undefined) return []
    const keyset = [FIRST, SECOND].find(({ id }) => id === signature.id)!
    return [output.toProof(signature, { id: keyset.id, keys: keyset.keys })]
  })
}

function fakeKeyset(rootByte: number) {
  const root = Uint8Array.from([...new Uint8Array(31), rootByte])
  const keys = mintDenominationKeys(
    root,
    Array.from({ length: 24 }, (_, index) => String(2 ** index)),
  )
  return { id: deriveKeysetId(keys, { unit: 'msat', versionByte: 1 }), root, keys, active: true }
}

function info(input: { readonly minMsat: number; readonly maxMsat: number }) {
  return {
    name: 'fake on-chain mint',
    pubkey: `02${'a'.repeat(64)}`,
    version: 'fake/1',
    nuts: {
      '4': {
        methods: [
          {
            method: 'onchain',
            unit: 'msat',
            min_amount: input.minMsat,
            max_amount: input.maxMsat,
            options: { confirmations: 3 },
          },
        ],
        disabled: false,
      },
      '5': { methods: [], disabled: false },
      '20': { supported: true },
      '29': { max_batch_size: 100, methods: ['onchain'] },
    },
  }
}

function response(quote: FakeQuote): Record<string, unknown> {
  return {
    quote: quote.quote,
    request: quote.request,
    unit: 'msat',
    method: 'onchain',
    expiry: quote.expiry,
    pubkey: quote.pubkey,
    amount_paid: Number(quote.paid),
    amount_issued: Number(quote.issued),
    ...(quote.payments === undefined ? {} : { payments: quote.payments }),
    updated_at: 1,
  }
}

/** NUT-20 `msg_to_sign`, then a BIP-340 signature on its SHA-256 hash. */
function verifyNut20Signature(
  pubkey: string,
  quote: string,
  outputs: readonly BlindedOutput[],
  signature: string,
): boolean {
  const parts = [utf8ToBytes('Cashu_MintQuoteSig_v1'), ...lengthPrefixed(utf8ToBytes(quote))]
  for (const output of outputs) {
    parts.push(...lengthPrefixed(minimalBigEndian(Amount.from(output.amount as never).toBigInt())))
    parts.push(...lengthPrefixed(hexToBytes(output.B_)))
  }
  try {
    return schnorr.verify(
      hexToBytes(signature),
      sha256(concatBytes(...parts)),
      hexToBytes(pubkey).slice(1),
    )
  } catch {
    return false
  }
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array[] {
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, bytes.byteLength)
  return [length, bytes]
}

function minimalBigEndian(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array(0)
  const hex = value.toString(16)
  return hexToBytes(hex.length % 2 === 0 ? hex : `0${hex}`)
}
