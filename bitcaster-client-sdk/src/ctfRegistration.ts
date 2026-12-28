import type { Proof, SerializedBlindedMessage, SerializedBlindedSignature } from '@cashu/cashu-ts'
import { parseOutcomeSetId } from './outcomeSets.ts'
import { encodeMintOutcomeCollection } from './ctfConditionRegistration.ts'
import {
  type CtfNumericRange,
  requireNumericRange,
  verifyCtfNumericAnnouncement,
} from './ctfNumericCondition.ts'
import { amountToNumber } from './proofSelection.ts'

export const MAX_CONDITION_REGISTRATION_FEE_SUBUNITS = 1_000_000

export interface CtfConditionRegistrationRequest {
  tags: string[][]
  announcementHex: string
  /** Set for a numeric condition. Its keysets are always `HI` and `LO`. */
  numericRange?: CtfNumericRange
  collateral?: string
  outcomeCollections?: readonly string[]
  fee?: readonly Proof[]
  outputs?: readonly SerializedBlindedMessage[]
}

export interface CtfConditionRegistrationResponse {
  condition_id: string
  keysets: Record<string, string>
  change?: SerializedBlindedSignature[]
}

export class MintError extends Error {
  readonly code: number
  readonly detail: string
  readonly status?: number

  constructor(code: number, detail: string, status?: number) {
    super(`[Mint] ${detail}`)
    this.name = 'MintError'
    this.code = code
    this.detail = detail
    this.status = status
  }
}

export async function registerCtfCondition(
  params: CtfConditionRegistrationRequest,
  options: { endpoint: string; fetch?: typeof globalThis.fetch },
): Promise<CtfConditionRegistrationResponse> {
  if (params.numericRange)
    requireNumericRange(verifyCtfNumericAnnouncement(params.announcementHex), params.numericRange)
  const response = await (options.fetch ?? globalThis.fetch)(options.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tags: params.tags,
      announcements: [params.announcementHex],
      ...(params.numericRange
        ? {
            condition_type: 'numeric',
            lo_bound: params.numericRange.loBound,
            hi_bound: params.numericRange.hiBound,
            precision: params.numericRange.precision,
          }
        : {}),
      ...(params.collateral ? { collateral: params.collateral } : {}),
      ...(params.outcomeCollections ? { outcome_collections: params.outcomeCollections } : {}),
      ...(params.fee ? { fee: params.fee.map(toWireAmountBearing) } : {}),
      ...(params.outputs ? { outputs: params.outputs.map(toWireAmountBearing) } : {}),
    }),
  })
  if (!response.ok) throw await parseConditionRegistrationError(response)
  return response.json()
}

async function parseConditionRegistrationError(response: Response): Promise<MintError> {
  let code = 0
  let detail = `Failed to register condition: ${response.status}`
  try {
    const text = await response.text()
    try {
      const body = JSON.parse(text)
      code = typeof body.code === 'number' ? body.code : 0
      detail = body.detail ?? body.message ?? text
    } catch {
      detail = text
    }
  } catch {
    // A failed body read does not prove that the mint refused registration.
  }
  return new MintError(code, detail, response.status)
}

export type CtfDefaultKeysetCreation = 'none' | 'one-vs-rest' | 'all'

export interface CtfRegistrationFeeSettings {
  defaultKeysetCreation: CtfDefaultKeysetCreation
  registrationFees: CtfRegistrationFeeSetting[]
}

export interface CtfRegistrationFeeSetting {
  unit: string
  registrationFeeBase: number
  registrationFeePerKeyset: number
}

export interface AmountBearing {
  amount: unknown
}

export function parseCtfSettingsFromMintInfo(
  info: Record<string, unknown>,
): CtfRegistrationFeeSettings {
  const nuts = info.nuts as Record<string, unknown> | undefined
  if (!nuts) throw new Error('mint info missing nuts')
  const ctf = nuts.CTF
  if (ctf == null || typeof ctf !== 'object') {
    throw new Error('mint info missing CTF settings')
  }
  const raw = ctf as Record<string, unknown>

  const defaultKeysetCreation = raw.default_keyset_creation
  if (
    defaultKeysetCreation !== 'none' &&
    defaultKeysetCreation !== 'one-vs-rest' &&
    defaultKeysetCreation !== 'all'
  ) {
    throw new Error(
      `Unsupported mint CTF default_keyset_creation: ${String(defaultKeysetCreation)}`,
    )
  }

  const feesRaw = raw.registration_fees
  if (!Array.isArray(feesRaw)) {
    throw new Error('mint CTF registration_fees is missing or invalid')
  }

  const seenUnits = new Set<string>()
  const registrationFees: CtfRegistrationFeeSetting[] = feesRaw.map((entry, i) => {
    if (entry == null || typeof entry !== 'object') {
      throw new Error(`mint CTF registration_fees[${i}] is invalid`)
    }
    const feeRaw = entry as Record<string, unknown>
    if (typeof feeRaw.unit !== 'string' || feeRaw.unit.length === 0) {
      throw new Error(`mint CTF registration_fees[${i}] is missing unit`)
    }
    if (seenUnits.has(feeRaw.unit)) {
      throw new Error(`mint CTF registration_fees[${i}] has duplicate unit '${feeRaw.unit}'`)
    }
    seenUnits.add(feeRaw.unit)
    const registrationFeeBase = toNonNegativeInteger(
      feeRaw.registration_fee_base,
      'registration_fee_base',
    )
    const registrationFeePerKeyset = toNonNegativeInteger(
      feeRaw.registration_fee_per_keyset,
      'registration_fee_per_keyset',
    )
    return { unit: feeRaw.unit, registrationFeeBase, registrationFeePerKeyset }
  })

  return { defaultKeysetCreation, registrationFees }
}

export function registrationFeeForPolicy(
  outcomes: readonly string[],
  settings: CtfRegistrationFeeSettings,
  collateralUnit: string,
): number {
  const feeSetting = settings.registrationFees.find(
    (candidate) => candidate.unit === collateralUnit,
  )
  if (!feeSetting) {
    throw new Error(`Active mint does not support CTF collateral unit '${collateralUnit}'.`)
  }
  const numKeysets =
    settings.defaultKeysetCreation === 'all'
      ? Math.max(0, 2 ** outcomes.length - 2)
      : requiredMarketCreationOutcomeCollections(outcomes).length
  const fee = feeSetting.registrationFeeBase + feeSetting.registrationFeePerKeyset * numKeysets
  if (!Number.isSafeInteger(fee) || fee < 0) {
    throw new Error('Active mint registration fee settings are invalid.')
  }
  return fee
}

export function requiredMarketCreationOutcomeCollections(outcomes: readonly string[]): string[] {
  const universe = [...new Set(outcomes.map((outcome) => outcome.trim()))].filter(Boolean)
  const collections = new Map<string, string>()

  for (const outcome of universe) {
    const singleton = normalizePartitionMember(outcome)
    const complement = encodeMintOutcomeCollection(
      universe,
      universe.filter((member) => member !== singleton),
    )
    if (singleton) collections.set(normalizePartitionMember(singleton), singleton)
    if (complement) collections.set(normalizePartitionMember(complement), complement)
  }

  return [...collections.values()]
}

export function toWireAmount(amount: unknown): number {
  return amountToNumber(amount)
}

export function toWireAmountBearing<T extends AmountBearing>(
  value: T,
): Omit<T, 'amount'> & { amount: number } {
  return {
    ...value,
    amount: toWireAmount(value.amount),
  }
}

function normalizePartitionMember(member: string): string {
  return parseOutcomeSetId(member).sort().join('|')
}

function toNonNegativeInteger(value: unknown, fieldName: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' || typeof value === 'bigint'
        ? Number(value)
        : undefined
  if (parsed == null || !Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`mint CTF ${fieldName} is missing or invalid`)
  }
  return parsed
}
