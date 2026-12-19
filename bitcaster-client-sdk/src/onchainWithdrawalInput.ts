import type { MeltQuoteOnchainResponse } from '@cashu/cashu-ts'
import { sha256 } from '@noble/hashes/sha2.js'
import { bech32, bech32m, createBase58check } from '@scure/base'
import { BECH32_ALPHABET, type Bolt11Network } from './lnurlPay.ts'
import { amountToNumber } from './proofSelection.ts'

/**
 * Address types that an on-chain withdrawal accepts. These are the standard
 * output types that wallets give. A witness program of another version or
 * length is refused: today anyone can spend it, so a payment to it is lost.
 */
export type OnchainAddressType = 'p2pkh' | 'p2sh' | 'p2wpkh' | 'p2wsh' | 'p2tr'

/** Why an on-chain withdrawal destination cannot be used. */
export type OnchainWithdrawalProblem =
  | 'malformed'
  | 'wrong-network'
  | 'unsupported-address'
  | 'unknown-required-parameter'
  | 'invalid-amount'
  | 'amount-mismatch'

export interface OnchainWithdrawalDestination {
  /** The address to quote. A segwit address is lower case. */
  readonly address: string
  readonly addressType: OnchainAddressType
  /** The BIP21 `amount` in sat, or null when the input gives no amount. */
  readonly amountSat: number | null
}

export type OnchainWithdrawalDestinationResult =
  | { readonly ok: true; readonly destination: OnchainWithdrawalDestination }
  | { readonly ok: false; readonly problem: OnchainWithdrawalProblem }

export type OnchainWithdrawalCheck =
  | {
      readonly ok: true
      readonly address: string
      readonly addressType: OnchainAddressType
      readonly amountMsat: number
    }
  | { readonly ok: false; readonly problem: OnchainWithdrawalProblem }

const SEGWIT_HRP: Readonly<Record<Bolt11Network, string>> = {
  bitcoin: 'bc',
  testnet: 'tb',
  signet: 'tb',
  regtest: 'bcrt',
}
// Base58 version bytes. Testnet, signet, and regtest share one pair.
const MAINNET_BASE58 = { p2pkh: 0x00, p2sh: 0x05 } as const
const TEST_BASE58 = { p2pkh: 0x6f, p2sh: 0xc4 } as const
const BIP21_PREFIX = /^bitcoin:/i
const BIP21_AMOUNT = /^(\d{1,8})(?:\.(\d{1,8}))?$/
const MAX_BTC = 21_000_000
const SAT_PER_BTC = 100_000_000
const base58check = createBase58check(sha256)

/** Only for malformed destinations. A partial address or BIP21 amount can still be valid. */
export function incompleteOnchainDestination(input: string, network: Bolt11Network): boolean {
  const text = input.trim()
  if ('bitcoin:'.startsWith(text.toLowerCase())) return true
  const address = text.replace(BIP21_PREFIX, '')
  const query = address.indexOf('?')
  // The address is fixed at '?', but the parameters may still be incomplete.
  if (query >= 0) {
    if (!BIP21_PREFIX.test(text) || !readAddress(address.slice(0, query), network, null).ok)
      return false
    // A trailing escape may still become a dot (%2E) or digit (%30–%39).
    const params = address.slice(query + 1).replace(/%[23]?$/, '')
    for (const [key, value] of new URLSearchParams(params)) {
      if (key.toLowerCase() === 'amount' && !/^\d*(?:\.\d*)?$/.test(value)) return false
    }
    return true
  }
  if (/^[123mn][1-9A-HJ-NP-Za-km-z]*$/.test(address)) {
    return (
      (network === 'bitcoin' ? /^[13]/ : /^[2mn]/).test(address) &&
      address.length < (address.startsWith('2') ? 35 : 34)
    )
  }
  const prefix = SEGWIT_HRP[network] + '1'
  const lower = address.toLowerCase()
  if (address !== lower && address !== address.toUpperCase()) return false
  if (prefix.startsWith(lower)) return true
  if (!lower.startsWith(prefix)) return false
  const data = lower.slice(prefix.length)
  // Witness version, 32 or 52 program words, then six checksum words.
  if (data.length >= 59 || !/^[qp][023456789acdefghjklmnpqrstuvwxyz]*$/.test(data)) return false
  if (data.length < 58) return true
  // With one character left, the first five checksum words must already match.
  const codec = data[0] === 'q' ? bech32 : bech32m
  const words = [...data.slice(0, 53)].map((char) => BECH32_ALPHABET.indexOf(char))
  return codec.encode(SEGWIT_HRP[network], words).startsWith(lower)
}

/**
 * Read a Bitcoin address or a BIP21 `bitcoin:` URI for `network`. The scheme
 * and the parameter keys can be in either case. A `req-` parameter is refused,
 * because this wallet supports none.
 */
export function parseOnchainWithdrawalDestination(
  input: string,
  network: Bolt11Network,
): OnchainWithdrawalDestinationResult {
  const text = input.trim()
  if (!BIP21_PREFIX.test(text)) return readAddress(text, network, null)
  const body = text.replace(BIP21_PREFIX, '')
  const query = body.indexOf('?')
  let amountSat: number | null = null
  if (query >= 0) {
    let amountSeen = false
    for (const [rawKey, value] of new URLSearchParams(body.slice(query + 1))) {
      const key = rawKey.toLowerCase()
      if (key.startsWith('req-')) return refuse('unknown-required-parameter')
      if (key !== 'amount') continue
      if (amountSeen) return refuse('malformed')
      amountSeen = true
      amountSat = parseBtcAmount(value)
      if (amountSat === null) return refuse('malformed')
    }
  }
  return readAddress(query >= 0 ? body.slice(0, query) : body, network, amountSat)
}

/**
 * Check a withdrawal before any quote request: the destination for `network`,
 * and the entered amount. The amount must be whole sat, and it must equal the
 * BIP21 amount when the URI gives one.
 */
export function checkOnchainWithdrawal(
  input: string,
  options: { readonly network: Bolt11Network; readonly amountMsat: number },
): OnchainWithdrawalCheck {
  const parsed = parseOnchainWithdrawalDestination(input, options.network)
  if (!parsed.ok) return parsed
  const { amountMsat } = options
  if (!Number.isSafeInteger(amountMsat) || amountMsat <= 0 || amountMsat % 1_000 !== 0) {
    return refuse('invalid-amount')
  }
  const { address, addressType, amountSat } = parsed.destination
  if (amountSat !== null && amountSat !== amountMsat / 1_000) return refuse('amount-mismatch')
  return { ok: true, address, addressType, amountMsat }
}

/**
 * Check that an on-chain melt quote is for the checked withdrawal, and return
 * the fee option that the wallet will send as `fee_index`. Proof selection
 * must cover the quote amount, this fee reserve, and the input fee (NUT-30).
 */
export function checkOnchainMeltQuote(
  quote: MeltQuoteOnchainResponse,
  expected: { readonly address: string; readonly amountMsat: number; readonly feeIndex: number },
): { readonly feeIndex: number; readonly feeReserveMsat: number } {
  const options = Array.isArray(quote.fee_options)
    ? quote.fee_options.filter((candidate) => candidate.fee_index === expected.feeIndex)
    : []
  const feeReserveMsat = options.length === 1 ? safeAmount(options[0]!.fee_reserve) : null
  if (
    feeReserveMsat === null ||
    safeAmount(quote.amount) !== expected.amountMsat ||
    quote.unit !== 'msat' ||
    quote.state !== 'UNPAID' ||
    quote.request !== expected.address ||
    quote.selected_fee_index !== null
  ) {
    throw new Error('on-chain melt quote does not match the withdrawal')
  }
  return { feeIndex: expected.feeIndex, feeReserveMsat }
}

function safeAmount(amount: unknown): number | null {
  try {
    return amountToNumber(amount)
  } catch {
    return null
  }
}

function readAddress(
  text: string,
  network: Bolt11Network,
  amountSat: number | null,
): OnchainWithdrawalDestinationResult {
  const read = readSegwitAddress(text, network) ?? readBase58Address(text, network)
  if (typeof read === 'string') return refuse(read)
  return { ok: true, destination: { ...read, amountSat } }
}

type AddressRead = { address: string; addressType: OnchainAddressType } | OnchainWithdrawalProblem

/** Read a BIP173 or BIP350 address. Return undefined when the text is not bech32. */
function readSegwitAddress(text: string, network: Bolt11Network): AddressRead | undefined {
  const legacy = bech32.decodeUnsafe(text)
  const modern = legacy === undefined ? bech32m.decodeUnsafe(text) : undefined
  const decoded = legacy ?? modern
  if (decoded === undefined || decoded.words.length === 0) return undefined
  const version = decoded.words[0]!
  if (version > 16) return 'malformed'
  let program: Uint8Array
  try {
    program = bech32.fromWords(decoded.words.slice(1))
  } catch {
    return 'malformed'
  }
  // BIP350: version 0 uses bech32, every later version uses bech32m.
  if ((version === 0) !== (legacy !== undefined) || program.length < 2 || program.length > 40) {
    return 'malformed'
  }
  if (version === 0 && program.length !== 20 && program.length !== 32) return 'malformed'
  const prefix = decoded.prefix
  if (!Object.values(SEGWIT_HRP).includes(prefix)) return 'malformed'
  const addressType = segwitType(version, program.length)
  if (addressType === null) return 'unsupported-address'
  if (prefix !== SEGWIT_HRP[network]) return 'wrong-network'
  return { address: text.toLowerCase(), addressType }
}

function segwitType(version: number, length: number): OnchainAddressType | null {
  if (version === 0) return length === 20 ? 'p2wpkh' : 'p2wsh'
  return version === 1 && length === 32 ? 'p2tr' : null
}

function readBase58Address(text: string, network: Bolt11Network): AddressRead {
  let payload: Uint8Array
  try {
    payload = base58check.decode(text)
  } catch {
    return 'malformed'
  }
  if (payload.length !== 21) return 'malformed'
  const own = network === 'bitcoin' ? MAINNET_BASE58 : TEST_BASE58
  const other = network === 'bitcoin' ? TEST_BASE58 : MAINNET_BASE58
  if (payload[0] === own.p2pkh) return { address: text, addressType: 'p2pkh' }
  if (payload[0] === own.p2sh) return { address: text, addressType: 'p2sh' }
  if (payload[0] === other.p2pkh || payload[0] === other.p2sh) return 'wrong-network'
  return 'malformed'
}

/** Read a BIP21 decimal BTC amount as sat. Return null for zero or bad syntax. */
function parseBtcAmount(value: string): number | null {
  const match = BIP21_AMOUNT.exec(value)
  if (match === null) return null
  const sat = Number(match[1]) * SAT_PER_BTC + Number((match[2] ?? '').padEnd(8, '0'))
  return sat > 0 && sat <= MAX_BTC * SAT_PER_BTC ? sat : null
}

function refuse(problem: OnchainWithdrawalProblem): {
  ok: false
  problem: OnchainWithdrawalProblem
} {
  return { ok: false, problem }
}
