import {
  getDecodedToken,
  PaymentRequest,
  PaymentRequestTransportType,
  type PaymentRequestPayload,
} from '@cashu/cashu-ts'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { CTF_COLLATERAL_UNIT, type CtfCollateralUnit } from './marketUnits.ts'
import { decode } from 'nostr-tools/nip19'
import { publishNip17PaymentRequest } from './nip17PaymentRequest.ts'
import { normalizeNostrRelayUrls } from './nostrRelays.ts'
import { assertCanonicalNut02V2KeysetId } from './durableSeedDerivedPolicy.ts'
import { canonicalizeMintIdentityUrl } from './tokenImportValidation.ts'
import { amountToNumber, sumProofs } from './proofSelection.ts'

export interface PaymentRequestReceiveKeyPair {
  readonly privateKey: Uint8Array
  readonly privateKeyHex: string
  readonly publicKey: string
}

/** Use the wallet seed. The login signer is not the payment receive identity. */
export function derivePaymentRequestReceiveKeyPair(
  walletSeed: Uint8Array,
): PaymentRequestReceiveKeyPair {
  if (!(walletSeed instanceof Uint8Array) || walletSeed.length !== 64) {
    throw new Error('payment receive identity requires a 64-byte wallet seed')
  }
  const privateKey = walletSeed.slice(0, 32)
  try {
    return {
      privateKey,
      privateKeyHex: bytesToHex(privateKey),
      publicKey: bytesToHex(schnorr.getPublicKey(privateKey)),
    }
  } catch {
    throw new Error('payment receive identity has an invalid private key')
  }
}

export interface CreatedCashuPaymentRequest {
  readonly encoded: string
  readonly id: string
  readonly request: PaymentRequest
}

/** The adapter supplies the receive identity's nprofile and records the pending request. */
export function createAmountlessCashuPaymentRequest(input: {
  readonly id: string
  readonly mintUrl: string
  readonly nprofile: string
}): CreatedCashuPaymentRequest {
  if (!input.id || !input.mintUrl || !input.nprofile.startsWith('nprofile1')) {
    throw new Error('payment request requires an id, mint, and receive nprofile')
  }
  const request = new PaymentRequest(
    [{ type: PaymentRequestTransportType.NOSTR, target: input.nprofile, tags: [['n', '17']] }],
    input.id,
    undefined,
    CTF_COLLATERAL_UNIT,
    [normalizePaymentRequestMintUrl(input.mintUrl)],
    undefined,
  )
  return { encoded: request.toEncodedRequest(), id: input.id, request }
}

export interface PendingCashuPaymentRequestBinding {
  readonly id: string
  readonly mintUrl: string
  readonly walletScopeId: string
}

export interface MatchedCashuPaymentRequestMessage {
  readonly payload: PaymentRequestPayload & { id: string }
  readonly normalizedMint: string
  readonly unit: CtfCollateralUnit
}

/** Match transport data before mint I/O. This does not verify or credit proofs. */
export function readPendingCashuPaymentRequestMessage(input: {
  readonly content: string
  readonly walletScopeId: string
  readonly readPending: (id: string) => PendingCashuPaymentRequestBinding | undefined
}): MatchedCashuPaymentRequestMessage | null {
  try {
    const value: unknown = JSON.parse(input.content)
    if (
      !isRecord(value) ||
      typeof value.id !== 'string' ||
      value.id.length === 0 ||
      typeof value.mint !== 'string' ||
      value.mint.length === 0 ||
      !Array.isArray(value.proofs) ||
      value.proofs.length === 0 ||
      !value.proofs.every(isProofMessage)
    )
      return null
    const normalizedMint = normalizePaymentRequestMintUrl(value.mint)
    const pending = input.readPending(value.id)
    if (
      pending === undefined ||
      pending.id !== value.id ||
      pending.walletScopeId !== input.walletScopeId ||
      pending.mintUrl !== normalizedMint
    )
      return null
    switch (value.unit) {
      case CTF_COLLATERAL_UNIT:
        break
      default:
        return null
    }
    return {
      payload: value as PaymentRequestPayload & { id: string },
      normalizedMint,
      unit: CTF_COLLATERAL_UNIT,
    }
  } catch {
    return null
  }
}

/** Keep request URL matching consistent with the existing browser adapter. */
export function normalizePaymentRequestMintUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.hash = ''
    parsed.search = ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return url.trim().replace(/\/+$/, '')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProofMessage(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.secret === 'string' &&
    value.secret.length > 0 &&
    typeof value.C === 'string' &&
    value.C.length > 0 &&
    isAmountMessage(value.amount)
  )
}

function isAmountMessage(value: unknown): boolean {
  if (typeof value === 'string' && !/^[1-9][0-9]*$/.test(value)) return false
  return (typeof value === 'number' || typeof value === 'string') && amountToNumber(value) > 0
}

type RequestProblem = 'invalid' | 'transport' | 'mint' | 'unit' | 'amount' | 'send' | 'pending'

export class CashuRequestError extends Error {
  readonly code: RequestProblem
  constructor(code: RequestProblem) {
    super(`Cashu payment request: ${code}`)
    this.code = code
  }
}

interface CashuRequestInput {
  readonly encoded: string
  /** The wallet selection, never a URL obtained from the request. */
  readonly mintUrl: string
  readonly amountMsat?: number
  readonly allowLoopbackRelay?: boolean
}

interface CashuPayment {
  readonly mintUrl: string
  readonly unit: CtfCollateralUnit
  readonly amountMsat: number
}

function requestDestination(request: PaymentRequest, allowLoopbackRelay = false) {
  try {
    const transport = request.transport?.[0]
    if (
      request.transport?.length !== 1 ||
      transport?.type !== PaymentRequestTransportType.NOSTR ||
      !Array.isArray(transport.tags) ||
      !transport.tags.some((tag) => Array.isArray(tag) && tag[0] === 'n' && tag.includes('17'))
    )
      throw new Error()
    const target = decode(transport.target)
    if (target.type !== 'nprofile') throw new Error()
    const { pubkey, relays } = target.data
    schnorr.utils.lift_x(BigInt('0x' + pubkey))
    if (!relays?.length || relays.length > 16) throw new Error()
    const urls = normalizeNostrRelayUrls(relays)
    if (!allowLoopbackRelay && urls.some((url) => !url.startsWith('wss://'))) throw new Error()
    return { publicKey: pubkey, relays: urls }
  } catch {
    throw new CashuRequestError('transport')
  }
}

function parseCashuPaymentRequest(input: CashuRequestInput) {
  let request: PaymentRequest
  try {
    if (input.encoded.length > 65536) throw new Error()
    request = PaymentRequest.fromEncodedRequest(input.encoded.trim())
    if (
      request.nut10 !== undefined ||
      (request.id !== undefined &&
        (typeof request.id !== 'string' ||
          !request.id ||
          new TextEncoder().encode(request.id).length > 256))
    )
      throw new Error()
  } catch {
    throw new CashuRequestError('invalid')
  }
  const destination = requestDestination(request, input.allowLoopbackRelay)
  try {
    if (
      !Array.isArray(request.mints) ||
      request.mints.length !== 1 ||
      canonicalizeMintIdentityUrl(request.mints[0]) !== canonicalizeMintIdentityUrl(input.mintUrl)
    )
      throw new Error()
  } catch {
    throw new CashuRequestError('mint')
  }
  if (request.unit !== CTF_COLLATERAL_UNIT) throw new CashuRequestError('unit')
  let amountMsat: number | null
  try {
    amountMsat =
      request.amount === undefined ? (input.amountMsat ?? null) : amountToNumber(request.amount)
    if (
      amountMsat !== null &&
      (!Number.isSafeInteger(amountMsat) ||
        amountMsat <= 0 ||
        (input.amountMsat !== undefined && input.amountMsat !== amountMsat))
    )
      throw new Error()
  } catch {
    throw new CashuRequestError('amount')
  }
  return { id: request.id, destination, amountMsat }
}

/** Only the approval fields may go to a preview or dry run. */
export function reviewCashuPaymentRequest(input: CashuRequestInput) {
  const { amountMsat } = parseCashuPaymentRequest(input)
  return { mintUrl: input.mintUrl, unit: CTF_COLLATERAL_UNIT, amountMsat }
}

/** Use the durably admitted token and its full keyset IDs. Relay OK is not redemption. */
export async function payCashuPaymentRequest(
  input: CashuRequestInput,
  send: (payment: CashuPayment) => Promise<{ token: string; keysetIds: readonly string[] }>,
): Promise<void> {
  const { id, destination, amountMsat } = parseCashuPaymentRequest(input)
  if (amountMsat === null) throw new CashuRequestError('amount')
  const mintUrl = input.mintUrl
  let result: Awaited<ReturnType<typeof send>>
  try {
    result = await send({ mintUrl, unit: CTF_COLLATERAL_UNIT, amountMsat })
  } catch {
    throw new CashuRequestError('send')
  }
  try {
    // cashuB abbreviates v2 IDs. NUT-18 requires full IDs on every proof.
    const token = getDecodedToken(result.token, result.keysetIds)
    for (const proof of token.proofs) assertCanonicalNut02V2KeysetId(proof.id)
    if (
      canonicalizeMintIdentityUrl(token.mint) !== canonicalizeMintIdentityUrl(mintUrl) ||
      token.unit !== CTF_COLLATERAL_UNIT ||
      sumProofs(token.proofs) !== amountMsat
    )
      throw new Error()
    const proofs = token.proofs.map((proof) => ({ ...proof, amount: amountToNumber(proof.amount) }))
    await publishNip17PaymentRequest(
      destination,
      JSON.stringify({ id, mint: mintUrl, unit: token.unit, proofs }),
    )
  } catch {
    // The wallet retains this exact token for classification or explicit reclaim.
    throw new CashuRequestError('pending')
  }
}
