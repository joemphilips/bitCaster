import { bech32 } from '@scure/base'
import { readAllocationBoundedJsonResponse } from './boundedJsonResponse.ts'
import { bolt11InvoiceAmountMsat } from './mintPaymentLimits.ts'
import { isPublicDnsName } from './nip05Verification.ts'

/**
 * LNURL-pay (LUD-06) and Lightning address (LUD-16) for a withdrawal. The
 * service host sees the payer's IP address and the requested amount. The
 * service is not trusted: the wallet pays only an invoice for the exact
 * requested amount, on the expected network. LUD-06 requires only the amount
 * check, so the description and its hash are not checked.
 */
export const LNURL_TIMEOUT_MS = 10_000
export const MAX_LNURL_RESPONSE_BYTES = 65_536
export const MAX_LNURL_TEXT_LENGTH = 2_048
export const MAX_BOLT11_LENGTH = 7_089
export const BECH32_ALPHABET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'

export type LnurlPayErrorCode =
  | 'invalid-address'
  | 'unreachable'
  | 'invalid-response'
  | 'amount-out-of-range'
  | 'invoice-mismatch'

export class LnurlPayError extends Error {
  readonly code: LnurlPayErrorCode
  constructor(code: LnurlPayErrorCode) {
    super(`LNURL pay failed: ${code}`)
    this.name = 'LnurlPayError'
    this.code = code
  }
}

/** The HTTPS URL of an LNURL-pay service, and the text that names it. */
export interface LnurlPayTarget {
  readonly url: string
  readonly display: string
}

/** A validated LUD-06 pay request. Amounts are in msat. */
export interface LnurlPayRequest {
  readonly callback: string
  readonly minSendableMsat: number
  readonly maxSendableMsat: number
}

export interface LnurlPayFetchOptions {
  readonly fetch?: typeof globalThis.fetch
  readonly timeoutMs?: number
  readonly setTimer?: (callback: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export type Bolt11Network = 'bitcoin' | 'testnet' | 'signet' | 'regtest'

export const BOLT11_CURRENCY: Readonly<Record<string, Bolt11Network>> = {
  bc: 'bitcoin',
  tb: 'testnet',
  tbs: 'signet',
  bcrt: 'regtest',
}
const LIGHTNING_ADDRESS = /^([a-z0-9._+-]{1,64})@([^@]+)$/
const BOLT11_TIMESTAMP_WORDS = 7
const BOLT11_SIGNATURE_WORDS = 104

/**
 * Read a Lightning address or a bech32 LNURL, with an optional `lightning:`
 * prefix. Returns null for other text. Throws `invalid-address` for an LNURL
 * or address that does not name a public HTTPS service.
 */
export function parseLnurlPayTarget(input: string): LnurlPayTarget | null {
  let text = input.trim().toLowerCase()
  if (text.startsWith('lightning:')) text = text.slice('lightning:'.length)
  if (text.length === 0 || text.length > MAX_LNURL_TEXT_LENGTH) return null
  const address = LIGHTNING_ADDRESS.exec(text)
  if (address === null && text.startsWith('lnurl1')) {
    return { url: lnurlServiceUrl(decodeLnurl(text)), display: text }
  }
  if (address === null) return null
  const [, user, domain] = address as unknown as [string, string, string]
  if (!isServiceHost(domain)) throw new LnurlPayError('invalid-address')
  return {
    url: `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`,
    display: `${user}@${domain}`,
  }
}

/** Read the pay request of a target. */
export async function resolveLnurlPay(
  target: LnurlPayTarget,
  options: LnurlPayFetchOptions = {},
): Promise<LnurlPayRequest> {
  const body = await fetchLnurlJson(target.url, options)
  if (body.tag !== 'payRequest') throw new LnurlPayError('invalid-response')
  const { callback, minSendable, maxSendable, metadata } = body
  if (
    typeof callback !== 'string' ||
    !isPublicHttpsUrl(callback) ||
    !Number.isSafeInteger(minSendable) ||
    !Number.isSafeInteger(maxSendable) ||
    (minSendable as number) < 1 ||
    (minSendable as number) > (maxSendable as number) ||
    typeof metadata !== 'string' ||
    !hasPlainTextMetadata(metadata)
  ) {
    throw new LnurlPayError('invalid-response')
  }
  return {
    callback,
    minSendableMsat: minSendable as number,
    maxSendableMsat: maxSendable as number,
  }
}

/**
 * Ask the service for an invoice of `amountMsat`. Return the text that
 * `verifyLnurlPayInvoice` accepted, so the checked invoice is the paid invoice.
 */
export async function requestLnurlPayInvoice(
  request: LnurlPayRequest,
  amountMsat: number,
  options: LnurlPayFetchOptions & { readonly network: Bolt11Network },
): Promise<string> {
  if (
    !Number.isSafeInteger(amountMsat) ||
    amountMsat < request.minSendableMsat ||
    amountMsat > request.maxSendableMsat
  ) {
    throw new LnurlPayError('amount-out-of-range')
  }
  const url = new URL(request.callback)
  url.searchParams.set('amount', String(amountMsat))
  const body = await fetchLnurlJson(url.href, options)
  if (typeof body.pr !== 'string' || body.pr.length > MAX_BOLT11_LENGTH) {
    throw new LnurlPayError('invalid-response')
  }
  return verifyLnurlPayInvoice(body.pr, { amountMsat, network: options.network })
}

/**
 * Accept an invoice only for the exact amount on the expected network
 * (LUD-06). Some services, for example Wallet of Satoshi, send a plain
 * description and no description hash, so the `d` and `h` fields are not
 * checked. The node signature is not checked here: the mint checks the
 * invoice when it quotes the payment. Returns the checked text, trimmed and
 * in lower case. Pay only that text.
 */
export function verifyLnurlPayInvoice(
  invoice: string,
  expected: { readonly amountMsat: number; readonly network: Bolt11Network },
): string {
  const text = invoice.trim().toLowerCase()
  let amountMsat: number | null
  try {
    amountMsat = bolt11InvoiceAmountMsat(text)
  } catch {
    amountMsat = null
  }
  if (bolt11InvoiceNetwork(text) !== expected.network || amountMsat !== expected.amountMsat) {
    throw new LnurlPayError('invoice-mismatch')
  }
  return text
}

/**
 * The network of a BOLT11 invoice in lower case, or null when the text does
 * not decode: a bech32 string of a bounded length, a BOLT11 prefix, and room
 * for the timestamp and the signature. The tagged fields and the node
 * signature are not checked.
 */
export function bolt11InvoiceNetwork(invoice: string): Bolt11Network | null {
  let decoded: { prefix: string; words: number[] }
  try {
    decoded = bech32.decode(invoice as `${string}1${string}`, MAX_BOLT11_LENGTH)
  } catch {
    return null
  }
  const currency = /^ln(bcrt|bc|tbs|tb)(?:\d+[munp]?)?$/.exec(decoded.prefix)?.[1]
  if (
    currency === undefined ||
    decoded.words.length < BOLT11_TIMESTAMP_WORDS + BOLT11_SIGNATURE_WORDS
  ) {
    return null
  }
  return BOLT11_CURRENCY[currency] ?? null
}

const BOLT11_HASH_WORDS = 52
const BOLT11_FIELD = { paymentHash: 1, paymentSecret: 16, description: 13, descriptionHash: 23 }

/**
 * True when an invoice that `bolt11InvoiceNetwork` decodes is also well
 * formed: no amount or a whole msat amount, one payment hash `p`, one payment
 * secret `s`, and one description `d` or description hash `h`. BOLT11 readers
 * skip a `p`, `s` or `h` field of another length. A mint refuses to quote an
 * invoice without these fields.
 */
export function isWellFormedBolt11Invoice(invoice: string): boolean {
  let words: number[]
  try {
    bolt11InvoiceAmountMsat(invoice)
    words = bech32.decode(invoice as `${string}1${string}`, MAX_BOLT11_LENGTH).words
  } catch {
    return false
  }
  const end = words.length - BOLT11_SIGNATURE_WORDS
  let paymentHashes = 0
  let paymentSecrets = 0
  let descriptions = 0
  for (let at = BOLT11_TIMESTAMP_WORDS; at < end; ) {
    if (at + 3 > end) return false
    const type = words[at]!
    const length = words[at + 1]! * 32 + words[at + 2]!
    at += 3 + length
    if (at > end) return false
    if (type === BOLT11_FIELD.paymentHash && length === BOLT11_HASH_WORDS) paymentHashes += 1
    if (type === BOLT11_FIELD.paymentSecret && length === BOLT11_HASH_WORDS) paymentSecrets += 1
    if (
      type === BOLT11_FIELD.description ||
      (type === BOLT11_FIELD.descriptionHash && length === BOLT11_HASH_WORDS)
    ) {
      descriptions += 1
    }
  }
  return paymentHashes === 1 && paymentSecrets === 1 && descriptions === 1
}

function decodeLnurl(text: string): string {
  try {
    const decoded = bech32.decode(text as `${string}1${string}`, MAX_LNURL_TEXT_LENGTH)
    if (decoded.prefix !== 'lnurl') throw new Error('not an LNURL')
    return new TextDecoder('utf-8', { fatal: true }).decode(bech32.fromWords(decoded.words))
  } catch {
    throw new LnurlPayError('invalid-address')
  }
}

function lnurlServiceUrl(url: string): string {
  if (!isPublicHttpsUrl(url)) throw new LnurlPayError('invalid-address')
  return url
}

/** HTTPS on the default port, on a public DNS name, without credentials. */
function isPublicHttpsUrl(text: string): boolean {
  if (text.length > MAX_LNURL_TEXT_LENGTH) return false
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    isServiceHost(url.hostname)
  )
}

/** A public DNS name. An onion service uses HTTP (LUD-16), which this client refuses. */
function isServiceHost(host: string): boolean {
  return isPublicDnsName(host) && !host.endsWith('.onion')
}

function hasPlainTextMetadata(metadata: string): boolean {
  let entries: unknown
  try {
    entries = JSON.parse(metadata)
  } catch {
    return false
  }
  return (
    Array.isArray(entries) &&
    entries.some(
      (entry) => Array.isArray(entry) && entry[0] === 'text/plain' && typeof entry[1] === 'string',
    )
  )
}

async function fetchLnurlJson(
  url: string,
  options: LnurlPayFetchOptions,
): Promise<Record<string, unknown>> {
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const controller = new AbortController()
  const timer = setTimer(() => controller.abort(), options.timeoutMs ?? LNURL_TIMEOUT_MS)
  try {
    let response: Response
    try {
      response = await (options.fetch ?? globalThis.fetch)(url, {
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
    } catch {
      throw new LnurlPayError('unreachable')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new LnurlPayError('unreachable')
    }
    let body: unknown
    try {
      body = await readAllocationBoundedJsonResponse(response, MAX_LNURL_RESPONSE_BYTES)
    } catch {
      throw new LnurlPayError(controller.signal.aborted ? 'unreachable' : 'invalid-response')
    }
    // LUD-06 reports a service error as `{"status":"ERROR","reason":...}`. The reason is not shown.
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      (body as Record<string, unknown>).status === 'ERROR'
    ) {
      throw new LnurlPayError('invalid-response')
    }
    return body as Record<string, unknown>
  } finally {
    clearTimer(timer)
  }
}
