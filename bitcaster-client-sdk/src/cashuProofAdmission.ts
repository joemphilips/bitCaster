import {
  Amount,
  OutputData,
  type Proof,
  type SerializedBlindedSignature,
  type SerializedOutputData as StoredOutput,
  hasValidDleq,
  normalizeProofAmounts,
  type HasKeysetKeys,
  type ProofLike,
} from '@cashu/cashu-ts'
import { checked, exactKey, remember } from './cashuVerificationCache.ts'
import { hexToBytes } from '@noble/hashes/utils.js'

/** Legacy IDs must be classified before their first characters are read as a version. */
export function isLegacyCashuKeysetId(value: string): boolean {
  return value.length === 12 && /^[A-Za-z0-9_-]+$/.test(value)
}

/** Require a resolved full ID supported by the stable secp256k1 wallet. */
export function requireSupportedCashuKeysetId(keysetId: unknown): asserts keysetId is string {
  if (typeof keysetId !== 'string') throw new Error('Cashu proof keyset ID is missing')
  if (isLegacyCashuKeysetId(keysetId)) return
  if (/^(00[0-9a-f]{14}|01[0-9a-f]{64})$/.test(keysetId)) return
  throw new Error('Cashu proof requires a supported resolved secp256k1 keyset ID')
}

/** Verify the complete batch synchronously before a caller can mutate custody state. */
export function requireValidCashuProofs(
  proofs: readonly ProofLike[],
  getKeyset: (id: string) => HasKeysetKeys,
): void {
  // Preflight the whole batch before key lookup or curve work. Never mutate caller values.
  for (const proof of proofs) requireSupportedCashuKeysetId(proof.id)
  const normalized = normalizeProofAmounts([...proofs])
  for (const proof of normalized) {
    const keyset = getKeyset(proof.id)
    if (keyset?.id !== proof.id)
      throw new Error('Cashu proof keyset does not match its resolved ID')
    const amount = proof.amount.toString()
    if (!Object.hasOwn(keyset.keys, amount)) throw new Error('Missing Cashu denomination key')
    const mint = keyset.keys[amount]
    if (!proof.dleq?.r) throw new Error('Cashu proof has invalid or missing DLEQ')
    proof.dleq = { ...proof.dleq }
    const key = proofKey(proof, mint)
    if (checked.has(key)) continue
    if (!hasValidDleq(proof, { id: proof.id, keys: { [amount]: mint } }, { require: true })) {
      throw new Error('Cashu proof has invalid or missing DLEQ')
    }
    remember(key, true)
  }
}

function proofKey({ id, amount, secret, C, dleq }: Proof, mint: string) {
  return exactKey('proof', id, amount.toString(), secret, C, dleq?.e, dleq?.s, dleq?.r, mint)
}

function outputKey({ blindedMessage: m, secret, blindingFactor, ephemeralE }: StoredOutput) {
  return exactKey('output', m.id, m.amount, m.B_, secret, blindingFactor, ephemeralE ?? '')
}

export function deserializeCashuOutput(stored: StoredOutput): OutputData {
  const { blindedMessage, secret, blindingFactor, ephemeralE } = stored
  const { id, amount, B_ } = blindedMessage
  const snapshot = { blindedMessage: { id, amount, B_ }, secret, blindingFactor, ephemeralE }
  const key = outputKey(snapshot)
  let point = checked.get(key)
  if (typeof point !== 'string') {
    point = OutputData.deserialize(snapshot).ephemeralE ?? ''
    remember(key, point)
  }
  const message = { id, amount: Amount.from(amount), B_ }
  return new CheckedOutput(message, BigInt(blindingFactor), hexToBytes(secret), point || undefined)
}

// Both the wallet and NUT-09 call toProof on the supplied output. Only a validated
// B_ binds the mint's DLEQ to this secret and r, so check the mutable output again.
export class CheckedOutput extends OutputData {
  override toProof(signature: SerializedBlindedSignature, keyset: HasKeysetKeys): Proof {
    if (
      !signature?.dleq ||
      !(signature.amount instanceof Amount) ||
      !(this.blindedMessage.amount instanceof Amount) ||
      typeof this.blindingFactor !== 'bigint'
    )
      return super.toProof(signature, keyset)
    const stored = OutputData.serialize(this)
    const output = outputKey(stored)
    const { id, amount, C_, dleq } = signature
    const { e, s } = dleq
    const denomination = Amount.from(amount).toString()
    const mint = keyset.keys[denomination]
    const key = exactKey('signature', output, id, denomination, C_, e, s, keyset.id, mint)
    const cached = checked.get(key)
    if (typeof cached === 'object') return { ...cached, amount, dleq: { ...cached.dleq! } }
    // Custody stores the ephemeral text verbatim. Only the secret and factor bind B_.
    const validated = deserializeCashuOutput({ ...stored, ephemeralE: undefined })
    validated.ephemeralE = stored.ephemeralE
    const proof = super.toProof.call(
      validated,
      { id, amount, C_, dleq: { e, s } },
      { id: keyset.id, keys: { [denomination]: mint } },
    )
    remember(key, { ...proof, dleq: { ...proof.dleq! } })
    remember(proofKey(proof, mint), true)
    return proof
  }
}
