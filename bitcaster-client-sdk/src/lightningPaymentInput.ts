import { LnurlPayError, parseLnurlPayTarget, type LnurlPayTarget } from './lnurlPay.ts'

/**
 * Text that a user scans, pastes, or types as a Lightning payment target.
 * On-chain payment is not supported, so an on-chain target has its own kind.
 */
export type LightningPaymentInput =
  | { readonly kind: 'bolt11'; readonly invoice: string }
  | { readonly kind: 'lnurl-pay'; readonly target: LnurlPayTarget }
  | { readonly kind: 'invalid-address' }
  | { readonly kind: 'on-chain' }
  | { readonly kind: 'unrecognized' }

// BOLT11 human-readable part: `ln`, the network, an optional amount, then data.
const BOLT11 = /^ln(?:bcrt|bc|tbs|tb)(?:\d+[munp]?)?1[0-9a-z]+$/
const SEGWIT_ADDRESS = /^(?:bc|tb|bcrt)1[02-9ac-hj-np-z]{6,87}$/
const LIGHTNING_PREFIX = /^lightning:(?:\/\/)?/i
const BIP21_PREFIX = /^bitcoin:/i

/**
 * Read a BOLT11 invoice in either case, with an optional `lightning:` prefix;
 * the `lightning` parameter of a BIP21 URI; a Lightning address; or an LNURL.
 * The returned invoice is lower case. The mint validates the invoice itself.
 */
export function normalizeLightningPaymentInput(input: string): LightningPaymentInput {
  const text = input.trim()
  if (!BIP21_PREFIX.test(text)) return readLightningTarget(text)
  const query = text.indexOf('?')
  if (query < 0) return { kind: 'on-chain' }
  for (const [key, value] of new URLSearchParams(text.slice(query + 1))) {
    if (key.toLowerCase() === 'lightning') return readLightningTarget(value.trim())
  }
  return { kind: 'on-chain' }
}

function readLightningTarget(text: string): LightningPaymentInput {
  const lower = text.replace(LIGHTNING_PREFIX, '').toLowerCase()
  if (BOLT11.test(lower)) return { kind: 'bolt11', invoice: lower }
  if (SEGWIT_ADDRESS.test(lower)) return { kind: 'on-chain' }
  try {
    const target = parseLnurlPayTarget(lower)
    return target === null ? { kind: 'unrecognized' } : { kind: 'lnurl-pay', target }
  } catch (error) {
    if (error instanceof LnurlPayError) return { kind: 'invalid-address' }
    throw error
  }
}
