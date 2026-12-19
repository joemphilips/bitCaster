import {
  bolt11InvoiceNetwork,
  isWellFormedBolt11Invoice,
  BOLT11_CURRENCY,
  BECH32_ALPHABET as alphabet,
  MAX_BOLT11_LENGTH,
  MAX_LNURL_TEXT_LENGTH,
  LnurlPayError,
  parseLnurlPayTarget,
  type Bolt11Network,
  type LnurlPayTarget,
} from './lnurlPay.ts'

/**
 * Text that a user scans, pastes, or types as a Lightning payment target.
 * On-chain payment is not supported, so an on-chain target has its own kind.
 */
export type LightningPaymentInput =
  | { readonly kind: 'bolt11'; readonly invoice: string }
  /** BOLT11 text in mixed case, which bech32 forbids. */
  | { readonly kind: 'invalid-invoice' }
  | { readonly kind: 'lnurl-pay'; readonly target: LnurlPayTarget }
  | { readonly kind: 'invalid-address' }
  | { readonly kind: 'on-chain' }
  | { readonly kind: 'unrecognized' }

/** A withdrawal destination that the wallet can quote or resolve. */
export type LightningDestination = Extract<LightningPaymentInput, { kind: 'bolt11' | 'lnurl-pay' }>

/** Why a withdrawal destination cannot be used. */
export type LightningDestinationProblem =
  | 'invalid-invoice'
  | 'wrong-network'
  | 'invalid-address'
  | 'on-chain'
  | 'unrecognized'

export type LightningDestinationCheck =
  | { readonly ok: true; readonly destination: LightningDestination }
  | { readonly ok: false; readonly problem: LightningDestinationProblem }

// BOLT11 human-readable part: `ln`, the network, an optional amount, then data.
const BOLT11 = /^ln(?:bcrt|bc|tbs|tb)(?:\d+[munp]?)?1[0-9a-z]+$/
const SEGWIT_ADDRESS = /^(?:bc|tb|bcrt)1[02-9ac-hj-np-z]{6,87}$/
const LIGHTNING_PREFIX = /^lightning:(?:\/\/)?/i
const LIGHTNING_ADDRESS_PREFIX =
  /^[a-z0-9._+-]{1,64}(?:@(?:[a-z0-9][a-z0-9-]{0,62}\.)*(?:[a-z0-9][a-z0-9-]{0,62})?)?$/
const BIP21_PREFIX = /^bitcoin:/i
const INVALID_INVOICE = { kind: 'invalid-invoice' } as const

/**
 * Read a BOLT11 invoice in one letter case, with an optional `lightning:`
 * prefix; the `lightning` parameter of a BIP21 URI; a Lightning address; or
 * an LNURL. The returned invoice is lower case. A BIP21 URI with a `req-`
 * parameter is unrecognized: BIP21 makes such a URI invalid for a client that
 * does not support the parameter, and this client supports none.
 */
export function normalizeLightningPaymentInput(input: string): LightningPaymentInput {
  const text = input.trim()
  if (!BIP21_PREFIX.test(text)) return readLightningTarget(text)
  const query = text.indexOf('?')
  if (query < 0) return { kind: 'on-chain' }
  const parameters = [...new URLSearchParams(text.slice(query + 1))]
  if (parameters.some(([key]) => key.toLowerCase().startsWith('req-'))) {
    return { kind: 'unrecognized' }
  }
  const lightning = parameters.find(([key]) => key.toLowerCase() === 'lightning')
  return lightning === undefined ? { kind: 'on-chain' } : readLightningTarget(lightning[1].trim())
}

function readLightningTarget(text: string): LightningPaymentInput {
  const target = text.replace(LIGHTNING_PREFIX, '')
  const lower = target.toLowerCase()
  // Bech32 text is all lower case or all upper case (BIP173).
  const oneCase = target === lower || target === target.toUpperCase()
  if (BOLT11.test(lower)) return oneCase ? { kind: 'bolt11', invoice: lower } : INVALID_INVOICE
  if (SEGWIT_ADDRESS.test(lower)) return { kind: 'on-chain' }
  // A Lightning address is not bech32, so its letter case is free.
  if (!oneCase && lower.startsWith('lnurl1') && !lower.includes('@')) {
    return { kind: 'invalid-address' }
  }
  try {
    const target = parseLnurlPayTarget(lower)
    return target === null ? { kind: 'unrecognized' } : { kind: 'lnurl-pay', target }
  } catch (error) {
    if (error instanceof LnurlPayError) return { kind: 'invalid-address' }
    throw error
  }
}

/**
 * Check a withdrawal destination before the wallet asks the mint or a
 * service: a well-formed BOLT11 invoice for `network`, a Lightning address,
 * or an LNURL. No network request is made. The node signature is not checked:
 * the mint still validates the invoice, and the service still answers for the
 * address.
 */
export function checkLightningDestination(
  input: string,
  network: Bolt11Network,
): LightningDestinationCheck {
  const destination = normalizeLightningPaymentInput(input)
  switch (destination.kind) {
    case 'bolt11': {
      const invoiceNetwork = bolt11InvoiceNetwork(destination.invoice)
      if (invoiceNetwork === null || !isWellFormedBolt11Invoice(destination.invoice)) {
        return { ok: false, problem: 'invalid-invoice' }
      }
      if (invoiceNetwork !== network) return { ok: false, problem: 'wrong-network' }
      return { ok: true, destination }
    }
    case 'lnurl-pay':
      return { ok: true, destination }
    case 'invalid-invoice':
    case 'invalid-address':
    case 'on-chain':
    case 'unrecognized':
      return { ok: false, problem: destination.kind }
    default:
      return assertNever(destination)
  }
}

/** A rejected target may still be a partial invoice, LNURL or Lightning address. */
export function incompleteLightningDestination(input: string, network?: Bolt11Network): boolean {
  let text = input.trim().toLowerCase()
  if (BIP21_PREFIX.test(text)) {
    const query = text.slice(text.indexOf('?') + 1).replace(/%[0-9a-f]?$/, '')
    text = new URLSearchParams(query).get('lightning')?.trim().toLowerCase() ?? ''
  }
  if ('lightning://'.startsWith(text)) return true
  const target = text.replace(LIGHTNING_PREFIX, '')
  // A Lightning address name can itself start with an invoice or LNURL prefix.
  if (LIGHTNING_ADDRESS_PREFIX.test(target)) return true
  if (target.startsWith('lnurl1'))
    return (
      target.length < MAX_LNURL_TEXT_LENGTH &&
      /^lnurl1[023456789acdefghjklmnpqrstuvwxyz]*$/.test(target)
    )
  if (target.length >= MAX_BOLT11_LENGTH) return false
  const invoice = /^ln(bcrt|bc|tbs|tb)(?:\d+[munp]?)?(?:1(.*))?$/.exec(target)
  if (!invoice || (network && BOLT11_CURRENCY[invoice[1]!] !== network)) return false
  return [...(invoice[2] ?? '')].every((c) => alphabet.includes(c))
}

function assertNever(value: never): never {
  throw new Error(`unhandled Lightning payment input: ${JSON.stringify(value)}`)
}
